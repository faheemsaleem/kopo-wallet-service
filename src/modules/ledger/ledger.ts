import type { Db, Tx } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import { toMinorUnits, type Currency } from '../../lib/money.js';

export type LedgerKind = 'transfer' | 'topup' | 'refund';

export interface Posting {
  kind: LedgerKind;
  /** Business id of the thing being posted. (kind, reference) is unique. */
  reference: string;
  debitAccountId: string;
  creditAccountId: string;
  amountMinor: number;
  currency: Currency;
}

export interface PostedTransaction {
  id: string;
  createdAt: Date;
}

export type FundsPolicy =
  /** Lock the debited account and refuse to take it below zero. */
  | 'require-funds'
  /**
   * No lock, no balance check. Used when the debited side is the provider
   * settlement account, and for refunds: the provider has already pulled the
   * money back, so we record what happened even if the wallet goes negative.
   */
  | 'unchecked';

/**
 * Balance as seen by the account holder: everything credited minus everything
 * debited. There is no stored balance column to drift out of sync.
 */
export async function getBalance(q: Db | Tx, accountId: string): Promise<number> {
  const { rows } = await q.query<{ balance: string }>(
    `SELECT COALESCE(SUM(CASE WHEN credit_account_id = $1 THEN amount_minor ELSE -amount_minor END), 0) AS balance
       FROM ledger_entries
      WHERE credit_account_id = $1 OR debit_account_id = $1`,
    [accountId],
  );
  return toMinorUnits(rows[0]!.balance);
}

/**
 * Writes one balanced ledger transaction. Must run inside a DB transaction.
 *
 * Overdraft protection: with 'require-funds' we take a row lock on the debited
 * account before reading its balance. Every debit that needs a balance check
 * goes through here, so two such debits on the same wallet are serialised and
 * the second one reads a balance that already includes the first. Under READ
 * COMMITTED each statement takes a fresh snapshot, so the SUM after the lock
 * sees whatever the previous lock holder committed.
 *
 * Only the debited side is locked. Credits can't make a balance go negative,
 * and locking one row per transaction means two opposite transfers (A->B and
 * B->A) can't deadlock.
 *
 * The lock is FOR NO KEY UPDATE, not FOR UPDATE. Inserting a ledger entry runs
 * FK checks that take FOR KEY SHARE on both accounts; FOR UPDATE conflicts
 * with that, so A->B and B->A would each wait on the other's credit-side FK
 * check and deadlock. NO KEY UPDATE still blocks other debits on the account
 * but lets FK checks through.
 */
export async function post(
  tx: Tx,
  posting: Posting,
  policy: FundsPolicy,
): Promise<PostedTransaction> {
  if (policy === 'require-funds') {
    await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE', [
      posting.debitAccountId,
    ]);
    const balance = await getBalance(tx, posting.debitAccountId);
    if (balance < posting.amountMinor) {
      throw errors.insufficientFunds();
    }
  }

  const { rows } = await tx.query<{ id: string; created_at: Date }>(
    `INSERT INTO ledger_transactions (kind, reference) VALUES ($1, $2) RETURNING id, created_at`,
    [posting.kind, posting.reference],
  );
  const ledgerTx = rows[0]!;

  await tx.query(
    `INSERT INTO ledger_entries (transaction_id, debit_account_id, credit_account_id, amount_minor, currency)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      ledgerTx.id,
      posting.debitAccountId,
      posting.creditAccountId,
      posting.amountMinor,
      posting.currency,
    ],
  );

  return { id: ledgerTx.id, createdAt: ledgerTx.created_at };
}

export async function getSettlementAccountId(q: Db | Tx, currency: Currency): Promise<string> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'provider_settlement' AND currency = $1`,
    [currency],
  );
  if (!rows[0]) throw new Error(`Settlement account for ${currency} is missing; run migrations`);
  return rows[0].id;
}
