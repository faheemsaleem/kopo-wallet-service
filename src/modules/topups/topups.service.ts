import { randomBytes } from 'node:crypto';
import type { Db, Tx } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { Currency } from '../../lib/money.js';
import { getWallet } from '../wallets/wallets.repository.js';
import {
  findTopup,
  insertTopup,
  listRefunds,
  type Topup,
  type TopupRefund,
} from './topups.repository.js';

export interface CreateTopupInput {
  userId: string;
  amountMinor: number;
  currency: Currency;
}

/**
 * Creates the pending top-up. In production this is where we would ask the
 * provider to initialise a checkout for `providerReference` (after commit, with
 * its own retry), and return the checkout URL to the app.
 */
export async function createTopup(tx: Tx, input: CreateTopupInput) {
  const wallet = await getWallet(tx, input.userId);
  if (wallet.currency !== input.currency) {
    throw errors.currencyMismatch(wallet.currency, input.currency);
  }

  const topup = await insertTopup(tx, {
    providerReference: newProviderReference(),
    accountId: wallet.accountId,
    amountMinor: input.amountMinor,
    currency: input.currency,
  });

  return present(topup, []);
}

export async function getTopupView(db: Db, id: string) {
  const topup = await findTopup(db, id);
  if (!topup) return null;
  return present(topup, await listRefunds(db, id));
}

function present(topup: Topup, refunds: TopupRefund[]) {
  const sum = (status: TopupRefund['status']) =>
    refunds.filter((r) => r.status === status).reduce((acc, r) => acc + r.amountMinor, 0);

  return {
    id: topup.id,
    providerReference: topup.providerReference,
    userId: topup.userId,
    amountMinor: topup.amountMinor,
    currency: topup.currency,
    status: topup.status,
    paidAt: topup.paidAt,
    refundedMinor: sum('applied'),
    pendingRefundMinor: sum('pending'),
    createdAt: topup.createdAt,
  };
}

function newProviderReference(): string {
  return `kopo_tp_${randomBytes(12).toString('hex')}`;
}
