import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { createPool, type Db } from '../../src/db/pool.js';
import { getBalance } from '../../src/modules/ledger/ledger.js';
import { findWallet } from '../../src/modules/wallets/wallets.repository.js';
import { WebhookProcessor } from '../../src/modules/webhooks/webhook-processor.js';
import { sign, SIGNATURE_HEADER } from '../../src/modules/webhooks/signature.js';

export interface Harness {
  db: Db;
  server: Server;
  processor: WebhookProcessor;
  http: () => ReturnType<typeof request>;
}

/**
 * Boots the app against the test database for one test file and wipes all
 * data before each test. The webhook processor is not auto-started: tests call
 * `processor.drain()` so event processing happens at a point they control.
 */
export function useHarness(): Harness {
  const h = {} as Harness;

  beforeAll(async () => {
    h.db = createPool(config.DATABASE_URL, 30);
    h.processor = new WebhookProcessor(h.db);
    h.server = createApp({ db: h.db, webhookSecret: config.WEBHOOK_SECRET }).listen(0);
    h.http = () => request(h.server);
  });

  beforeEach(async () => {
    await h.db.query(
      `TRUNCATE ledger_entries, ledger_transactions, topup_refunds, topups,
                webhook_events, idempotency_keys`,
    );
    await h.db.query(`DELETE FROM accounts WHERE kind = 'user_wallet'`);
  });

  afterAll(async () => {
    await new Promise((resolve) => h.server.close(resolve));
    await h.db.end();
  });

  return h;
}

export async function createWallet(h: Harness, userId: string, currency: 'NGN' | 'USD' = 'NGN') {
  await h.http().post('/wallets').send({ userId, currency }).expect(201);
}

export async function balanceOf(h: Harness, userId: string): Promise<number> {
  const wallet = await findWallet(h.db, userId);
  if (!wallet) throw new Error(`no wallet for ${userId}`);
  return getBalance(h.db, wallet.accountId);
}

export function sendWebhook(h: Harness, event: object, secret = config.WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  return h
    .http()
    .post('/webhooks/provider')
    .set('Content-Type', 'application/json')
    .set(SIGNATURE_HEADER, sign(secret, body))
    .send(body);
}

export async function createTopup(
  h: Harness,
  userId: string,
  amountMinor: number,
  currency = 'NGN',
) {
  const res = await h
    .http()
    .post('/topups')
    .set('Idempotency-Key', randomUUID())
    .send({ userId, amountMinor, currency })
    .expect(201);
  return res.body as { id: string; providerReference: string };
}

let eventSeq = 0;

export const events = {
  succeeded: (reference: string, amountMinor: number, currency = 'NGN') => ({
    id: `evt_${++eventSeq}_${randomUUID()}`,
    type: 'charge.succeeded',
    createdAt: new Date().toISOString(),
    data: { reference, amountMinor, currency },
  }),
  failed: (reference: string) => ({
    id: `evt_${++eventSeq}_${randomUUID()}`,
    type: 'charge.failed',
    createdAt: new Date().toISOString(),
    data: { reference, reason: 'card_declined' },
  }),
  refunded: (reference: string, refundId: string, amountMinor: number, currency = 'NGN') => ({
    id: `evt_${++eventSeq}_${randomUUID()}`,
    type: 'charge.refunded',
    createdAt: new Date().toISOString(),
    data: { reference, refundId, amountMinor, currency },
  }),
};

/** Puts real money in a wallet the same way production does: top-up, signed webhook, worker. */
export async function fundWallet(
  h: Harness,
  userId: string,
  amountMinor: number,
  currency = 'NGN',
) {
  const topup = await createTopup(h, userId, amountMinor, currency);
  await sendWebhook(h, events.succeeded(topup.providerReference, amountMinor, currency)).expect(
    200,
  );
  await h.processor.drain();
  return topup;
}
