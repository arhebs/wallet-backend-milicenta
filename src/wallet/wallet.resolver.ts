import {
  Args,
  Info,
  Int,
  Parent,
  Query,
  ResolveField,
  Resolver,
} from '@nestjs/graphql';
import { GraphQLError, type GraphQLResolveInfo } from 'graphql';
import { BadRequestError } from './domain/errors.js';
import { DEFAULT_PAGE_SIZE } from './domain/pagination.js';
import { analyseUserSelection } from './domain/selection.js';
import {
  AccountModel,
  TransactionModel,
  UserModel,
} from './models/wallet.models.js';
import { WalletService } from './wallet.service.js';

@Resolver(() => UserModel)
export class WalletResolver {
  constructor(private readonly wallet: WalletService) {}

  /**
   * The assessment query.
   *
   * `name` is matched exactly and case-sensitively: "Alice" and "alice" are two
   * different users in the seed, and "ALICE" matches neither.
   *
   * The selection set is analysed once here so that only the relations the
   * caller actually asked for are loaded. A query for `user { name }` performs
   * exactly one database statement.
   */
  @Query(() => UserModel, {
    nullable: true,
    description:
      'Look up a user by exact, case-sensitive name. Returns null when no user has that name.',
  })
  async user(
    @Args('name', { type: () => String }) name: string,
    @Info() info: GraphQLResolveInfo,
  ): Promise<UserModel | null> {
    try {
      const selection = analyseUserSelection(info);
      return await this.wallet.readUser(name, selection);
    } catch (error) {
      throw asUserInputError(error);
    }
  }
}

@Resolver(() => AccountModel)
export class AccountResolver {
  constructor(private readonly wallet: WalletService) {}

  /**
   * Account history, signed relative to the account.
   *
   * Pagination is applied in SQL per account. The arguments are validated here
   * so an out-of-range request is a clear client error rather than an empty
   * list: limit must be 1..200, offset >= 0.
   */
  @ResolveField(() => [TransactionModel])
  transactions(
    @Parent() account: AccountModel,
    // The defaults are declared HERE, not only in the resolver body, so the
    // generated schema says what the contract is.  Leaving them out produced an
    // SDL of `transactions(limit: Int, offset: Int)` while the README documented
    // `= 100` and `= 0` -- two sources of truth, one of them wrong.
    @Args('limit', {
      type: () => Int,
      nullable: true,
      defaultValue: DEFAULT_PAGE_SIZE,
    })
    limit?: number,
    @Args('offset', { type: () => Int, nullable: true, defaultValue: 0 })
    offset?: number,
  ): TransactionModel[] {
    try {
      return this.wallet.resolveHistoryPage(account, limit, offset);
    } catch (error) {
      throw asUserInputError(error);
    }
  }
}

/**
 * A bad argument is the caller's mistake, not a server fault. Mapping it to
 * BAD_USER_INPUT lets a client branch on the code instead of parsing prose, and
 * keeps the distinction between "you asked for something invalid" and "we
 * broke" visible in the response.
 */
function asUserInputError(error: unknown): Error {
  if (error instanceof BadRequestError) {
    return new GraphQLError(error.message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}
