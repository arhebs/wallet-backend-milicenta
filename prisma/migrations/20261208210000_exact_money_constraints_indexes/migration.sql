-- Phase 2: exact monetary representation, sequence repair, ledger constraints,
-- and the indexes the read path actually needs.
--
-- The two earlier migrations are immutable and are NOT touched by this file:
--   20261201132416_init  creates the schema
--   20261201132417_data  seeds 10 users / 19 accounts / 70 transactions
--
-- Order matters. The pre-flight checks run BEFORE the column is altered, so a
-- database that cannot be converted safely aborts here with a message naming
-- the problem, rather than silently rounding or truncating money.

-- ---------------------------------------------------------------------------
-- 0. Pre-flight: refuse to convert if the data cannot be converted exactly.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  bad_count integer;
  detail    text;
BEGIN
  SELECT count(*) INTO bad_count FROM "transactions" WHERE "amount" = 'NaN'::float8;
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'refusing to convert: % transaction(s) have amount = NaN', bad_count;
  END IF;

  SELECT count(*) INTO bad_count FROM "transactions"
   WHERE "amount" IN ('Infinity'::float8, '-Infinity'::float8);
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'refusing to convert: % transaction(s) have an infinite amount', bad_count;
  END IF;

  SELECT count(*) INTO bad_count FROM "transactions" WHERE "amount" <= 0;
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'refusing to convert: % transaction(s) have a non-positive amount', bad_count;
  END IF;

  -- NUMERIC(18,2) holds at most 16 integer digits.
  SELECT count(*) INTO bad_count FROM "transactions" WHERE "amount" >= 1e16;
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'refusing to convert: % transaction(s) exceed NUMERIC(18,2) range', bad_count;
  END IF;

  -- Anything with more than two decimal places would be silently rounded by the
  -- cast. Refuse instead, and say which rows are involved.
  SELECT count(*), string_agg(id::text, ',' ORDER BY id) INTO bad_count, detail
    FROM "transactions" WHERE "amount" <> round("amount"::numeric, 2);
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'refusing to convert: % transaction(s) have more than 2 decimal places: ids %',
      bad_count, detail;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Exact money: DOUBLE PRECISION -> NUMERIC(18,2)
--
-- The USING clause casts through text so the decimal value that was written is
-- the decimal value that is stored: (2500.10::float8)::text is '2500.1', and
-- '2500.1'::numeric(18,2) is 2500.10 exactly. Going float8 -> numeric directly
-- would carry the binary approximation into the decimal type.
-- ---------------------------------------------------------------------------
ALTER TABLE "transactions"
  ALTER COLUMN "amount" TYPE NUMERIC(18, 2) USING (round("amount"::numeric, 2));

-- ---------------------------------------------------------------------------
-- 2. Repair the seeded primary-key sequences.
--
-- The data migration inserted explicit ids without advancing the SERIAL
-- sequences, so the first insert without an explicit id collided. setval with a
-- GREATEST comparison never moves a sequence backwards, which matters if this
-- runs against a database where the sequence is already ahead of the data.
-- `is_called = false` when the table is empty, so the next value is 1.
-- ---------------------------------------------------------------------------
SELECT setval('users_id_seq',
              GREATEST((SELECT COALESCE(max(id), 0) FROM "users"),
                       (SELECT last_value FROM users_id_seq)),
              (SELECT COALESCE(max(id), 0) > 0 FROM "users"));

SELECT setval('accounts_id_seq',
              GREATEST((SELECT COALESCE(max(id), 0) FROM "accounts"),
                       (SELECT last_value FROM accounts_id_seq)),
              (SELECT COALESCE(max(id), 0) > 0 FROM "accounts"));

SELECT setval('transactions_id_seq',
              GREATEST((SELECT COALESCE(max(id), 0) FROM "transactions"),
                       (SELECT last_value FROM transactions_id_seq)),
              (SELECT COALESCE(max(id), 0) > 0 FROM "transactions"));

-- ---------------------------------------------------------------------------
-- 3. Ledger constraints.
--
-- These are all single-row or same-row checks. Cross-table rules (such as a
-- non-negative balance) are deliberately NOT enforced here: derived balances
-- can legitimately be negative for external counterparties in the seeded data,
-- and a CHECK constraint cannot express "sum over other rows" anyway.
-- ---------------------------------------------------------------------------

-- Money moves in positive amounts; direction is carried by the two account
-- columns, not by the sign.
ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_amount_positive" CHECK ("amount" > 0);

-- A row must move money between accounts, or from/to the outside world.
ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_has_endpoint"
  CHECK ("account_from" IS NOT NULL OR "account_to" IS NOT NULL);

-- Sending to yourself is not a movement.
ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_endpoints_differ"
  CHECK ("account_from" IS NULL OR "account_to" IS NULL OR "account_from" <> "account_to");

-- Currency is an ISO-4217-shaped code.
ALTER TABLE "accounts"
  ADD CONSTRAINT "accounts_currency_iso4217" CHECK ("currency" ~ '^[A-Z]{3}$');

-- User names are unique and case-sensitive. PostgreSQL's default text
-- collation is case-sensitive, so the seed's "Alice" and "alice" coexist; a
-- citext/CITEXT column or a lower() index would have rejected the seed.
CREATE UNIQUE INDEX "users_name_key" ON "users" ("name");

-- ---------------------------------------------------------------------------
-- 4. Indexes for the read path.
--
-- The dominant reads are:
--   users by exact name
--   accounts of one user, in id order
--   one account's history, ordered by (created_at, id), from each side
--   whether a HELD row has a COMPLETED/FAILED child
--   completed rows in a time window, for monthly statistics
-- ---------------------------------------------------------------------------
CREATE INDEX "accounts_user_id_id_idx" ON "accounts" ("user_id", "id");

CREATE INDEX "transactions_account_from_created_at_id_idx"
  ON "transactions" ("account_from", "created_at", "id");

CREATE INDEX "transactions_account_to_created_at_id_idx"
  ON "transactions" ("account_to", "created_at", "id");

CREATE INDEX "transactions_parent_id_status_idx"
  ON "transactions" ("parent_id", "status");

CREATE INDEX "transactions_status_created_at_idx"
  ON "transactions" ("status", "created_at");
