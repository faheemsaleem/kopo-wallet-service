import { z } from 'zod';
import { amountMinorSchema, currencySchema, type Currency } from '../../lib/money.js';

export const providerReportSchema = z.object({
  date: z.iso.date(),
  transactions: z.array(
    z.object({
      reference: z.string().min(1),
      amountMinor: amountMinorSchema,
      currency: currencySchema,
      status: z.string(),
      paidAt: z.iso.datetime({ offset: true }),
    }),
  ),
});

export type ProviderReport = z.infer<typeof providerReportSchema>;

export interface Payment {
  reference: string;
  amountMinor: number;
  currency: Currency;
}

export interface AmountMismatch {
  reference: string;
  ours: { amountMinor: number; currency: Currency };
  provider: { amountMinor: number; currency: Currency };
}

export interface ReconciliationResult {
  matched: number;
  /** Provider settled it, we have no successful top-up. The user may be owed money. */
  missingInOurs: Payment[];
  /** We credited a wallet, the provider has no record. We may have credited money we never received. */
  missingAtProvider: Payment[];
  amountMismatches: AmountMismatch[];
  /** The provider listed the same reference more than once. */
  duplicateProviderReferences: string[];
}

/**
 * Compares our successful top-ups with the provider's successful payments for
 * the same day, matched on our reference. Gross amounts are compared; refunds
 * are a separate flow and would be reconciled against a refunds report.
 */
export function reconcile(ours: Payment[], providerReport: ProviderReport): ReconciliationResult {
  const theirs = providerReport.transactions.filter((t) => t.status === 'success');

  const providerByRef = new Map<string, Payment>();
  const duplicates = new Set<string>();
  for (const t of theirs) {
    if (providerByRef.has(t.reference)) duplicates.add(t.reference);
    providerByRef.set(t.reference, {
      reference: t.reference,
      amountMinor: t.amountMinor,
      currency: t.currency,
    });
  }

  const result: ReconciliationResult = {
    matched: 0,
    missingInOurs: [],
    missingAtProvider: [],
    amountMismatches: [],
    duplicateProviderReferences: [...duplicates].sort(),
  };

  const oursByRef = new Map(ours.map((p) => [p.reference, p]));

  for (const our of ours) {
    const their = providerByRef.get(our.reference);
    if (!their) {
      result.missingAtProvider.push(our);
    } else if (their.amountMinor !== our.amountMinor || their.currency !== our.currency) {
      result.amountMismatches.push({
        reference: our.reference,
        ours: { amountMinor: our.amountMinor, currency: our.currency },
        provider: { amountMinor: their.amountMinor, currency: their.currency },
      });
    } else {
      result.matched++;
    }
  }

  for (const their of providerByRef.values()) {
    if (!oursByRef.has(their.reference)) result.missingInOurs.push(their);
  }

  return result;
}

export function hasDiscrepancies(r: ReconciliationResult): boolean {
  return (
    r.missingInOurs.length > 0 ||
    r.missingAtProvider.length > 0 ||
    r.amountMismatches.length > 0 ||
    r.duplicateProviderReferences.length > 0
  );
}
