-- Accounts are the nodes of the ledger. A user's wallet is an account of kind
-- 'user_wallet'; money that sits with the payment provider is tracked in a
-- 'provider_settlement' account per currency.
CREATE TABLE accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('user_wallet', 'provider_settlement')),
  user_id     text,
  currency    char(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'user_wallet') = (user_id IS NOT NULL)),
  -- Target for the composite FKs below, so an entry can never move money
  -- between accounts of different currencies.
  UNIQUE (id, currency)
);

CREATE UNIQUE INDEX accounts_one_wallet_per_user ON accounts (user_id) WHERE kind = 'user_wallet';
CREATE UNIQUE INDEX accounts_one_settlement_per_currency ON accounts (currency) WHERE kind = 'provider_settlement';

INSERT INTO accounts (kind, currency) VALUES ('provider_settlement', 'NGN'), ('provider_settlement', 'USD');

-- One business event (a transfer, a top-up credit, a refund). The unique
-- (kind, reference) pair is the last line of defence against double posting.
CREATE TABLE ledger_transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('transfer', 'topup', 'refund')),
  reference   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, reference)
);

-- Each entry debits one account and credits another for the same amount, so
-- the ledger balances by construction.
CREATE TABLE ledger_entries (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id     uuid NOT NULL REFERENCES ledger_transactions (id),
  debit_account_id   uuid NOT NULL,
  credit_account_id  uuid NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (debit_account_id <> credit_account_id),
  FOREIGN KEY (debit_account_id, currency) REFERENCES accounts (id, currency),
  FOREIGN KEY (credit_account_id, currency) REFERENCES accounts (id, currency)
);

CREATE INDEX ledger_entries_debit_idx ON ledger_entries (debit_account_id);
CREATE INDEX ledger_entries_credit_idx ON ledger_entries (credit_account_id);

-- The ledger is append-only. Corrections are new entries, never edits.
CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();

-- Balance from the account holder's point of view: credits minus debits.
-- Summed over every account this is always zero.
CREATE VIEW account_balances AS
SELECT a.id AS account_id,
       a.currency,
       COALESCE(c.total, 0) - COALESCE(d.total, 0) AS balance_minor
FROM accounts a
LEFT JOIN (SELECT credit_account_id, SUM(amount_minor) AS total FROM ledger_entries GROUP BY 1) c
  ON c.credit_account_id = a.id
LEFT JOIN (SELECT debit_account_id, SUM(amount_minor) AS total FROM ledger_entries GROUP BY 1) d
  ON d.debit_account_id = a.id;

CREATE TABLE idempotency_keys (
  scope            text NOT NULL,
  key              text NOT NULL,
  request_hash     text NOT NULL,
  response_status  integer,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  PRIMARY KEY (scope, key)
);

CREATE TABLE topups (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_reference  text NOT NULL UNIQUE,
  account_id          uuid NOT NULL,
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  currency            char(3) NOT NULL,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  -- Taken from the provider's event, so a day's reconciliation uses the
  -- provider's clock rather than the time our webhook happened to arrive.
  paid_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency)
);

CREATE INDEX topups_paid_at_idx ON topups (paid_at) WHERE status = 'succeeded';

-- A refund can be reported before the charge it belongs to. It is stored as
-- 'pending' and applied once the top-up has succeeded.
CREATE TABLE topup_refunds (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topup_id            uuid NOT NULL REFERENCES topups (id),
  provider_refund_id  text NOT NULL UNIQUE,
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'rejected')),
  ledger_transaction_id uuid REFERENCES ledger_transactions (id),
  reject_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  applied_at          timestamptz
);

CREATE INDEX topup_refunds_topup_idx ON topup_refunds (topup_id);

-- Inbox for provider webhooks. Events are stored and acknowledged right away,
-- then processed by a worker. The unique event id makes redelivery a no-op.
CREATE TABLE webhook_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_event_id  text NOT NULL UNIQUE,
  type               text NOT NULL,
  payload            jsonb NOT NULL,
  status             text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  attempts           integer NOT NULL DEFAULT 0,
  last_error         text,
  received_at        timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz
);

CREATE INDEX webhook_events_pending_idx ON webhook_events (received_at) WHERE status = 'received';
