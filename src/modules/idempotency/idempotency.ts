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
  /** The validated request body; hashed to detect a key reused for a different request. */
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
 * Runs `work` at most once per (scope, key) and stores its response.
 *
 * The key is claimed with an INSERT inside the same DB transaction as the work
 * itself. That gives us three properties without any polling:
 *
 * - A concurrent request with the same key blocks on the unique index until
 *   the first transaction commits, then reads and replays the stored response.
 *   This is how "same key while the first call is still running" returns the
 *   first response.
 * - If the first request crashes or hits an unexpected error, its transaction
 *   rolls back and the key is released, so a retry can try again. A key is
 *   never stuck "in progress".
 * - The response is committed atomically with the money movement, so we can
 *   never have moved money without a stored response, or the other way round.
 *
 * Expected business failures (AppError 4xx, e.g. INSUFFICIENT_FUNDS) are
 * stored and replayed like successes: retrying a declined transfer gives the
 * same answer. Any partial writes from `work` are discarded via a savepoint.
 *
 * This only works because `work` is pure database work. An operation that
 * calls an external API would need a persisted "in progress" record instead.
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

  // Normalise through JSON so the first response and every replay are byte-identical
  // (e.g. Date objects become the same ISO strings that come back out of jsonb).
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
    // Can't happen while the claim and the response share a transaction, but
    // fail safe rather than run the work twice.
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
