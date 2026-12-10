import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { parseOrThrow } from '../../http/validate.js';
import { currencySchema } from '../../lib/money.js';
import { userIdSchema } from '../../lib/schemas.js';
import { getBalance } from '../ledger/ledger.js';
import { getWallet, insertWallet, listStatement } from './wallets.repository.js';

const createWalletBody = z.object({ userId: userIdSchema, currency: currencySchema }).strict();

export function walletsRouter(db: Db): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const { userId, currency } = parseOrThrow(createWalletBody, req.body);
    const wallet = await insertWallet(db, userId, currency);
    res.status(201).json({ userId, currency, balanceMinor: 0, createdAt: wallet.createdAt });
  });

  router.get('/:userId', async (req, res) => {
    const wallet = await getWallet(db, parseOrThrow(userIdSchema, req.params.userId));
    const balanceMinor = await getBalance(db, wallet.accountId);
    res.json({
      userId: wallet.userId,
      currency: wallet.currency,
      balanceMinor,
      // Negative only after a refund clawed back money the user had spent.
      // Outgoing transfers are blocked until top-ups bring it back above zero.
      status: balanceMinor < 0 ? 'in_debt' : 'active',
      createdAt: wallet.createdAt,
    });
  });

  router.get('/:userId/statement', async (req, res) => {
    const wallet = await getWallet(db, parseOrThrow(userIdSchema, req.params.userId));
    res.json({ items: await listStatement(db, wallet.accountId) });
  });

  return router;
}
