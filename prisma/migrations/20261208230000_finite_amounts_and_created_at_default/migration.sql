-- Phase 3, part 1: finite monetary values, and a database-owned timestamp.
--
-- WHY THE EXISTING CHECK IS NOT ENOUGH
--
-- `CHECK (amount > 0)` looks sufficient and is not, because PostgreSQL's NUMERIC
-- accepts three values that are not numbers: NaN, Infinity and -Infinity.
-- NaN compares GREATER THAN every ordinary numeric value, so `amount > 0` is
-- TRUE for NaN and the row is accepted. A balance built from such a row is NaN
-- for ever after, and NaN propagates through SUM, so one bad row poisons every
-- aggregate that touches the account.
--
-- The replacement keeps the positive rule and adds the three exclusions.
-- `amount <> 'NaN'::numeric` is the correct test even though `NaN = NaN` is
-- true for numeric: `<>` is its negation, so the predicate rejects exactly the
-- NaN rows.

ALTER TABLE "transactions" DROP CONSTRAINT "transactions_amount_positive";

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_amount_positive"
  CHECK (
    "amount" > 0
    AND "amount" <> 'NaN'::numeric
    AND "amount" <> 'Infinity'::numeric
    AND "amount" <> '-Infinity'::numeric
  );

-- The timestamp is the server's, not the caller's. Existing rows keep the value
-- they already have; only future inserts fall back to now().
ALTER TABLE "transactions"
  ALTER COLUMN "created_at" SET DEFAULT now();
