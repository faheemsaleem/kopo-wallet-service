# Wallet service

Wallets, double-entry ledger, idempotent transfers, provider top-ups via webhooks and a daily
reconciliation script. Node + TypeScript, Express 5, Postgres 16.

Longer notes on locking, webhook ordering and the refund decision: [docs/design.md](docs/design.md)

## Running

Node 22+ and Postgres.

```bash
npm install

# with docker (creates `wallet` and `wallet_test`)
docker compose up -d
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/wallet
export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/wallet_test

# or local postgres - defaults are postgres://localhost:5432/wallet(_test)
createdb wallet && createdb wallet_test

npm test
npm run dev                # :3000, runs migrations on start. See .env.example
npm run reconcile -- fixtures/provider-report-2026-12-09.json
```

To fake a provider webhook locally:

```bash
BODY='{"id":"evt_1","type":"charge.succeeded","createdAt":"2026-12-09T10:00:00Z","data":{"reference":"<providerReference>","amountMinor":500000,"currency":"NGN"}}'
curl -XPOST localhost:3000/webhooks/provider -H 'content-type: application/json' \
  -H "X-Provider-Signature: $(npm run --silent sign-webhook -- "$BODY")" -d "$BODY"
```

## Endpoints

- `POST /wallets` `{ userId, currency }`
- `GET /wallets/:userId` - balance and status (`active` / `in_debt`)
- `GET /wallets/:userId/statement`
- `POST /transfers` `{ fromUserId, toUserId, amountMinor, currency }`, needs `Idempotency-Key`
- `POST /topups` `{ userId, amountMinor, currency }`, needs `Idempotency-Key`
- `GET /topups/:id`
- `POST /webhooks/provider` - `X-Provider-Signature: hex(hmac_sha256(secret, rawBody))`

Errors are `{ error: { code, message } }`. Codes: `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_MISSING` (400),
`INVALID_SIGNATURE` (401), `WALLET_NOT_FOUND` (404), `IDEMPOTENCY_KEY_REUSED`,
`REQUEST_IN_PROGRESS` (409), `INSUFFICIENT_FUNDS`, `CURRENCY_MISMATCH`, `SAME_WALLET` (422),
`TRY_AGAIN` (503, lock contention, safe to retry).

## Design decisions

**Ledger** - every movement is one entry that debits one account and credits another, so it always
balances. Wallets are accounts; money held by the provider sits in a `provider_settlement` account
per currency. There is no balance column, balance = credits - debits. Postgres enforces the rules
that matter: amount > 0, debit != credit, FKs on `(account_id, currency)` so an entry can't mix
currencies, and a trigger that blocks UPDATE/DELETE on entries. Amounts are `bigint` minor units.

**Overdraw** - a transfer locks the sender's account row (`FOR NO KEY UPDATE`) before reading the
balance. Two transfers from the same wallet queue on that lock, and the second one's SUM sees the
first one's entry. Only the sender is locked, so opposite transfers can't deadlock. I started with
`FOR UPDATE` and the A->B / B->A test deadlocked - the FK check on insert takes `KEY SHARE` on the
receiver, which conflicts with `FOR UPDATE` but not with `NO KEY UPDATE`.

**Idempotency** - the key is inserted in the same transaction as the transfer and the response is
saved in that transaction too. A second request with the same key blocks on the unique index until
the first commits, then gets the stored response. If the first one crashes, the rollback frees the
key. Declines (422) are stored as well, so a retried declined transfer stays declined.

**Webhooks** - check HMAC on the raw body, insert into `webhook_events` (unique on event id, so
duplicates are dropped), return 200. A worker processes the inbox with the top-up row locked. A
refund for a pending top-up is parked and applied when `charge.succeeded` arrives. The credit
can only happen once: inbox dedup, the pending->succeeded check under lock, and a unique
`(kind, reference)` on ledger transactions. If the success amount doesn't match the top-up, it
isn't credited and the event is marked for review.

**Refund after the money is spent** - the refund is posted in full and the wallet goes negative.
The provider already took the money back, so capping or rejecting it would just make our books
wrong and hide the loss. A negative wallet shows as `in_debt`, can't send transfers (normal funds
check), and the next top-up pays the debt first. Transfers themselves can never go negative.

**Reconciliation** - compares succeeded top-ups whose provider `paid_at` falls in the UTC day
against the report, matched on our reference. Lists missing on our side, missing on theirs, amount
mismatches and duplicate references. Exits 1 if anything is off so it can be run from cron.

## For production

- Balance snapshots per account so a balance read doesn't sum the full history; partition entries.
- Timestamped webhook signatures against replay, secret rotation, and verify the charge with the
  provider API before crediting.
- Run the worker separately (or SQS + Lambda) with backoff, alerting and a dead-letter view in the
  console.
- Top-up creation would call the provider, so it needs an in-progress record / outbox instead of
  the single-transaction idempotency used for transfers.
- Debt handling: a receivables account, notifications, risk review on repeat clawbacks.
- Auth, per-user limits, idempotency keys scoped per client and expired after ~24h.
- Reconcile in WAT rather than UTC, reconcile refunds too, store results for the console.
- On DynamoDB the same guarantees would come from `TransactWriteItems` with a conditional balance
  projection and a conditional put on the idempotency item.
