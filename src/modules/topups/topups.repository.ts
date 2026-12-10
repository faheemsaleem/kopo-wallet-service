import type { Db, Tx } from '../../db/pool.js';
import { toMinorUnits, type Currency } from '../../lib/money.js';

export type TopupStatus = 'pending' | 'succeeded' | 'failed';

export interface Topup {
  id: string;
  providerReference: string;
  accountId: string;
  userId: string;
  amountMinor: number;
  currency: Currency;
  status: TopupStatus;
  paidAt: Date | null;
  createdAt: Date;
}

interface TopupRow {
  id: string;
  provider_reference: string;
  account_id: string;
  user_id: string;
  amount_minor: string;
  currency: Currency;
  status: TopupStatus;
  paid_at: Date | null;
  created_at: Date;
}

const COLUMNS = `id, provider_reference, account_id, amount_minor, currency, status, paid_at, created_at,
  (SELECT user_id FROM accounts WHERE accounts.id = account_id) AS user_id`;

const toTopup = (r: TopupRow): Topup => ({
  id: r.id,
  providerReference: r.provider_reference,
  accountId: r.account_id,
  userId: r.user_id,
  amountMinor: toMinorUnits(r.amount_minor),
  currency: r.currency,
  status: r.status,
  paidAt: r.paid_at,
  createdAt: r.created_at,
});

export async function insertTopup(
  tx: Tx,
  input: { providerReference: string; accountId: string; amountMinor: number; currency: Currency },
): Promise<Topup> {
  const { rows } = await tx.query<TopupRow>(
    `INSERT INTO topups (provider_reference, account_id, amount_minor, currency)
     VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
    [input.providerReference, input.accountId, input.amountMinor, input.currency],
  );
  return toTopup(rows[0]!);
}

export async function findTopup(db: Db, id: string): Promise<Topup | null> {
  const { rows } = await db.query<TopupRow>(`SELECT ${COLUMNS} FROM topups WHERE id = $1`, [id]);
  return rows[0] ? toTopup(rows[0]) : null;
}

/** Locks the top-up so all events for one payment are applied one at a time. */
export async function lockTopupByReference(
  tx: Tx,
  providerReference: string,
): Promise<Topup | null> {
  const { rows } = await tx.query<TopupRow>(
    `SELECT ${COLUMNS} FROM topups WHERE provider_reference = $1 FOR UPDATE`,
    [providerReference],
  );
  return rows[0] ? toTopup(rows[0]) : null;
}

export async function markSucceeded(tx: Tx, id: string, paidAt: Date): Promise<void> {
  await tx.query(
    `UPDATE topups SET status = 'succeeded', paid_at = $2, updated_at = now() WHERE id = $1`,
    [id, paidAt],
  );
}

export async function markFailed(tx: Tx, id: string): Promise<void> {
  await tx.query(`UPDATE topups SET status = 'failed', updated_at = now() WHERE id = $1`, [id]);
}

export interface TopupRefund {
  id: string;
  providerRefundId: string;
  amountMinor: number;
  status: 'pending' | 'applied' | 'rejected';
  rejectReason: string | null;
}

interface RefundRow {
  id: string;
  provider_refund_id: string;
  amount_minor: string;
  status: TopupRefund['status'];
  reject_reason: string | null;
}

const toRefund = (r: RefundRow): TopupRefund => ({
  id: r.id,
  providerRefundId: r.provider_refund_id,
  amountMinor: toMinorUnits(r.amount_minor),
  status: r.status,
  rejectReason: r.reject_reason,
});

/** Returns null if this provider refund id was already recorded. */
export async function insertRefund(
  tx: Tx,
  input: { topupId: string; providerRefundId: string; amountMinor: number },
): Promise<TopupRefund | null> {
  const { rows } = await tx.query<RefundRow>(
    `INSERT INTO topup_refunds (topup_id, provider_refund_id, amount_minor) VALUES ($1, $2, $3)
     ON CONFLICT (provider_refund_id) DO NOTHING
     RETURNING id, provider_refund_id, amount_minor, status, reject_reason`,
    [input.topupId, input.providerRefundId, input.amountMinor],
  );
  return rows[0] ? toRefund(rows[0]) : null;
}

export async function listRefunds(q: Db | Tx, topupId: string): Promise<TopupRefund[]> {
  const { rows } = await q.query<RefundRow>(
    `SELECT id, provider_refund_id, amount_minor, status, reject_reason
       FROM topup_refunds WHERE topup_id = $1 ORDER BY created_at, id`,
    [topupId],
  );
  return rows.map(toRefund);
}

export async function markRefundApplied(
  tx: Tx,
  id: string,
  ledgerTransactionId: string,
): Promise<void> {
  await tx.query(
    `UPDATE topup_refunds SET status = 'applied', ledger_transaction_id = $2, applied_at = now() WHERE id = $1`,
    [id, ledgerTransactionId],
  );
}

export async function markRefundRejected(tx: Tx, id: string, reason: string): Promise<void> {
  await tx.query(`UPDATE topup_refunds SET status = 'rejected', reject_reason = $2 WHERE id = $1`, [
    id,
    reason,
  ]);
}

export async function listSucceededBetween(db: Db, from: Date, to: Date): Promise<Topup[]> {
  const { rows } = await db.query<TopupRow>(
    `SELECT ${COLUMNS} FROM topups
      WHERE status = 'succeeded' AND paid_at >= $1 AND paid_at < $2
      ORDER BY paid_at`,
    [from, to],
  );
  return rows.map(toTopup);
}
