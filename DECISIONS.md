# Decisions

An engineering decision record. Each section states **what was implemented**
(with the source or migration that contains it), **why it is technically
appropriate**, the **alternatives considered**, and the **trade-offs accepted**.

## Money type

Chosen: `Decimal` mapped to PostgreSQL `NUMERIC(18, 2)`
(`prisma/schema.prisma`, migration `20261208210000_exact_money_constraints_indexes`),
serialised over GraphQL as a decimal string with exactly two fractional digits by
the `Money` scalar (`src/common/scalars/money.scalar.ts`).

The template used `Float` / `DOUBLE PRECISION`. That is wrong for money: 0.10 has
no exact binary representation, so `0.1 + 0.2 = 0.30000000000000004`, and the error
compounds in the sum that produces a balance. `Int` cannot carry the fractional
part. `NUMERIC(18,2)` plus a string scalar keeps every amount exact end to end, and
the conversion migration refuses to run rather than round if any historical row
cannot be represented.

Trade-off: strings are less convenient for a client than numbers, and every
consumer must parse them as decimals. That is the cost of not losing cents.

With the template's `Float` the README responses would not read `5723.68`. A binary
double cannot hold 0.10 exactly, so a sum such as 0.10 + 0.20 renders
`0.30000000000000004`, and a balance accumulated from such sums serialises with a long
fractional tail instead of two digits.

## Primary keys and seed data

Chosen: `SERIAL` ids, seeded with explicit ids in
`prisma/migrations/20261201132417_data/migration.sql`. The seed never advanced the
sequences, so the first insert without an explicit id failed with
`duplicate key value violates unique constraint "users_pkey"`.

Migration `20261208210000_exact_money_constraints_indexes` repairs all three
sequences with `setval(..., GREATEST(max(id), last_value), ...)`, which never moves a
sequence backwards, and `is_called = false` for an empty table so the next value is
1. `tests/migration/migration.test.mjs` starts from a database at the original
schema, with the sequence behind the data, applies the migration, and confirms
generated ids no longer collide.


## Balance and available

Chosen: both derived in SQL, never stored (`src/wallet/wallet.repository.ts`).

```
balance   = SUM(COMPLETED incoming) - SUM(COMPLETED outgoing)
available = balance - SUM(active outgoing HELD)
```

An outgoing `HELD` row is active while it has **no direct child** that is
`COMPLETED` or `FAILED`. A capture, a partial capture and a failed settlement all
close the hold; the settlement row then affects `balance` on its own status. This is
a one-shot settlement assumption, stated as such, not a universal payment rule;
settlement is deliberately not recursive.

No stored balance column and no in-memory cache: a derived value cannot drift from
the ledger, and two replicas cannot disagree about a cache.

Trade-off: every read aggregates over the ledger. At this data size that is
immaterial; at scale it needs a materialised view or a maintained balance with a
reconciliation job.

Worked example from the seeded data, account 101. `balance` is 5723.68 and
`available` is 5423.68. Four of its outgoing rows are `HELD` - 45.67, 300.00, 80.00 and
25.00 - but three of them have a direct child that closed them: a COMPLETED 45.67, a
partial capture COMPLETED 64.50 against the 80.00, and a FAILED 25.00. Only the 300.00
has no child, so only that one is active and `available` is 5723.68 - 300.00. The parent
link, not the status alone, is what decides whether a hold still withholds funds.

## Monthly stats

Chosen: computed in SQL, grouped by **UTC calendar month and currency**
(`MONTHLY_STATS_SQL` in `src/wallet/wallet.repository.ts`).

- `to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM')` - the
  `AT TIME ZONE 'UTC'` is what makes the boundary UTC rather than the server's
  timezone. Without it, transaction 10 (`2026-01-31T23:59:59.999Z`) would land in
  February on any host east of UTC.
- Only `COMPLETED` rows, and only **external** ones: a transaction whose two
  endpoints belong to the same user is an internal transfer and is excluded from the
  amounts *and* the count.
- Refunds and reversals count in the month they occur, in the direction they move;
  past months are not rewritten. Chargebacks are not modelled as their own kind: one
  would arrive as an ordinary external row and count in the month it is recorded.
- **Currencies are never summed.** USD 100 and EUR 100 are not 200 of anything, and
  no exchange rates are invented. Each row carries its own `currency`.

Trade-off: the grouping key is `(month, currency)`, so a client that omits
`currency` gets several rows per month that cannot be told apart. The alternative,
summing across currencies, would produce a number that means nothing.


## Mutations and concurrency

Chosen: database-level row locking inside `prisma.$transaction` - a
`SELECT ... FOR UPDATE` on the account rows, ordered by ascending id, read-then-insert
while the lock is held. No in-process locks and no in-memory cache: two replicas
share one database and nginx does not pin a client to a replica.

Implemented in `src/wallet/wallet-mutation.service.ts` and
`src/wallet/wallet-operation.repository.ts`. Isolation is **READ COMMITTED**, not
REPEATABLE READ. The locking statement and the balance aggregate are two separate
statements on purpose: under READ COMMITTED the second one takes a fresh snapshot,
so a transaction that waited on a lock sees the ledger row the holder committed.
Under REPEATABLE READ it would evaluate the balance against the snapshot taken before
the wait, and two withdrawals of 80.00 from a 100.00 account could both be approved.
`tests/mutation/concurrency.test.mjs` proves this by holding the lock from a raw
transaction, committing a competing row, releasing, and asserting the waiting
withdrawal is refused; switching the isolation level to REPEATABLE READ makes that
test fail.

Locks are taken in ascending account id order in a single statement
(`ORDER BY id ... FOR UPDATE`), so a transfer A->B and a transfer B->A request the
same locks in the same order and cannot deadlock on each other. Serialisation
failures and deadlocks (SQLSTATE 40001 / 40P01) are retried at most twice with
jitter; permanent validation failures never are.

Trade-off: the protocol is cooperative. A writer that does not take the locks, such
as a migration or a manual `psql` session, is outside it. The API's guarantees cover
operations issued through the API.


## Money input and serialisation

Chosen: **strings only on input, exact output, no rounding anywhere.**

The scalar previously accepted JavaScript numbers by converting them with
`String(value)` and trimmed surrounding whitespace. Both were removed. A JSON number
has already been rounded to a double before the server parses it -
`9999999999999999.99` arrives as `10000000000000000` - so accepting a number means
accepting precision that is already gone. `parseValue` now refuses any non-string,
`parseLiteral` refuses `INT` and `FloatValue` nodes, and whitespace is a rejection
rather than a convenience. The string is length-bounded before `Decimal` is
constructed, so an adversarial payload never reaches the parser.

On output, `serializeMoney` used to call `toFixed(2)` on every value, which silently
turned `0.005` into `"0.01"`. It now requires at most two fractional digits and
throws otherwise. It deliberately does **not** apply the 16-integer-digit cap that
input enforces: `balance` and `income` are `SUM`s over `NUMERIC`, which PostgreSQL
allows to exceed the precision of their inputs, and refusing them would turn an exact
aggregate into a 500.

## Finite monetary values

Chosen: keep `amount > 0`, add explicit exclusions for `NaN`, `Infinity` and
`-Infinity` (migration `20261208230000_finite_amounts_and_created_at_default`).

`CHECK (amount > 0)` reads as sufficient and is not: PostgreSQL's `NUMERIC` accepts
`NaN`, and `NaN` compares **greater than** every ordinary numeric value, so the old
constraint accepted it. `Infinity` also passes `> 0`. A single such row makes every
aggregate touching that account `NaN` for ever. `NaN` is rejected by the constraint;
`Infinity` and `-Infinity` are rejected a layer earlier by `NUMERIC(18,2)` itself,
which overflows on assignment. The test asserts the mechanism that actually fires in
each case rather than pretending one of them is the other.

The `created_at` column also gained `DEFAULT now()`, so the timestamp on a new ledger
row is the database server's clock rather than the application's.

Trade-off: `NUMERIC` accepts more values than the application model does, so the
constraints duplicate part of the application's validation. That duplication is
deliberate: the database is the only component every writer shares.

## Idempotency

Chosen: a `wallet_operations` table, claimed with
`INSERT ... ON CONFLICT (key) DO NOTHING RETURNING key` inside the same transaction
as the ledger row.

The claim is decided by the primary key, not by a read-then-write: two replicas
racing on the same key cannot both see "absent" and both insert. If the insert
returns a row, this transaction owns the key and continues; if it returns nothing, a
**separate** `SELECT` under READ COMMITTED reads the committed record, compares
fingerprints, and either replays the original operation or returns
`IDEMPOTENCY_CONFLICT`. Catching a unique-violation inside an aborted transaction and
then querying in it would fail - PostgreSQL refuses further statements after an error
- which is why the conflict is handled at insert time rather than as an exception.

The request identity is `SHA-256(type|from|to|amount.toFixed(2))`. It is not derived
from the GraphQL text: aliases, field order and formatting must not change what "the
same operation" means, and `"10"`, `"10.0"` and `"10.00"` are one amount. The ledger
row and the completed claim commit together, so a committed claim always points at a
transaction that exists; a failure after the ledger insert rolls both back and leaves
the key reusable.

The completion columns are constrained as a pair. `wallet_operations_completion_complete`
requires that `transaction_id` and `currency` are either **both null** (a claim in
flight) or **both set** (a successful operation), so a half-completed claim cannot be
committed by any writer that goes through the schema. `transaction_id` is nullable in
the Prisma model only because Prisma cannot express "set later in the same
transaction"; the application never commits a null one.

Failure semantics: only successful operations persist. An insufficient-funds or
validation failure rolls the claim back, so the caller may retry the same key after
fixing the cause. Successful records are never deleted or expired in this assessment.

Trade-off: the key namespace is global, because an unauthenticated API has no
principal to scope it to. An authenticated deployment would scope keys per user, or
two users choosing `transfer-1` would collide. Records also grow without bound; a
real deployment needs a retention policy.

## Retry and error classification

Chosen: a structural classifier (`src/wallet/domain/retry-policy.ts`) that reads the
PostgreSQL SQLSTATE out of Prisma's error metadata, and three outcomes rather than
two.

The previous classifier looked for `P2034` and for the English text `deadlock
detected`. Measured against this stack (Prisma 7.10.1, `@prisma/adapter-pg`,
PostgreSQL 18.7), a deadlock is not `P2034`: it is `P2010` with the real code at
`meta.driverAdapterError.cause.originalCode === '40P01'`. Message matching worked by
accident and would stop working the moment `lc_messages` changed.
`tests/wallet/retry-policy.test.mjs` uses error objects captured from that stack,
including one with a deliberately misleading message, so the test fails if the shape
changes.

The three outcomes separate two things that used to be one:

| Class | Examples | Behaviour |
| --- | --- | --- |
| retryable | 40001, 40P01, P2034, the `P2028` variants where Prisma rejects before sending `COMMIT` | replay the whole transaction, at most twice, same key |
| unavailable | an evicted connection, a pool wait, a lock or statement timeout | **not** replayed; the client gets `OPERATION_TEMPORARILY_UNAVAILABLE` |
| internal | unique, check and FK violations, anything unrecognised | `INTERNAL_SERVER_ERROR`, details logged, never returned |

A retryable failure is one PostgreSQL guarantees was rolled back, so replaying the
whole transaction with the same key is safe. An unavailable failure does not say
whether a commit landed, so it is not replayed automatically; the client retries with
the same key, which is safe either way because a committed first attempt replays as
itself.

Alternatives: retry everything transient-looking (replays operations whose commit
outcome is unknown - the one thing the idempotency key exists to prevent at the
client layer, reintroduced at the server layer); retry nothing (a deadlock becomes a
500 for a request that would have succeeded on a second attempt). Both bounded retry
counts are two on top of the first attempt, with jittered backoff.

## Immutable replay results

Chosen: store the operation's currency on the claim
(`wallet_operations.currency`, migration `20261209090000_immutable_operation_results`)
and read it back on replay instead of joining `accounts`.

The documented guarantee is that an idempotent replay returns the **original
operation**. Deriving the currency from the current account row makes that true only
while account metadata never changes - true today, because no API edits an account's
currency, and false the moment one exists. Capturing the currency from the locked
rows at completion makes the guarantee a property of the record. The value is written
in the same statement group as the ledger insert and the claim completion, so it
cannot be missing on a committed row. The same migration changes the ledger foreign
key from `ON DELETE SET NULL` to `ON DELETE RESTRICT`, so a successful operation's
ledger row cannot be deleted out from under it.

Existing rows are backfilled from the account join, which is exactly the answer they
produced before, so an upgrade changes no replay result.
`tests/mutation/idempotency.test.mjs` changes an account's currency under the
application and asserts the replay still reports the original.

Alternatives: a full response document (rejected: duplicates data the ledger already
holds and drifts from the schema); a currency snapshot table (more machinery for one
column); refusing account currency changes by convention (not a guarantee, a hope).

## Transfer representation

Chosen: one `transactions` row per transfer, with both `account_from` and `account_to`
set.

A double-entry system would write a debit row and a credit row and reconcile them.
This ledger already stores both endpoints on one row, which makes the two sides atomic
by construction: there is no state in which only half a transfer exists. It also means
history is one row per account view, with the sign applied by the query rather than by
the writer.

Trade-off: a multi-leg transfer or a cross-currency transfer would need more rows, and
this representation has no place to put an exchange rate. Neither is in scope.

## Nested data in GraphQL

Chosen: selection-aware loading driven by the GraphQL selection set, with all
aggregates computed in SQL inside one REPEATABLE READ transaction
(`src/wallet/domain/selection.ts`, `src/wallet/wallet.service.ts`).

The root resolver reads the selection set - including aliases, fragment spreads,
inline fragments and `@skip`/`@include` - and loads only what is reachable from it.
Measured data statements per request:

| Query | Statements |
| --- | --- |
| `user { name }` | 1 |
| `user { accounts { balance available } }` | 3 |
| `user { monthlyStats { ... } }` | 2 |
| the full assessment query | 5 |
| the full query without `transactions` | 4 |

The count is flat in the number of accounts: one balance aggregate covers every
account, one history query covers every account's page. Two aliases of `transactions`
with different `limit` each get their own page from the same preloaded set.

Snapshot consistency: every read happens inside one `REPEATABLE READ` transaction, so
balance, available and statistics are mutually consistent. Field resolvers never open
their own transaction - they read the object built by the root - which is what makes
that claim true rather than aspirational.

Trade-off: the loader must understand selection sets, which is more code than
`include`-everything. The alternative is either over-fetching or the N+1 pattern that
the template's guidance recommended.


## Database constraints and indexes

Chosen: constraints that hold within a single row, and indexes that match the query
shapes (`20261208210000_exact_money_constraints_indexes`).

Constraints: `amount > 0`, at least one endpoint present, no self-transfer,
`currency ~ '^[A-Z]{3}$'`, and a **case-sensitive** unique index on `users.name`.

Deliberately **not** added: a non-negative balance constraint (cross-table, and the
seed legitimately derives negative balances for external counterparties), and a unique
`(user_id, currency)` (Alice and Bob each hold two USD accounts).

Indexes, each tied to one query: `users_name_key` for exact lookup;
`accounts_user_id_id_idx` for a user's accounts in id order; `(account_from,
created_at, id)` and `(account_to, created_at, id)` for the two sides of an account's
ordered history; `(parent_id, status)` for hold settlement; `(status, created_at)` for
the monthly window.

Observed plans at the seeded 70 rows use sequential scans with a small in-memory sort -
correct for that size, and stated as such rather than claiming the optimizer chooses
an index it should not.

Trade-off: constraints that span tables, such as a non-negative balance, are not
enforced. They cannot be expressed as a row check, and a trigger would add a second
place where financial rules live.

## Read consistency

Chosen: one `REPEATABLE READ` transaction per `user` query
(`WalletService.readUser`).

Balance, available and monthly statistics are three aggregates over the same ledger.
Run as independent statements, a write landing between them yields a payload whose
balance disagrees with its own history. REPEATABLE READ gives every statement one
snapshot.

The guarantee depends on the queries actually sharing the transaction, so the
resolvers are deliberately thin: they read the object the root built and never open
their own. Independent nested transactions would make the claim false.

Two tests in `tests/mutation/concurrency.test.mjs` hold the claim to that. The
deterministic one stalls a reader on its first statement by holding `ACCESS
EXCLUSIVE` on `users`, commits a deposit from the other replica underneath it, then
releases: the response must still describe the pre-deposit balance, available and
income, and a fresh read afterwards must show the deposit. The second runs 40 readers
against 25 concurrent deposits and asserts that balance and income move together
inside every single response. Switching the read side to READ COMMITTED makes the
deterministic test fail.

Trade-off: a long read transaction holds a snapshot and can delay vacuum. At this
query cost that is negligible; a reporting workload would need a different strategy.

## Pagination

Chosen: bounded offset pagination, `transactions(limit: Int = 100, offset: Int = 0)`,
limit 1..200, validated and applied in SQL per account.

An out-of-range limit is an error, not a clamp: a caller that asks for 10 000 rows and
silently receives 200 cannot tell whether it has the whole history. Ordering is
`(created_at ASC, id ASC)`; the id tie-breaker makes pagination over same-millisecond
rows deterministic.

Offset pagination is a deliberate simplification - a very deep offset re-scans. At
this data size that is immaterial, and a cursor would complicate a contract that
currently fits on one line.

## Database initialization

Chosen: one dedicated one-shot `migrate` service (`docker-compose.yml`, Dockerfile
target `migrate`) running `prisma migrate deploy`. It waits for the database
healthcheck and exits 0; both application replicas declare
`depends_on: migrate: condition: service_completed_successfully`, so no replica starts
before the schema is ready and exactly one process writes migrations per startup.
Verified: the first attempt failed and both replicas were correctly held back.

The service runs again on every subsequent `docker compose up`. It does not re-apply
anything: Prisma records applied migrations in `_prisma_migrations`, and
`migrate deploy` applies only what is not recorded there. That table, not the
orchestration, is what makes the operation idempotent - a distinction that matters if
the service is ever started by anything other than Compose.

Trade-off: the migration image keeps the Prisma CLI and is therefore larger than the
runtime image. The alternative, migrating from the application, would put schema
mutation inside a process that is meant to be stateless and replicated.


## Dockerfile

Chosen: multi-stage (`deps` -> `build` -> `prod-deps` -> `runtime`, plus a `migrate`
target). Base images are pinned to `node:24.23.0-alpine3.24`.

The runtime image contains the compiled `dist` (with the generated Prisma client
compiled into it), the production `node_modules`, and the schema and config files that
describe the data contract. It runs as the unprivileged `node` user under `tini`, and
it contains **no Prisma CLI and no TypeScript compiler**. The migration image is a
separate 1.39 GB target that keeps the full toolchain, so the application image does
not have to carry it.

`npm ci --omit=dev` alone was not enough. `@prisma/client` declares `prisma` and
`typescript` as *optional peer* dependencies, and npm installs optional peers, so the
"production" tree carried the whole Prisma CLI (40 MB) and the TypeScript compiler
(24 MB) - 762 MB total for an application that never calls either. `prod-deps` prunes
them explicitly after the install, and `tests/health/image-contents.test.mjs` fails if
they come back. The generated client's runtime (`@prisma/client` and its `runtime/`)
is what the process actually loads, and it stays.

Trade-off: the pruning list is explicit, so a future dependency change can silently
reintroduce a toolchain package. The image-contents test is the guard, and it skips
rather than fails when the image has not been built.

Measured: the runtime image is 509 MB, the migration image 1.39 GB. Startup is
dominated by container start and Node boot, and it tracks host load - on an idle host a
stopped replica answers `/health` in roughly 60-130 ms, and under the load this
repository's own image builds create the same measurement is 0.7-1.9 s. The durable
property is the ordering rather than the number: a replica answers `/health` only once
its database connection is up, and the Compose healthcheck gates nginx on it.

## Template conventions

Chosen: nine conventions replaced, in `.claude/skills/*/SKILL.md`, because each one
conflicted with running two stateless replicas against one database:

1. **`architecture`** - microservices over Nest TCP plus CQRS replaced by a modular
   monolith. A wallet query needs one consistent read of one database; a service split
   adds distributed failure modes and no benefit.
2. **`wallet` amounts** - `number` end to end and `Math.round(x*100)/100` replaced by
   exact `Decimal`; a double cannot represent 0.10.
3. **`wallet` locking** - in-process per-account promise chains replaced by PostgreSQL
   `SELECT ... FOR UPDATE`. The original claimed nginx pins a client to a replica,
   which the nginx configuration does not do, and which would break the moment it did
   not.
4. **`wallet` caching** - the 30 s in-memory balance cache removed. A per-replica
   cache cannot observe the other replica's writes.
5. **`nestjs-graphql`** - `numberScalarMode: 'integer'` removed in favour of an explicit
   monetary scalar; an integer mode silently truncates.
6. **`nestjs-graphql` loading** - "load the whole aggregate with `include`" replaced by
   selection-aware resolvers and database aggregates.
7. **`docker` migrations** - `prisma migrate deploy` in every replica's start command
   replaced by one `migrate` service gated before the replicas.
8. **`docker` image** - single stage replaced by a multi-stage build, so the runtime
   image does not ship the compiler and the Nest CLI.
9. **`prisma` generated client** - committed client replaced by generation during
   install and build, with `src/generated` ignored.

Kept unchanged: strict TypeScript (tightened to `strict: true` with `noImplicitAny`,
`noUncheckedIndexedAccess`), no `any`, English code and docs, immutable historical
migrations, and the `Changelog:` commit trailer.

Also changed: `nestjs` now documents port `3000` (the template said `3917`, which
contradicts `docker-compose.yml` and nginx), and `testing` describes the real test
layout rather than a Jest config `package.json` does not contain.


## Verification is executable

Chosen: `npm test` (`node --test tests/**/*.test.mjs`) runs end-to-end checks against
the stack started by `make up` - `/health` reporting a reachable database,
`X-Instance-Id` agreeing between header and body, the `ping` query through nginx, and
20 requests reaching two distinct replicas. The runner is Node's built-in `node:test`,
so there is no test dependency to pin, and the files are `.mjs` so they need no
compilation.

`AGENTS.md` and `.claude/skills/testing` previously said "the test suite must pass
before a commit" while the repository had no test script and no `tests/` directory. The
rule was aspirational; it is now backed by a suite, and the distribution check was
confirmed to go red when one replica is stopped rather than being a test that cannot
fail.

## Replica failure behaviour

Chosen: `proxy_connect_timeout 1s`, `resolver ... valid=2s` and
`proxy_next_upstream_tries 3` in `nginx.conf`, together with
`proxy_next_upstream error timeout http_502 http_503 http_504`.

A stopped replica's address stays in Docker DNS until the `resolve` interval expires,
and a stopped container's packets are dropped rather than refused, so each dial burns
the full connect timeout. At the default 5 s the dial consumed the whole request and
the client got an HTML 504 with no retry. Shortening the timeout to 1 s fixed most of
it but left roughly one failure in forty, because more than one stale address can be
in the resolution set at once; raising the retry budget to three attempts and
refreshing DNS every 2 s removed the observed failures entirely (200 requests across
five stop/start cycles, zero 504s, zero upstream connect timeouts).

This is a mitigation, not a guarantee. Measured at the final configuration, a replica
stop costs about one failed request in forty to one in eighty, as an HTML 504 from
nginx. The residue is structural: nginx refreshes the resolved peer set every `valid`
interval, which discards `max_fails` ejection state, so a dead address can be
re-offered inside `fail_timeout`. Compose provides no readiness-gated deregistration to
close it; a static upstream or an orchestrator with readiness probes is the way to
eliminate it.

Trade-off: short timeouts and retries add at most one second of latency and can, in
principle, replay an idempotent `GET`. For this API's read traffic that is acceptable;
for a non-idempotent endpoint it would need care.

## Authentication limitations

Chosen: **no authentication and no authorization**, stated explicitly rather than
implied. The assessment does not ask for either, and building a partial identity system
would add surface area without making the API safe.

What that means concretely: anyone who can reach the endpoint can read any user's
accounts, balances and transaction history, and can **mutate any account** - `deposit`,
`withdraw` and `transfer` take an account id and no credential. An idempotency key is a
de-duplication token, not an identity: it prevents a retry from moving money twice and
grants no authority whatsoever.

Two mitigations are in place, and they are deliberately modest:

- nginx publishes on **`127.0.0.1` by default** (`HTTP_BIND`), so the stack is not
  reachable from the local network or, on a cloud host, from the internet.
- The application's own default for `GRAPHQL_INTROSPECTION` is **off**. The Compose
  stack turns it on because a reviewer needs to explore the schema; a real deployment
  leaves it unset.

What a real deployment additionally requires, and this repository does not implement:
authentication, per-user authorization on every field and mutation, TLS termination,
rate limiting, a query-cost limit, secret management, an audit log and monitoring. "It
has an idempotency key" and "it binds to loopback" are not substitutes for any of them.
This is an assessment build that simulates ledger operations; it does not move real
funds.

## Testing strategy

Chosen: three suites with three different prerequisites, because they prove three
different things (`package.json`, `tests/`, `scripts/test-db.sh`).

| Command | What it proves | What it needs |
| --- | --- | --- |
| `npm test` | Host behaviour and the deployment: Money scalar rules, retry classification, GraphQL contract and selections, replica identity, read consistency | a **running stack** (`make up`); honours `HTTP_PORT` |
| `npm run test:db` | SQL semantics on real PostgreSQL: balances, holds, monthly buckets, sequences, every migration from empty, both upgrade paths | **Docker only**; starts and removes its own server |
| `npm run test:mutation` | Cross-process correctness: concurrent withdrawals, opposing transfers, idempotent fan-in, induced lock timeout and deadlock | **Docker only**; its own Compose project with two separately addressed replicas |

The split exists because the properties are genuinely different. A mocked repository
has no row locks, so "two withdrawals of 80.00 from 100.00, one succeeds" cannot be
proven without a real database, and a test that sends both requests through nginx
cannot prove which replica answered - so the mutation harness gives each replica its
own loopback port and reads `X-Instance-Id`.

Isolation is mandatory and structural, not conventional. `test-db.sh` runs its own
PostgreSQL container with tmpfs storage, a name derived from the PID, no published
port, and a trap that removes it on every exit path. `tests/mutation/compose.test.yml`
is a separate Compose project with a tmpfs database. Neither can reach `wallet_db-data`,
and neither requires the working stack to be running. `startStack` tears its own project
down in a `catch`, so a failure during setup does not leave containers behind for the
next run.

`npm run lint` does not modify files. Release verification must never rewrite the code
it is checking, so `--fix` lives behind a separate `lint:fix`.

## Schema introspection

Chosen: one switch, `GRAPHQL_INTROSPECTION`, controlling introspection **and** the
Apollo Sandbox landing page (`src/app.module.ts`, `docker-compose.yml`).

These were previously independent, and disagreed. Apollo disables introspection
automatically when `NODE_ENV=production`, which the container sets, while the landing
page plugin was registered unconditionally - so `GET /graphql` served a Sandbox that
loads and then fails to fetch the schema. Coupling them makes that state
unrepresentable, and `tests/health/health.e2e.test.mjs` asserts the two agree without
hard-coding which way the switch is set.

The application default is **off**: an unauthenticated API should not hand a complete
schema to anyone who can reach it. `docker-compose.yml` sets it to `true` because this
is a local assessment stack published on loopback and a reviewer needs to explore the
API.

The alternative - always on - was rejected: it is free reconnaissance on a
write-capable endpoint. The other alternative, always off, was also rejected: it makes
the documented endpoint table wrong and leaves a reviewer unable to discover the
contract except by reading source.

## Dependency advisories

`npm audit` reports five advisories against the development tree (three high, two low),
all in build and CI tooling - the Prisma CLI, `@prisma/config`, its `effect`
dependency, `@nestjs/cli` and `minimatch`. None of those packages is present in the
runtime image. The one advisory that previously affected the runtime path,
GHSA-c4qx-w738-7hr3 against `@graphql-tools/utils`, is resolved by pinning
`@graphql-tools/utils` to `12.1.0` through a `package.json` override, which is outside
the affected range. This file does not claim the tree is free of advisories; it reports
what `npm audit` returns.

## What I delegated

I coordinated the work in stages and established the delivery requirements.
Implementation and verification tasks were delegated to development tooling. The
resulting implementation was checked against the original seed data, 152 automated
tests, cross-replica concurrency tests, migration checks and clean-checkout Docker
verification.
