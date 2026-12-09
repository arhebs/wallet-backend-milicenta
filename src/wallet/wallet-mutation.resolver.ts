import { Logger } from '@nestjs/common';
import { Args, Mutation, Resolver } from '@nestjs/graphql';
import { GraphQLError } from 'graphql';
import { WalletDomainError } from './domain/errors.js';
import {
  DepositInput,
  TransferInput,
  WalletOperationModel,
  WithdrawInput,
} from './models/wallet-mutation.models.js';
import { WalletMutationService } from './wallet-mutation.service.js';

/**
 * The mutation surface.
 *
 * The resolver does one thing the service must not: it decides what a failure
 * looks like on the wire. A domain error keeps its code and its message; any
 * other exception is flattened to INTERNAL_SERVER_ERROR, because an unexpected
 * error can carry SQL, a connection string or a stack trace and none of that
 * belongs in a response.
 */
@Resolver(() => WalletOperationModel)
export class WalletMutationResolver {
  constructor(private readonly mutations: WalletMutationService) {}

  /** Credit an account. No funding requirement; the account must exist. */
  @Mutation(() => WalletOperationModel, {
    description:
      'Credit an account. Simulated ledger operation, not a bank deposit. ' +
      'Idempotent on input.idempotencyKey.',
  })
  async deposit(
    @Args('input', { type: () => DepositInput }) input: DepositInput,
  ): Promise<WalletOperationModel> {
    return translateErrors(() => this.mutations.deposit(input));
  }

  /** Debit an account. Requires available >= amount. */
  @Mutation(() => WalletOperationModel, {
    description:
      'Debit an account. Requires available balance to cover the amount. ' +
      'Idempotent on input.idempotencyKey.',
  })
  async withdraw(
    @Args('input', { type: () => WithdrawInput }) input: WithdrawInput,
  ): Promise<WalletOperationModel> {
    return translateErrors(() => this.mutations.withdraw(input));
  }

  /** Move money between two accounts in the same currency. */
  @Mutation(() => WalletOperationModel, {
    description:
      'Move money between two accounts of the same currency. One ledger row ' +
      'represents both sides. Idempotent on input.idempotencyKey.',
  })
  async transfer(
    @Args('input', { type: () => TransferInput }) input: TransferInput,
  ): Promise<WalletOperationModel> {
    return translateErrors(() => this.mutations.transfer(input));
  }
}

/**
 * Map a thrown value to what the client sees.
 *
 * Domain errors are safe by construction. Everything else is logged with its
 * stack and replaced, so a driver message never reaches the client.
 */
const logger = new Logger('WalletMutation');

async function translateErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GraphQLError) {
      // Already a client-facing error (for example from the Money scalar).
      throw error;
    }
    if (error instanceof WalletDomainError) {
      throw new GraphQLError(error.message, {
        extensions: { code: error.code },
      });
    }
    // Unexpected: log it whole, return it empty.
    logger.error(
      'Unexpected failure in a wallet mutation',
      error instanceof Error ? error.stack : String(error),
    );
    throw new GraphQLError('The operation could not be completed', {
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });
  }
}
