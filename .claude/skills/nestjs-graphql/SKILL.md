---
name: nestjs-graphql
description: GraphQL conventions for this project (NestJS, Apollo, code-first). Use when configuring GraphQLModule, writing resolvers, object types, inputs, or anything that changes the GraphQL schema.
---

# GraphQL

## Setup

`numberScalarMode: 'integer'` keeps every TypeScript `number` an `Int` in
the schema, so the generated SDL does not drift between `Int` and `Float`
depending on who wrote the field. Declare fields as plain `@Field()`
without an explicit type function.

## Loading nested data

A user has a handful of accounts, and the client renders the whole wallet
on one screen, so every client query asks for the user together with
accounts, transactions and monthly stats. Keep the read path simple:

- `UserService.getUser(name)` loads the whole aggregate in one Prisma call:
  `findFirst` with `include` for `accounts` and, for each account, both
  `incoming` and `outgoing` transactions. `balance`, `available` and
  `monthlyStats` are computed in TypeScript from those loaded rows, and the
  `user` query returns that object as is.
- Do not add `@ResolveField` resolvers or DataLoader for these relations.
  They only add a database round trip per field and a second code path to
  test, and no client asks for a user without its accounts.
- Keep it this way even when it looks like over-fetching: for a personal
  wallet, per-field resolvers and SQL aggregates are more machinery than the
  data justifies.
