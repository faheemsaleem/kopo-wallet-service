import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { parseOrThrow } from '../../http/validate.js';
import { AppError } from '../../lib/errors.js';
import { amountMinorSchema, currencySchema } from '../../lib/money.js';
import { userIdSchema } from '../../lib/schemas.js';
import { readIdempotencyKey, runIdempotent, sendIdempotent } from '../idempotency/idempotency.js';
import { createTopup, getTopupView } from './topups.service.js';

const createTopupBody = z
  .object({
    userId: userIdSchema,
    amountMinor: amountMinorSchema,
    currency: currencySchema,
  })
  .strict();

export function topupsRouter(db: Db): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const key = readIdempotencyKey(req);
    const input = parseOrThrow(createTopupBody, req.body);

    const result = await withTransaction(db, (tx) =>
      runIdempotent(tx, { scope: 'topups.create', key, payload: input }, async () => ({
        status: 201,
        body: await createTopup(tx, input),
      })),
    );

    sendIdempotent(res, result);
  });

  router.get('/:id', async (req, res) => {
    const id = parseOrThrow(z.uuid(), req.params.id);
    const topup = await getTopupView(db, id);
    if (!topup) throw new AppError(404, 'NOT_FOUND', `Top-up ${id} not found`);
    res.json(topup);
  });

  return router;
}
