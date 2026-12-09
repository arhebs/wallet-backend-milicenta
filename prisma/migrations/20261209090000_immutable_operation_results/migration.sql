-- Phase 4: immutable replay results, and a ledger row that cannot disappear.
--
-- TWO CHANGES, BOTH ABOUT WHAT A COMMITTED OPERATION MEANS
--
-- 1. `wallet_operations.currency`
--
--    The replay path used to derive a result's currency by joining the CURRENT
--    account rows: COALESCE(a_to.currency, a_from.currency). That is correct
--    only while account currency never changes. The guarantee the API documents
--    is stronger than that: an idempotent replay returns the ORIGINAL operation,
--    and the original operation had a currency at the moment it happened.
--
--    So the currency is now captured from the locked account rows and stored on
--    the operation row, in the same transaction that inserts the ledger row.
--    Replay reads it from here.
--
--    The column is NULLABLE on purpose. Rows written before this migration have
--    no recorded currency and there is no correct value to invent for them; the
--    read path falls back to the account join for exactly those rows, which is
--    the old behaviour and is correct for them under the current API. The
--    application never writes NULL.
--
-- 2. Foreign key: ON DELETE SET NULL -> ON DELETE RESTRICT
--
--    With SET NULL, deleting a referenced ledger row silently converted a
--    successful idempotency record into an incomplete one, so a subsequent
--    replay of that key would report "being processed" forever. Financial
--    ledger rows should not be deletable out from under an operation that
--    refers to them. RESTRICT refuses the delete instead.

-- ---------------------------------------------------------------------------
-- 1. The operation's own currency.
-- ---------------------------------------------------------------------------
ALTER TABLE "wallet_operations" ADD COLUMN "currency" CHAR(3);

-- ---------------------------------------------------------------------------
-- 2. Restrictive deletion.
-- ---------------------------------------------------------------------------
ALTER TABLE "wallet_operations"
  DROP CONSTRAINT "wallet_operations_transaction_id_fkey";

ALTER TABLE "wallet_operations"
  ADD CONSTRAINT "wallet_operations_transaction_id_fkey"
  FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- 3. Completion metadata is all-or-nothing.
--
--    A claim is inserted with a NULL transaction_id and completed in the same
--    transaction, so a CHECK can safely require that the two completion
--    columns agree: either both are unset (the row is being claimed right now)
--    or both are set (the operation succeeded). This is the database-level
--    version of "never commit a claim without its operation", and it makes a
--    half-completed row impossible even if some future writer forgets.
--
--    Existing rows: every committed row from the Phase 3 application has a
--    transaction_id and has its currency backfilled below, so nothing violates
--    it. A row with a transaction_id and no currency can only exist if it was
--    written by hand.
-- ---------------------------------------------------------------------------
UPDATE "wallet_operations" wo
   SET "currency" = COALESCE(a_to."currency", a_from."currency")
  FROM "transactions" t
  LEFT JOIN "accounts" a_to   ON a_to."id"   = t."account_to"
  LEFT JOIN "accounts" a_from ON a_from."id" = t."account_from"
 WHERE wo."transaction_id" = t."id"
   AND wo."currency" IS NULL;

ALTER TABLE "wallet_operations"
  ADD CONSTRAINT "wallet_operations_completion_complete"
  CHECK (
    ("transaction_id" IS NULL AND "currency" IS NULL)
    OR ("transaction_id" IS NOT NULL AND "currency" IS NOT NULL)
  );

-- ---------------------------------------------------------------------------
-- 4. An operation currency is an ISO-4217-shaped code, same rule as accounts.
-- ---------------------------------------------------------------------------
ALTER TABLE "wallet_operations"
  ADD CONSTRAINT "wallet_operations_currency_iso4217"
  CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$');
