---
name: wallet
description: Wallet domain conventions: amounts, balance checks, locks and caching. Use when implementing deposit, withdrawal or transfer mutations, computing balance or available, or touching anything that reads or writes money.
---

# Wallet

## Amounts

- Amounts are **exact decimals**, never binary floating point. The database
  column is `numeric(18, 2)` (see `prisma/schema.prisma`), Prisma maps it to
  `Decimal`, and it reaches GraphQL through an explicit scalar, not through
  `Int` or `Float`.
- The read side is implemented in `src/wallet/` (`wallet.repository.ts` holds
  the balance, available and monthly-statistics SQL; `wallet.service.ts` runs
  them in one REPEATABLE READ transaction). Reuse those predicates rather than
  writing a second version — the mutations lock the account rows and then read
  through `WalletRepository.getAccountTotals` inside the same transaction.

- Convert at the boundary and nowhere else:
  - Request input is a **decimal string only**. The Money scalar rejects a
    JavaScript number, a GraphQL `Int`/`Float` literal, exponent or hex
    notation, grouping separators, surrounding whitespace and more than two
    fractional digits, then constructs the `Decimal` once. Never call
    `new Prisma.Decimal(someNumber)` on a value that came off the wire: by
    then the precision may already be gone.
  - Mutation validation requires the amount to be strictly positive; the
    scalar itself stays signed because history and balances are signed.
  - Storage and arithmetic: `Decimal` all the way down. Sum with `add`,
    compare with `lt`/`gt`, never `+` or `Math.round`.
  - Response: serialise to a canonical two-decimal string, and **raise** if
    a value arrives with more than two fractional digits. Rounding money on
    the way out is how a cent disappears silently; aggregates may exceed a
    single `numeric(18,2)` and must still print exactly.
- **Never** use `Math.round(x * 100) / 100`, `parseFloat`, or a plain
  `number` for an amount. A double cannot represent 0.10 exactly, and the
  error compounds across the sum that produces a balance.
- Do not mix currencies in one arithmetic expression. Balances are per
  account, and every account has exactly one currency (`CHAR(3)`).

## Balance and available

- `balance` and `available` are **derived from transactions**, not stored as
  a mutable column that mutations decrement. A stored running total is a
  second source of truth that drifts the moment one write path forgets it.
- Which transaction statuses count is a decision recorded in `DECISIONS.md`.
  Whatever it is, implement it in exactly one place: a single shared
  predicate/aggregate in the wallet service, used by both the balance and the
  `available` computation, so the two can never disagree about a status.
- Holds (`HELD`) and failed (`FAILED`) rows are read, not deleted: the ledger
  is append-only and a status transition is a new row or an explicit update
  of an existing one, never a silent delete.

## Mutations and concurrency

- Two replicas share one PostgreSQL database. Nothing in-process can stop two
  concurrent withdrawals from overdrawing one account, because the other
  replica is a different process on a different machine. **In-process locks
  and promise chains are not acceptable here.**
- Serialize per account **in the database**:
  - Run each mutation inside `prisma.$transaction`.
  - Take a row lock on the account(s) involved as the first statement of the
    transaction, e.g. `SELECT id FROM accounts WHERE id = $1 FOR UPDATE`
    (for a transfer, lock both accounts in a deterministic order, e.g.
    ascending id, so two opposite transfers cannot deadlock).
  - Only after the lock is held, read the current balance, decide, and
    insert the transaction row. The lock is held until commit, so a second
    replica blocks and then sees the committed state.
- Do not use `SERIALIZABLE` isolation plus application retry loops, and do
  not use advisory locks keyed by anything other than the account id. The
  row lock is the mechanism; keep it explicit and readable.
- A transfer is **one ledger row** carrying `account_from` and `account_to`.
  Balance is `completed incoming - completed outgoing`, so one row already
  represents both legs atomically; two rows (a debit and a credit) would be
  two claims about one movement and could disagree.
- Idempotency is claimed in the same transaction and **before** the account
  locks, so a replay resolves without re-checking funds: `INSERT ... ON
  CONFLICT (key) DO NOTHING RETURNING key`, then lock accounts in ascending
  id order, then read, then insert the row and complete the claim. A
  failed operation rolls the claim back with it.
- Completing the claim also **records the operation's currency**, taken from
  the locked account rows. A replay returns that stored value instead of
  re-joining `accounts`, so "a replay returns the original operation" does not
  depend on account metadata never changing. The database enforces the pairing
  (`wallet_operations_completion_complete`): `transaction_id` and `currency`
  are both null or both set, so a half-completed claim is impossible.
- A ledger row referenced by a completed operation is protected by
  `ON DELETE RESTRICT`. It is not deletable, by this application or by hand.
- **Classify a failed transaction structurally, never by message text.** This
  stack reports a deadlock as `P2010` with the SQLSTATE at
  `meta.driverAdapterError.cause.originalCode`, not as `P2034`. Only 40001 and
  40P01 — where PostgreSQL guarantees the transaction was rolled back — are
  replayed; an evicted connection or a pool wait is reported as
  `OPERATION_TEMPORARILY_UNAVAILABLE` because the commit outcome is unknown.
  See `src/wallet/domain/retry-policy.ts`.

## Caching

- **Do not cache balances or `available` in memory.** A per-replica cache
  cannot see a write made by the other replica, and nginx does not pin a
  client to a replica, so a cached balance is wrong by construction. If
  read latency ever becomes a problem, solve it with a database index or a
  query change, not with a process-local copy of the truth.
