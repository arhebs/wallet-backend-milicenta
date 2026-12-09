import {
  Field,
  GraphQLISODateTime,
  ID,
  Int,
  ObjectType,
  registerEnumType,
} from '@nestjs/graphql';
import { Prisma } from '../../generated/prisma/client.js';
import { MoneyScalar } from '../../common/scalars/money.scalar.js';

export enum TransactionStatusGql {
  HELD = 'HELD',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

registerEnumType(TransactionStatusGql, {
  name: 'TransactionStatus',
  description: 'Lifecycle state of a ledger row. Only COMPLETED moves money.',
});

@ObjectType('Transaction')
export class TransactionModel {
  @Field(() => ID)
  id!: number;

  /**
   * Signed relative to the account whose history this is: positive when the
   * money arrived, negative when it left. The stored amount is always positive;
   * the sign is a property of the view.
   *
   * HELD and FAILED rows appear here too, because history is history — but they
   * do not contribute to balance, and `available` already subtracts the active
   * holds.
   */
  @Field(() => MoneyScalar)
  amount!: Prisma.Decimal;

  @Field(() => TransactionStatusGql)
  status!: 'HELD' | 'COMPLETED' | 'FAILED';

  /** Set when this row settles another (a capture or a failed attempt). */
  @Field(() => ID, { nullable: true })
  parentId!: number | null;

  // GraphQLISODateTime serialises a Date as a UTC ISO 8601 string
  // ("2026-01-02T10:00:00.000Z"). A plain String field would call the Date's
  // toString(), which is neither ISO nor UTC.
  @Field(() => GraphQLISODateTime, {
    description: 'UTC ISO 8601 timestamp.',
  })
  createdAt!: Date;
}

@ObjectType('Account')
export class AccountModel {
  @Field(() => ID)
  id!: number;

  @Field(() => String)
  currency!: string;

  /**
   * Completed incoming minus completed outgoing. Exact decimal string.
   */
  @Field(() => MoneyScalar)
  balance!: Prisma.Decimal;

  /**
   * `balance` minus the sum of active outgoing holds. Exact decimal string.
   */
  @Field(() => MoneyScalar)
  available!: Prisma.Decimal;

  @Field(() => [TransactionModel], {
    description:
      'History of this account, signed relative to it. Bounded: default 100 ' +
      'rows, maximum 200 per page, applied in SQL.',
  })
  transactions!: TransactionModel[];

  /**
   * Preloaded pages, keyed by "limit:offset". Not a GraphQL field — it is the
   * carrier that lets the `transactions` resolver answer per-alias pagination
   * without another query.
   */
  historyPages?: Map<string, Map<number, TransactionModel[]>>;
}

@ObjectType('MonthlyStats')
export class MonthlyStatsModel {
  /** UTC calendar month, `YYYY-MM`. */
  @Field(() => String)
  month!: string;

  /**
   * ISO-4217 code for this group. Statistics are never summed across
   * currencies, so a caller that omits this field cannot tell two same-month
   * rows apart — request it.
   */
  @Field(() => String)
  currency!: string;

  @Field(() => MoneyScalar)
  income!: Prisma.Decimal;

  @Field(() => MoneyScalar)
  expense!: Prisma.Decimal;

  @Field(() => Int)
  count!: number;
}

@ObjectType('User')
export class UserModel {
  @Field(() => ID)
  id!: number;

  @Field(() => String)
  name!: string;

  /**
   * Accounts in id order. Alice and Bob each hold two USD accounts, so `id` is
   * the only field that distinguishes them.
   */
  @Field(() => [AccountModel])
  accounts!: AccountModel[];

  /**
   * Only groups with qualifying completed external activity are returned, in
   * (month, currency) order. Empty calendar months are not fabricated.
   */
  @Field(() => [MonthlyStatsModel])
  monthlyStats!: MonthlyStatsModel[];
}
