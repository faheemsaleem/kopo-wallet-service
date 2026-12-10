import type { Db } from '../../db/pool.js';
import { listSucceededBetween } from '../topups/topups.repository.js';
import { reconcile, type ProviderReport, type ReconciliationResult } from './reconcile.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// UTC day, by the provider's paid_at (not webhook arrival time) so a late
// webhook doesn't move a payment into the next day.
export async function reconcileDay(
  db: Db,
  report: ProviderReport,
): Promise<ReconciliationResult & { date: string }> {
  const from = new Date(`${report.date}T00:00:00.000Z`);
  const to = new Date(from.getTime() + DAY_MS);

  const ours = await listSucceededBetween(db, from, to);
  const result = reconcile(
    ours.map((t) => ({
      reference: t.providerReference,
      amountMinor: t.amountMinor,
      currency: t.currency,
    })),
    report,
  );

  return { date: report.date, ...result };
}
