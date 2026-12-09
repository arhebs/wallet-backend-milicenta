---
name: prisma
description: Prisma conventions for this project. Use when editing schema.prisma, creating migrations, writing seed data, or touching PrismaService.
---

# Prisma

## Generated client

- The generated client is **not committed**. `src/generated` is in
  `.gitignore`, and the client is produced by `prisma generate`, which runs:
  - automatically on `npm install`/`npm ci` through the `postinstall` hook in
    `package.json`;
  - explicitly in the Dockerfile build stage.
- Generate into `src/generated/prisma` (the `output` in
  `prisma/schema.prisma`). Because it lives under `src/`, `nest build`
  compiles it into `dist/generated/prisma` and the runtime image needs no
  separate copy.
- The reason it is not committed: a generated artefact drifts from the schema
  it was generated from, and every schema change then shows up as a
  thousand-line diff nobody reviews. The schema and the migrations are the
  source of truth; `npm ci` plus `postinstall` reproduces the client exactly.

## Client and connection

- `PrismaService` extends the generated `PrismaClient` and passes a
  `PrismaPg` adapter built from `DATABASE_URL`. There is one instance per
  process, provided by the global `PrismaModule`.
- The service closes its pool in `onModuleDestroy`, which Nest calls because
  `main.ts` enables shutdown hooks. Keep that working: a replica that is
  stopped must drop its connections, not leave them for PostgreSQL to reap.

## Migrations

- Schema and data changes are both Prisma migrations under
  `prisma/migrations/`; there is no separate seed script.
- **Never edit a migration that has already been applied**; add a new one.
  The historical migrations in this repository are immutable.
- Migrations are applied by the one-shot `migrate` service in
  `docker-compose.yml` (`prisma migrate deploy`), not by the application.
- The seed migrations assigned primary keys explicitly, which left the `SERIAL`
  sequences behind the data. Migration
  `20261208210000_exact_money_constraints_indexes` repaired all three with
  `setval(..., GREATEST(max(id), last_value), ...)` — never backwards, and
  `is_called = false` for an empty table. Any future data migration that inserts
  rows must either supply explicit ids or advance the sequence the same way.
- **A migration that backfills must not invent a value.** When
  `wallet_operations.currency` was added, existing completed rows were backfilled from the
  account join — the same answer they produced before — and the column stayed
  nullable so a row with no derivable value is visible rather than wrong. A
  NOT NULL column with a made-up default would have been simpler and false.

## Custom SQL the Prisma schema cannot express

`prisma migrate diff` compares what Prisma *can* model. CHECK constraints and
deletion behaviour on a relation are only partly representable, so they are
stated explicitly in SQL and verified from `pg_constraint` — not assumed from a
clean drift check. Migration `20261209090000_immutable_operation_results` relies
on this for `wallet_operations_completion_complete` (a cross-column all-or-nothing CHECK)
and for `ON DELETE RESTRICT` on the ledger foreign key.
