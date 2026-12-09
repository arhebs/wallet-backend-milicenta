---
name: testing
description: Testing conventions for this project. Use when writing or changing unit, integration or end-to-end tests, spec files, mocks, or test configuration.
---

# Testing

- Tests live in `tests/`, mirroring `src/` (`tests/health/health.e2e.test.mjs`
  for `src/health`). One folder shows at a glance which modules are covered; do
  not scatter test files beside the sources. The runner is Node's built-in
  `node:test`, so test files need no compilation and no extra dependency.
- **Test behaviour, not wiring.** A test that asserts a mocked repository was
  called proves nothing about money. Assert the resulting balance, the
  resulting rows and the resulting GraphQL response.
- Anything that decides whether a withdrawal is allowed must have a test
  that fails when the guard is removed. If you cannot make the test go red by
  breaking the code, the test is a document.
- Cross-replica correctness has to be exercised against a **real PostgreSQL**,
  not a mock: the mechanism is a database row lock, and a mock has no locks.
  A concurrency test should run two transactions in parallel and assert that
  exactly one succeeds.
- **Isolation is per-suite and mandatory.** `npm run test:db` starts its own
  PostgreSQL container (own name, own network, tmpfs storage, no published
  port) and removes it in a trap; the tests inside it create `wallet_test_*`
  databases and drop them. `npm run test:mutation` brings up its own Compose
  project from `tests/mutation/compose.test.yml` with a tmpfs database and two
  separately published replicas. Neither can reach the development database,
  and neither requires `make up` first.
- **A harness must clean up after a failed setup**, not only after a finished
  test: `startStack` tears its own project down in a `catch` because the handle
  that would normally carry `stop()` never exists when setup throws. A
  half-started project left behind collides with the next run.
- **Concurrency is asserted across processes, not through the proxy.** Each
  replica has its own loopback port and every response carries `X-Instance-Id`,
  so a test can prove two simultaneous requests reached two processes. Sending
  both through nginx proves nothing about which replica answered.
- `npm run lint` and `npm test` must pass before a commit. `npm test` runs a
  named list of files (see `package.json`) and needs a live stack, because the
  properties worth checking here (two replicas, one database, a proxy in front)
  only exist at runtime. `npm run test:db` and `npm run test:mutation` need
  Docker only.
- `npm run lint` does **not** modify files. Use `npm run lint:fix` when you
  want it to; release verification must never silently rewrite what it checks.
