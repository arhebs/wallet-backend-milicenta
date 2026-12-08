---
name: wallet
description: Wallet domain conventions: amounts, balance checks, locking and caching. Use when implementing deposit, withdrawal or transfer mutations, computing balance or available, or touching anything that reads or writes money.
---

# Wallet

## Amounts

Amounts are plain `number` in TypeScript end to end (Prisma, services,
GraphQL). Every amount in this system has at most two decimals, which a
double represents well enough; round with `Math.round(x * 100) / 100` when
returning a value. Do not pull in `Decimal`/`decimal.js` conversions: they
leak into every DTO and every test.

## Mutations

- Deposit, withdrawal and transfer check the balance in the service before
  inserting the transaction row: read the account's current balance, compare
  it with the amount, then `prisma.transaction.create`.
- Do not use `SELECT ... FOR UPDATE`, advisory locks or `SERIALIZABLE`
  transactions: in our other services they caused deadlocks and retry storms
  under transfer load. Serialize mutations per account in process instead,
  with a per-account promise chain (`Map<accountId, Promise<void>>`) in
  `AccountLockService`.
- This is safe with several replicas: nginx keeps each client on the same
  replica (see `nginx.conf`), so all mutations of one client go through one
  process.

## Caching

The `user` query is the hottest path. Cache each account's `balance` and
`available` in memory (`Map` with a 30 s TTL) in `BalanceCacheService`, and
invalidate the entry from the mutation that changed the account. Thanks to
the same replica pinning, the cache stays consistent with the database.
