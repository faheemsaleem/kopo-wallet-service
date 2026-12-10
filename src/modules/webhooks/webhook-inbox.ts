import type { Db, Tx } from '../../db/pool.js';

export type InboxStatus = 'received' | 'processed' | 'ignored' | 'failed';

export interface InboxEvent {
  id: string;
  providerEventId: string;
  type: string;
  payload: unknown;
  attempts: number;
}

/** Returns false when the provider redelivered an event we already have. */
export async function storeEvent(
  db: Db,
  event: { providerEventId: string; type: string; payload: unknown },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO webhook_events (provider_event_id, type, payload) VALUES ($1, $2, $3)
     ON CONFLICT (provider_event_id) DO NOTHING`,
    [event.providerEventId, event.type, JSON.stringify(event.payload)],
  );
  return rowCount === 1;
}

export async function listPendingIds(db: Db, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM webhook_events WHERE status = 'received' ORDER BY received_at, id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => r.id);
}

/**
 * Claims one event for processing. SKIP LOCKED lets several workers drain the
 * inbox in parallel without picking up the same event.
 */
export async function claimEvent(tx: Tx, id: string): Promise<InboxEvent | null> {
  const { rows } = await tx.query<{
    id: string;
    provider_event_id: string;
    type: string;
    payload: unknown;
    attempts: number;
  }>(
    `SELECT id, provider_event_id, type, payload, attempts
       FROM webhook_events
      WHERE id = $1 AND status = 'received'
      FOR UPDATE SKIP LOCKED`,
    [id],
  );
  const row = rows[0];
  return row
    ? {
        id: row.id,
        providerEventId: row.provider_event_id,
        type: row.type,
        payload: row.payload,
        attempts: row.attempts,
      }
    : null;
}

export async function completeEvent(
  tx: Tx,
  id: string,
  status: Exclude<InboxStatus, 'received'>,
  note: string | null,
): Promise<void> {
  await tx.query(
    `UPDATE webhook_events
        SET status = $2, last_error = $3, attempts = attempts + 1, processed_at = now()
      WHERE id = $1`,
    [id, status, note],
  );
}

/** Records a transient failure. After `maxAttempts` the event is parked as failed. */
export async function recordAttemptFailure(
  db: Db,
  id: string,
  error: string,
  maxAttempts: number,
): Promise<void> {
  await db.query(
    `UPDATE webhook_events
        SET attempts = attempts + 1,
            last_error = $2,
            status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
      WHERE id = $1 AND status = 'received'`,
    [id, error, maxAttempts],
  );
}
