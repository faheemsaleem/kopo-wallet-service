import type { Tx } from '../../db/pool.js';
import { getSettlementAccountId, post } from '../ledger/ledger.js';
import type { ProviderEvent } from '../webhooks/provider-events.js';
import {
  insertRefund,
  listRefunds,
  lockTopupByReference,
  markFailed,
  markRefundApplied,
  markRefundRejected,
  markSucceeded,
  type Topup,
} from './topups.repository.js';

export type EventOutcome =
  | { status: 'processed' }
  | { status: 'ignored'; reason: string } // duplicate, unknown reference, etc.
  | { status: 'failed'; reason: string }; // contradicts our state, needs a human

const processed: EventOutcome = { status: 'processed' };
const ignored = (reason: string): EventOutcome => ({ status: 'ignored', reason });
const failed = (reason: string): EventOutcome => ({ status: 'failed', reason });

// Top-up row is locked for the whole transaction, so events for one payment are
// applied one at a time regardless of arrival order. State table in docs/design.md.
export async function applyProviderEvent(tx: Tx, event: ProviderEvent): Promise<EventOutcome> {
  const topup = await lockTopupByReference(tx, event.data.reference);
  if (!topup) return ignored(`no top-up with reference ${event.data.reference}`);

  switch (event.type) {
    case 'charge.succeeded':
      return onSucceeded(tx, topup, event);
    case 'charge.failed':
      return onFailed(tx, topup);
    case 'charge.refunded':
      return onRefunded(tx, topup, event);
  }
}

async function onSucceeded(
  tx: Tx,
  topup: Topup,
  event: Extract<ProviderEvent, { type: 'charge.succeeded' }>,
): Promise<EventOutcome> {
  if (topup.status === 'succeeded') return ignored('top-up already succeeded');
  if (topup.status === 'failed') return failed('charge.succeeded received for a failed top-up');

  if (event.data.currency !== topup.currency || event.data.amountMinor !== topup.amountMinor) {
    // don't credit an amount we didn't ask for; leave it pending for ops
    return failed(
      `provider charged ${event.data.amountMinor} ${event.data.currency}, ` +
        `expected ${topup.amountMinor} ${topup.currency}`,
    );
  }

  await markSucceeded(tx, topup.id, new Date(event.createdAt));
  await post(
    tx,
    {
      kind: 'topup',
      reference: topup.id,
      debitAccountId: await getSettlementAccountId(tx, topup.currency),
      creditAccountId: topup.accountId,
      amountMinor: topup.amountMinor,
      currency: topup.currency,
    },
    'unchecked',
  );

  // apply any refunds that arrived before this event
  await applyPendingRefunds(tx, { ...topup, status: 'succeeded' });
  return processed;
}

async function onFailed(tx: Tx, topup: Topup): Promise<EventOutcome> {
  if (topup.status === 'failed') return ignored('top-up already failed');
  if (topup.status === 'succeeded') return failed('charge.failed received for a succeeded top-up');

  await markFailed(tx, topup.id);

  // early refunds for a charge that never went through: nothing to take back
  for (const refund of await listRefunds(tx, topup.id)) {
    if (refund.status === 'pending') await markRefundRejected(tx, refund.id, 'top-up failed');
  }
  return processed;
}

async function onRefunded(
  tx: Tx,
  topup: Topup,
  event: Extract<ProviderEvent, { type: 'charge.refunded' }>,
): Promise<EventOutcome> {
  if (event.data.currency !== topup.currency) {
    return failed(`refund currency ${event.data.currency} does not match top-up ${topup.currency}`);
  }

  const refund = await insertRefund(tx, {
    topupId: topup.id,
    providerRefundId: event.data.refundId,
    amountMinor: event.data.amountMinor,
  });
  if (!refund) return ignored(`refund ${event.data.refundId} already recorded`);

  switch (topup.status) {
    case 'pending':
      // refund arrived before the success event - onSucceeded applies it later
      return processed;
    case 'failed':
      await markRefundRejected(tx, refund.id, 'top-up failed');
      return failed('charge.refunded received for a failed top-up');
    case 'succeeded':
      await applyPendingRefunds(tx, topup);
      return processed;
  }
}

// Debits the wallet even if the money was already spent - the provider has
// taken it back, so the ledger has to show it. Negative balance = debt, which
// blocks transfers until a top-up covers it.
async function applyPendingRefunds(tx: Tx, topup: Topup): Promise<void> {
  const refunds = await listRefunds(tx, topup.id);
  let refunded = refunds
    .filter((r) => r.status === 'applied')
    .reduce((sum, r) => sum + r.amountMinor, 0);

  for (const refund of refunds.filter((r) => r.status === 'pending')) {
    if (refunded + refund.amountMinor > topup.amountMinor) {
      await markRefundRejected(tx, refund.id, 'refunds would exceed the original charge');
      continue;
    }

    const posted = await post(
      tx,
      {
        kind: 'refund',
        reference: refund.id,
        debitAccountId: topup.accountId,
        creditAccountId: await getSettlementAccountId(tx, topup.currency),
        amountMinor: refund.amountMinor,
        currency: topup.currency,
      },
      'unchecked',
    );
    await markRefundApplied(tx, refund.id, posted.id);
    refunded += refund.amountMinor;
  }
}
