# Wallet & payments service

A small wallet service: double-entry ledger, idempotent transfers, provider top-ups via webhooks,
and daily reconciliation. Node.js + TypeScript, Express 5, PostgreSQL 16.

More detail on the trickier parts (locking, webhook ordering, the refund policy) is in
[docs/design.md](docs/design.md).

## Running it

Needs Node 22+ and PostgreSQL 14+.

```bash
npm install

# Option A: Docker. Creates both the `wallet` and `wallet_test` databases.
docker compose up -d
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/wallet
export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/wallet_test

# Option B: a local Postgres
createdb wallet && createdb wallet_test     # defaults point at localhost:5432

npm test           # runs migrations on the test DB, then the suite
npm run dev        # migrates and starts on :3000 (copy .env.example to .env to configure)
```

Reconciliation:

```bash
npm run reconcile -- fixtures/provider-report-2026-12-09.json   # exit code 1 if anything is off
```

### Trying it by hand

```bash
curl -XPOST localhost:3000/wallets -H 'content-type: application/json' -d '{"userId":"ada","currency":"NGN"}'
curl -XPOST localhost:3000/topups -H 'content-type: application/json' -H 'Idempotency-Key: t-1' \
     -d '{"userId":"ada","amountMinor":500000,"currency":"NGN"}'
# -> note providerReference, then play the provider:
BODY='{"id":"evt_1","type":"charge.succeeded","createdAt":"2026-12-09T10:00:00Z","data":{"reference":"<providerReference>","amountMinor":500000,"currency":"NGN"}}'
curl -XPOST localhost:3000/webhooks/provider -H 'content-type: application/json' \
     -H "X-Provider-Signature: $(npm run --silent sign-webhook -- "$BODY")" -d "$BODY"
curl localhost:3000/wallets/ada
```

## API

| Method | Path                       | Notes                                                       |
| ------ | -------------------------- | ----------------------------------------------------------- |
| POST   | `/wallets`                 | `{ userId, currency }`. One wallet per user.                |
| GET    | `/wallets/:userId`         | Balance (derived from the ledger) and `active` / `in_debt`. |
| GET    | `/wallets/:userId/statement` | Latest ledger lines for the wallet.                      |
| POST   | `/transfers`               | `{ fromUserId, toUserId, amountMinor, currency }` + `Idempotency-Key` |
| POST   | `/topups`                  | `{ userId, amountMinor, currency }` + `Idempotency-Key`. Returns a pending top-up and its `providerReference`. |
| GET    | `/topups/:id`              | Status, refunded and pending-refund amounts.                |
| POST   | `/webhooks/provider`       | Signed with `X-Provider-Signature: hex(HMAC-SHA256(secret, rawBody))`. |

Errors always look like `{ "error": { "code", "message", "details"? } }`:

| Status | Code                                 | When                                                     |
| ------ | ------------------------------------ | -------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`                   | Bad body. Amounts must be positive integers in minor units. |
| 400    | `IDEMPOTENCY_KEY_MISSING`            | Missing header.                                          |
| 401    | `INVALID_SIGNATURE`                  | Webhook signature doesn't match.                         |
| 404    | `WALLET_NOT_FOUND`                   |                                                          |
| 409    | `IDEMPOTENCY_KEY_REUSED`             | Same key, different body.                                |
| 409    | `REQUEST_IN_PROGRESS`                | Same key, first call still holding its lock after 5s.    |
| 422    | `INSUFFICIENT_FUNDS`, `CURRENCY_MISMATCH`, `SAME_WALLET` | Business rule refused the transfer. |
| 503    | `TRY_AGAIN`                          | Lock contention; nothing was committed, safe to retry.   |

## Design decisions

**Ledger.** Every money movement is a `ledger_transactions` row with one `ledger_entries` row that
debits one account and credits another for the same amount, so the books balance by construction
(summed over all accounts, balances are always zero; there's a test for that). Wallets are accounts.
Money held at the provider has its own `provider_settlement` account per currency. There's no balance
column. A balance is `SUM(credits) - SUM(debits)`. The database enforces the important invariants
itself: `amount_minor > 0`, debit ≠ credit, composite FKs on `(account_id, currency)` so an entry
can't cross currencies, and a trigger that makes `ledger_entries` append-only. Amounts are `bigint`
minor units, and JS numbers are bounds-checked as safe integers on the way in and out.

**No overdraft under concurrency.** A debit that needs a funds check first takes
`SELECT … FOR NO KEY UPDATE` on the debited account row, then sums the balance, then inserts. Two
transfers from the same wallet are serialised on that row lock. Under READ COMMITTED the second
one's `SUM` runs after the first commits and sees its entry. Only the debited account is locked, so
there's one lock per transaction and no lock-ordering deadlocks. `NO KEY UPDATE` (not `FOR UPDATE`)
matters: the FK checks on the ledger insert take `KEY SHARE` on the credited account, and
`FOR UPDATE` would make A→B and B→A deadlock. The test suite caught exactly that.

**Idempotency.** The key is claimed with `INSERT … ON CONFLICT DO NOTHING` inside the same
transaction that moves the money, and the response is stored in that transaction too. A concurrent
retry blocks on the unique index until the first commits, then replays the stored response. No
polling, and no key stuck "in progress" after a crash, because a rollback releases it. The body
is hashed (canonical JSON) to detect reuse with a different body. Business declines (422s) are
stored and replayed as well: a retried declined transfer stays declined. A savepoint throws
away anything the work wrote before failing.

**Webhooks.** Verify the HMAC over the raw bytes (constant-time compare), insert into a
`webhook_events` inbox (unique on provider event id, so duplicates are dropped), return 200.
That's one HMAC and one INSERT before the response. A worker drains the inbox (`SKIP LOCKED`, so
several workers are safe) and applies each event inside a transaction holding the top-up's row lock.
Ordering is handled by state, not by arrival time. A refund for a still-pending top-up is stored as
a pending refund and applied once `charge.succeeded` lands. The credit happens exactly once,
enforced at three levels: inbox dedup, the `pending → succeeded` transition under lock, and
`UNIQUE (kind, reference)` on ledger transactions. A success event whose amount differs from the
top-up is not credited. It's parked for review instead.

**Refund after the money is spent.** The refund is always posted, and the wallet goes negative.
The provider has already pulled the money back, so refusing or capping the refund would only make
our ledger disagree with reality and hide a loss. A negative balance is a debt the user owes us:
`GET /wallets/:id` reports `in_debt`, the normal funds check blocks all outgoing transfers, and the
next top-up pays it off first, because the balance is just a sum. Transfers can never create a
negative balance; only this provider-driven path can. Refunds that would exceed the original
charge in total are rejected and flagged.

**Reconciliation.** A pure `reconcile(ours, report)` function plus a thin loader. "Our side" is
top-ups that succeeded with the provider's `paid_at` inside the UTC day. That's the provider's
timestamp from the event, not when our webhook arrived, so a late webhook doesn't move a payment
into the next day. It reports missing-in-ours, missing-at-provider, amount/currency mismatches, and
duplicate references in the provider file.

## What I'd change for production

- **Balance snapshots.** Summing the whole ledger on every debit is fine at this size, but it grows
  with history. Add a per-account `balance_snapshots` (balance up to entry id N) maintained by the
  same locked writer, and sum only newer entries. Partition `ledger_entries` by month.
- **Webhook hardening.** Use a timestamped signature (`t=…,v1=…`) with a tolerance window against
  replay, and rotate secrets with two active at once. Also re-fetch the transaction from the
  provider's API before crediting, as a second source of truth.
- **Worker** as its own process (or SQS + Lambda on AWS) with exponential backoff, a dead-letter
  view in the staff console, and alerts on `failed` events. Currently the API process runs it on a timer.
- **Top-up creation** would call the provider to initialise a checkout. That's an external call, so
  the transactional idempotency trick no longer fits. It needs a persisted `in_progress` record
  and an outbox.
- **Debt handling.** Make policy explicit: a separate receivables account, collections and
  notifications, and possibly freezing the account for risk review on repeated clawbacks.
- **Auth and limits.** Service-to-service auth, per-user velocity/KYC tier limits, and scoping
  idempotency keys per client. Expire idempotency rows after ~24h.
- **Reconciliation** over a configurable timezone (WAT for NGN), refund reports, results persisted
  and surfaced in the console instead of stdout.
- **Observability.** Request ids through logs, metrics on webhook lag, lock waits and
  reconciliation diffs.
- **DynamoDB.** On KOPO's stack, the same guarantees come from `TransactWriteItems` with a
  conditional balance projection and a conditional put on the idempotency item. The ledger items
  remain the source of truth, and the projection is checked against them.
