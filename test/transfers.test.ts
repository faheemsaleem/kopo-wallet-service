import { describe, expect, it } from 'vitest';
import { balanceOf, createWallet, fundWallet, useHarness } from './support/harness.js';

describe('POST /transfers rules', () => {
  const h = useHarness();

  let n = 0;
  const transfer = (body: object) =>
    h.http().post('/transfers').set('Idempotency-Key', `rules-${++n}`).send(body);

  it('moves money and records one balanced ledger entry', async () => {
    await createWallet(h, 'ada');
    await createWallet(h, 'bola');
    await fundWallet(h, 'ada', 10_000);

    const res = await transfer({
      fromUserId: 'ada',
      toUserId: 'bola',
      amountMinor: 4_000,
      currency: 'NGN',
    }).expect(201);

    expect(res.body).toMatchObject({
      fromUserId: 'ada',
      toUserId: 'bola',
      amountMinor: 4_000,
      status: 'completed',
    });
    expect(await balanceOf(h, 'ada')).toBe(6_000);
    expect(await balanceOf(h, 'bola')).toBe(4_000);

    const { rows } = await h.db.query(
      `SELECT sum(balance_minor)::bigint AS total FROM account_balances`,
    );
    expect(Number(rows[0].total)).toBe(0);
  });

  it.each([
    [
      { fromUserId: 'ada', toUserId: 'bola', amountMinor: 10.5, currency: 'NGN' },
      'VALIDATION_ERROR',
    ],
    [{ fromUserId: 'ada', toUserId: 'bola', amountMinor: -1, currency: 'NGN' }, 'VALIDATION_ERROR'],
    [
      { fromUserId: 'ada', toUserId: 'bola', amountMinor: '100', currency: 'NGN' },
      'VALIDATION_ERROR',
    ],
    [
      { fromUserId: 'ada', toUserId: 'bola', amountMinor: 100, currency: 'EUR' },
      'VALIDATION_ERROR',
    ],
  ])('rejects invalid input %j', async (body, code) => {
    const res = await transfer(body).expect(400);
    expect(res.body.error.code).toBe(code);
  });

  it('returns clear codes for business rule violations', async () => {
    await createWallet(h, 'ada', 'NGN');
    await createWallet(h, 'bola', 'NGN');
    await createWallet(h, 'sam', 'USD');
    await fundWallet(h, 'ada', 1_000);

    const cases: [object, number, string][] = [
      [
        { fromUserId: 'ada', toUserId: 'ada', amountMinor: 100, currency: 'NGN' },
        422,
        'SAME_WALLET',
      ],
      [
        { fromUserId: 'ada', toUserId: 'ghost', amountMinor: 100, currency: 'NGN' },
        404,
        'WALLET_NOT_FOUND',
      ],
      [
        { fromUserId: 'ada', toUserId: 'sam', amountMinor: 100, currency: 'NGN' },
        422,
        'CURRENCY_MISMATCH',
      ],
      [
        { fromUserId: 'ada', toUserId: 'bola', amountMinor: 100, currency: 'USD' },
        422,
        'CURRENCY_MISMATCH',
      ],
      [
        { fromUserId: 'ada', toUserId: 'bola', amountMinor: 1_001, currency: 'NGN' },
        422,
        'INSUFFICIENT_FUNDS',
      ],
    ];

    for (const [body, status, code] of cases) {
      const res = await transfer(body);
      expect({ status: res.status, code: res.body.error?.code }).toEqual({ status, code });
    }
    expect(await balanceOf(h, 'ada')).toBe(1_000);
  });

  it('refuses to edit or delete ledger entries', async () => {
    await createWallet(h, 'ada');
    await fundWallet(h, 'ada', 1_000);

    await expect(h.db.query('UPDATE ledger_entries SET amount_minor = 1')).rejects.toThrow(
      /append-only/,
    );
    await expect(h.db.query('DELETE FROM ledger_entries')).rejects.toThrow(/append-only/);
  });
});
