import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { OperationType } from './domain/operation.js';

/**
 * The write path's database access.
 *
 * TWO INVARIANTS LIVE HERE
 *
 *   1. The idempotency claim is decided by a unique index, not by a read
 *      followed by a write. `INSERT … ON CONFLICT (key) DO NOTHING RETURNING
 *      key` either returns a row (this transaction owns the key) or returns
 *      nothing (somebody else already committed it). Two replicas racing on the
 *      same key cannot both win, because PostgreSQL serialises the insert on
 *      the primary key.
 *
 *   2. Account rows are locked in ASCENDING ID ORDER, one statement, before any
 *      balance is read. Two opposing transfers therefore ask for the same two
 *      locks in the same order, so neither can hold one and wait for the other.
 *      Locking source-then-destination would deadlock on exactly that case.
 *
 * Nothing here reads a balance for its own sake: `getAccountTotals` from the
 * read repository is called by the service, inside the same transaction, as a
 * separate statement after the locks are held.
 */

export interface LockedAccount {
  id: number;
  currency: string;
}

export interface ExistingClaim {
  key: string;
  operationType: OperationType;
  fingerprint: string;
  transactionId: number | null;
}

export interface LedgerRow {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: string;
  status: 'HELD' | 'COMPLETED' | 'FAILED';
  createdAt: Date;
  currency: string;
}

@Injectable()
export class WalletOperationRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Claim the key for this transaction.
   *
   * Returns true when this transaction created the row. Returns false when a
   * committed row already exists — including when the competing transaction
   * committed while this INSERT waited on the index.
   *
   * If the competing transaction ROLLS BACK, PostgreSQL lets this INSERT
   * proceed and it returns a row: a failed attempt does not burn the key.
   */
  async claim(
    key: string,
    operationType: OperationType,
    fingerprint: string,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ key: string }[]>`
      INSERT INTO "wallet_operations" ("key", "operation_type", "fingerprint")
      VALUES (${key}, ${operationType}::"wallet_operation_type", ${fingerprint})
      ON CONFLICT ("key") DO NOTHING
      RETURNING "key"
    `;
    return rows.length === 1;
  }

  /**
   * Read the committed claim after a losing INSERT.
   *
   * This MUST be a separate statement. Under READ COMMITTED each statement
   * takes a new snapshot, so by the time this runs the winning transaction has
   * committed and its row — and its ledger row — are visible.
   */
  async findClaim(
    key: string,
    tx: Prisma.TransactionClient,
  ): Promise<ExistingClaim | null> {
    const rows = await tx.$queryRaw<
      {
        key: string;
        operationType: OperationType;
        fingerprint: string;
        transactionId: number | null;
      }[]
    >`
      SELECT "key",
             "operation_type"::text AS "operationType",
             "fingerprint",
             "transaction_id"       AS "transactionId"
      FROM "wallet_operations"
      WHERE "key" = ${key}
    `;
    return rows[0] ?? null;
  }

  /**
   * Lock every affected account, in ascending id order, in ONE statement.
   *
   * `ORDER BY id` is what makes the lock order deterministic: PostgreSQL's
   * LockRows node sits above the sort, so rows are locked in the order the
   * result is produced. Every writer uses this same call, so a transfer A→B and
   * a transfer B→A both lock min(A,B) first.
   */
  async lockAccounts(
    accountIds: number[],
    tx: Prisma.TransactionClient,
  ): Promise<LockedAccount[]> {
    const sorted = [...accountIds].sort((a, b) => a - b);
    return tx.$queryRaw<LockedAccount[]>`
      SELECT "id", "currency"::text AS "currency"
      FROM "accounts"
      WHERE "id" = ANY(${sorted}::int[])
      ORDER BY "id" ASC
      FOR UPDATE
    `;
  }

  /**
   * Append one COMPLETED ledger row.
   *
   * The amount is passed as a decimal STRING and cast by PostgreSQL, so no
   * JavaScript number is ever involved. `created_at` is omitted: the column's
   * DEFAULT now() is the server clock.
   */
  async insertLedgerRow(
    accountFromId: number | null,
    accountToId: number | null,
    amount: Prisma.Decimal,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: number; createdAt: Date }> {
    const rows = await tx.$queryRaw<{ id: number; createdAt: Date }[]>`
      INSERT INTO "transactions" ("account_from", "account_to", "amount", "status", "parent_id")
      VALUES (${accountFromId}, ${accountToId}, ${amount.toFixed(2)}::numeric, 'COMPLETED'::"transaction_status", NULL)
      RETURNING "id", "created_at" AS "createdAt"
    `;
    const row = rows[0];
    if (!row) {
      throw new Error('ledger insert returned no row');
    }
    return row;
  }

  /**
   * Attach the ledger row and the operation's own currency to the claim.
   *
   * Same transaction as the ledger insert, so a committed claim is always
   * complete. The currency is captured HERE, from the locked account rows the
   * mutation already validated, rather than being re-derived from the account
   * table on every replay: account metadata is mutable in principle, and a
   * replay must return the operation that actually happened.
   */
  async completeClaim(
    key: string,
    transactionId: number,
    currency: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE "wallet_operations"
      SET "transaction_id" = ${transactionId},
          "currency" = ${currency}::char(3)
      WHERE "key" = ${key}
    `;
  }

  /**
   * Read a ledger row and the currency recorded for it.
   *
   * The currency comes from `wallet_operations.currency` when the row was
   * produced by an idempotent operation, and only falls back to the account
   * join for historical rows written before that column existed. That makes a
   * replay's result independent of any later change to account metadata: the
   * answer describes the operation, not today's account.
   */
  async findLedgerRow(
    transactionId: number,
    tx: Prisma.TransactionClient,
  ): Promise<LedgerRow | null> {
    const rows = await tx.$queryRaw<LedgerRow[]>`
      SELECT t."id",
             t."account_from" AS "accountFromId",
             t."account_to"   AS "accountToId",
             t."amount"::text AS "amount",
             t."status"::text AS "status",
             t."created_at"   AS "createdAt",
             COALESCE(
               wo."currency",
               a_to."currency",
               a_from."currency"
             )::text AS "currency"
      FROM "transactions" t
      LEFT JOIN "wallet_operations" wo ON wo."transaction_id" = t."id"
      LEFT JOIN "accounts" a_to   ON a_to."id"   = t."account_to"
      LEFT JOIN "accounts" a_from ON a_from."id" = t."account_from"
      WHERE t."id" = ${transactionId}
    `;
    return rows[0] ?? null;
  }
}
