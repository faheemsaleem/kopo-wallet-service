/**
 * Daily reconciliation against a provider settlement report.
 *
 *   npm run reconcile -- fixtures/provider-report-2026-12-09.json
 *
 * Prints the result as JSON. Exits with 1 when there are discrepancies, so a
 * scheduler can alert on it.
 */
import { readFile } from 'node:fs/promises';
import { config } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { hasDiscrepancies, providerReportSchema } from '../src/modules/reconciliation/reconcile.js';
import { reconcileDay } from '../src/modules/reconciliation/reconciliation.service.js';

const reportPath = process.argv[2];
if (!reportPath) {
  console.error('Usage: npm run reconcile -- <provider-report.json>');
  process.exit(2);
}

const report = providerReportSchema.parse(JSON.parse(await readFile(reportPath, 'utf8')));
const db = createPool(config.DATABASE_URL, 1);

try {
  const result = await reconcileDay(db, report);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = hasDiscrepancies(result) ? 1 : 0;
} finally {
  await db.end();
}
