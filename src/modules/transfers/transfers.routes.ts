import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { parseOrThrow } from '../../http/validate.js';
import { amountMinorSchema, currencySchema } from '../../lib/money.js';
import { readIdempotencyKey, runIdempotent, sendIdempotent } from '../idempotency/idempotency.js';
import { userIdSchema } from '../../lib/schemas.js';
import { executeTransfer } from './transfers.service.js';

const createTransferBody = z
  .object({
    fromUserId: userIdSchema,
    toUserId: userIdSchema,
    amountMinor: amountMinorSchema,
    currency: currencySchema,
  })
  .strict();

export function transfersRouter(db: Db): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const key = readIdempotencyKey(req);
    const input = parseOrThrow(createTransferBody, req.body);

    const result = await withTransaction(db, (tx) =>
      runIdempotent(tx, { scope: 'transfers.create', key, payload: input }, async () => ({
        status: 201,
        body: await executeTransfer(tx, input),
      })),
    );

    sendIdempotent(res, result);
  });

  return router;
}
