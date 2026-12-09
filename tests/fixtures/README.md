# Test fixtures

## `seed-expectations.json`

**This file was not produced by the application.** It is the output of an
independent calculation, and that independence is the point: a test whose
expected values come from the implementation it is testing can only prove the
implementation is self-consistent.

### How it was produced

A standalone Python script parsed
`prisma/migrations/20261201132417_data/migration.sql` — the literal seed SQL —
and computed, using `decimal.Decimal` throughout (never a float):

- **balance** = sum of `COMPLETED` incoming amounts minus sum of `COMPLETED`
  outgoing amounts, per account;
- **available** = balance minus the sum of outgoing `HELD` rows that have no
  direct child with status `COMPLETED` or `FAILED`;
- **monthly statistics** per user, grouped by UTC calendar month and currency,
  counting only `COMPLETED` transactions with exactly one endpoint owned by that
  user (so internal transfers are excluded from both amounts and count).

Timestamps in the seed carry several offsets (`+00`, `-05`, `-02`, `+03`,
`-08`), so each was converted to UTC before being bucketed into a month. That is
what makes the boundary cases checkable: transaction 10 is January, transaction
11 is February, transaction 21 is February, transaction 45 is March.

### Agreement with the supplied reference values

The calculation reproduced all thirteen reference values supplied with the task
exactly - the nine account balances/availables and Alice 2026-01, Alice 2026-02,
Bob 2026-04, Charlie 2026-01. No discrepancy was found, so there is nothing to
reconcile.

### If the implementation and this file disagree

The fixture is the authority. It was derived from the seed by hand-checkable
arithmetic; the implementation is the thing under test.
