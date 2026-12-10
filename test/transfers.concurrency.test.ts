import { describe, expect, it } from 'vitest';
import { balanceOf, createWallet, fundWallet, useHarness } from './support/harness.js';

describe('POST /transfers under concurrency', () => {
  const h = useHarness();

  const transfer = (key: string, fromUserId: string, toUserId: string, amountMinor: number) =>
    h
      .http()
      .post('/transfers')
      .set('Idempotency-Key', key)
      .send({ fromUserId, toUserId, amountMinor, currency: 'NGN' });

  it('never overdraws a wallet when many transfers race for the same funds', async () => {
    await createWallet(h, 'ada');
    await createWallet(h, 'bola');
    await createWallet(h, 'chidi');
    await fundWallet(h, 'ada', 10_000);

    // 10 transfers of 3,000 against 10,000: exactly 3 can succeed.
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        transfer(`race-${i}`, 'ada', i % 2 ? 'bola' : 'chidi', 3_000),
      ),
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 422)).toHaveLength(7);
    for (const r of responses.filter((r) => r.status === 422)) {
      expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    }

    expect(await balanceOf(h, 'ada')).toBe(1_000);
    expect((await balanceOf(h, 'bola')) + (await balanceOf(h, 'chidi'))).toBe(9_000);
  });

  it('does not deadlock on transfers in opposite directions', async () => {
    await createWallet(h, 'ada');
    await createWallet(h, 'bola');
    await fundWallet(h, 'ada', 5_000);
    await fundWallet(h, 'bola', 5_000);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 ? transfer(`ab-${i}`, 'ada', 'bola', 100) : transfer(`ba-${i}`, 'bola', 'ada', 100),
      ),
    );

    expect(responses.map((r) => r.body.error?.code ?? r.status)).toEqual(Array(20).fill(201));
    expect(await balanceOf(h, 'ada')).toBe(5_000);
    expect(await balanceOf(h, 'bola')).toBe(5_000);
  });
});
