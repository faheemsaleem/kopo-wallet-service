import { randomUUID } from 'node:crypto';
import type { Tx } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import type { Currency } from '../../lib/money.js';
import { post } from '../ledger/ledger.js';
import { getWallet } from '../wallets/wallets.repository.js';

export interface TransferInput {
  fromUserId: string;
  toUserId: string;
  amountMinor: number;
  currency: Currency;
}

export interface Transfer extends TransferInput {
  id: string;
  status: 'completed';
  createdAt: Date;
}

export async function executeTransfer(tx: Tx, input: TransferInput): Promise<Transfer> {
  if (input.fromUserId === input.toUserId) {
    throw new AppError(422, 'SAME_WALLET', 'Cannot transfer to the same wallet');
  }

  const from = await getWallet(tx, input.fromUserId);
  const to = await getWallet(tx, input.toUserId);

  for (const wallet of [from, to]) {
    if (wallet.currency !== input.currency) {
      throw errors.currencyMismatch(wallet.currency, input.currency);
    }
  }

  const id = randomUUID();
  const posted = await post(
    tx,
    {
      kind: 'transfer',
      reference: id,
      debitAccountId: from.accountId,
      creditAccountId: to.accountId,
      amountMinor: input.amountMinor,
      currency: input.currency,
    },
    'require-funds',
  );

  return { id, ...input, status: 'completed', createdAt: posted.createdAt };
}
