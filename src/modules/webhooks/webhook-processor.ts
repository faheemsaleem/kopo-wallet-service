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

// Drains the webhook inbox. Kicked after each stored event, plus a poll to pick
// up anything left over after a crash or transient error.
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

  kick(): void {
    void this.drain().catch((err) => logger.error({ err }, 'webhook drain failed'));
  }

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
    // each event is tried at most once per pass so a bad one can't spin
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
