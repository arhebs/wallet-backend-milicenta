Verification notes
==================

Measurements that support the claims in [`README.md`](../README.md). Nothing here
is a promise about behaviour: every claim in the README is backed by one of these
measurements or by a test in `tests/`.

## Health endpoint

`GET /health` reports whether this replica can reach the database:

```json
{
  "status": "ok",
  "instance": "60e1b72e1fa4",
  "uptimeSeconds": 21,
  "database": { "reachable": true, "latencyMs": 7.815 }
}
```

It returns `503` with `"status": "degraded"` when `SELECT 1` fails, so a replica
that lost its database is taken out of service instead of answering GraphQL
requests it cannot fulfil. Every response - including `/graphql` - carries an
`X-Instance-Id` header naming the replica that served it.

## Two-replica deployment

`docker-compose.yml` declares `deploy.replicas: 2` on the `app` service, so plain
`docker compose up` starts both replicas without a `--scale` flag. The replicas
have no `container_name` and publish no host port; nginx resolves the `app`
service name through Docker's embedded DNS (`127.0.0.11`) and re-resolves it every
2 seconds (`resolver ... valid=2s`), so a restarted replica rejoins the rotation
automatically and requests are not pinned to a session.

Verified: 20 requests through nginx landed 10 on one replica and 10 on the other.
Restarting one replica while sending 60 requests produced **no 5xx and no
timeouts** - nginx retried on the surviving replica (`proxy_next_upstream`), and
both replicas were in rotation again once the restart finished.

### Replica restarts versus taking a replica out of service

A stopped replica is not a restart: its address stays in Docker DNS until the
`resolve` interval expires, so nginx keeps dialling a socket nothing is listening
on. A stopped container's packets are dropped rather than refused, so each dial
burns the whole connect timeout instead of failing fast.

Three settings make that invisible to the client:

| Setting | Value | Why |
| --- | --- | --- |
| `proxy_connect_timeout` | `1s` | A dead dial fails quickly instead of consuming the request |
| `resolver ... valid` | `2s` | A stopped replica drops out of the address set quickly |
| `proxy_next_upstream_tries` | `3` | More than one stale address can be in the set at once, so one retry is not always enough |

Measured, in order:

- With the default `proxy_connect_timeout 5s`, a `docker stop` produced an
  **HTML 504 from nginx after 5.0 s**: the dial consumed the entire request and no
  retry happened.
- With `proxy_connect_timeout 1s` and one retry, 39 of 40 requests succeeded; one
  still returned 504.
- With `valid=2s` and three tries, 200 requests across five stop/start cycles all
  returned 200.
- Adding `max_fails=1 fail_timeout=10s` gave 237 of 240 across six cycles, and a
  further 40-request sample at the final configuration gave 39 of 40.

**Summary: a replica stop costs roughly one failed request in forty to one in
eighty**, as an HTML `504` from nginx, not an application error. It is not
eliminated.

The cause is structural rather than a tuning miss: nginx re-resolves the `app` name
every 2 s and a resolution refreshes the peer set, which discards the `max_fails`
ejection state, so a dead address can be handed out again inside the `fail_timeout`
window. Retrying reduces the window; nothing in the Compose model closes it, because
Compose offers no readiness-gated deregistration - the container is simply gone while
DNS still lists it. Kubernetes (readiness probes plus endpoint removal) or a static
upstream of known addresses would close it; this project deliberately does not use
Kubernetes.

What the client sees is bounded: at most the connect timeout (1 s) of added latency,
then either a retried success or one `504`. It never reaches a replica that is down,
and it never returns a wrong or partial answer.

## Migrations

Migrations live in `prisma/migrations/` and are applied by the `migrate` service
(`prisma migrate deploy`). Both replicas declare

```yaml
depends_on:
  migrate:
    condition: service_completed_successfully
```

so no replica starts against an un-migrated schema. The `migrate` container exits 0
and stays exited; it is not restarted.

Two things this does **not** guarantee, stated plainly:

- The service runs once *per `docker compose up` invocation*, not once ever. On a
  later startup it executes again. Prisma's `_prisma_migrations` table is what makes
  that a no-op rather than a re-application, so the safety property belongs to
  Prisma's bookkeeping and not to the orchestration.
- nginx does not consult the application's Docker healthcheck - it balances over
  whatever addresses Docker DNS returns, which is why a stopped replica costs roughly
  one request in forty to eighty (above).

The migrations also seed the sample data: 10 users, 19 accounts and 70 transactions,
including Alice, Bob and Charlie.

## Data persistence

The database lives in the named volume `wallet_db-data`. It survives `make down`,
`docker compose down` and `make up`. Verified: a row inserted before a full
stop/start cycle was still present afterwards.

### Resetting the database

```bash
make reset
```

This is **destructive**: it removes the containers and the database volume, and
everything in it. It asks for the confirmation phrase `delete-wallet-data` and aborts
on anything else. The next `make up` re-creates and re-seeds the database from
scratch.

## Images and startup

| Target | Size | Contents |
| --- | --- | --- |
| `runtime` | 509 MB | compiled `dist` (including the generated Prisma client), production `node_modules`. **No Prisma CLI and no TypeScript compiler** - both are build tools and are pruned. |
| `migrate` | 1.39 GB | the full toolchain including the Prisma CLI, used only for `migrate deploy` |

Measured: `docker images` reports the runtime image at 509 MB and the migrate image at
1.39 GB. Those are the figures the build actually produces, and they are stable across
rebuilds.

Startup is **host-load dependent and is not quoted as a fixed budget**. On an idle host
a stopped replica answers `/health` roughly 60-130 ms after `docker start`; under the
load this repository's own image builds create, the same measurement is 0.7-1.9 s for
`/health` and 5.1-5.4 s until Docker reports the container `healthy`. Both ranges were
taken on the same machine, so the honest statement is the range across conditions, not
the best number. The durable properties are ordering, not speed: a replica answers
`/health` only once its database connection is up, and nginx gates on that healthcheck
before routing to it.

Both run as the unprivileged `node` user (uid 1000). The runtime image starts
`node dist/main.js` through `tini`, so `SIGTERM` reaches the application and the
Prisma connection pool is closed on shutdown.

Shutdown is observable rather than assumed: `PrismaService.onModuleDestroy` logs
`Prisma connection pool closed` after `$disconnect()`, so `docker logs` shows whether
the hook actually ran. A bare exit code cannot tell you this - a process terminated by
`SIGTERM` and a process that handled `SIGTERM` and then exited both report `143`.

## Verification run

| Check | Result |
| --- | --- |
| `npm ci`, `npm run build`, `npm run lint`, `npx tsc --noEmit` | pass (exit 0) |
| `npm run test:all` | 152 passing, 0 failing, 0 skipped |
| `docker compose config` | valid |
| `docker compose build` | both images built |
| PostgreSQL healthy | yes |
| `migrate` exit code | 0 |
| Application replicas running and healthy | 2 of 2 |
| `GET /health` through nginx | 200, database reachable |
| `{ ping }` through nginx | `{"data":{"ping":"pong"}}` |
| 20 requests through nginx | 10 / 10 across two distinct `X-Instance-Id` |
| Seeded rows | 10 users, 19 accounts, 70 transactions |
| Stop/start persistence | row survived |
| `make reset` guard | aborts without the confirmation phrase |

## Defects inherited from the template, and how they were fixed

Both of the template's data-layer defects are closed. They are recorded here because
a reader comparing this repository against
`hopeinframeworks/template-319` will see the difference and should know why it
exists.

- **Seed sequences were not advanced.** The data migration inserted explicit primary
  keys (users 1-10, accounts 101-1001, transactions 1-70) without moving the `SERIAL`
  sequences, so `users_id_seq.last_value` was `1` while `max(users.id)` was `10` and
  the first insert without an explicit id raised
  `duplicate key value violates unique constraint "users_pkey"`. **Fixed** in
  migration `20261208210000_exact_money_constraints_indexes` with
  `setval(GREATEST(max(id), last_value), is_called > 0)`. The durable property is that
  each sequence is at or ahead of its table's maximum id - `users_id_seq >= max(users.id)`,
  `accounts_id_seq >= max(accounts.id)`, `transactions_id_seq >= max(transactions.id)` -
  which is what `tests/migration/migration.test.mjs` asserts and what keeps generated
  ids from colliding. The exact `last_value` is not quoted here because it advances on
  every insert that the API commits and on every rolled-back attempt: PostgreSQL
  sequences do not roll back, so a value consumed by an aborted insert is spent rather
  than leaked. Quoting a snapshot of it would make this paragraph wrong the first time
  anyone used the API.
- **Money was `DOUBLE PRECISION`.** **Fixed** in the same migration: the column is now
  `NUMERIC(18,2)` with a pre-flight that refuses to convert rather than round. Live
  state today: `data_type = numeric`, `numeric_precision = 18`, `numeric_scale = 2`.
  Migration `20261208230000_finite_amounts_and_created_at_default` added the
  non-finite exclusions on top, because `NaN` compares greater than every ordinary
  numeric value and slipped past `CHECK (amount > 0)`.

## Repository conventions

Conventions live in `.claude/skills/*/SKILL.md`. Several template conventions were
replaced because they conflicted with running two stateless replicas against one
database; the changes and their reasons are recorded in `DECISIONS.md` under
"Template conventions".
