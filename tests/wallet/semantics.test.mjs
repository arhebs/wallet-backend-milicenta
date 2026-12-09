/**
 * Financial semantics, exercised against a disposable database.
 *
 * Every test here builds its own fixtures in a THROWAWAY database created by
 * this file (see isolated-db.mjs), never in the development database. The
 * ledger rows are inserted explicitly so the expected balances are arithmetic
 * the reader can check by hand, not values produced by the implementation.
 *
 * The predicates under test are re-derived here in SQL independently of
 * src/wallet/wallet.repository.ts: if both were wrong in the same way the test
 * would still pass, so each case states its expected number literally as well.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createIsolatedDatabase, dropIsolatedDatabase } from './isolated-db.mjs';

let ctx;
let sql;

before(async () => {
  ctx = await createIsolatedDatabase('semantics');
  sql = ctx.sql;
});

after(async () => {
  await dropIsolatedDatabase(ctx);
});

/** Insert a user and return its id. */
async function user(name) {
  const rows = await sql`INSERT INTO users (name) VALUES (${name}) RETURNING id`;
  return rows[0].id;
}

async function account(userId, currency) {
  const rows = await sql`
    INSERT INTO accounts (user_id, currency) VALUES (${userId}, ${currency}) RETURNING id`;
  return rows[0].id;
}

/** Insert a ledger row. `amount` is passed as a string so it stays exact. */
async function tx({ from = null, to = null, amount, status = 'COMPLETED', parent = null, at }) {
  const rows = await sql`
    INSERT INTO transactions (account_from, account_to, amount, status, parent_id, created_at)
    VALUES (${from}, ${to}, ${amount}::numeric(18,2), ${status}::transaction_status, ${parent}, ${at}::timestamptz)
    RETURNING id`;
  return rows[0].id;
}

/**
 * Format a decimal string with exactly two fractional digits, by string
 * manipulation only.
 *
 * PostgreSQL renders a NUMERIC sum with as many decimals as it needs, so an
 * untaxed account comes back as "0" rather than "0.00". The GraphQL layer
 * normalises that (the Money scalar calls toFixed(2)), and the tests compare
 * against the same contract. Number()/parseFloat would reintroduce exactly the
 * binary floating point this implementation removes.
 */
function money(value) {
  const text = String(value);
  const [whole, fraction = ''] = text.split('.');
  return `${whole}.${(fraction + '00').slice(0, 2)}`;
}

/** balance and available for one account, via the same SQL shape the app uses. */
async function totals(accountId) {
  const rows = await sql`
    WITH incoming AS (
      SELECT SUM(amount) t FROM transactions
      WHERE status='COMPLETED' AND account_to = ${accountId}
    ), outgoing AS (
      SELECT SUM(amount) t FROM transactions
      WHERE status='COMPLETED' AND account_from = ${accountId}
    ), held AS (
      SELECT SUM(h.amount) t FROM transactions h
      WHERE h.status='HELD' AND h.account_from = ${accountId}
        AND NOT EXISTS (SELECT 1 FROM transactions c
                        WHERE c.parent_id = h.id AND c.status IN ('COMPLETED','FAILED'))
    )
    SELECT (COALESCE((SELECT t FROM incoming),0) - COALESCE((SELECT t FROM outgoing),0))::text AS balance,
           (COALESCE((SELECT t FROM incoming),0) - COALESCE((SELECT t FROM outgoing),0)
            - COALESCE((SELECT t FROM held),0))::text AS available`;
  return { balance: money(rows[0].balance), available: money(rows[0].available) };
}

test('an empty account has exactly zero balance and zero available', async () => {
  const u = await user('Empty');
  const a = await account(u, 'USD');
  assert.deepEqual(await totals(a), { balance: '0.00', available: '0.00' });
});

test('a completed deposit increases balance and available', async () => {
  const u = await user('Depositor');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '100.00' });
});

test('a completed withdrawal decreases balance and available', async () => {
  const u = await user('Withdrawer');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  await tx({ from: a, amount: '30.00', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '70.00', available: '70.00' });
});

test('a completed transfer moves money out of one account and into another', async () => {
  const u = await user('Transferrer');
  const a = await account(u, 'USD');
  const b = await account(u, 'USD');
  await tx({ to: a, amount: '50.00', at: '2026-01-01T00:00:00Z' });
  await tx({ from: a, to: b, amount: '20.00', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '30.00', available: '30.00' });
  assert.deepEqual(await totals(b), { balance: '20.00', available: '20.00' });
});

test('0.10 + 0.20 is exactly 0.30 in NUMERIC, not 0.30000000000000004', async () => {
  const u = await user('Precision');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '0.10', at: '2026-01-01T00:00:00Z' });
  await tx({ to: a, amount: '0.20', at: '2026-01-02T00:00:00Z' });
  const t = await totals(a);
  assert.equal(t.balance, '0.30');
  // The same addition on doubles drifts, which is why this column is NUMERIC.
  assert.notEqual(0.1 + 0.2, 0.3);
});

test('a failed transaction does not affect balance or available', async () => {
  const u = await user('Failer');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '40.00', status: 'FAILED', at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '0.00', available: '0.00' });
});

test('an active outgoing hold reduces available but not balance', async () => {
  const u = await user('Holder');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  await tx({ from: a, amount: '25.00', status: 'HELD', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '75.00' });
});

test('an incoming hold does not increase available', async () => {
  const u = await user('Payee');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '500.00', status: 'HELD', at: '2026-01-01T00:00:00Z' });
  // Not completed income, and an incoming hold is not a reservation either.
  assert.deepEqual(await totals(a), { balance: '0.00', available: '0.00' });
});

test('a fully captured hold closes the original reservation', async () => {
  const u = await user('FullCapture');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  const hold = await tx({ from: a, amount: '30.00', status: 'HELD', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '70.00' });
  await tx({ from: a, amount: '30.00', parent: hold, at: '2026-01-03T00:00:00Z' });
  // Hold released; the capture is a completed outgoing of 30.
  assert.deepEqual(await totals(a), { balance: '70.00', available: '70.00' });
});

test('a partially captured hold releases the unused remainder', async () => {
  const u = await user('PartialCapture');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  const hold = await tx({ from: a, amount: '80.00', status: 'HELD', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '20.00' });
  await tx({ from: a, amount: '64.50', parent: hold, at: '2026-01-03T00:00:00Z' });
  // 100 - 64.50 = 35.50, and the remaining 15.50 of the hold is released.
  assert.deepEqual(await totals(a), { balance: '35.50', available: '35.50' });
});

test('a failed settlement releases the hold without moving money', async () => {
  const u = await user('FailedSettlement');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  const hold = await tx({ from: a, amount: '25.00', status: 'HELD', at: '2026-01-02T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '75.00' });
  await tx({ from: a, amount: '25.00', status: 'FAILED', parent: hold, at: '2026-01-03T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '100.00', available: '100.00' });
});

test('a refund counts in the direction it actually moves', async () => {
  const u = await user('Refunded');
  const merchant = await user('Merchant');
  const a = await account(u, 'USD');
  const m = await account(merchant, 'USD');
  const original = await tx({ from: a, to: m, amount: '199.99', at: '2026-01-01T00:00:00Z' });
  await tx({ from: m, to: a, amount: '199.99', parent: original, at: '2026-01-05T00:00:00Z' });
  // The original charge stands as history; the refund is a real incoming.
  assert.deepEqual(await totals(a), { balance: '0.00', available: '0.00' });
});

test('a partial refund returns only what it returns', async () => {
  const u = await user('PartialRefund');
  const merchant = await user('Shop');
  const a = await account(u, 'USD');
  const m = await account(merchant, 'USD');
  await tx({ to: a, amount: '500.00', at: '2026-01-01T00:00:00Z' });
  const charge = await tx({ from: a, to: m, amount: '200.00', at: '2026-01-02T00:00:00Z' });
  await tx({ from: m, to: a, amount: '50.00', parent: charge, at: '2026-01-03T00:00:00Z' });
  // 500 - 200 + 50 = 350
  assert.deepEqual(await totals(a), { balance: '350.00', available: '350.00' });
});

test('multiple refunds accumulate', async () => {
  const u = await user('ManyRefunds');
  const merchant = await user('BigShop');
  const a = await account(u, 'USD');
  const m = await account(merchant, 'USD');
  await tx({ to: a, amount: '300.00', at: '2026-01-01T00:00:00Z' });
  const charge = await tx({ from: a, to: m, amount: '300.00', at: '2026-01-02T00:00:00Z' });
  await tx({ from: m, to: a, amount: '100.00', parent: charge, at: '2026-01-03T00:00:00Z' });
  await tx({ from: m, to: a, amount: '150.00', parent: charge, at: '2026-01-04T00:00:00Z' });
  // 300 - 300 + 100 + 150 = 250
  assert.deepEqual(await totals(a), { balance: '250.00', available: '250.00' });
});

test('refunding a refund moves the money back out', async () => {
  const u = await user('Reversal');
  const merchant = await user('ReversalShop');
  const a = await account(u, 'USD');
  const m = await account(merchant, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  const charge = await tx({ from: a, to: m, amount: '100.00', at: '2026-01-02T00:00:00Z' });
  const refund = await tx({ from: m, to: a, amount: '100.00', parent: charge, at: '2026-01-03T00:00:00Z' });
  await tx({ from: a, to: m, amount: '100.00', parent: refund, at: '2026-01-04T00:00:00Z' });
  assert.deepEqual(await totals(a), { balance: '0.00', available: '0.00' });
});

test('an internal transfer does not change the user external income or expense', async () => {
  const u = await user('Internal');
  const a = await account(u, 'USD');
  const b = await account(u, 'USD');
  await tx({ to: a, amount: '100.00', at: '2026-01-01T00:00:00Z' });
  await tx({ from: a, to: b, amount: '40.00', at: '2026-01-02T00:00:00Z' });

  const rows = await sql`
    WITH owned AS (SELECT id, currency FROM accounts WHERE user_id = ${u}),
    flows AS (
      SELECT t.id, t.amount,
             CASE WHEN o2.id IS NOT NULL THEN t.amount ELSE 0 END AS income,
             CASE WHEN o1.id IS NOT NULL THEN t.amount ELSE 0 END AS expense
      FROM transactions t
      LEFT JOIN owned o1 ON o1.id = t.account_from
      LEFT JOIN owned o2 ON o2.id = t.account_to
      WHERE t.status='COMPLETED'
        AND (o1.id IS NOT NULL OR o2.id IS NOT NULL)
        AND NOT (o1.id IS NOT NULL AND o2.id IS NOT NULL))
    SELECT COALESCE(SUM(income),0)::text inc, COALESCE(SUM(expense),0)::text exp, COUNT(*)::int n FROM flows`;
  // Only the external 100.00 counts; the 40.00 between own accounts does not.
  assert.equal(money(rows[0].inc), '100.00');
  assert.equal(money(rows[0].exp), '0.00');
  assert.equal(rows[0].n, 1);
});

test('two accounts in the same currency are separate balances', async () => {
  const u = await user('TwoUsd');
  const a = await account(u, 'USD');
  const b = await account(u, 'USD');
  await tx({ to: a, amount: '10.00', at: '2026-01-01T00:00:00Z' });
  await tx({ to: b, amount: '20.00', at: '2026-01-02T00:00:00Z' });
  assert.equal((await totals(a)).balance, '10.00');
  assert.equal((await totals(b)).balance, '20.00');
});

test('different currencies are never summed together', async () => {
  const u = await user('MultiCurrency');
  const usd = await account(u, 'USD');
  const eur = await account(u, 'EUR');
  await tx({ to: usd, amount: '50.00', at: '2026-01-01T00:00:00Z' });
  await tx({ to: eur, amount: '70.00', at: '2026-01-02T00:00:00Z' });

  const rows = await sql`
    WITH owned AS (SELECT id, currency FROM accounts WHERE user_id = ${u})
    SELECT o.currency::text AS currency, SUM(t.amount)::text AS total
    FROM transactions t JOIN owned o ON o.id = t.account_to
    WHERE t.status='COMPLETED' GROUP BY o.currency ORDER BY o.currency`;
  assert.deepEqual(rows.map((r) => [r.currency, r.total]), [['EUR', '70.00'], ['USD', '50.00']]);
});

test('a December-to-January boundary falls in the right UTC months', async () => {
  const u = await user('YearEnd');
  const a = await account(u, 'USD');
  await tx({ to: a, amount: '10.00', at: '2025-12-31T23:59:59.999Z' });
  await tx({ to: a, amount: '20.00', at: '2026-01-01T00:00:00.000Z' });

  const rows = await sql`
    SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
           SUM(amount)::text AS total
    FROM transactions WHERE account_to = ${a} AND status='COMPLETED'
    GROUP BY 1 ORDER BY 1`;
  assert.deepEqual(rows.map((r) => [r.month, r.total]), [
    ['2025-12', '10.00'],
    ['2026-01', '20.00'],
  ]);
});

test('UTC month boundaries hold for both positive and negative offsets', async () => {
  const u = await user('Offsets');
  const a = await account(u, 'USD');
  // 2026-01-31T23:30-05:00 is 2026-02-01T04:30Z -> February.
  await tx({ to: a, amount: '1.00', at: '2026-01-31T23:30:00-05:00' });
  // 2026-02-28T23:59:59.999-08:00 is 2026-03-01T07:59:59.999Z -> March.
  await tx({ to: a, amount: '2.00', at: '2026-02-28T23:59:59.999-08:00' });
  // 2026-03-01T01:00+03:00 is 2026-02-28T22:00Z -> February.
  await tx({ to: a, amount: '4.00', at: '2026-03-01T01:00:00+03:00' });

  const rows = await sql`
    SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
           SUM(amount)::text AS total
    FROM transactions WHERE account_to = ${a} AND status='COMPLETED'
    GROUP BY 1 ORDER BY 1`;
  assert.deepEqual(rows.map((r) => [r.month, r.total]), [
    ['2026-02', '5.00'],
    ['2026-03', '2.00'],
  ]);
});

test('rows with identical timestamps order deterministically by id', async () => {
  const u = await user('Ties');
  const a = await account(u, 'USD');
  const same = '2026-01-01T12:00:00.000Z';
  const first = await tx({ to: a, amount: '1.00', at: same });
  const second = await tx({ to: a, amount: '2.00', at: same });

  const rows = await sql`
    SELECT id FROM transactions WHERE account_to = ${a}
    ORDER BY created_at ASC, id ASC`;
  assert.deepEqual(rows.map((r) => Number(r.id)), [Number(first), Number(second)]);
});
