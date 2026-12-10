import type { Db, Tx } from '../../db/pool.js';
import { AppError, errors, isPgError, PG } from '../../lib/errors.js';
import { toMinorUnits, type Currency } from '../../lib/money.js';

export interface Wallet {
  accountId: string;
  userId: string;
  currency: Currency;
  createdAt: Date;
}

interface WalletRow {
  id: string;
  user_id: string;
  currency: Currency;
  created_at: Date;
}

const toWallet = (row: WalletRow): Wallet => ({
  accountId: row.id,
  userId: row.user_id,
  currency: row.currency,
  createdAt: row.created_at,
});

export async function insertWallet(db: Db, userId: string, currency: Currency): Promise<Wallet> {
  try {
    const { rows } = await db.query<WalletRow>(
      `INSERT INTO accounts (kind, user_id, currency) VALUES ('user_wallet', $1, $2)
       RETURNING id, user_id, currency, created_at`,
      [userId, currency],
    );
    return toWallet(rows[0]!);
  } catch (err) {
    if (isPgError(err, PG.UNIQUE_VIOLATION)) {
      throw new AppError(409, 'WALLET_ALREADY_EXISTS', `User ${userId} already has a wallet`);
    }
    throw err;
  }
}

export async function findWallet(q: Db | Tx, userId: string): Promise<Wallet | null> {
  const { rows } = await q.query<WalletRow>(
    `SELECT id, user_id, currency, created_at FROM accounts WHERE kind = 'user_wallet' AND user_id = $1`,
    [userId],
  );
  return rows[0] ? toWallet(rows[0]) : null;
}

export async function getWallet(q: Db | Tx, userId: string): Promise<Wallet> {
  const wallet = await findWallet(q, userId);
  if (!wallet) throw errors.walletNotFound(userId);
  return wallet;
}

export interface StatementLine {
  ledgerTransactionId: string;
  kind: string;
  reference: string;
  direction: 'credit' | 'debit';
  amountMinor: number;
  createdAt: Date;
}

export async function listStatement(
  db: Db,
  accountId: string,
  limit = 50,
): Promise<StatementLine[]> {
  const { rows } = await db.query<{
    transaction_id: string;
    kind: string;
    reference: string;
    direction: 'credit' | 'debit';
    amount_minor: string;
    created_at: Date;
  }>(
    `SELECT e.transaction_id, t.kind, t.reference, e.amount_minor, e.created_at,
            CASE WHEN e.credit_account_id = $1 THEN 'credit' ELSE 'debit' END AS direction
       FROM ledger_entries e
       JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE e.credit_account_id = $1 OR e.debit_account_id = $1
      ORDER BY e.id DESC
      LIMIT $2`,
    [accountId, limit],
  );
  return rows.map((r) => ({
    ledgerTransactionId: r.transaction_id,
    kind: r.kind,
    reference: r.reference,
    direction: r.direction,
    amountMinor: toMinorUnits(r.amount_minor),
    createdAt: r.created_at,
  }));
}
