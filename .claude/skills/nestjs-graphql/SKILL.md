---
name: nestjs-graphql
description: GraphQL conventions for this project (NestJS, Apollo, code-first). Use when configuring GraphQLModule, writing resolvers, object types, inputs, or anything that changes the GraphQL schema.
---

# GraphQL

## Setup

- `GraphQLModule.forRoot` with the Apollo driver, `autoSchemaFile: true`,
  `playground: false`, and introspection plus the Apollo Sandbox landing page
  both driven by the single `GRAPHQL_INTROSPECTION` switch. Do not switch to
  schema-file-first: the schema is generated from the decorators you write next
  to the resolver.

  The two must stay coupled. The Sandbox fetches the schema with an
  introspection query on load, so serving it while Apollo rejects introspection
  (which it does automatically when `NODE_ENV=production`) produces a page that
  opens and immediately fails. `GRAPHQL_INTROSPECTION` is `true` in
  `docker-compose.yml` for the local assessment stack and unset by default,
  because an unauthenticated API should not hand out a schema dump.
- Do **not** set `numberScalarMode: 'integer'`. Money is not an integer, and
  a global mode that silently types every `number` as `Int` is exactly how a
  fractional amount gets truncated on the wire. Monetary fields declare their
  own explicit scalar (below); counts and ids keep `Int`.

## Monetary scalars

- Money is an explicit, named scalar, not `Float` and not `Int`. Define it
  once (e.g. `src/common/scalars/money.scalar.ts`) with `@Scalar('Money')`
  and a `GraphQLScalarType` that parses a decimal **string** (never a JSON
  number, never an `Int`/`Float` literal) into `Decimal` and serialises a
  `Decimal` to a canonical two-decimal string, refusing unexpected
  precision rather than rounding it.
- Every monetary field on an object type and every monetary input field
  declares `@Field(() => Money)`. Never `@Field() number` for an amount.

## Loading nested data

- The `user` query returns `accounts`, each account's `transactions`, and
  `monthlyStats`. Load **what the selection asks for**, not the entire
  history on every request:
  - Resolve `User.accounts` with a `@ResolveField` that queries accounts for
    that user.
  - Resolve `Account.transactions` with a `@ResolveField` that takes a
    bounded window (a `take`/`skip` argument with a sane default and a hard
    cap) rather than an unbounded `include`.
  - Resolve `User.monthlyStats` with a database aggregate (`groupBy`/raw SQL
    over the month bucket), not by fetching every row into memory and
    looping.
- `balance` and `available` are computed per account. Compute them with a
  database aggregate over the account's transactions, not by loading the
  full transaction list into the process.
- A DataLoader per request is acceptable when it removes an N+1 between
  accounts and their aggregates; it is not a substitute for a proper
  aggregate query. Do not add a resolver layer just to add one.
- If you find yourself writing `include: { transactions: true }` with no
  bound, stop: that is the pattern this project explicitly rejected.
