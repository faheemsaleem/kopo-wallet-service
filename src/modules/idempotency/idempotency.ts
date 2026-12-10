import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Tx } from '../../db/pool.js';
import { canonicalJson, sha256Hex } from '../../lib/canonical-json.js';
import { AppError, isPgError, PG } from '../../lib/errors.js';

export interface HttpResult {
  status: number;
  body: unknown;
}

export interface IdempotentResult extends HttpResult {
  replayed: boolean;
}

interface IdempotencyRequest {
  scope: string;
  key: string;
  // validated body, hashed to detect a key reused with a different request
  payload: unknown;
}

const keySchema = z.string().trim().min(1).max(255);

export function readIdempotencyKey(req: Request): string {
  const parsed = keySchema.safeParse(req.get('Idempotency-Key'));
  if (!parsed.success) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_MISSING',
      'An Idempotency-Key header (1-255 characters) is required',
    );
  }
  return parsed.data;
}

export function sendIdempotent(res: Response, result: IdempotentResult): void {
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}

/**
 * The key is claimed in the same transaction as the work. A concurrent request
 * with the same key blocks on the unique index until we commit, then replays
 * our stored response. If we roll back, the key is released.
 *
 * 4xx AppErrors are stored and replayed too (a declined transfer stays
 * declined). Only valid for pure DB work - no external calls inside `work`.
 */
export async function runIdempotent(
  tx: Tx,
  request: IdempotencyRequest,
  work: () => Promise<HttpResult>,
): Promise<IdempotentResult> {
  const requestHash = sha256Hex(canonicalJson(request.payload));

  let claimed: boolean;
  try {
    const { rowCount } = await tx.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (scope, key) DO NOTHING`,
      [request.scope, request.key, requestHash],
    );
    claimed = rowCount === 1;
  } catch (err) {
    if (isPgError(err, PG.LOCK_NOT_AVAILABLE)) {
      throw new AppError(
        409,
        'REQUEST_IN_PROGRESS',
        'A request with this Idempotency-Key is still running; retry shortly',
      );
    }
    throw err;
  }

  if (!claimed) {
    return replay(tx, request, requestHash);
  }

  await tx.query('SAVEPOINT idempotent_work');
  let result: HttpResult;
  try {
    result = await work();
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    await tx.query('ROLLBACK TO SAVEPOINT idempotent_work');
    result = { status: err.status, body: err.toBody() };
  }

  // round-trip through JSON so the first response matches replays from jsonb exactly
  const body: unknown = JSON.parse(JSON.stringify(result.body));
  await tx.query(
    `UPDATE idempotency_keys
        SET response_status = $3, response_body = $4, completed_at = now()
      WHERE scope = $1 AND key = $2`,
    [request.scope, request.key, result.status, JSON.stringify(body)],
  );

  return { status: result.status, body, replayed: false };
}

async function replay(
  tx: Tx,
  request: IdempotencyRequest,
  requestHash: string,
): Promise<IdempotentResult> {
  const { rows } = await tx.query<{
    request_hash: string;
    response_status: number | null;
    response_body: unknown;
  }>(
    `SELECT request_hash, response_status, response_body
       FROM idempotency_keys WHERE scope = $1 AND key = $2`,
    [request.scope, request.key],
  );
  const stored = rows[0];

  if (!stored || stored.response_status === null) {
    // shouldn't happen (claim and response commit together), but never run work twice
    throw new AppError(
      409,
      'REQUEST_IN_PROGRESS',
      'A request with this Idempotency-Key is still running; retry shortly',
    );
  }

  if (stored.request_hash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request body',
    );
  }

  return { status: stored.response_status, body: stored.response_body, replayed: true };
}
