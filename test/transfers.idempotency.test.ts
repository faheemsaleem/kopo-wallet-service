import { describe, expect, it } from 'vitest';
import { balanceOf, createWallet, fundWallet, useHarness } from './support/harness.js';

describe('POST /transfers idempotency', () => {
  const h = useHarness();

  const body = { fromUserId: 'ada', toUserId: 'bola', amountMinor: 2_500, currency: 'NGN' };

  async function setup() {
    await createWallet(h, 'ada');
    await createWallet(h, 'bola');
    await fundWallet(h, 'ada', 10_000);
  }

  const transfer = (key: string, payload: object = body) =>
    h.http().post('/transfers').set('Idempotency-Key', key).send(payload);

  async function transferCount(): Promise<number> {
    const { rows } = await h.db.query(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'transfer'`,
    );
    return rows[0].n;
  }

  it('replays the first response for a retry with the same key and body', async () => {
    await setup();

    const first = await transfer('key-1').expect(201);
    const retry = await transfer('key-1').expect(201);

    expect(retry.body).toEqual(first.body);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(await transferCount()).toBe(1);
    expect(await balanceOf(h, 'ada')).toBe(7_500);
    expect(await balanceOf(h, 'bola')).toBe(2_500);
  });

  it('returns the first response to retries sent while the first call is still running', async () => {
    await setup();

    const responses = await Promise.all(Array.from({ length: 8 }, () => transfer('key-burst')));

    const created = responses.filter((r) => r.status === 201);
    expect(created).toHaveLength(8);
    const [first] = created;
    for (const r of created) expect(r.body).toEqual(first!.body);
    expect(created.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(7);

    expect(await transferCount()).toBe(1);
    expect(await balanceOf(h, 'ada')).toBe(7_500);
  });

  it('rejects the same key with a different body with 409', async () => {
    await setup();

    await transfer('key-2').expect(201);
    const res = await transfer('key-2', { ...body, amountMinor: 9_999 }).expect(409);

    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await transferCount()).toBe(1);
  });

  it('treats a reordered but identical body as the same request', async () => {
    await setup();

    const first = await transfer('key-3').expect(201);
    const reordered = { currency: 'NGN', amountMinor: 2_500, toUserId: 'bola', fromUserId: 'ada' };
    const retry = await transfer('key-3', reordered).expect(201);

    expect(retry.body).toEqual(first.body);
  });

  it('replays a declined transfer even after the wallet is funded', async () => {
    await setup();

    const declined = await transfer('key-4', { ...body, amountMinor: 50_000 }).expect(422);
    expect(declined.body.error.code).toBe('INSUFFICIENT_FUNDS');

    await fundWallet(h, 'ada', 100_000);
    const retry = await transfer('key-4', { ...body, amountMinor: 50_000 }).expect(422);

    expect(retry.body).toEqual(declined.body);
    expect(await transferCount()).toBe(0);
  });

  it('requires an Idempotency-Key header', async () => {
    await setup();
    const res = await h.http().post('/transfers').send(body).expect(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_MISSING');
  });
});
