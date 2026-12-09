Wallet Backend
==============

A wallet backend in TypeScript, NestJS, GraphQL, Prisma and PostgreSQL,
deployed as **two application replicas behind nginx**, with migrations applied
by a dedicated one-shot service before either replica starts.

One `docker compose up` produces a working API over a seeded sample dataset. No
local Node.js or PostgreSQL installation is required.

## Stack and architecture

| Layer | Choice |
| --- | --- |
| Language | TypeScript 6 (`strict`, no `any`) |
| Framework | NestJS 12, ESM, Apollo GraphQL |
| Data access | Prisma 7 with the `PrismaPg` driver adapter |
| Database | PostgreSQL 18 (`NUMERIC(18,2)` for money) |
| Packaging | Multi-stage Docker build, two runtime targets |
| Orchestration | Docker Compose |
| Edge | nginx 1.30, round-robin over the replicas |

```
GraphQL client
      |
  nginx  :3000           (host port, configurable with HTTP_PORT)
      |
      +-- app replica 1  (same image, no sticky sessions, no local state)
      +-- app replica 2
               |
         PostgreSQL      (shared, persistent named volume)
```

A one-shot `migrate` service applies pending Prisma migrations and exits before
either replica is allowed to start; the replicas declare
`depends_on: migrate: condition: service_completed_successfully`. Neither replica
runs migrations, and the migrate service itself is the only process that writes
schema. The service runs on every `docker compose up`, and Prisma's
`_prisma_migrations` table makes each later run a no-op rather than a
re-application.

The application holds no in-process lock and caches no balance. Correctness
across replicas lives in PostgreSQL row locks, and idempotency is a table.

## Quick start

```bash
make up          # or: docker compose up --build -d
```

That builds the images, starts PostgreSQL, waits for it to become healthy, applies
the migrations, then starts two replicas and nginx.

```bash
docker compose ps          # all five containers, including the exited migrate
curl -s localhost:3000/health
make down                  # stop; the database volume is KEPT
make reset                 # DESTRUCTIVE: deletes the volume, asks for confirmation
```

| Endpoint | URL |
| --- | --- |
| GraphQL | `http://localhost:3000/graphql` |
| Health | `http://localhost:3000/health` |
| Apollo Sandbox (schema explorer) | `http://localhost:3000/graphql` (GET, browser) |

Introspection and the Sandbox are both controlled by `GRAPHQL_INTROSPECTION`.
`docker-compose.yml` sets it to `true` so a reviewer can explore the schema; the
application's own default is off, because an unauthenticated API should not hand
out a schema dump to anyone who can reach it.

### If port 3000 is already in use

The host port is `HTTP_PORT`, defaulting to 3000. Nothing else changes:

```bash
HTTP_PORT=3100 make up
curl -s localhost:3100/health
```

`make up` prints the port it used. The same variable is honoured by the tests
(`HTTP_PORT=3100 npm test`), so a stack on 3100 can be tested without editing
anything.

### One working request

```bash
curl -s http://localhost:3000/graphql \
  -H 'Content-Type: application/json' \
  -d '{"query":"query { user(name: \"Alice\") { name accounts { currency balance available } } }"}'
```

## Configuration

All values have development-only defaults in `docker-compose.yml`. Override them
through the environment or a `.env` file (see `.env.example`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `HTTP_PORT` | `3000` | Host port nginx publishes |
| `HTTP_BIND` | `127.0.0.1` | Interface nginx binds to; `0.0.0.0` exposes it |
| `POSTGRES_USER` | `wallet` | Database user |
| `POSTGRES_PASSWORD` | `wallet` | Database password |
| `POSTGRES_DB` | `wallet` | Database name |
| `PORT` | `3000` | Port the application listens on **inside** the container |
| `GRAPHQL_INTROSPECTION` | unset (off) | Serve introspection and the Sandbox landing page |

> These defaults are for local assessment use only. A real deployment must supply
> its own credentials, keep them out of the repository, and put TLS and
> authentication in front of the API. The database publishes **no** host port.
>
> The API is bound to **loopback** by default. It has no authentication and can
> mutate any account, so publishing it on all interfaces would expose an
> unauthenticated write endpoint to the local network. `HTTP_BIND=0.0.0.0` is
> available when that is genuinely intended: behind a proxy, on a host that is not
> reachable from anywhere else, and never without authentication.

The application image runs as the unprivileged `node` user (uid 1000) and
contains no `.git`, no sources and no dev dependencies. `.env` is ignored by git;
`.env.example` contains only safe placeholders.

## GraphQL query

Single endpoint: `POST /graphql`.

The assessment query, unmodified. It works with no arguments beyond the user's
name:

```graphql
query {
  user(name: "Alice") {
    name
    accounts {
      currency
      balance
      available
      transactions {
        amount
        createdAt
      }
    }
    monthlyStats {
      month
      income
      expense
      count
    }
  }
}
```

### `monthlyStats.currency` is worth adding

`monthlyStats` is grouped by **(month, currency)**, so a user holding two
currencies receives two rows for the same month. The query above does not select
`currency`, which makes those rows indistinguishable. Add one field:

```graphql
monthlyStats {
  month
  currency   # <-- disambiguates rows that share a month
  income
  expense
  count
}
```

The field is optional only because the assessment query does not ask for it;
every response carries it.

### Schema

```graphql
type Query {
  ping: String!
  user(name: String!): User
}

type Mutation {
  deposit(input: DepositInput!): WalletOperation!
  withdraw(input: WithdrawInput!): WalletOperation!
  transfer(input: TransferInput!): WalletOperation!
}

input DepositInput  { accountId: Int!, amount: Money!, idempotencyKey: String! }
input WithdrawInput { accountId: Int!, amount: Money!, idempotencyKey: String! }
input TransferInput { fromAccountId: Int!, toAccountId: Int!, amount: Money!, idempotencyKey: String! }

type WalletOperation {
  id: ID!
  accountFromId: ID
  accountToId: ID
  amount: Money!
  currency: String!
  status: TransactionStatus!
  createdAt: DateTime!
}

type User {
  id: ID!
  name: String!
  accounts: [Account!]!
  monthlyStats: [MonthlyStats!]!
}

type Account {
  id: ID!
  currency: String!
  balance: Money!
  available: Money!
  transactions(limit: Int = 100, offset: Int = 0): [Transaction!]!
}

type Transaction {
  id: ID!
  amount: Money!
  status: TransactionStatus!
  parentId: ID
  createdAt: DateTime!
}

type MonthlyStats {
  month: String!
  currency: String!
  income: Money!
  expense: Money!
  count: Int!
}

enum TransactionStatus { HELD COMPLETED FAILED }
scalar Money
scalar DateTime
```

## Mutations

Three operations, all idempotent, all executed inside one PostgreSQL transaction
that locks the affected accounts before reading any balance.

### Deposit

```graphql
mutation {
  deposit(input: {
    accountId: 101
    amount: "25.50"
    idempotencyKey: "deposit-example-001"
  }) {
    id
    amount
    currency
    status
    createdAt
  }
}
```

```json
{"data":{"deposit":{"id":"71","amount":"25.50","currency":"USD","status":"COMPLETED","createdAt":"2026-12-08T20:51:39.412Z"}}}
```

### Withdrawal

```graphql
mutation {
  withdraw(input: {
    accountId: 101
    amount: "20.00"
    idempotencyKey: "withdraw-example-001"
  }) {
    id
    accountFromId
    amount
    status
  }
}
```

A withdrawal is funded by **available**, not balance: an active hold reserves
money that a withdrawal cannot spend.

### Transfer

```graphql
mutation {
  transfer(input: {
    fromAccountId: 101
    toAccountId: 201
    amount: "15.00"
    idempotencyKey: "transfer-example-001"
  }) {
    id
    accountFromId
    accountToId
    amount
    currency
    status
    createdAt
  }
}
```

A transfer is **one ledger row**, not a debit and a credit. `account_from` and
`account_to` are both set on the same row, which is what makes the two sides
atomic. Both accounts must exist, must differ, and must hold the same currency:
there is no FX mechanism in this service. Withdrawals and transfers require
`available >= amount`; a deposit has no funding requirement and may credit an
account whose historical balance is negative.

### `WalletOperation` is the operation, not the balance

The response is the immutable ledger row. It deliberately does not return the
account's resulting balance: an idempotent replay must produce the *same* answer
even after later transactions have moved the balance, and a "balance after" field
would differ on replay. Query `user { accounts { balance available } }` for the
current state.

## Idempotency

Every mutation requires a client-supplied `idempotencyKey`: 1-128 characters from
`[A-Za-z0-9._:-]`. The key is not authentication and grants no authorization; it
exists so a retry after a timeout is safe.

- **Same key, same request** returns the original operation: same `id`, same
  `createdAt`. Nothing is written a second time.
- **Same key, different request** returns `IDEMPOTENCY_CONFLICT`. The request
  identity is `(operation type, source account, destination account, amount)`,
  with the amount canonicalised, so `"10"`, `"10.0"` and `"10.00"` are the same
  request.
- **A failed operation does not consume the key.** Insufficient funds, an unknown
  account and a currency mismatch all roll back the claim along with everything
  else, so the same key may be retried after the problem is fixed.
- **Replay happens before any balance check.** A withdrawal that succeeded and was
  later spent down still replays successfully, because the claim is resolved
  before the account's current available balance is examined.

The key namespace is **global**: this API is unauthenticated, so there is no
principal to scope a key to. An authenticated deployment would scope keys per
user, or two users choosing `"transfer-1"` would collide.

The claim is a row in `wallet_operations`, taken with
`INSERT ... ON CONFLICT (key) DO NOTHING RETURNING key`. The unique index decides
which concurrent claimant wins, so two replicas cannot both observe an absent key
and both insert. The ledger row and the completed claim commit together, which is
why a committed claim always points at a ledger row that exists.

The completion columns are constrained as a pair:
`wallet_operations_completion_complete` requires that `transaction_id` and
`currency` are **both null** (a claim in flight) or **both set** (a successful
operation). A half-completed claim is therefore unrepresentable, not merely
unwritten by the current code.

## Concurrency

Two application replicas share one database, so correctness cannot live in either
process. Every mutation runs as:

1. `INSERT ... ON CONFLICT (key) DO NOTHING RETURNING key` - the unique index on
   the key decides which concurrent claimant wins.
2. `SELECT id, currency FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE`
   - **ascending id order**, one statement, so two opposing transfers request the
     same locks in the same order and cannot deadlock.
3. **A separate statement** reads balance and available.
4. Validate, insert one `COMPLETED` row, attach it to the claim, commit.

Mutations use **READ COMMITTED**, and that choice is the whole point of reading
the balance in its own statement.
Each statement takes a fresh snapshot, so a transaction that waited on a lock
computes its available balance from the ledger the winner just committed. Under
REPEATABLE READ it would read the snapshot taken before the wait and could approve
a withdrawal the account cannot fund. The read side keeps REPEATABLE READ for the
opposite reason: several aggregates in one response must agree with each other.

The protocol protects against concurrent application writers. It does not protect
against a writer that bypasses the account locks: every process that writes to
`transactions` must follow the same order.

## Error codes

| Code | Meaning |
| --- | --- |
| `BAD_USER_INPUT` | Malformed amount, invalid account id, self-transfer, bad idempotency key |
| `ACCOUNT_NOT_FOUND` | A named account does not exist |
| `INSUFFICIENT_FUNDS` | Available balance does not cover the amount |
| `CURRENCY_MISMATCH` | Transfer between accounts in different currencies |
| `IDEMPOTENCY_CONFLICT` | The key was already used for a different request |
| `OPERATION_TEMPORARILY_UNAVAILABLE` | Transient; retry with the same key |
| `INTERNAL_SERVER_ERROR` | Unexpected failure; details are logged, not returned |
| `GRAPHQL_VALIDATION_FAILED` | A literal was rejected while resolving it; Apollo reports that code for any error raised inside literal parsing, including ours |

The last row is a framework code, not one of ours, and the distinction is worth
knowing: **any** error raised while a literal is being resolved is reported as
`GRAPHQL_VALIDATION_FAILED`, including the `Money` scalar's own rejection of a
numeric literal. What matters operationally is the same either way: literal errors
happen during document resolution, so no transaction is opened and no idempotency
claim exists. A **variable** of an invalid type produces `BAD_USER_INPUT` instead,
because that path runs through `parseValue`.

The two shapes, captured:

```
amount: 10.50            -> GRAPHQL_VALIDATION_FAILED  (numeric literal refused)
amount: "10.005"         -> GRAPHQL_VALIDATION_FAILED  (literal refused, our parser)
amount: 10.5 as variable -> BAD_USER_INPUT             (parseValue refused, our parser)
```

## Financial semantics

### The `Money` scalar

Monetary values are **decimal strings with exactly two fractional digits**:
`"0.00"`, `"2500.10"`, `"-45.67"`. Never a `Float`.

A GraphQL `Float` is an IEEE-754 double, and 0.1 has no exact binary form:
`0.1 + 0.2 = 0.30000000000000004`. A money type that can be 4e-17 wrong is not a
money type, and the error compounds across the sum that produces a balance. `Int`
cannot carry the fractional part at all. A decimal string moves the value
losslessly: PostgreSQL stores `NUMERIC(18,2)`, the scalar reads and writes the same
digits, and nothing on the path touches a binary float.

**Input is quoted strings only.** `"10"`, `"10.5"`, `"10.50"`, `"0.01"` and
`"9999999999999999.99"` are accepted. `10.50` as a JSON number or a GraphQL numeric
literal is **rejected**, and that is the important half of the contract: a JSON
number has already been rounded to a double before the server sees it, so
`9999999999999999.99` can arrive as `10000000000000000`. Validating the rounded
value cannot recover the cents, so numbers are refused outright.

Also rejected: `"10.005"` (more than two decimals), `"1e3"`, `"0x10"`, `"1,000"`,
`"NaN"`, `"Infinity"`, `" 10.00 "` (surrounding whitespace), `".5"`, `"1."`,
`"+5"`, and anything outside `NUMERIC(18,2)`. Rejection rather than rounding is
deliberate: a client that sends `10.005` is describing an amount that cannot be
represented, and silently turning it into `10.00` loses money. Values are parsed
with `Prisma.Decimal` (decimal.js), never through `Number()` or `parseFloat()`.

**Output is never rounded either.** A value from an aggregate is printed exactly:
two fractional digits, no exponent notation even for very large sums, and `-0.00`
normalised to `0.00`. A value carrying a third decimal place raises an error rather
than being rounded, because rounding would hide the bug that produced it. Balances
and monthly totals are **not** capped at the 16 integer digits a single
`NUMERIC(18,2)` row allows: `SUM` may legitimately exceed its inputs, and a
serialiser that refused that would turn an exact total into a 500.

At the storage layer, `CHECK (amount > 0)` alone is insufficient: PostgreSQL's
`NUMERIC` accepts `NaN`, and `NaN` compares **greater than** every ordinary
numeric value, so it satisfies `> 0`. A single such row would make every aggregate
touching that account `NaN` for ever. The schema rejects `NaN` explicitly;
`Infinity` and `-Infinity` are rejected a layer earlier by `NUMERIC(18,2)` itself,
which overflows on assignment.

### Balance versus available

```
balance   = SUM(COMPLETED incoming) - SUM(COMPLETED outgoing)
available = balance - SUM(active outgoing HELD)
```

- `HELD` and `FAILED` rows do not affect `balance`.
- An **incoming** hold does not increase `available`.
- An outgoing `HELD` row is **active** while it has no direct child that is
  `COMPLETED` or `FAILED`. A capture, a partial capture and a failed settlement all
  close it, and the settlement row then affects `balance` separately according to
  its own status.
- This is a **one-shot** settlement interpretation: a direct child closes its
  parent, and a child of a child is not treated as a settlement of the original
  hold. It is an assumption of this service, not a universal payment rule.

Both values are derived in SQL and never stored, so neither can drift from the
ledger and two replicas cannot disagree about a cache.

From the seed: transaction 23 holds 80.00 and transaction 24 captures 64.50 with
`parent_id = 23`. The hold is closed, `balance` falls by 64.50, and the
un-captured 15.50 is released. Transaction 25 holds 25.00 and transaction 26 fails
against it, which releases the hold entirely without moving money.

### Transaction history

History includes **every** status, because history is history. Amounts are **signed
relative to the account**: positive when the money arrived, negative when it left.
The stored amount is always positive; the sign is a property of the view.

`HELD` and `FAILED` rows appear in history but do not contribute to `balance`, and
an active hold is already subtracted from `available`, so a client must not
re-derive a balance by summing history.

Ordering is `createdAt ASC, id ASC`. The id tie-breaker matters: two rows written
in the same millisecond would otherwise have no defined order, and pagination over
an undefined order can drop or repeat rows.

### Pagination

```
transactions(limit: Int = 100, offset: Int = 0)
```

`limit` is 1..200 and `offset` is >= 0; both are validated and an out-of-range
value is a `BAD_USER_INPUT` error rather than a silently clamped page. A request
for `limit: 10000` must fail: a caller that receives 200 rows cannot tell whether
it has the whole history.

Pagination is applied in SQL, per account, with a window function, so the database
never sends a row that the page discards. The assessment query passes no arguments
and returns the complete seeded histories, which fit in the default page of 100.

Offset pagination is a deliberate simplification: a very deep offset re-scans. At
this data size that is irrelevant, and it keeps the contract to one line.

### Monthly statistics

`monthlyStats` is per user, grouped by **UTC calendar month and currency**.

- `month` is `YYYY-MM`, computed from `created_at AT TIME ZONE 'UTC'`. The
  database's timezone is not involved: transaction 10 (`2026-01-31
  23:59:59.999Z`) is January, while transaction 11 (`2026-01-31 23:30-05:00`,
  which is `2026-02-01T04:30Z`) is February, and transaction 21
  (`2026-03-01 01:00+03:00`, which is `2026-02-28T22:00Z`) is February too.
- `income` and `expense` are non-negative, and only **completed external**
  movements count. A transaction between two accounts of the same user is an
  internal transfer: it moves money between that user's accounts but is not income
  or expense, and it is excluded from both the amounts and `count`.
- Refunds and reversals count in the month they occur, in the direction they
  actually move. Previous months are never rewritten.
- `count` is the number of qualifying transactions in that month and currency.

**Currencies are never summed together.** USD 100 and EUR 100 are not 200 of
anything, and the API invents no exchange rates. Each row carries its own
`currency`, which is why the field exists: **a query that omits `currency`
receives several rows for the same month that cannot be told apart.** The
assessment query still works without it, but requesting `currency` is strongly
recommended for any real use.

Only groups with qualifying completed external activity are returned; empty
calendar months are not fabricated. Rows are sorted by `month` then `currency`.

### User lookup

`user(name:)` is **exact and case-sensitive**. `Alice` and `alice` are two
different users in the seed, both must remain reachable, and `ALICE` matches
neither. There is no partial, fuzzy or case-insensitive matching.

### Timestamp semantics

`created_at` defaults to PostgreSQL's `now()`, which is the **transaction start
time**, not the instant the row became visible to other sessions. Under READ
COMMITTED a transaction can start, wait on a row lock for a while, and commit
later, so two rows may be committed out of `created_at` order. That is the
intended meaning here: the field orders a ledger by when each operation began, and
the total order the API promises is `(created_at, id)`, never `created_at` alone.
It is not an exact commit timestamp and the API does not claim one.

### Read consistency

A `user` query runs all of its aggregates inside one `REPEATABLE READ`
transaction. Balance, available and monthly statistics are three aggregates over
the same ledger; run as independent statements, a write landing between them would
produce a payload whose balance disagrees with its own history. One snapshot
prevents that, and it is enforced by structure rather than convention: field
resolvers never open their own transaction, they read the object the root built.

## Actual seeded query responses

The three responses below are the **actual** HTTP bodies returned by the
assessment query against a freshly seeded database, through nginx. They are not
illustrations: `tests/wallet/wallet.e2e.test.mjs` re-checks every number against an
independent oracle, and no mutation test ever writes to this database.

Baseline verified before capture: **10 users, 19 accounts, 70 transactions,
0 wallet_operations**.

### Alice

<details open>
<summary>Alice - 4 accounts, 7 monthly-statistic rows</summary>

```json
{
  "data": {
    "user": {
      "name": "Alice",
      "accounts": [
        {
          "currency": "USD",
          "balance": "5723.68",
          "available": "5423.68",
          "transactions": [
            {
              "amount": "2500.10",
              "createdAt": "2025-12-15T09:00:00.000Z"
            },
            {
              "amount": "0.10",
              "createdAt": "2026-01-02T10:00:00.000Z"
            },
            {
              "amount": "0.20",
              "createdAt": "2026-01-02T10:05:00.000Z"
            },
            {
              "amount": "-45.67",
              "createdAt": "2026-01-05T18:00:00.000Z"
            },
            {
              "amount": "-45.67",
              "createdAt": "2026-01-06T03:00:00.000Z"
            },
            {
              "amount": "-1000.00",
              "createdAt": "2026-01-10T12:00:00.000Z"
            },
            {
              "amount": "2500.10",
              "createdAt": "2026-01-15T09:00:00.000Z"
            },
            {
              "amount": "-199.99",
              "createdAt": "2026-01-20T14:00:00.000Z"
            },
            {
              "amount": "50.00",
              "createdAt": "2026-01-25T11:00:00.000Z"
            },
            {
              "amount": "-20.00",
              "createdAt": "2026-01-31T23:59:59.999Z"
            },
            {
              "amount": "0.30",
              "createdAt": "2026-02-01T00:00:00.000Z"
            },
            {
              "amount": "-12.34",
              "createdAt": "2026-02-01T04:30:00.000Z"
            },
            {
              "amount": "49.99",
              "createdAt": "2026-02-03T11:00:00.000Z"
            },
            {
              "amount": "-33.33",
              "createdAt": "2026-02-10T10:00:00.000Z"
            },
            {
              "amount": "-33.33",
              "createdAt": "2026-02-11T10:00:00.000Z"
            },
            {
              "amount": "-33.33",
              "createdAt": "2026-02-12T10:00:00.000Z"
            },
            {
              "amount": "-150.00",
              "createdAt": "2026-02-14T10:00:00.000Z"
            },
            {
              "amount": "75.25",
              "createdAt": "2026-02-15T10:00:00.000Z"
            },
            {
              "amount": "-1100.00",
              "createdAt": "2026-02-20T12:00:00.000Z"
            },
            {
              "amount": "100.00",
              "createdAt": "2026-02-28T22:00:00.000Z"
            },
            {
              "amount": "-300.00",
              "createdAt": "2026-03-05T10:00:00.000Z"
            },
            {
              "amount": "-80.00",
              "createdAt": "2026-03-06T10:00:00.000Z"
            },
            {
              "amount": "-64.50",
              "createdAt": "2026-03-07T10:00:00.000Z"
            },
            {
              "amount": "-25.00",
              "createdAt": "2026-03-08T10:00:00.000Z"
            },
            {
              "amount": "-25.00",
              "createdAt": "2026-03-09T10:00:00.000Z"
            },
            {
              "amount": "1000.00",
              "createdAt": "2026-03-10T10:00:00.000Z"
            },
            {
              "amount": "2500.10",
              "createdAt": "2026-03-12T09:00:00.000Z"
            },
            {
              "amount": "500.00",
              "createdAt": "2026-03-20T12:00:00.000Z"
            },
            {
              "amount": "200.00",
              "createdAt": "2026-04-01T12:00:00.000Z"
            },
            {
              "amount": "-9.97",
              "createdAt": "2026-12-01T08:00:00.000Z"
            }
          ]
        },
        {
          "currency": "USD",
          "balance": "501.23",
          "available": "301.23",
          "transactions": [
            {
              "amount": "1000.00",
              "createdAt": "2026-01-10T12:00:00.000Z"
            },
            {
              "amount": "1.23",
              "createdAt": "2026-02-01T00:00:01.000Z"
            },
            {
              "amount": "-500.00",
              "createdAt": "2026-03-20T12:00:00.000Z"
            },
            {
              "amount": "-200.00",
              "createdAt": "2026-04-01T12:00:00.000Z"
            }
          ]
        },
        {
          "currency": "EUR",
          "balance": "972.62",
          "available": "972.62",
          "transactions": [
            {
              "amount": "1012.00",
              "createdAt": "2026-02-20T12:00:00.000Z"
            },
            {
              "amount": "-19.99",
              "createdAt": "2026-02-22T10:00:00.000Z"
            },
            {
              "amount": "-19.99",
              "createdAt": "2026-02-23T10:00:00.000Z"
            },
            {
              "amount": "-19.99",
              "createdAt": "2026-02-24T10:00:00.000Z"
            },
            {
              "amount": "19.99",
              "createdAt": "2026-03-03T10:00:00.000Z"
            },
            {
              "amount": "0.70",
              "createdAt": "2026-03-25T10:00:00.000Z"
            },
            {
              "amount": "-0.10",
              "createdAt": "2026-03-26T10:00:00.000Z"
            },
            {
              "amount": "-500.00",
              "createdAt": "2026-04-02T10:00:00.000Z"
            }
          ]
        },
        {
          "currency": "GBP",
          "balance": "0.00",
          "available": "0.00",
          "transactions": []
        }
      ],
      "monthlyStats": [
        {
          "month": "2025-12",
          "income": "2500.10",
          "expense": "0.00",
          "count": 1
        },
        {
          "month": "2026-01",
          "income": "2550.40",
          "expense": "265.66",
          "count": 7
        },
        {
          "month": "2026-02",
          "income": "1012.00",
          "expense": "59.97",
          "count": 4
        },
        {
          "month": "2026-02",
          "income": "226.77",
          "expense": "1212.33",
          "count": 10
        },
        {
          "month": "2026-03",
          "income": "20.69",
          "expense": "0.10",
          "count": 3
        },
        {
          "month": "2026-03",
          "income": "2500.10",
          "expense": "64.50",
          "count": 2
        },
        {
          "month": "2026-12",
          "income": "0.00",
          "expense": "9.97",
          "count": 1
        }
      ]
    }
  }
}
```
</details>


### Bob

<details open>
<summary>Bob - 3 accounts, 6 monthly-statistic rows</summary>

```json
{
  "data": {
    "user": {
      "name": "Bob",
      "accounts": [
        {
          "currency": "USD",
          "balance": "620.57",
          "available": "560.57",
          "transactions": [
            {
              "amount": "1800.00",
              "createdAt": "2026-01-15T09:00:00.000Z"
            },
            {
              "amount": "-250.00",
              "createdAt": "2026-01-20T10:00:00.000Z"
            },
            {
              "amount": "125.00",
              "createdAt": "2026-02-02T10:00:00.000Z"
            },
            {
              "amount": "150.00",
              "createdAt": "2026-02-14T10:00:00.000Z"
            },
            {
              "amount": "-75.25",
              "createdAt": "2026-02-15T10:00:00.000Z"
            },
            {
              "amount": "-500.00",
              "createdAt": "2026-02-18T12:00:00.000Z"
            },
            {
              "amount": "-88.88",
              "createdAt": "2026-03-01T07:59:59.999Z"
            },
            {
              "amount": "-400.00",
              "createdAt": "2026-03-10T10:00:00.000Z"
            },
            {
              "amount": "-0.10",
              "createdAt": "2026-03-15T10:00:00.000Z"
            },
            {
              "amount": "-0.10",
              "createdAt": "2026-03-16T10:00:00.000Z"
            },
            {
              "amount": "-0.10",
              "createdAt": "2026-03-17T10:00:00.000Z"
            },
            {
              "amount": "-60.00",
              "createdAt": "2026-03-18T10:00:00.000Z"
            },
            {
              "amount": "10.00",
              "createdAt": "2026-03-19T10:00:00.000Z"
            },
            {
              "amount": "400.00",
              "createdAt": "2026-04-05T10:00:00.000Z"
            },
            {
              "amount": "-400.00",
              "createdAt": "2026-04-20T10:00:00.000Z"
            }
          ]
        },
        {
          "currency": "EUR",
          "balance": "309.40",
          "available": "309.40",
          "transactions": [
            {
              "amount": "460.00",
              "createdAt": "2026-02-18T12:00:00.000Z"
            },
            {
              "amount": "-200.00",
              "createdAt": "2026-02-19T10:00:00.000Z"
            },
            {
              "amount": "50.00",
              "createdAt": "2026-03-01T10:00:00.000Z"
            },
            {
              "amount": "-0.70",
              "createdAt": "2026-03-25T10:00:00.000Z"
            },
            {
              "amount": "0.10",
              "createdAt": "2026-03-26T10:00:00.000Z"
            }
          ]
        },
        {
          "currency": "EUR",
          "balance": "150.00",
          "available": "116.67",
          "transactions": [
            {
              "amount": "200.00",
              "createdAt": "2026-02-19T10:00:00.000Z"
            },
            {
              "amount": "-50.00",
              "createdAt": "2026-03-01T10:00:00.000Z"
            },
            {
              "amount": "-33.33",
              "createdAt": "2026-03-02T10:00:00.000Z"
            },
            {
              "amount": "100.00",
              "createdAt": "2026-03-04T10:00:00.000Z"
            }
          ]
        }
      ],
      "monthlyStats": [
        {
          "month": "2026-01",
          "income": "1800.00",
          "expense": "250.00",
          "count": 2
        },
        {
          "month": "2026-02",
          "income": "460.00",
          "expense": "0.00",
          "count": 1
        },
        {
          "month": "2026-02",
          "income": "125.00",
          "expense": "575.25",
          "count": 3
        },
        {
          "month": "2026-03",
          "income": "0.10",
          "expense": "0.70",
          "count": 2
        },
        {
          "month": "2026-03",
          "income": "10.00",
          "expense": "489.18",
          "count": 6
        },
        {
          "month": "2026-04",
          "income": "400.00",
          "expense": "400.00",
          "count": 2
        }
      ]
    }
  }
}
```
</details>


### Charlie

<details open>
<summary>Charlie - 2 accounts, 3 monthly-statistic rows</summary>

```json
{
  "data": {
    "user": {
      "name": "Charlie",
      "accounts": [
        {
          "currency": "USD",
          "balance": "1047.23",
          "available": "1047.23",
          "transactions": [
            {
              "amount": "1000.00",
              "createdAt": "2026-01-01T01:00:00.000Z"
            },
            {
              "amount": "250.00",
              "createdAt": "2026-01-20T10:00:00.000Z"
            },
            {
              "amount": "-77.77",
              "createdAt": "2026-01-22T10:00:00.000Z"
            },
            {
              "amount": "-125.00",
              "createdAt": "2026-02-02T10:00:00.000Z"
            },
            {
              "amount": "-120.00",
              "createdAt": "2026-02-05T10:00:00.000Z"
            },
            {
              "amount": "-120.00",
              "createdAt": "2026-02-06T10:00:00.000Z"
            },
            {
              "amount": "120.00",
              "createdAt": "2026-03-02T10:00:00.000Z"
            },
            {
              "amount": "-5000.00",
              "createdAt": "2026-03-03T10:00:00.000Z"
            }
          ]
        },
        {
          "currency": "GBP",
          "balance": "0.00",
          "available": "0.00",
          "transactions": [
            {
              "amount": "300.00",
              "createdAt": "2026-03-04T10:00:00.000Z"
            },
            {
              "amount": "300.00",
              "createdAt": "2026-03-05T10:00:00.000Z"
            }
          ]
        }
      ],
      "monthlyStats": [
        {
          "month": "2026-01",
          "income": "1250.00",
          "expense": "77.77",
          "count": 3
        },
        {
          "month": "2026-02",
          "income": "0.00",
          "expense": "245.00",
          "count": 2
        },
        {
          "month": "2026-03",
          "income": "120.00",
          "expense": "0.00",
          "count": 1
        }
      ]
    }
  }
}
```
</details>


The nine seeded balances these responses contain:

| User | Account | Currency | Balance | Available |
| --- | --- | --- | --- | --- |
| Alice | 101 | USD | 5723.68 | 5423.68 |
| Alice | 102 | USD | 501.23 | 301.23 |
| Alice | 103 | EUR | 972.62 | 972.62 |
| Alice | 104 | GBP | 0.00 | 0.00 |
| Bob | 201 | USD | 620.57 | 560.57 |
| Bob | 202 | EUR | 309.40 | 309.40 |
| Bob | 203 | EUR | 150.00 | 116.67 |
| Charlie | 301 | USD | 1047.23 | 1047.23 |
| Charlie | 302 | GBP | 0.00 | 0.00 |

## Testing

| Suite | Command | What it covers | Needs |
| --- | --- | --- | --- |
| Host (unit + GraphQL e2e) | `npm test` | Money scalar, pagination, retry classification, Alice/Bob/Charlie, fragments, aliases, merged selections, both replicas, introspection/landing-page coupling, runtime image contents | a running stack |
| Database | `npm run test:db` | Ledger semantics, holds, monthly statistics, every migration from empty, the schema upgrade paths, schema drift | only Docker |
| Mutation | `npm run test:mutation` | Deposit/withdraw/transfer, validation, idempotency, immutable replay, concurrency, read consistency, induced lock timeout and deadlock | only Docker |
| All | `npm run test:all` | the three above | Docker + a stack |

Measured on this commit: **64 host, 33 database, 55 mutation - 152 passing, 0
failing, 0 skipped.** `npm run test:all` runs all three in sequence.

**Prerequisites, precisely:**

- `npm run test:db` and `npm run test:mutation` need **Docker only**. Each creates
  its own throwaway PostgreSQL (`test:db`: a PID-named container with tmpfs storage
  and a cleanup trap; `test:mutation`: its own Compose project with a tmpfs
  database and two separately addressed replicas). Neither touches the development
  database, and neither requires `make up` first.
- `npm test` needs a **running stack**, because it asserts properties of the
  deployment. `HTTP_PORT=3100 make up` then `HTTP_PORT=3100 npm test` if 3000 is
  taken.
- `npm ci` must have run: the suites import compiled output from `dist/`, and
  `pretest` rebuilds it.
- `tests/health/image-contents.test.mjs` inspects the `wallet-backend-app:local`
  image. It **skips** rather than fails when that image has not been built, so a
  fresh clone can run `npm test` before `make up` has ever run.
- `npm run lint` never modifies files. `npm run lint:fix` is the mutating variant,
  kept separate so release verification cannot rewrite what it checks.

Two properties of the test design are worth knowing:

- **The expected numbers are not computed by the code under test.**
  `tests/fixtures/seed-expectations.json` came from an independent Python
  `Decimal` calculation over the seed SQL. If the implementation and the fixture
  disagree, the fixture is the authority.
- **Concurrency is proven across processes, not through nginx.** The mutation suite
  gives each replica its own loopback port and reads `X-Instance-Id`, so a test can
  assert that two simultaneous requests really reached two different processes
  rather than assuming a proxy balanced them.

## Operational notes

`GET /health` reports whether this replica can reach the database and returns
`503` with `"status": "degraded"` when `SELECT 1` fails, so a replica that lost its
database is taken out of service instead of answering GraphQL requests it cannot
fulfil. Every response, including `/graphql`, carries an `X-Instance-Id` header
naming the replica that served it.

The database lives in the named volume `wallet_db-data` and survives `make down`
and `docker compose down`. Only `make reset` removes it, and only after an explicit
confirmation phrase.

nginx is configured with `proxy_connect_timeout 1s`, `resolver ... valid=2s` and
`proxy_next_upstream_tries 3`, so a stopped replica costs roughly one request in
forty to eighty rather than a hard failure on every dial. That is a mitigation, not
a guarantee; the measured behaviour and its structural cause are documented in
[`docs/verification.md`](docs/verification.md).

## Known limitations

- **No authentication or authorization.** Anyone who can reach this API can read
  any user's balances and **mutate any account**. This is an assessment build: do
  not expose it as a public financial service without authentication, per-user
  authorization, rate limiting and deployment-specific security controls. An
  idempotency key is not a credential and grants no authority.
- **Money movement is simulated.** `deposit` and `withdraw` write ledger rows.
  They do not talk to a bank, a card network or a payment processor, and nothing
  here settles real funds.
- **The concurrency guarantee covers this API, not the database.** Correctness
  under concurrent application writes depends on every writer taking the account
  locks in ascending id order before reading a balance. A migration script, a
  manual `psql` session, or a future service that writes to `transactions` without
  following that protocol can still produce balances this API would not have
  produced. **Arbitrary privileged SQL modifications are outside the guarantees of
  the API**; the constraints in the schema bound what a careless writer can create,
  but they do not validate an arbitrary writer's intent.
- **No automatic retry of a caller's request.** A serialisation failure or deadlock
  is retried inside the service (twice, with jitter), but a network timeout is the
  caller's to retry, and it must reuse the same idempotency key, which is exactly
  why the key is mandatory.
- **Idempotency records never expire.** No deletion or TTL is implemented; a
  production deployment would need a retention policy.
- **A replica stop costs roughly one request in 40-80**, as an nginx `504`,
  measured and documented under "Operational notes", not eliminated.
- **Offsets, not cursors.** Deep pagination re-scans; at this data size that is
  immaterial, and a cursor would complicate the contract for no benefit here.
- **`monthlyStats` without `currency` is ambiguous** when a user holds accounts in
  several currencies, because several rows can share a month. The field is optional
  only because the assessment query does not request it.
- **The hold lifecycle is a stated assumption**, not a payment-industry rule: one
  direct child settles one hold, and settlement is not recursive.
- **No exchange rates and no cross-currency totals**, by design.
- **Request cost scales with the query document, not the response size.** The body
  limit is 64 kB and pagination is capped at 200 rows per account, but GraphQL
  aliases multiply work: a single document can name the same field hundreds of
  times. Measured on this stack, **a 61,512-byte document carrying 800 aliased
  `user { accounts }` selections is answered in well under a second**; selections
  are served from batched loads, so the cost is not one round trip per alias. A
  1,200-alias document is 92,512 bytes and is refused with HTTP 413 before any
  resolver runs. There is no depth limit, alias limit or query-cost analyser. The
  64 kB body cap and the per-account page cap bound the damage; a public deployment
  should add GraphQL depth/cost limiting and rate limiting before exposing this
  endpoint. The assessment query itself is 156 bytes and nowhere near any of these
  bounds.
- **Introspection is on in the local stack and off by default in the
  application.** `GRAPHQL_INTROSPECTION` drives both introspection and the Sandbox
  landing page so they cannot disagree. Leaving it on in a public deployment hands
  out a complete schema to an unauthenticated caller.
- **No rate limiting, no TLS, no monitoring, no audit log.** All are deployment
  concerns this assessment does not implement; a real service needs all four.
- **Dependency advisories are present and are not claimed to be absent.**
  `npm audit` reports five advisories against this tree (three high, two low). All
  five are in build and development tooling - the Prisma CLI, `@prisma/config`, its
  `effect` dependency, `@nestjs/cli` and `minimatch` - and none of those packages is
  present in the runtime image, which is built from a pruned production tree and
  checked by `tests/health/image-contents.test.mjs`. One advisory previously
  affected the runtime path; it is resolved by a pinned `@graphql-tools/utils`
  override in `package.json`, not by suppressing the report. The remaining
  advisories are compile-time and CI-time exposure, not a runtime exposure, and
  they are listed here rather than described as "zero vulnerabilities".

## Design decisions

[`DECISIONS.md`](DECISIONS.md) records each significant decision with what was
implemented, why it is technically appropriate, the alternatives considered and the
trade-offs accepted. Historical operational detail - the nginx replica-failure
measurements, the template defects and how they were fixed - is in
[`docs/verification.md`](docs/verification.md).
