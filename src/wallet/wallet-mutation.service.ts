import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { parsePositiveMoney } from '../common/scalars/money.scalar.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  AccountNotFoundError,
  BadRequestError,
  CurrencyMismatchError,
  IdempotencyConflictError,
  InsufficientFundsError,
  TemporarilyUnavailableError,
} from './domain/errors.js';
import { classifyFailure, describeFailure } from './domain/retry-policy.js';
import {
  OperationIdentity,
  OperationType,
  assertValidAccountId,
  assertValidIdempotencyKey,
  requestFingerprint,
} from './domain/operation.js';
import {
  DepositInput,
  TransferInput,
  WalletOperationModel,
  WithdrawInput,
} from './models/wallet-mutation.models.js';
import { AccountTotals, WalletRepository } from './wallet.repository.js';
import {
  LedgerRow,
  LockedAccount,
  WalletOperationRepository,
} from './wallet-operation.repository.js';

/**
 * Financial mutations.
 *
 * THE TRANSACTION SHAPE, IN ORDER
 *
 *   1. claim the idempotency key        (unique index decides the winner)
 *   2. lock every affected account      (one statement, ascending id order)
 *   3. verify existence and currency    (from the locked rows)
 *   4. read balance and available       (SEPARATE statement, new snapshot)
 *   5. validate sufficient available
 *   6. insert exactly one COMPLETED row
 *   7. attach the ledger row to the claim
 *   8. commit
 *
 * WHY READ COMMITTED AND NOT REPEATABLE READ
 *
 *   The balance read must see what the transaction that just released the lock
 *   committed.
 *   Under REPEATABLE READ the snapshot is taken at the first statement and
 *   never advances, so a withdrawal that waited on a lock would compute its
 *   available balance from a ledger that predates the winner — and two
 *   withdrawals of 80.00 from a 100.00 account could both pass. Under READ
 *   COMMITTED each statement gets a fresh snapshot, so the balance read observes
 *   the row committed by the transaction it just waited for. The read side keeps
 *   REPEATABLE READ for the opposite reason: there, several aggregates must
 *   agree with each other.
 *
 * WHY THE LOCK AND THE AGGREGATE ARE SEPARATE STATEMENTS
 *
 *   Combining them into one statement would be clever and wrong: the snapshot
 *   that evaluates the aggregate would be the one taken before the lock wait
 *   completed, in exactly the case this design exists to handle.
 *
 * RETRY POLICY
 *
 *   Business failures (insufficient funds, unknown account, currency mismatch,
 *   conflict) are never retried. A serialisation failure or deadlock (SQLSTATE
 *   40001 / 40P01) is retried at most twice with a short jittered backoff,
 *   always as a COMPLETE new transaction with the same key. Nothing else is
 *   retried: an unknown error is reported, not replayed.
 */
@Injectable()
export class WalletMutationService {
  private readonly logger = new Logger(WalletMutationService.name);

  /** Two retries on top of the first attempt; bounded on purpose. */
  private static readonly MAX_RETRIES = 2;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: WalletOperationRepository,
    private readonly wallet: WalletRepository,
  ) {}

  async deposit(input: DepositInput): Promise<WalletOperationModel> {
    const accountId = assertValidAccountId(input.accountId, 'accountId');
    const amount = this.positiveAmount(input.amount);
    const key = assertValidIdempotencyKey(input.idempotencyKey);
    const identity: OperationIdentity = {
      type: 'DEPOSIT',
      accountFromId: null,
      accountToId: accountId,
      amount,
    };

    return this.execute(identity, key, [accountId], (_locked, totals) => {
      // A deposit has no funding requirement. It is allowed to credit an
      // account whose historical balance is negative: that is how an external
      // counterparty is modelled in the seed.
      void totals;
    });
  }

  async withdraw(input: WithdrawInput): Promise<WalletOperationModel> {
    const accountId = assertValidAccountId(input.accountId, 'accountId');
    const amount = this.positiveAmount(input.amount);
    const key = assertValidIdempotencyKey(input.idempotencyKey);
    const identity: OperationIdentity = {
      type: 'WITHDRAW',
      accountFromId: accountId,
      accountToId: null,
      amount,
    };

    return this.execute(identity, key, [accountId], (_locked, totals) => {
      const total = totals.get(accountId);
      if (!total) {
        // The row existed when it was locked, so this is a torn read inside our
        // own transaction, not a client mistake.
        throw new Error(
          `account ${accountId} disappeared inside the transaction`,
        );
      }
      if (total.available.lt(amount)) {
        throw new InsufficientFundsError(
          accountId,
          total.available.toFixed(2),
          amount.toFixed(2),
        );
      }
    });
  }

  async transfer(input: TransferInput): Promise<WalletOperationModel> {
    const fromAccountId = assertValidAccountId(
      input.fromAccountId,
      'fromAccountId',
    );
    const toAccountId = assertValidAccountId(input.toAccountId, 'toAccountId');
    if (fromAccountId === toAccountId) {
      throw new BadRequestError(
        'fromAccountId and toAccountId must be different accounts',
      );
    }
    const amount = this.positiveAmount(input.amount);
    const key = assertValidIdempotencyKey(input.idempotencyKey);
    const identity: OperationIdentity = {
      type: 'TRANSFER',
      accountFromId: fromAccountId,
      accountToId: toAccountId,
      amount,
    };

    return this.execute(
      identity,
      key,
      [fromAccountId, toAccountId],
      (locked, totals) => {
        const from = locked.get(fromAccountId);
        const to = locked.get(toAccountId);
        if (!from || !to) {
          throw new Error('transfer dropped a locked account');
        }
        if (from.currency !== to.currency) {
          throw new CurrencyMismatchError(currencyOf(from), currencyOf(to));
        }
        const total = totals.get(fromAccountId);
        if (!total) {
          throw new Error(
            `account ${fromAccountId} disappeared inside the transaction`,
          );
        }
        if (total.available.lt(amount)) {
          throw new InsufficientFundsError(
            fromAccountId,
            total.available.toFixed(2),
            amount.toFixed(2),
          );
        }
      },
    );
  }

  /**
   * The shared body of all three operations.
   *
   * `validate` receives the locked accounts and their totals, and throws to
   * reject. It runs AFTER locking and AFTER the aggregate read, which is what
   * makes its verdict safe against a concurrent writer.
   */
  private async execute(
    identity: OperationIdentity,
    key: string,
    accountIds: number[],
    validate: (
      locked: Map<number, LockedAccount>,
      totals: Map<number, AccountTotals>,
    ) => void,
  ): Promise<WalletOperationModel> {
    const fingerprint = requestFingerprint(identity);
    const run = () =>
      this.prisma.$transaction(
        async (tx) => {
          const claimed = await this.repository.claim(
            key,
            identity.type,
            fingerprint,
            tx,
          );

          if (!claimed) {
            // Somebody else's transaction owns this key. A separate statement
            // under READ COMMITTED sees their committed row.
            const existing = await this.repository.findClaim(key, tx);
            if (!existing || existing.transactionId === null) {
              // Either the row is not visible yet (the winner is still
              // committing) or it was committed incomplete. Neither is a
              // successful operation, and neither is this caller's fault.
              throw new TemporarilyUnavailableError(
                'This idempotency key is being processed; retry with the same key',
              );
            }
            if (
              existing.fingerprint !== fingerprint ||
              existing.operationType !== identity.type
            ) {
              throw new IdempotencyConflictError(key);
            }
            const row = await this.repository.findLedgerRow(
              existing.transactionId,
              tx,
            );
            if (!row) {
              throw new Error(
                `idempotency record ${key} points at missing transaction ${existing.transactionId}`,
              );
            }
            return this.toModel(row);
          }

          // Claimed. Now, and only now, take the account locks.
          const lockedRows = await this.repository.lockAccounts(accountIds, tx);
          const locked = new Map(lockedRows.map((row) => [row.id, row]));
          for (const accountId of accountIds) {
            if (!locked.has(accountId)) {
              throw new AccountNotFoundError(accountId);
            }
          }

          // SEPARATE statement: a new snapshot that includes anything the
          // transaction we may have just waited for has committed.
          const totals = await this.wallet.getAccountTotals(accountIds, tx);
          validate(locked, totals);

          const inserted = await this.repository.insertLedgerRow(
            identity.accountFromId,
            identity.accountToId,
            identity.amount,
            tx,
          );

          // The currency is taken from the LOCKED rows (which the mutation has
          // already validated are the right ones, in the right currency) and
          // persisted with the claim, so a replay never has to re-derive it.
          await this.repository.completeClaim(
            key,
            inserted.id,
            operationCurrency(identity, locked),
            tx,
          );

          const row = await this.repository.findLedgerRow(inserted.id, tx);
          if (!row) {
            throw new Error(`ledger row ${inserted.id} vanished after insert`);
          }
          return this.toModel(row);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 10_000,
          maxWait: 5_000,
        },
      );

    return this.withRetry(run, identity.type);
  }

  /**
   * Retry a complete transaction on a transient concurrency failure.
   *
   * Classification is structural (see domain/retry-policy.ts): the SQLSTATE is
   * read out of `meta.driverAdapterError.cause.originalCode`, because Prisma 7
   * with the pg adapter reports a deadlock as P2010 and keeps the real code in
   * that nested field. Retrying is only safe when PostgreSQL guarantees the
   * transaction never committed, so `retryable` means exactly SQLSTATE 40001
   * and 40P01 plus the Prisma conditions where the statement never ran.
   *
   * `unavailable` is a different outcome: a pool wait or an evicted connection
   * says nothing about whether a COMMIT already reached the server, so the
   * client receives OPERATION_TEMPORARILY_UNAVAILABLE instead of a replay. A
   * client retrying with the SAME key is safe either way: if the first attempt
   * committed, the replay returns that operation rather than repeating it.
   */
  private async withRetry<T>(
    run: () => Promise<T>,
    operationType: OperationType,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        const failure = classifyFailure(error);

        if (failure === 'passthrough') {
          throw error;
        }
        if (failure === 'unavailable') {
          this.logger.warn(
            `${operationType} could not complete: ${describeFailure(error)}; reporting OPERATION_TEMPORARILY_UNAVAILABLE`,
          );
          throw new TemporarilyUnavailableError(
            'The operation could not be completed because the database is temporarily unavailable; retry with the same idempotencyKey',
          );
        }
        if (failure === 'internal') {
          throw error;
        }
        if (attempt >= WalletMutationService.MAX_RETRIES) {
          this.logger.warn(
            `${operationType} exhausted ${WalletMutationService.MAX_RETRIES} retries: ${describeFailure(error)}`,
          );
          throw new TemporarilyUnavailableError(
            'The operation could not be completed because of repeated write contention; retry with the same idempotencyKey',
          );
        }
        const delay = 15 + Math.floor(Math.random() * 35) * (attempt + 1);
        this.logger.warn(
          `${operationType} hit a transient concurrency failure (${describeFailure(error)}); retry ${attempt + 1} of ${WalletMutationService.MAX_RETRIES} in ${delay}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Amount rules for a mutation: exact, representable, strictly positive.
   *
   * This delegates to the Money scalar's own helper rather than repeating its
   * checks. The duplication that used to live here was not just noise: it meant
   * a direct call into this service (a test, a future resolver, a background
   * job) could construct a Decimal that the GraphQL boundary would have
   * rejected — 18 integer digits of precision, or a third decimal place — and
   * the only thing that would catch it was PostgreSQL's NUMERIC(18,2), which
   * ROUNDS. Precision is a property of the money TYPE, so there is one
   * implementation of it and this is a call to that implementation.
   */
  private positiveAmount(value: unknown): Prisma.Decimal {
    // parsePositiveMoney enforces: a Decimal (or a decimal string), finite,
    // at most 2 decimal places, within NUMERIC(18,2), and strictly > 0.
    return parsePositiveMoney(value);
  }

  private toModel(row: LedgerRow): WalletOperationModel {
    const model = new WalletOperationModel();
    model.id = row.id;
    model.accountFromId = row.accountFromId;
    model.accountToId = row.accountToId;
    model.amount = new Prisma.Decimal(row.amount);
    model.currency = row.currency.trim();
    model.status = row.status;
    model.createdAt = row.createdAt;
    return model;
  }
}

/** `locked.currency` is CHAR(3), so it arrives padded. */
function currencyOf(account: LockedAccount): string {
  return account.currency.trim();
}

/**
 * The currency of an operation, taken from its own locked accounts.
 *
 * A transfer has two endpoints and the service has already rejected a mismatch,
 * so either one answers. A deposit has only `accountTo`; a withdrawal only
 * `accountFrom`.
 */
function operationCurrency(
  identity: OperationIdentity,
  locked: Map<number, LockedAccount>,
): string {
  const accountId = identity.accountToId ?? identity.accountFromId;
  const account = accountId === null ? undefined : locked.get(accountId);
  if (!account) {
    // Every account in `identity` was locked before this ran, so a miss is a
    // contract violation inside our own transaction, not a client error.
    throw new Error(
      `no locked account for ${identity.type} operation currency`,
    );
  }
  return currencyOf(account);
}
