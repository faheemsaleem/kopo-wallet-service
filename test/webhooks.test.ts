import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { sign, SIGNATURE_HEADER } from '../src/modules/webhooks/signature.js';
import {
  balanceOf,
  createTopup,
  createWallet,
  events,
  fundWallet,
  sendWebhook,
  useHarness,
} from './support/harness.js';

describe('POST /webhooks/provider', () => {
  const h = useHarness();

  const topupState = async (id: string) => (await h.http().get(`/topups/${id}`).expect(200)).body;

  const inbox = async () =>
    (
      await h.db.query(
        'SELECT provider_event_id, status, last_error FROM webhook_events ORDER BY received_at',
      )
    ).rows;

  describe('signature', () => {
    it('rejects a body signed with the wrong secret and stores nothing', async () => {
      await createWallet(h, 'ada');
      const topup = await createTopup(h, 'ada', 5_000);

      const res = await sendWebhook(
        h,
        events.succeeded(topup.providerReference, 5_000),
        'whsec_someone_else_entirely',
      ).expect(401);

      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
      expect(await inbox()).toHaveLength(0);
    });

    it('rejects a body that was changed after signing', async () => {
      const original = JSON.stringify(events.succeeded('kopo_tp_x', 5_000));
      const tampered = original.replace('5000', '500000');

      await h
        .http()
        .post('/webhooks/provider')
        .set('Content-Type', 'application/json')
        .set(SIGNATURE_HEADER, sign(config.WEBHOOK_SECRET, original))
        .send(tampered)
        .expect(401);
      expect(await inbox()).toHaveLength(0);
    });

    it('rejects a missing signature header', async () => {
      await h
        .http()
        .post('/webhooks/provider')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(events.failed('kopo_tp_x')))
        .expect(401);
    });
  });

  it('acknowledges before processing, then credits the wallet', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 5_000);

    await sendWebhook(h, events.succeeded(topup.providerReference, 5_000)).expect(200);

    // Stored and acknowledged, not yet applied.
    expect(await balanceOf(h, 'ada')).toBe(0);
    expect((await topupState(topup.id)).status).toBe('pending');

    await h.processor.drain();

    expect(await balanceOf(h, 'ada')).toBe(5_000);
    expect((await topupState(topup.id)).status).toBe('succeeded');
  });

  it('ignores a redelivered event and credits exactly once', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 5_000);
    const event = events.succeeded(topup.providerReference, 5_000);

    const first = await sendWebhook(h, event).expect(200);
    const again = await sendWebhook(h, event).expect(200);
    await h.processor.drain();
    await sendWebhook(h, event).expect(200);
    await h.processor.drain();

    expect(first.body.duplicate).toBe(false);
    expect(again.body.duplicate).toBe(true);
    expect(await balanceOf(h, 'ada')).toBe(5_000);
  });

  it('credits once even if the provider sends two different success events for one payment', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 5_000);

    await Promise.all([
      sendWebhook(h, events.succeeded(topup.providerReference, 5_000)),
      sendWebhook(h, events.succeeded(topup.providerReference, 5_000)),
    ]);
    await Promise.all([h.processor.drain(), h.processor.drain()]);

    expect(await balanceOf(h, 'ada')).toBe(5_000);
    expect((await inbox()).map((e) => e.status).sort()).toEqual(['ignored', 'processed']);
  });

  it('handles a partial refund that arrives before the success event', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 10_000);

    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 3_000)).expect(200);
    await h.processor.drain();

    // Nothing to take back yet: the refund is parked, the wallet untouched.
    expect(await balanceOf(h, 'ada')).toBe(0);
    expect(await topupState(topup.id)).toMatchObject({
      status: 'pending',
      pendingRefundMinor: 3_000,
    });

    await sendWebhook(h, events.succeeded(topup.providerReference, 10_000)).expect(200);
    await h.processor.drain();

    expect(await balanceOf(h, 'ada')).toBe(7_000);
    expect(await topupState(topup.id)).toMatchObject({
      status: 'succeeded',
      refundedMinor: 3_000,
      pendingRefundMinor: 0,
    });
  });

  it('gives the same result when both events are processed in the same batch, refund first', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 10_000);

    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 3_000)).expect(200);
    await sendWebhook(h, events.succeeded(topup.providerReference, 10_000)).expect(200);
    await h.processor.drain();

    expect(await balanceOf(h, 'ada')).toBe(7_000);
  });

  it('applies a refund after the user spent the money, leaving the wallet in debt', async () => {
    await createWallet(h, 'ada');
    await createWallet(h, 'bola');
    const topup = await fundWallet(h, 'ada', 10_000);

    await h
      .http()
      .post('/transfers')
      .set('Idempotency-Key', 'spend-it')
      .send({ fromUserId: 'ada', toUserId: 'bola', amountMinor: 8_000, currency: 'NGN' })
      .expect(201);

    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 5_000)).expect(200);
    await h.processor.drain();

    const wallet = (await h.http().get('/wallets/ada').expect(200)).body;
    expect(wallet).toMatchObject({ balanceMinor: -3_000, status: 'in_debt' });

    // In debt: no outgoing transfers.
    const blocked = await h
      .http()
      .post('/transfers')
      .set('Idempotency-Key', 'while-in-debt')
      .send({ fromUserId: 'ada', toUserId: 'bola', amountMinor: 1, currency: 'NGN' })
      .expect(422);
    expect(blocked.body.error.code).toBe('INSUFFICIENT_FUNDS');

    // The next top-up pays the debt off first.
    await fundWallet(h, 'ada', 4_000);
    expect(await balanceOf(h, 'ada')).toBe(1_000);
  });

  it('ignores a duplicate refund id and rejects refunds beyond the original charge', async () => {
    await createWallet(h, 'ada');
    const topup = await fundWallet(h, 'ada', 10_000);

    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 6_000));
    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 6_000)); // same refund, new event id
    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_2', 6_000)); // would exceed 10,000
    await h.processor.drain();

    expect(await balanceOf(h, 'ada')).toBe(4_000);
    const { rows } = await h.db.query(
      'SELECT provider_refund_id, status, reject_reason FROM topup_refunds ORDER BY created_at',
    );
    expect(rows).toEqual([
      { provider_refund_id: 'rf_1', status: 'applied', reject_reason: null },
      {
        provider_refund_id: 'rf_2',
        status: 'rejected',
        reject_reason: 'refunds would exceed the original charge',
      },
    ]);
  });

  it('does not credit when the provider reports a different amount', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 10_000);

    await sendWebhook(h, events.succeeded(topup.providerReference, 1_000_000)).expect(200);
    await h.processor.drain();

    expect(await balanceOf(h, 'ada')).toBe(0);
    expect((await inbox())[0]).toMatchObject({ status: 'failed' });
  });

  it('closes out an early refund when the charge then fails', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 10_000);

    await sendWebhook(h, events.refunded(topup.providerReference, 'rf_1', 3_000)).expect(200);
    await sendWebhook(h, events.failed(topup.providerReference)).expect(200);
    await h.processor.drain();

    expect(await topupState(topup.id)).toMatchObject({
      status: 'failed',
      refundedMinor: 0,
      pendingRefundMinor: 0,
    });
    expect(await balanceOf(h, 'ada')).toBe(0);
  });

  it('marks a failed charge and ignores events for unknown references', async () => {
    await createWallet(h, 'ada');
    const topup = await createTopup(h, 'ada', 10_000);

    await sendWebhook(h, events.failed(topup.providerReference)).expect(200);
    await sendWebhook(h, events.succeeded('kopo_tp_unknown', 10_000)).expect(200);
    await h.processor.drain();

    expect((await topupState(topup.id)).status).toBe('failed');
    expect((await inbox()).map((e) => e.status)).toEqual(['processed', 'ignored']);
    expect(await balanceOf(h, 'ada')).toBe(0);
  });
});
