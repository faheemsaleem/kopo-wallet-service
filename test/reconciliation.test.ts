import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  hasDiscrepancies,
  providerReportSchema,
  reconcile,
  type ProviderReport,
} from '../src/modules/reconciliation/reconcile.js';
import { reconcileDay } from '../src/modules/reconciliation/reconciliation.service.js';
import { createWallet, useHarness, type Harness } from './support/harness.js';

const report = (
  transactions: Partial<ProviderReport['transactions'][number]>[],
): ProviderReport => ({
  date: '2026-12-09',
  transactions: transactions.map((t) => ({
    reference: 'ref',
    amountMinor: 100,
    currency: 'NGN',
    status: 'success',
    paidAt: '2026-12-09T10:00:00Z',
    ...t,
  })),
});

describe('reconcile()', () => {
  it('finds all three kinds of discrepancy', () => {
    const result = reconcile(
      [
        { reference: 'both-equal', amountMinor: 100, currency: 'NGN' },
        { reference: 'amount-differs', amountMinor: 250, currency: 'NGN' },
        { reference: 'currency-differs', amountMinor: 100, currency: 'NGN' },
        { reference: 'ours-only', amountMinor: 70, currency: 'NGN' },
      ],
      report([
        { reference: 'both-equal', amountMinor: 100 },
        { reference: 'amount-differs', amountMinor: 200 },
        { reference: 'currency-differs', amountMinor: 100, currency: 'USD' },
        { reference: 'provider-only', amountMinor: 900 },
        { reference: 'provider-failed', amountMinor: 50, status: 'failed' },
      ]),
    );

    expect(result.matched).toBe(1);
    expect(result.missingInOurs).toEqual([
      { reference: 'provider-only', amountMinor: 900, currency: 'NGN' },
    ]);
    expect(result.missingAtProvider).toEqual([
      { reference: 'ours-only', amountMinor: 70, currency: 'NGN' },
    ]);
    expect(result.amountMismatches).toEqual([
      {
        reference: 'amount-differs',
        ours: { amountMinor: 250, currency: 'NGN' },
        provider: { amountMinor: 200, currency: 'NGN' },
      },
      {
        reference: 'currency-differs',
        ours: { amountMinor: 100, currency: 'NGN' },
        provider: { amountMinor: 100, currency: 'USD' },
      },
    ]);
    expect(hasDiscrepancies(result)).toBe(true);
  });

  it('reports a clean day as clean', () => {
    const result = reconcile(
      [{ reference: 'a', amountMinor: 100, currency: 'NGN' }],
      report([{ reference: 'a', amountMinor: 100 }]),
    );
    expect(result.matched).toBe(1);
    expect(hasDiscrepancies(result)).toBe(false);
  });

  it('flags references the provider lists twice', () => {
    const result = reconcile(
      [{ reference: 'a', amountMinor: 100, currency: 'NGN' }],
      report([{ reference: 'a' }, { reference: 'a' }]),
    );
    expect(result.duplicateProviderReferences).toEqual(['a']);
  });
});

describe('reconcileDay() against the sample provider report', () => {
  const h = useHarness();

  async function seedSucceededTopup(
    h: Harness,
    userId: string,
    reference: string,
    amountMinor: number,
    paidAt: string,
  ) {
    await h.db.query(
      `INSERT INTO topups (provider_reference, account_id, amount_minor, currency, status, paid_at)
       SELECT $2, id, $3, currency, 'succeeded', $4 FROM accounts WHERE user_id = $1`,
      [userId, reference, amountMinor, paidAt],
    );
  }

  it('lists missing, extra and mismatched payments for the day', async () => {
    await createWallet(h, 'ada', 'NGN');
    await createWallet(h, 'sam', 'USD');

    await seedSucceededTopup(
      h,
      'ada',
      'kopo_tp_9d1c2a7e3b4f5061a8c9d0e1',
      500_000,
      '2026-12-09T08:14:52Z',
    );
    await seedSucceededTopup(
      h,
      'sam',
      'kopo_tp_4e5f60718293a4b5c6d7e8f9',
      2_500,
      '2026-12-09T11:02:10Z',
    );
    // Provider says 200,000.
    await seedSucceededTopup(
      h,
      'ada',
      'kopo_tp_0a1b2c3d4e5f60718293a4b5',
      250_000,
      '2026-12-09T13:45:00Z',
    );
    // Not in the provider's report.
    await seedSucceededTopup(
      h,
      'ada',
      'kopo_tp_c0ffee00112233445566778a',
      75_000,
      '2026-12-09T22:10:00Z',
    );
    // Next day: out of scope for this run.
    await seedSucceededTopup(
      h,
      'ada',
      'kopo_tp_nextday000000000000000000',
      10_000,
      '2026-12-10T00:30:00Z',
    );

    const fixture = providerReportSchema.parse(
      JSON.parse(await readFile('fixtures/provider-report-2026-12-09.json', 'utf8')),
    );
    const result = await reconcileDay(h.db, fixture);

    expect(result).toEqual({
      date: '2026-12-09',
      matched: 2,
      missingInOurs: [
        { reference: 'kopo_tp_f0e1d2c3b4a5968778695a4b', amountMinor: 150_000, currency: 'NGN' },
      ],
      missingAtProvider: [
        { reference: 'kopo_tp_c0ffee00112233445566778a', amountMinor: 75_000, currency: 'NGN' },
      ],
      amountMismatches: [
        {
          reference: 'kopo_tp_0a1b2c3d4e5f60718293a4b5',
          ours: { amountMinor: 250_000, currency: 'NGN' },
          provider: { amountMinor: 200_000, currency: 'NGN' },
        },
      ],
      duplicateProviderReferences: [],
    });
  });
});
