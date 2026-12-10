import type { ErrorRequestHandler } from 'express';
import { AppError, isPgError, PG } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json(err.toBody());
    return;
  }

  // Malformed JSON from express.json()
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json(new AppError(400, 'VALIDATION_ERROR', 'Malformed JSON body').toBody());
    return;
  }

  // Contention, not a bug. Nothing was committed, so the client can safely
  // retry (with the same Idempotency-Key).
  if (
    isPgError(err, PG.LOCK_NOT_AVAILABLE) ||
    isPgError(err, PG.DEADLOCK_DETECTED) ||
    isPgError(err, PG.SERIALIZATION_FAILURE)
  ) {
    logger.warn({ err, path: req.path }, 'transient database contention');
    res
      .status(503)
      .set('Retry-After', '1')
      .json(new AppError(503, 'TRY_AGAIN', 'The wallet is busy; retry the request').toBody());
    return;
  }

  logger.error({ err, method: req.method, path: req.path }, 'unhandled error');
  res.status(500).json(new AppError(500, 'INTERNAL_ERROR', 'Something went wrong').toBody());
};
