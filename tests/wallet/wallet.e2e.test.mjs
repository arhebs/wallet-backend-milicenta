/**
 * GraphQL end-to-end tests for the wallet read side.
 *
 * The expected numbers come from tests/fixtures/seed-expectations.json, which
 * was produced by an independent Python Decimal calculation over the seed SQL —
 * NOT by this implementation. If the two disagree, the fixture is the authority
 * and the implementation is wrong.
 *
 * Requires a running stack (make up / HTTP_PORT=3100 docker compose up -d).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const BASE_URL =
  process.env.BASE_URL ?? `http://localhost:${process.env.HTTP_PORT ?? 3000}`;

const expected = JSON.parse(
  readFileSync(new URL('../fixtures/seed-expectations.json', import.meta.url), 'utf8'),
);

async function gql(query, variables) {
  let response;
  try {
    response = await fetch(`${BASE_URL}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });
  } catch (error) {
    throw new Error(
      `${BASE_URL}/graphql is unreachable (${error.message}). Start the stack first: make up`,
    );
  }
  return response.json();
}

const ACCOUNTS_QUERY = `
  query ($name: String!) {
    user(name: $name) {
      id
      name
      accounts { id currency balance available }
      monthlyStats { month currency income expense count }
    }
  }
`;

test('Alice: every account balance and available matches the independent oracle', async () => {
  const body = await gql(ACCOUNTS_QUERY, { name: 'Alice' });
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  const user = body.data.user;
  assert.equal(user.name, 'Alice');

  const oracle = expected.accounts;
  const byId = new Map(user.accounts.map((a) => [a.id, a]));

  // Alice owns 101, 102, 103, 104.
  for (const id of ['101', '102', '103', '104']) {
    const actual = byId.get(id);
    const want = oracle[id];
    assert.ok(actual, `account ${id} missing`);
    assert.equal(actual.currency, want.currency, `account ${id} currency`);
    assert.equal(actual.balance, want.balance, `account ${id} balance`);
    assert.equal(actual.available, want.available, `account ${id} available`);
  }
});

test('Bob and Charlie match the oracle', async () => {
  for (const [name, ids] of [
    ['Bob', ['201', '202', '203']],
    ['Charlie', ['301', '302']],
  ]) {
    const body = await gql(ACCOUNTS_QUERY, { name });
    assert.equal(body.errors, undefined);
    const byId = new Map(body.data.user.accounts.map((a) => [a.id, a]));
    for (const id of ids) {
      const want = expected.accounts[id];
      assert.equal(byId.get(id).balance, want.balance, `${name} ${id} balance`);
      assert.equal(byId.get(id).available, want.available, `${name} ${id} available`);
    }
  }
});

test('monthly statistics match the oracle for Alice, grouped by currency', async () => {
  const body = await gql(ACCOUNTS_QUERY, { name: 'Alice' });
  const actual = body.data.user.monthlyStats;
  const want = expected.monthlyStats['1'];

  assert.equal(actual.length, want.length, 'same number of month/currency groups');
  for (let i = 0; i < want.length; i += 1) {
    assert.deepEqual(
      {
        month: actual[i].month,
        currency: actual[i].currency,
        income: actual[i].income,
        expense: actual[i].expense,
        count: actual[i].count,
      },
      want[i],
    );
  }
});

test('money is always a two-decimal string, never a float', async () => {
  const body = await gql(ACCOUNTS_QUERY, { name: 'Alice' });
  const amounts = [];
  for (const account of body.data.user.accounts) {
    amounts.push(account.balance, account.available);
  }
  for (const stat of body.data.user.monthlyStats) {
    amounts.push(stat.income, stat.expense);
  }
  for (const value of amounts) {
    assert.equal(typeof value, 'string', `${value} must be a string`);
    assert.match(value, /^-?\d+\.\d{2}$/, `${value} must have exactly 2 decimals`);
  }
});

test('an unknown user is null and a case mismatch does not match', async () => {
  for (const name of ['Nobody', 'ALICE', 'ALIce']) {
    const body = await gql('query ($n: String!) { user(name: $n) { name } }', { n: name });
    assert.equal(body.errors, undefined);
    assert.equal(body.data.user, null, `"${name}" must not match any user`);
  }
});

test('"alice" is a different user from "Alice"', async () => {
  const lower = await gql('query ($n: String!) { user(name: $n) { id name accounts { id } } }', {
    n: 'alice',
  });
  const upper = await gql('query ($n: String!) { user(name: $n) { id name } }', { n: 'Alice' });

  assert.equal(lower.data.user.name, 'alice');
  assert.equal(lower.data.user.id, '4');
  assert.notEqual(lower.data.user.id, upper.data.user.id);
  assert.deepEqual(lower.data.user.accounts.map((a) => a.id), ['401']);
});

test('the required assessment query returns complete seeded histories', async () => {
  const body = await gql(`
    query {
      user(name: "Alice") {
        name
        accounts {
          currency
          balance
          available
          transactions { amount createdAt }
        }
        monthlyStats { month income expense count }
      }
    }
  `);
  assert.equal(body.errors, undefined);
  const accounts = body.data.user.accounts;
  // 101 has 30 rows, 102 has 4, 103 has 8, 104 has 0 - all well inside the
  // default page of 100, so no pagination argument is needed.
  const counts = accounts.map((a) => a.transactions.length);
  assert.deepEqual(counts, [30, 4, 8, 0]);
  // History amounts are signed strings.
  for (const account of accounts) {
    for (const tx of account.transactions) {
      assert.match(tx.amount, /^-?\d+\.\d{2}$/);
      assert.match(tx.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
  }
});

test('transaction history is signed: outgoing negative, incoming positive', async () => {
  const body = await gql(`
    query {
      user(name: "Alice") {
        accounts { id transactions { id amount status } }
      }
    }
  `);
  const byId = new Map(body.data.user.accounts.map((a) => [a.id, a]));
  const acc101 = byId.get('101').transactions;

  // Transaction 1 is 701 -> 101, so it must be positive in 101's history.
  assert.equal(acc101.find((t) => t.id === '1').amount, '2500.10');
  // Transaction 6 is 101 -> 102, so it must be negative in 101's history.
  assert.equal(acc101.find((t) => t.id === '6').amount, '-1000.00');
  // Transaction 4 is a HELD outgoing hold; it still appears, negatively.
  assert.equal(acc101.find((t) => t.id === '4').amount, '-45.67');
  assert.equal(acc101.find((t) => t.id === '4').status, 'HELD');
  // Failed rows appear too.
  assert.equal(acc101.find((t) => t.id === '17').status, 'FAILED');
});

test('history is ordered by createdAt then id', async () => {
  const body = await gql(`
    query { user(name: "Alice") { accounts { id transactions { id createdAt } } } }
  `);
  for (const account of body.data.user.accounts) {
    const rows = account.transactions;
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1];
      const curr = rows[i];
      const prevKey = `${prev.createdAt}#${prev.id.padStart(12, '0')}`;
      const currKey = `${curr.createdAt}#${curr.id.padStart(12, '0')}`;
      assert.ok(prevKey <= currKey, `account ${account.id} out of order at index ${i}`);
    }
  }
});

test('pagination is bounded, applied in SQL and stable across pages', async () => {
  const page = (limit, offset) =>
    gql(
      `query ($l: Int, $o: Int) {
         user(name: "Alice") { accounts { id transactions(limit: $l, offset: $o) { id } } }
       }`,
      { l: limit, o: offset },
    );

  const first = await page(2, 0);
  const second = await page(2, 2);
  const all = await page(200, 0);

  const idsFirst = first.data.user.accounts[0].transactions.map((t) => t.id);
  const idsSecond = second.data.user.accounts[0].transactions.map((t) => t.id);
  const idsAll = all.data.user.accounts[0].transactions.map((t) => t.id);

  assert.equal(idsFirst.length, 2);
  assert.equal(idsSecond.length, 2);
  assert.deepEqual(idsAll.slice(0, 2), idsFirst);
  assert.deepEqual(idsAll.slice(2, 4), idsSecond);
  // Pages must not overlap.
  for (const id of idsFirst) {
    assert.ok(!idsSecond.includes(id), `row ${id} appears on two pages`);
  }
});

test('an out-of-range limit is a client error, not a server error', async () => {
  const body = await gql(`
    query { user(name: "Alice") { accounts { id transactions(limit: 500) { id } } } }
  `);
  assert.ok(body.errors, 'expected an error');
  assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  assert.match(body.errors[0].message, /between 1 and 200/);
});

test('a negative offset is rejected', async () => {
  const body = await gql(`
    query { user(name: "Alice") { accounts { id transactions(offset: -1) { id } } } }
  `);
  assert.ok(body.errors);
  assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
});

test('fragments and aliases resolve, and a skipped field is not returned', async () => {
  const body = await gql(
    `query ($skipTx: Boolean!) {
       user(name: "Alice") {
         ...UserFields
         accounts {
           id
           ... on Account { currency balance available }
           transactions @skip(if: $skipTx) { id }
         }
       }
     }
     fragment UserFields on User {
       id
       name
       monthlyStats { month currency income expense count }
     }`,
    { skipTx: true },
  );
  assert.equal(body.errors, undefined);
  const user = body.data.user;
  assert.equal(user.name, 'Alice');
  assert.equal(user.id, '1');
  assert.equal(user.monthlyStats.length, 7);
  assert.equal(user.accounts[0].balance, '5723.68');
  assert.equal(user.accounts[0].transactions, undefined, '@skip must suppress the field');
});

test('two aliases of transactions with different arguments return different pages', async () => {
  const body = await gql(`
    query {
      user(name: "Alice") {
        accounts {
          id
          first: transactions(limit: 1) { id }
          second: transactions(limit: 3, offset: 1) { id }
        }
      }
    }
  `);
  assert.equal(body.errors, undefined);
  const account = body.data.user.accounts[0];
  assert.deepEqual(account.first.map((t) => t.id), ['1']);
  assert.deepEqual(account.second.map((t) => t.id), ['2', '3', '4']);
});

test('both replicas serve equivalent data', async () => {
  // 20 requests through nginx reach both replicas; every response must agree.
  const bodies = [];
  for (let i = 0; i < 20; i += 1) {
    bodies.push(await gql('query { user(name: "Charlie") { name accounts { id balance available } } }'));
  }
  const serialised = new Set(bodies.map((b) => JSON.stringify(b.data)));
  assert.equal(serialised.size, 1, 'replicas disagreed on the same query');
});

test('merged root selections: two user fields in one operation are one call', async () => {
  // Regression. The analyser used to search info.operation for the FIRST root
  // field with a matching response key, so everything the second occurrence
  // asked for was silently dropped: accounts and monthlyStats came back empty.
  const body = await gql(`
    query {
      user(name: "Alice") {
        name
      }
      user(name: "Alice") {
        accounts {
          currency
          balance
          transactions {
            amount
          }
        }
        monthlyStats {
          month
          currency
          income
        }
      }
    }
  `);
  assert.equal(body.errors, undefined);
  const user = body.data.user;
  assert.equal(user.name, 'Alice');
  assert.equal(user.accounts.length, 4, 'the second selection was dropped');
  assert.equal(
    user.accounts[0].transactions.length,
    30,
    'history asked for by the second node was not loaded',
  );
  assert.equal(user.monthlyStats.length, 7, 'monthlyStats was dropped');
  assert.equal(user.monthlyStats[0].currency, 'USD');
});

test('merged root selections reached through fragments', async () => {
  const body = await gql(`
    query {
      ...NameOnly
      ...Balances
    }
    fragment NameOnly on Query {
      user(name: "Bob") { name }
    }
    fragment Balances on Query {
      user(name: "Bob") {
        accounts { id balance available }
        monthlyStats { month count }
      }
    }
  `);
  assert.equal(body.errors, undefined);
  const user = body.data.user;
  assert.equal(user.name, 'Bob');
  assert.equal(user.accounts.length, 3, 'fragment field was dropped');
  assert.equal(user.monthlyStats.length, 6);
});

test('merged root selections combine overlapping and inline fragments', async () => {
  const body = await gql(`
    query {
      user(name: "Charlie") { name }
      user(name: "Charlie") {
        ... on User { accounts { currency balance } }
      }
      user(name: "Charlie") {
        accounts { available }
      }
    }
  `);
  assert.equal(body.errors, undefined);
  const user = body.data.user;
  assert.equal(user.name, 'Charlie');
  assert.equal(user.accounts.length, 2);
  // Both account selections must be present on the same objects: the inline
  // fragment asked for balance, the third root node asked for available.
  for (const account of user.accounts) {
    assert.ok(account.balance !== undefined, 'balance from the inline fragment is missing');
    assert.ok(account.available !== undefined, 'available from the third node is missing');
  }
});
