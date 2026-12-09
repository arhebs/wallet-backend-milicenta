-- Phase 3, part 2: durable idempotency.
--
-- One row per accepted idempotency key. The row is inserted by the same
-- transaction that writes the ledger row, so:
--   * a committed row always points at a transaction that exists;
--   * a rolled-back attempt leaves no row, letting the key be reused;
--   * the PRIMARY KEY on `key` is what serialises concurrent claims across
--     replicas -- INSERT ... ON CONFLICT (key) DO NOTHING is decided by the
--     index, not by application memory.
--
-- `transaction_id` is nullable because the row is claimed before the ledger row
-- exists. The application completes it in the same transaction; a committed row
-- with a null transaction_id is not produced by this code, and a reader that
-- finds one must treat it as not-yet-successful rather than as a replay target.

CREATE TYPE "wallet_operation_type" AS ENUM ('DEPOSIT', 'WITHDRAW', 'TRANSFER');

CREATE TABLE "wallet_operations" (
    "key"            TEXT                 NOT NULL,
    "operation_type" "wallet_operation_type" NOT NULL,
    "fingerprint"    TEXT                 NOT NULL,
    "transaction_id" INTEGER,
    "created_at"     TIMESTAMPTZ(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_operations_pkey" PRIMARY KEY ("key")
);

-- One ledger row can be the result of at most one idempotent operation.
CREATE UNIQUE INDEX "wallet_operations_transaction_id_key"
    ON "wallet_operations"("transaction_id");

ALTER TABLE "wallet_operations"
    ADD CONSTRAINT "wallet_operations_transaction_id_fkey"
    FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
