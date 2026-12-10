import type { Db } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { logger } from '../../lib/logger.js';
import { applyProviderEvent, type EventOutcome } from '../topups/apply-provider-event.js';
import { providerEventSchema } from './provider-events.js';
import {
  claimEvent,
  completeEvent,
  listPendingIds,
  recordAttemptFailure,
} from './webhook-inbox.js';

const BATCH_SIZE = 100;
const MAX_ATTEMPTS = 5;

/**
 * Works through the webhook inbox. The HTTP handler only stores events, so the
 * provider gets its 200 straight away; this does the real work afterwards.
 *
 * It is nudged right after an event is stored and also polls on an interval,
 * which picks up anything left behind by a crash or a transient failure.
 */
export class WebhookProcessor {
  private draining: Promise<number> | null = null;
  private rerun = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly db: Db) {}

  start(intervalMs: number): void {
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref();
    this.kick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.draining;
  }

  /** Fire-and-forget: drain soon, coalescing bursts into one run. */
  kick(): void {
    void this.drain().catch((err) => logger.error({ err }, 'webhook drain failed'));
  }

  /** Processes everything currently in the inbox. Resolves with the number of events handled. */
  drain(): Promise<number> {
    if (this.draining) {
      this.rerun = true;
      return this.draining;
    }

    this.draining = (async () => {
      let total = 0;
      try {
        do {
          this.rerun = false;
          total += await this.drainOnce();
        } while (this.rerun);
      } finally {
        this.draining = null;
      }
      return total;
    })();

    return this.draining;
  }

  private async drainOnce(): Promise<number> {
    let handled = 0;
    // Each pass tries every pending event at most once, so one poison event
    // can't spin; it gets retried on the next poll.
    for (;;) {
      const ids = await listPendingIds(this.db, BATCH_SIZE);
      let progressed = 0;
      for (const id of ids) {
        if (await this.processOne(id)) progressed++;
      }
      handled += progressed;
      if (ids.length < BATCH_SIZE || progressed === 0) return handled;
    }
  }

  private async processOne(id: string): Promise<boolean> {
    try {
      return await withTransaction(this.db, async (tx) => {
        const event = await claimEvent(tx, id);
        if (!event) return false; // another worker has it, or it's done

        const parsed = providerEventSchema.safeParse(event.payload);
        const outcome: EventOutcome = parsed.success
          ? await applyProviderEvent(tx, parsed.data)
          : { status: 'ignored', reason: `unsupported or malformed ${event.type} event` };

        const note = outcome.status === 'processed' ? null : outcome.reason;
        await completeEvent(tx, event.id, outcome.status, note);

        if (outcome.status === 'failed') {
          logger.warn(
            { eventId: event.providerEventId, reason: note },
            'webhook needs manual review',
          );
        }
        return true;
      });
    } catch (err) {
      logger.error({ err, id }, 'webhook processing error; will retry');
      await recordAttemptFailure(this.db, id, String(err), MAX_ATTEMPTS);
      return false;
    }
  }
}
