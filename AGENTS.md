# Agent guide

Project conventions live in `.claude/skills/*/SKILL.md`, one file per area
(architecture, wallet domain, Prisma, NestJS, GraphQL, Docker, testing,
commits, decisions). Before changing code in an area, read the matching
skill and follow it, so the codebase stays consistent no matter who or what
wrote a given part.

- TypeScript `strict` with `noImplicitAny` and `noUncheckedIndexedAccess`.
  No `any`.
- Code, comments and docs in English.
- `npm run lint` and `npm test` must pass before a commit. `npm test` runs the
  host suite (unit + GraphQL end to end) and needs a running stack (`make up`);
  it asserts properties of the deployment, not of a single unit.
  `npm run test:db` and `npm run test:mutation` need Docker only: each creates
  its own isolated database and never touches the development one.
- `npm run lint` does not modify files. `npm run lint:fix` does.
- Money is an exact `Decimal`, never a `number`. See `.claude/skills/wallet`.
- Cross-replica correctness is enforced in PostgreSQL, never with an
  in-process lock or cache.
- Transaction failures are classified structurally (SQLSTATE, Prisma code),
  never by matching English message text. See `src/wallet/domain/retry-policy.ts`.
- Design decisions are logged in `DECISIONS.md` following the `decisions`
  skill; the rationale in it belongs to the owner. Do not invent an answer on
  their behalf, and use their wording verbatim where they have given it.

## Layout

```
src/            application source (one module per area)
src/common/     cross-cutting providers (instance id, the Money scalar)
src/health/     GET /health and its controller
src/prisma/     PrismaService and the global PrismaModule
prisma/         schema and immutable migrations
tests/          test files, mirroring src/ (host, database, mutation suites)
docs/           operational verification notes
```

## Running it

```bash
make up     # build and start: db -> migrate -> 2 app replicas -> nginx
make down   # stop, keep the database volume
make reset  # DESTRUCTIVE: delete containers and the database volume
```
