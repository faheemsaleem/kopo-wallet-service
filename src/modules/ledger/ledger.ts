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
  // lock the debited account and refuse to go below zero
  | 'require-funds'
  // settlement account debits, and refunds (provider already took the money back)
  | 'unchecked';

// credits - debits, from the account holder's side. No stored balance column.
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
 * Must run inside a transaction. With 'require-funds' the debited account row is
 * locked before the balance is read, so concurrent debits on one wallet run one
 * at a time and the second sees the first's entry. See docs/design.md.
 */
export async function post(
  tx: Tx,
  posting: Posting,
  policy: FundsPolicy,
): Promise<PostedTransaction> {
  if (policy === 'require-funds') {
    // NO KEY UPDATE, not FOR UPDATE: the FK checks on the entry insert take KEY SHARE
    // on the credited account, and FOR UPDATE would deadlock A->B against B->A.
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
