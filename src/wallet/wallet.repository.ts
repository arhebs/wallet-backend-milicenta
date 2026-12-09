import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PageRequest } from './domain/pagination.js';

/**
 * The financial read path.
 *
 * Every method accepts a `Prisma.TransactionClient` so the same predicates run
 * inside a caller's REPEATABLE READ read transaction or inside a locked
 * mutation transaction, and on the plain client. That is the whole reason the
 * client is a parameter rather than taken from `this`.
 *
 * Money never becomes a JavaScript number here: PostgreSQL sums NUMERIC and the
 * result is read as a decimal string and parsed with Prisma.Decimal.
 */

export interface AccountTotals {
  accountId: number;
  currency: string;
  balance: Prisma.Decimal;
  available: Prisma.Decimal;
}

export interface MonthlyStatRow {
  month: string;
  currency: string;
  income: Prisma.Decimal;
  expense: Prisma.Decimal;
  count: number;
}

export interface HistoryRow {
  id: number;
  accountId: number;
  /** Signed relative to `accountId`: positive incoming, negative outgoing. */
  amount: Prisma.Decimal;
  status: 'HELD' | 'COMPLETED' | 'FAILED';
  parentId: number | null;
  createdAt: Date;
}

/**
 * BALANCE
 *   sum(COMPLETED incoming) - sum(COMPLETED outgoing)
 *
 * AVAILABLE
 *   balance - sum(active outgoing HELD)
 *
 * A HELD row is "active" while no direct child of it has COMPLETED or FAILED.
 * That single predicate is the whole hold lifecycle: a capture, a partial
 * capture and a failed settlement all close the hold, and the settlement row
 * itself affects the balance separately according to its own status. It is
 * deliberately NOT recursive — a child of a child is not a settlement of the
 * original hold.
 *
 * The `o1`/`o2` join trick below keeps this to one round trip for any number of
 * accounts, so the query count does not grow with the number of accounts.
 */
const BALANCE_SQL = (accountIds: number[]) => Prisma.sql`
  WITH ids AS (SELECT unnest(${accountIds}::int[]) AS id),
  incoming AS (
    SELECT account_to AS id, SUM(amount) AS total
    FROM transactions
    WHERE status = 'COMPLETED' AND account_to = ANY(${accountIds}::int[])
    GROUP BY account_to
  ),
  outgoing AS (
    SELECT account_from AS id, SUM(amount) AS total
    FROM transactions
    WHERE status = 'COMPLETED' AND account_from = ANY(${accountIds}::int[])
    GROUP BY account_from
  ),
  held AS (
    SELECT h.account_from AS id, SUM(h.amount) AS held
    FROM transactions h
    WHERE h.status = 'HELD'
      AND h.account_from = ANY(${accountIds}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM transactions c
        WHERE c.parent_id = h.id AND c.status IN ('COMPLETED', 'FAILED')
      )
    GROUP BY h.account_from
  )
  SELECT i.id AS "accountId",
         a.currency::text AS "currency",
         (COALESCE(incoming.total, 0) - COALESCE(outgoing.total, 0))::text AS "balance",
         (COALESCE(incoming.total, 0) - COALESCE(outgoing.total, 0)
            - COALESCE(held.held, 0))::text AS "available"
  FROM ids i
  JOIN accounts a    ON a.id = i.id
  LEFT JOIN incoming ON incoming.id = i.id
  LEFT JOIN outgoing ON outgoing.id = i.id
  LEFT JOIN held     ON held.id     = i.id
  ORDER BY i.id
`;

/**
 * MONTHLY STATISTICS
 *
 * A completed transaction counts for a user when exactly one of its endpoints
 * belongs to that user: two owned endpoints is an internal transfer (it moves
 * money between the user's own accounts and is not external income or expense),
 * and zero owned endpoints is somebody else's business.
 *
 * `AT TIME ZONE 'UTC'` is what makes the month boundary UTC: `created_at` is
 * TIMESTAMPTZ, so this converts it to a UTC wall-clock timestamp before
 * truncating. Without it, the bucket would follow the server's timezone, and
 * transaction 10 (2026-01-31 23:59:59.999Z) would land in February on any host
 * east of UTC.
 *
 * Grouping is by (month, currency) and the two are never summed together:
 * USD 100 and EUR 100 are not 200 of anything.
 */
const MONTHLY_STATS_SQL = (userId: number) => Prisma.sql`
  WITH owned AS (
    SELECT id, currency FROM accounts WHERE user_id = ${userId}
  ),
  flows AS (
    SELECT t.id,
           to_char(date_trunc('month', t.created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
           COALESCE(o2.currency, o1.currency) AS currency,
           CASE WHEN o2.id IS NOT NULL THEN t.amount ELSE 0 END AS income,
           CASE WHEN o1.id IS NOT NULL THEN t.amount ELSE 0 END AS expense
    FROM transactions t
    LEFT JOIN owned o1 ON o1.id = t.account_from
    LEFT JOIN owned o2 ON o2.id = t.account_to
    WHERE t.status = 'COMPLETED'
      AND (o1.id IS NOT NULL OR o2.id IS NOT NULL)
      AND NOT (o1.id IS NOT NULL AND o2.id IS NOT NULL)
  )
  SELECT month,
         currency,
         SUM(income)::text  AS income,
         SUM(expense)::text AS expense,
         COUNT(*)::int      AS count
  FROM flows
  GROUP BY month, currency
  ORDER BY month ASC, currency ASC
`;

/**
 * ACCOUNT HISTORY
 *
 * One query for every requested account, with the page applied in SQL.
 *
 * `UNION ALL` of the outgoing side and the incoming side, then a window
 * function numbered per account by (created_at, id). The outer filter keeps
 * rows `offset < rn <= offset + limit`, so each account yields exactly its own
 * page and PostgreSQL never sends a row that will be discarded.
 *
 * The ordering is (created_at ASC, id ASC): two rows written in the same
 * millisecond would otherwise have no defined order, and pagination over an
 * undefined order can drop or repeat rows.
 *
 * The sign is applied here rather than in TypeScript so a caller cannot
 * accidentally sum an unsigned amount.
 */
const HISTORY_SQL = (accountIds: number[], page: PageRequest) => Prisma.sql`
  WITH entries AS (
    SELECT t.id,
           t.account_from AS "accountId",
           -t.amount AS amount,
           t.status::text AS status,
           t.parent_id AS "parentId",
           t.created_at AS "createdAt"
    FROM transactions t
    WHERE t.account_from = ANY(${accountIds}::int[])
    UNION ALL
    SELECT t.id,
           t.account_to AS "accountId",
           t.amount AS amount,
           t.status::text,
           t.parent_id,
           t.created_at
    FROM transactions t
    WHERE t.account_to = ANY(${accountIds}::int[])
  ),
  numbered AS (
    SELECT e.*,
           ROW_NUMBER() OVER (PARTITION BY e."accountId" ORDER BY e."createdAt" ASC, e.id ASC) AS rn
    FROM entries e
  )
  SELECT n.id,
         n."accountId",
         n.amount::text AS amount,
         n.status,
         n."parentId",
         n."createdAt"
  FROM numbered n
  WHERE n.rn > ${page.offset} AND n.rn <= ${page.offset + page.limit}
  ORDER BY n."accountId" ASC, n."createdAt" ASC, n.id ASC
`;

@Injectable()
export class WalletRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Exact, case-sensitive lookup. `findFirst` with `equals` is enough. */
  async findUserByName(
    name: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: number; name: string } | null> {
    return tx.user.findFirst({
      where: { name: { equals: name } },
      select: { id: true, name: true },
    });
  }

  async findAccountIdsOfUser(
    userId: number,
    tx: Prisma.TransactionClient,
  ): Promise<number[]> {
    const rows = await tx.account.findMany({
      where: { userId },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => row.id);
  }

  /** Balance and available for every requested account, in one query. */
  async getAccountTotals(
    accountIds: number[],
    tx: Prisma.TransactionClient,
  ): Promise<Map<number, AccountTotals>> {
    if (accountIds.length === 0) {
      return new Map();
    }
    const rows = await tx.$queryRaw<
      {
        accountId: number;
        currency: string;
        balance: string;
        available: string;
      }[]
    >(BALANCE_SQL(accountIds));

    const out = new Map<number, AccountTotals>();
    for (const row of rows) {
      out.set(row.accountId, {
        accountId: row.accountId,
        currency: row.currency.trim(),
        balance: new Prisma.Decimal(row.balance),
        available: new Prisma.Decimal(row.available),
      });
    }
    return out;
  }

  async getMonthlyStats(
    userId: number,
    tx: Prisma.TransactionClient,
  ): Promise<MonthlyStatRow[]> {
    const rows = await tx.$queryRaw<
      {
        month: string;
        currency: string;
        income: string;
        expense: string;
        count: number;
      }[]
    >(MONTHLY_STATS_SQL(userId));

    return rows.map((row) => ({
      month: row.month,
      currency: row.currency.trim(),
      income: new Prisma.Decimal(row.income),
      expense: new Prisma.Decimal(row.expense),
      count: Number(row.count),
    }));
  }

  /**
   * History for several accounts at once, one page each, in one query.
   * Returns rows grouped by account id; an account with no transactions is
   * simply absent from the map.
   */
  async getHistories(
    accountIds: number[],
    page: PageRequest,
    tx: Prisma.TransactionClient,
  ): Promise<Map<number, HistoryRow[]>> {
    const out = new Map<number, HistoryRow[]>();
    if (accountIds.length === 0) {
      return out;
    }
    const rows = await tx.$queryRaw<
      {
        id: number;
        accountId: number;
        amount: string;
        status: 'HELD' | 'COMPLETED' | 'FAILED';
        parentId: number | null;
        createdAt: Date;
      }[]
    >(HISTORY_SQL(accountIds, page));

    for (const row of rows) {
      const list = out.get(row.accountId) ?? [];
      list.push({
        id: row.id,
        accountId: row.accountId,
        amount: new Prisma.Decimal(row.amount),
        status: row.status,
        parentId: row.parentId,
        createdAt: row.createdAt,
      });
      out.set(row.accountId, list);
    }
    return out;
  }
}
