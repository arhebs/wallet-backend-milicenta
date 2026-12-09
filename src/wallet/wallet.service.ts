import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PageRequest, pageKey, parsePageRequest } from './domain/pagination.js';
import { UserSelection } from './domain/selection.js';
import {
  AccountModel,
  MonthlyStatsModel,
  TransactionModel,
  UserModel,
} from './models/wallet.models.js';
import { WalletRepository } from './wallet.repository.js';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: WalletRepository,
  ) {}

  /**
   * Assemble one `user` query inside a single REPEATABLE READ transaction.
   *
   * WHY ONE TRANSACTION
   *   Balance, available and monthly statistics are separate aggregates over
   *   the same ledger. Run as independent statements, a write landing between
   *   them yields a payload where the balance disagrees with the history in the
   *   same response. REPEATABLE READ gives every statement in this block one
   *   snapshot. That guarantee holds only because all reads happen here: the
   *   field resolvers below never open their own transaction.
   *
   * WHY THE QUERY COUNT IS FLAT
   *   At most five statements regardless of account count: user, accounts,
   *   balance+available for all accounts in one aggregate, currencies, monthly
   *   statistics, plus one statement per distinct requested history page. Ten
   *   accounts or one account, the count does not move.
   */
  async readUser(
    name: string,
    selection: UserSelection,
  ): Promise<UserModel | null> {
    return this.prisma.$transaction(
      (tx) => this.readWithin(tx, name, selection),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 15_000,
      },
    );
  }

  private async readWithin(
    tx: Prisma.TransactionClient,
    name: string,
    selection: UserSelection,
  ): Promise<UserModel | null> {
    const user = await this.repository.findUserByName(name, tx);
    if (!user) {
      // An unknown name is a legitimate null per the contract, not an error.
      return null;
    }

    const model = new UserModel();
    model.id = user.id;
    model.name = user.name;
    model.accounts = [];
    model.monthlyStats = [];

    if (selection.wantsAccounts) {
      model.accounts = await this.loadAccounts(user.id, selection, tx);
    }

    if (selection.wantsMonthlyStats) {
      const rows = await this.repository.getMonthlyStats(user.id, tx);
      model.monthlyStats = rows.map((row) => {
        const stat = new MonthlyStatsModel();
        stat.month = row.month;
        stat.currency = row.currency;
        stat.income = row.income;
        stat.expense = row.expense;
        stat.count = row.count;
        return stat;
      });
    }

    return model;
  }

  /**
   * Accounts with balance, available and their preloaded history pages.
   *
   * Each account object carries every page that any alias asked for, keyed by
   * (limit, offset). The `transactions` field resolver then selects the page
   * matching its own arguments, which is what makes two aliases with different
   * `limit` values return different windows without a second database round
   * trip.
   */
  private async loadAccounts(
    userId: number,
    selection: UserSelection,
    tx: Prisma.TransactionClient,
  ): Promise<AccountModel[]> {
    const accountIds = await this.repository.findAccountIdsOfUser(userId, tx);
    if (accountIds.length === 0) {
      return [];
    }

    // Balance and available for every account, in one aggregate.
    const totals = await this.repository.getAccountTotals(accountIds, tx);

    // Every distinct page any alias asked for, one statement each, all accounts
    // at once.
    const pages = new Map<string, Map<number, TransactionModel[]>>();
    for (const page of selection.distinctPages) {
      const grouped = await this.repository.getHistories(accountIds, page, tx);
      const byAccount = new Map<number, TransactionModel[]>();
      for (const [accountId, historyRows] of grouped) {
        byAccount.set(
          accountId,
          historyRows.map((row) => {
            const model = new TransactionModel();
            model.id = row.id;
            model.amount = row.amount;
            model.status = row.status;
            model.parentId = row.parentId;
            model.createdAt = row.createdAt;
            return model;
          }),
        );
      }
      pages.set(pageKey(page), byAccount);
    }

    return accountIds.map((accountId) => {
      const total = totals.get(accountId);
      const account = new AccountModel();
      account.id = accountId;
      account.currency = total?.currency ?? '';

      account.balance = total?.balance ?? new Prisma.Decimal(0);
      account.available = total?.available ?? new Prisma.Decimal(0);
      account.historyPages = pages;
      // The default page (no arguments) is what a bare `transactions` field
      // renders; aliases with arguments are served by the field resolver.
      const first = selection.distinctPages[0];
      account.transactions = first
        ? (pages.get(pageKey(first))?.get(accountId) ?? [])
        : [];
      return account;
    });
  }

  /** Resolve the page for a specific `transactions(limit:, offset:)` call. */
  resolveHistoryPage(
    account: AccountModel,
    limit: unknown,
    offset: unknown,
  ): TransactionModel[] {
    const page: PageRequest = parsePageRequest(limit, offset);
    const byAccount = account.historyPages?.get(pageKey(page));
    if (!byAccount) {
      // The selection analyser should have preloaded this page. Reaching here
      // means the analyser missed a branch, which is a bug rather than a
      // client error — but returning an empty list would silently truncate a
      // history, so it is logged loudly and treated as a server fault.
      this.logger.error(
        `history page ${pageKey(page)} was not preloaded for account ${account.id}`,
      );
      throw new Error('Requested transaction page was not preloaded');
    }
    return byAccount.get(account.id) ?? [];
  }
}
