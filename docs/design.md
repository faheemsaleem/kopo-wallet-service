# Design notes

## Layout

```
migrations/            plain SQL, applied in order by src/db/migrate.ts
src/
  app.ts               express app factory (used by server and tests)
  server.ts            process entry: migrate, listen, start webhook worker
  db/                  pool, withTransaction (sets lock_timeout), migrator
  http/                error handler, zod validation helper
  lib/                 errors, money helpers, canonical JSON, logger
  modules/
    ledger/            post() and getBalance(): the only code that writes money
    wallets/           wallet accounts, balance and statement endpoints
    idempotency/       runIdempotent(): claim key + run work + store response, one transaction
    transfers/         POST /transfers
    topups/            POST /topups, and apply-provider-event.ts (the top-up state machine)
    webhooks/          signature check, inbox, route, background processor
    reconciliation/    pure reconcile() + day loader
scripts/               reconcile CLI, webhook signing helper
test/                  integration tests against a real Postgres
```

Every module talks to the database through plain SQL in a repository file. The service functions
take a transaction (`Tx`), so callers decide the transaction boundary. That matters here: the
idempotency claim, the transfer and the stored response must commit together.

## Accounts and postings

| Event               | Debit                     | Credit                    | Funds policy    |
| ------------------- | ------------------------- | ------------------------- | --------------- |
| Transfer            | sender wallet             | receiver wallet           | `require-funds` |
| Top-up succeeded    | provider_settlement (CUR) | user wallet               | `unchecked`     |
| Refund applied      | user wallet               | provider_settlement (CUR) | `unchecked`     |

A balance is credits minus debits from the account holder's point of view. The settlement account
therefore sits negative, mirroring the money the provider holds for us.

## Why the transfer lock is correct

```
T1: BEGIN; INSERT idem(k1)                     T2: BEGIN; INSERT idem(k2)
T1: SELECT ... FROM accounts WHERE id=A FOR NO KEY UPDATE   -- gets lock
                                               T2: SELECT ... WHERE id=A FOR NO KEY UPDATE   -- waits
T1: SUM(A) = 100 >= 60 -> INSERT entry; COMMIT
                                               T2: lock granted; SUM(A) = 40 (new snapshot) < 60
                                               T2: INSERT idem response 422; COMMIT
```

READ COMMITTED takes a new snapshot per statement, so T2's `SUM` after acquiring the lock includes
T1's committed entry. Every code path that needs a funds check goes through `ledger.post()` with
`require-funds`, so there is no path that bypasses the lock. Refund debits deliberately skip the
check (see below). If one races a transfer, the outcome equals running them one after the other.

## Webhook state machine

Per top-up, under `SELECT ... FOR UPDATE` on the `topups` row:

| Current \ event | `charge.succeeded`                        | `charge.failed` | `charge.refunded`                              |
| --------------- | ----------------------------------------- | --------------- | ---------------------------------------------- |
| pending         | credit, -> succeeded, apply parked refunds | -> failed        | park refund (pending)                          |
| succeeded       | ignore (duplicate)                        | flag for review | record + apply (wallet may go negative)        |
| failed          | flag for review                           | ignore          | reject refund, flag for review                 |

If a refund was parked and the charge then fails, the parked refund is rejected: there is nothing to take back.

Refunds are deduplicated by the provider's `refundId`, independently of the event id. Refunds whose
running total would exceed the charge are rejected.

Event processing outcomes: `processed`, `ignored` (nothing to do), `failed` (contradicts our state;
a human must look). Thrown errors are treated as transient: the event stays `received`, `attempts`
goes up, and after 5 attempts it is parked as `failed`.

## Refund when the money is already spent

Options considered:

1. **Reject or cap the refund.** The ledger would then disagree with the provider, and we'd hide a
   real loss.
2. **Take what's available and write off the rest.** It keeps the wallet >= 0, but turns a
   recoverable debt into a loss immediately, and gives up the claim on the user.
3. **Post it in full and let the wallet go negative (chosen).** The books match reality, the debt
   is visible (`in_debt`), outgoing transfers are blocked by the ordinary funds check, and future
   top-ups repay it automatically. Ops can still write it off later with an explicit entry.

## Known limitations

- Balances are computed by summing all of an account's entries (indexed, but O(history)).
- The in-process worker is fine for one instance. Multiple instances are safe (`SKIP LOCKED`) but
  each one polls.
- Idempotency keys never expire.
- Reconciliation days are UTC.
