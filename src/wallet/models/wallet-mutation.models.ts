import {
  Field,
  GraphQLISODateTime,
  ID,
  InputType,
  Int,
  ObjectType,
} from '@nestjs/graphql';
import { Prisma } from '../../generated/prisma/client.js';
import { MoneyScalar } from '../../common/scalars/money.scalar.js';
import { TransactionStatusGql } from './wallet.models.js';

/**
 * The three mutation inputs.
 *
 * Every one requires an `idempotencyKey`. It is not optional on purpose: a
 * retry after a timeout is indistinguishable from a fresh request, and the only
 * thing that makes a retry safe is a key the client chose before the first
 * attempt.
 *
 * `amount` is a `Money`, so it must be a quoted decimal string. A JSON number
 * or a GraphQL numeric literal is rejected by the scalar before it reaches
 * these classes.
 */

@InputType()
export class DepositInput {
  @Field(() => Int, { description: 'Destination account. Must exist.' })
  accountId!: number;

  @Field(() => MoneyScalar, {
    description:
      'Amount to credit, as a quoted decimal string such as "25.50".',
  })
  amount!: Prisma.Decimal;

  @Field(() => String, {
    description:
      'Client-chosen key, 1-128 characters from [A-Za-z0-9._:-]. Replaying the ' +
      'same key with the same payload returns the original operation.',
  })
  idempotencyKey!: string;
}

@InputType()
export class WithdrawInput {
  @Field(() => Int, {
    description: 'Source account. Must exist and have funds.',
  })
  accountId!: number;

  @Field(() => MoneyScalar, {
    description: 'Amount to debit, as a quoted decimal string such as "20.00".',
  })
  amount!: Prisma.Decimal;

  @Field(() => String)
  idempotencyKey!: string;
}

@InputType()
export class TransferInput {
  @Field(() => Int)
  fromAccountId!: number;

  @Field(() => Int)
  toAccountId!: number;

  @Field(() => MoneyScalar, {
    description:
      'Amount to move, as a quoted decimal string. Both accounts must hold the ' +
      'same currency.',
  })
  amount!: Prisma.Decimal;

  @Field(() => String)
  idempotencyKey!: string;
}

/**
 * The immutable result of an operation.
 *
 * Deliberately the ledger row and not the account's balance. An idempotent
 * replay has to return the SAME answer after later transactions have moved the
 * balance; a response carrying "balance after" would change on replay and a
 * client could not tell a replay from a second operation. Clients that want the
 * current balance query `user { accounts { balance available } }`.
 */
@ObjectType('WalletOperation')
export class WalletOperationModel {
  @Field(() => ID)
  id!: number;

  /** Null for a deposit. */
  @Field(() => ID, { nullable: true })
  accountFromId!: number | null;

  /** Null for a withdrawal. */
  @Field(() => ID, { nullable: true })
  accountToId!: number | null;

  @Field(() => MoneyScalar)
  amount!: Prisma.Decimal;

  /** Currency of the account(s) involved; for a transfer, both are the same. */
  @Field(() => String)
  currency!: string;

  @Field(() => TransactionStatusGql)
  status!: 'HELD' | 'COMPLETED' | 'FAILED';

  @Field(() => GraphQLISODateTime)
  createdAt!: Date;
}
