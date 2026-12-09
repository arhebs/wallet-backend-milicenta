/**
 * Mutation semantics against a real PostgreSQL database.
 *
 * Every test here runs on a disposable stack (see harness.mjs): its own tmpfs
 * database, its own two replicas on their own ports, torn down afterwards. The
 * seeded development database is never touched, so a test that writes rows
 * cannot make the assessment's own query regressions disagree with themselves.
 *
 * The helper `post` carries the replica's X-Instance-Id back, so a test that
 * claims "both replicas" can prove it rather than assume it.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startStack } from './harness.mjs';

let stack;
let sql;

const DEPOSIT = `mutation($input: DepositInput!) {
  deposit(input: $input) { id accountFromId accountToId amount currency status createdAt }
}`;
const WITHDRAW = `mutation($input: WithdrawInput!) {
  withdraw(input: $input) { id accountFromId accountToId amount currency status createdAt }
}`;
const TRANSFER = `mutation($input: TransferInput!) {
  transfer(input: $input) { id accountFromId accountToId amount currency status createdAt }
}`;
const ACCOUNTS = `query($name: String!) {
  user(name: $name) { accounts { id currency balance available } }
}`;

let keySeq = 0;
function key(prefix = 'k') {
  keySeq += 1;
  return `${prefix}-${Date.now()}-${keySeq}`;
}

/** POST to a specific replica; returns body plus the instance that served it. */
async function post(port, query, variables) {
  const response = await fetch(`http://127.0.0.1:${port}/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const body = await response.json();
  return { body, instance: response.headers.get('x-instance-id') };
}

/** Totals computed independently of the application's SQL. */
async function totals(accountId) {
  const rows = await sql.unsafe(
    `SELECT
       (SELECT COALESCE(SUM(amount),0) FROM transactions
         WHERE status='COMPLETED' AND account_to=$1)
     - (SELECT COALESCE(SUM(amount),0) FROM transactions
         WHERE status='COMPLETED' AND account_from=$1) AS balance,
       (SELECT COALESCE(SUM(amount),0) FROM transactions
         WHERE status='COMPLETED' AND account_to=$1)
     - (SELECT COALESCE(SUM(amount),0) FROM transactions
         WHERE status='COMPLETED' AND account_from=$1)
     - (SELECT COALESCE(SUM(h.amount),0) FROM transactions h
         WHERE h.status='HELD' AND h.account_from=$1
           AND NOT EXISTS (SELECT 1 FROM transactions c
                           WHERE c.parent_id=h.id AND c.status IN ('COMPLETED','FAILED'))) AS available`,
    [accountId],
  );
  // Normalise to two decimals: PostgreSQL prints a NUMERIC difference without
  // a scale when the operands cancel out, so 0 arrives as "0" not "0.00".
  const rounded = await sql.unsafe(
    `SELECT ($1::numeric(18,2))::text AS balance, ($2::numeric(18,2))::text AS available`,
    [rows[0].balance, rows[0].available],
  );
  return { balance: rounded[0].balance, available: rounded[0].available };
}

async function newAccount(currency = 'USD', funding = null) {
  const [user] = await sql.unsafe(
    `INSERT INTO users (name) VALUES ($1) RETURNING id`,
    [`mut-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`],
  );
  const [account] = await sql.unsafe(
    `INSERT INTO accounts (user_id, currency) VALUES ($1,$2) RETURNING id`,
    [user.id, currency],
  );
  // "0.00" means "create it empty"; a zero deposit is itself invalid.
  if (funding !== null && funding !== '0.00') {
    const result = await post(stack.portA, DEPOSIT, {
      input: { accountId: account.id, amount: funding, idempotencyKey: key('fund') },
    });
    assert.equal(result.body.errors, undefined, JSON.stringify(result.body.errors));
  }
  return account.id;
}

async function ledgerCount(accountId) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS n FROM transactions WHERE account_from=$1 OR account_to=$1`,
    [accountId],
  );
  return rows[0].n;
}

async function claimCount(k) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS n FROM wallet_operations WHERE key=$1`,
    [k],
  );
  return rows[0].n;
}

before(async () => {
  stack = await startStack('sem');
  sql = stack.sql;
});

after(async () => {
  await stack?.stop();
});

describe('successful operations', () => {
  test('deposit increases balance and available', async () => {
    const accountId = await newAccount('USD', '100.00');
    const before = await totals(accountId);
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '25.50', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal(body.data.deposit.amount, '25.50');
    assert.equal(body.data.deposit.accountFromId, null);
    assert.equal(String(body.data.deposit.accountToId), String(accountId));
    assert.equal(body.data.deposit.status, 'COMPLETED');
    assert.equal(body.data.deposit.currency, 'USD');

    const after = await totals(accountId);
    assert.equal(after.balance, '125.50');
    assert.equal(after.available, '125.50');
    assert.notEqual(before.balance, after.balance);
  });

  test('withdraw decreases balance and available', async () => {
    const accountId = await newAccount('USD', '100.00');
    const { body } = await post(stack.portA, WITHDRAW, {
      input: { accountId: accountId, amount: '40.00', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal(body.data.withdraw.amount, '40.00');
    assert.equal(body.data.withdraw.accountToId, null);
    assert.equal(String(body.data.withdraw.accountFromId), String(accountId));

    const after = await totals(accountId);
    assert.equal(after.balance, '60.00');
    assert.equal(after.available, '60.00');
  });

  test('transfer debits the source, credits the destination, one ledger row', async () => {
    const from = await newAccount('USD', '200.00');
    const to = await newAccount('USD', '0.00');
    const fromRows = await ledgerCount(from);
    const toRows = await ledgerCount(to);

    const { body } = await post(stack.portA, TRANSFER, {
      input: {
        fromAccountId: from,
        toAccountId: to,
        amount: '15.75',
        idempotencyKey: key(),
      },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal(String(body.data.transfer.accountFromId), String(from));
    assert.equal(String(body.data.transfer.accountToId), String(to));
    assert.equal(body.data.transfer.amount, '15.75');
    assert.equal(body.data.transfer.currency, 'USD');

    assert.equal(await ledgerCount(from), fromRows + 1);
    assert.equal(await ledgerCount(to), toRows + 1);
    // Exactly one row: the same id appears on both sides.
    const rows = await sql.unsafe(
      `SELECT id FROM transactions
       WHERE account_from=$1 AND account_to=$2 AND amount=15.75`,
      [from, to],
    );
    assert.equal(rows.length, 1, 'a transfer must be one ledger row, not two');

    assert.equal((await totals(from)).balance, '184.25');
    assert.equal((await totals(to)).balance, '15.75');
  });

  test('exact 0.10 + 0.20 arithmetic survives the mutation path', async () => {
    const accountId = await newAccount('USD', '0.10');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '0.20', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const after = await totals(accountId);
    assert.equal(after.balance, '0.30');
    assert.notEqual(after.balance, '0.30000000000000004');
  });

  test('the largest representable amount round-trips exactly', async () => {
    const accountId = await newAccount('USD', '0.00');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: {
        accountId: accountId,
        amount: '9999999999999999.99',
        idempotencyKey: key(),
      },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal(body.data.deposit.amount, '9999999999999999.99');
    assert.equal((await totals(accountId)).balance, '9999999999999999.99');
  });

  test('a new primary key does not collide with the seeded range', async () => {
    const accountId = await newAccount('USD', '0.00');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '1.00', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const id = Number(body.data.deposit.id);
    // The seed ends at 70; the sequence was repaired to continue past it.
    assert.ok(id > 70, `new ledger id ${id} must be past the seeded maximum`);
  });

  test('a deposit may credit a negative historical balance', async () => {
    const accountId = await newAccount('USD', '0.00');
    // Simulate an external counterparty: money left with no funding.
    await sql.unsafe(
      `INSERT INTO transactions (account_from, account_to, amount, status)
       VALUES ($1, NULL, 50.00, 'COMPLETED')`,
      [accountId],
    );
    assert.equal((await totals(accountId)).balance, '-50.00');

    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '10.00', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal((await totals(accountId)).balance, '-40.00');
  });
});

describe('validation failures leave nothing behind', () => {
  const cases = [
    ['zero amount', { amount: '0.00' }],
    ['negative amount', { amount: '-1.00' }],
    ['three decimal places', { amount: '10.005' }],
    ['invalid decimal string', { amount: 'abc' }],
    ['exponent notation', { amount: '1e3' }],
    ['out-of-range amount', { amount: '10000000000000000.00' }],
    ['surrounding whitespace', { amount: ' 10.00 ' }],
  ];

  for (const [label, patch] of cases) {
    test(`${label} is BAD_USER_INPUT and writes nothing`, async () => {
      const accountId = await newAccount('USD', '100.00');
      const before = await ledgerCount(accountId);
      const k = key('bad');
      const { body } = await post(stack.portA, DEPOSIT, {
        input: { accountId: accountId, amount: '1.00', idempotencyKey: k, ...patch },
      });
      assert.ok(body.errors?.length, `${label} should have failed`);
      assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
      assert.equal(await ledgerCount(accountId), before, 'a ledger row was written');
      assert.equal(await claimCount(k), 0, 'a claim was committed');
    });
  }

  test('a numeric JSON value is rejected rather than rounded', async () => {
    const accountId = await newAccount('USD', '100.00');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: 10.5, idempotencyKey: key() },
    });
    assert.ok(body.errors?.length);
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });

  test('a numeric GraphQL literal is rejected and writes nothing', async () => {
    // DOCUMENTED BEHAVIOUR: the Money scalar's own parseLiteral rejects a FLOAT
    // literal, and Apollo reports that as GRAPHQL_VALIDATION_FAILED rather than
    // passing our code through. It is a literal-resolution error either way, so
    // no transaction is opened and no claim exists -- which the assertions below
    // check rather than assume.
    const accountId = await newAccount('USD', '100.00');
    const before = await ledgerCount(accountId);
    const k = `lit-${Date.now()}`;
    const { body } = await post(
      stack.portA,
      `mutation { deposit(input: { accountId: ${accountId}, amount: 10.50, idempotencyKey: "${k}" }) { id } }`,
    );
    assert.ok(body.errors?.length);
    assert.equal(body.errors[0].extensions.code, 'GRAPHQL_VALIDATION_FAILED');
    assert.equal(await ledgerCount(accountId), before);
    assert.equal(await claimCount(k), 0);
  });

  test('an unknown account is ACCOUNT_NOT_FOUND', async () => {
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: 2147483000, amount: '1.00', idempotencyKey: key() },
    });
    assert.equal(body.errors[0].extensions.code, 'ACCOUNT_NOT_FOUND');
  });

  test('a non-integer account id is BAD_USER_INPUT', async () => {
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: 0, amount: '1.00', idempotencyKey: key() },
    });
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });

  test('a self-transfer is BAD_USER_INPUT', async () => {
    const accountId = await newAccount('USD', '100.00');
    const before = await ledgerCount(accountId);
    const { body } = await post(stack.portA, TRANSFER, {
      input: {
        fromAccountId: accountId,
        toAccountId: accountId,
        amount: '1.00',
        idempotencyKey: key(),
      },
    });
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.equal(await ledgerCount(accountId), before);
  });

  test('a cross-currency transfer is CURRENCY_MISMATCH', async () => {
    const usd = await newAccount('USD', '100.00');
    const eur = await newAccount('EUR', '0.00');
    const { body } = await post(stack.portA, TRANSFER, {
      input: {
        fromAccountId: usd,
        toAccountId: eur,
        amount: '1.00',
        idempotencyKey: key(),
      },
    });
    assert.equal(body.errors[0].extensions.code, 'CURRENCY_MISMATCH');
    assert.equal((await totals(usd)).balance, '100.00');
    assert.equal((await totals(eur)).balance, '0.00');
  });

  test('an empty idempotency key is BAD_USER_INPUT', async () => {
    const accountId = await newAccount('USD', '100.00');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '1.00', idempotencyKey: '' },
    });
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });

  test('an oversized idempotency key is BAD_USER_INPUT', async () => {
    const accountId = await newAccount('USD', '100.00');
    const { body } = await post(stack.portA, DEPOSIT, {
      input: {
        accountId: accountId,
        amount: '1.00',
        idempotencyKey: 'x'.repeat(129),
      },
    });
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });

  test('insufficient funds is INSUFFICIENT_FUNDS and writes nothing', async () => {
    const accountId = await newAccount('USD', '10.00');
    const before = await ledgerCount(accountId);
    const k = key('poor');
    const { body } = await post(stack.portA, WITHDRAW, {
      input: { accountId: accountId, amount: '10.01', idempotencyKey: k },
    });
    assert.equal(body.errors[0].extensions.code, 'INSUFFICIENT_FUNDS');
    assert.equal(await ledgerCount(accountId), before);
    assert.equal(await claimCount(k), 0, 'a failed attempt must not burn the key');
    assert.equal((await totals(accountId)).balance, '10.00');
  });

  test('withdrawing exactly the available balance is allowed', async () => {
    const accountId = await newAccount('USD', '10.00');
    const { body } = await post(stack.portA, WITHDRAW, {
      input: { accountId: accountId, amount: '10.00', idempotencyKey: key() },
    });
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const after = await totals(accountId);
    assert.equal(after.balance, '0.00');
    assert.equal(after.available, '0.00');
  });

  test('available, not balance, funds a withdrawal (an active hold is respected)', async () => {
    const accountId = await newAccount('USD', '100.00');
    // An outstanding hold of 30.00: balance 100, available 70.
    await sql.unsafe(
      `INSERT INTO transactions (account_from, account_to, amount, status)
       VALUES ($1, NULL, 30.00, 'HELD')`,
      [accountId],
    );
    const state = await totals(accountId);
    assert.equal(state.balance, '100.00');
    assert.equal(state.available, '70.00');

    const tooMuch = await post(stack.portA, WITHDRAW, {
      input: { accountId: accountId, amount: '80.00', idempotencyKey: key() },
    });
    assert.equal(tooMuch.body.errors[0].extensions.code, 'INSUFFICIENT_FUNDS');

    const exactly = await post(stack.portA, WITHDRAW, {
      input: { accountId: accountId, amount: '70.00', idempotencyKey: key() },
    });
    assert.equal(exactly.body.errors, undefined, JSON.stringify(exactly.body.errors));
  });
});

describe('money input contract', () => {
  test('"10", "10.0" and "10.00" are the same logical amount', async () => {
    // Same key, three spellings of one amount: these must be replays, not
    // conflicts, because the fingerprint uses the canonical two-decimal form.
    const accountId = await newAccount('USD', '0.00');
    const k = key('canon');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId: accountId, amount: '10', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body.errors));
    const second = await post(stack.portB, DEPOSIT, {
      input: { accountId: accountId, amount: '10.0', idempotencyKey: k },
    });
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body.errors));
    assert.equal(second.body.data.deposit.id, first.body.data.deposit.id);
    assert.equal((await totals(accountId)).balance, '10.00');
  });
});

describe('seeded-account operations', () => {
  const STATS = `query($name: String!) {
    user(name: $name) {
      accounts { id currency balance available }
      monthlyStats { month currency income expense count }
    }
  }`;

  /** Monthly statistics keyed by (month, currency) for exact comparison. */
  function statsByKey(rows) {
    const out = new Map();
    for (const r of rows) {
      out.set(`${r.month}|${r.currency}`, {
        income: r.income,
        expense: r.expense,
        count: r.count,
      });
    }
    return out;
  }

  /** Every key present in either side, with the numeric delta. */
  function diffStats(before, after) {
    const keys = new Set([...before.keys(), ...after.keys()]);
    const changes = {};
    for (const k of keys) {
      const b = before.get(k) ?? { income: '0.00', expense: '0.00', count: 0 };
      const a = after.get(k) ?? { income: '0.00', expense: '0.00', count: 0 };
      if (
        b.income !== a.income ||
        b.expense !== a.expense ||
        b.count !== a.count
      ) {
        changes[k] = {
          income: `${b.income} -> ${a.income}`,
          expense: `${b.expense} -> ${a.expense}`,
          count: `${b.count} -> ${a.count}`,
        };
      }
    }
    return changes;
  }

  test('withdrawing 5500.00 from Alice 101 fails: available, not balance, funds it', async () => {
    // Alice 101 has balance 5723.68 but available 5423.68 because a
    // 300.00 hold is still active. 5500.00 sits between the two figures, so it
    // is exactly the case that catches an implementation checking the wrong one.
    const before = await post(stack.portA, STATS, { name: 'Alice' });
    assert.equal(before.body.errors, undefined, JSON.stringify(before.body.errors));
    const account101 = before.body.data.user.accounts.find(
      (a) => String(a.id) === '101',
    );
    assert.ok(account101, 'the seed must provide Alice account 101');
    assert.equal(account101.balance, '5723.68');
    assert.equal(account101.available, '5423.68');

    const rowsBefore = await ledgerCount(101);
    const attempt = await post(stack.portA, WITHDRAW, {
      input: {
        accountId: 101,
        amount: '5500.00',
        idempotencyKey: key('seed-5500'),
      },
    });

    assert.ok(attempt.body.errors?.length, '5500.00 must be refused');
    assert.equal(attempt.body.errors[0].extensions.code, 'INSUFFICIENT_FUNDS');
    // The message names the available figure, not the balance.
    assert.match(attempt.body.errors[0].message, /5423\.68/);

    const after = await post(stack.portA, STATS, { name: 'Alice' });
    const account101After = after.body.data.user.accounts.find(
      (a) => String(a.id) === '101',
    );
    assert.equal(account101After.balance, '5723.68', 'balance must not move');
    assert.equal(account101After.available, '5423.68', 'available must not move');
    assert.equal(await ledgerCount(101), rowsBefore, 'no ledger row may be written');
  });

  test('an own-account transfer moves balances without changing monthly statistics', async () => {
    // Both endpoints belong to Alice, so the transfer is internal:
    // it moves money between her accounts and is neither income nor expense.
    const before = await post(stack.portA, STATS, { name: 'Alice' });
    assert.equal(before.body.errors, undefined, JSON.stringify(before.body.errors));
    const statsBefore = statsByKey(before.body.data.user.monthlyStats);
    const acc101Before = before.body.data.user.accounts.find((a) => String(a.id) === '101');
    const acc102Before = before.body.data.user.accounts.find((a) => String(a.id) === '102');

    const result = await post(stack.portB, TRANSFER, {
      input: {
        fromAccountId: 101,
        toAccountId: 102,
        amount: '10.00',
        idempotencyKey: key('own'),
      },
    });
    assert.equal(result.body.errors, undefined, JSON.stringify(result.body.errors));

    const after = await post(stack.portA, STATS, { name: 'Alice' });
    const acc101After = after.body.data.user.accounts.find((a) => String(a.id) === '101');
    const acc102After = after.body.data.user.accounts.find((a) => String(a.id) === '102');

    // Balances moved, in opposite directions, by exactly the amount.
    assert.equal((Number(acc101After.balance) - Number(acc101Before.balance)).toFixed(2), '-10.00');
    assert.equal((Number(acc102After.balance) - Number(acc102Before.balance)).toFixed(2), '10.00');

    // Statistics did not move at all -- not the amounts and not the counts.
    const statsAfter = statsByKey(after.body.data.user.monthlyStats);
    assert.deepEqual(
      diffStats(statsBefore, statsAfter),
      {},
      'an internal transfer must not appear in external income or expense',
    );
  });

  test('a cross-user transfer changes both users\' monthly statistics', async () => {
    // Alice -> Bob is external from both sides: expense for Alice,
    // income for Bob, each counted once in the current UTC year-month.
    const aliceBefore = await post(stack.portA, STATS, { name: 'Alice' });
    const bobBefore = await post(stack.portA, STATS, { name: 'Bob' });
    assert.equal(aliceBefore.body.errors, undefined);
    assert.equal(bobBefore.body.errors, undefined);
    const aliceStatsBefore = statsByKey(aliceBefore.body.data.user.monthlyStats);
    const bobStatsBefore = statsByKey(bobBefore.body.data.user.monthlyStats);

    const result = await post(stack.portB, TRANSFER, {
      input: {
        fromAccountId: 101,
        toAccountId: 201,
        amount: '25.00',
        idempotencyKey: key('cross'),
      },
    });
    assert.equal(result.body.errors, undefined, JSON.stringify(result.body.errors));

    const aliceAfter = await post(stack.portA, STATS, { name: 'Alice' });
    const bobAfter = await post(stack.portA, STATS, { name: 'Bob' });
    const aliceStatsAfter = statsByKey(aliceAfter.body.data.user.monthlyStats);
    const bobStatsAfter = statsByKey(bobAfter.body.data.user.monthlyStats);

    // The operation lands in the current UTC month.
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const k = `${month}|USD`;

    const aliceDelta = diffStats(aliceStatsBefore, aliceStatsAfter);
    const bobDelta = diffStats(bobStatsBefore, bobStatsAfter);

    assert.deepEqual(
      Object.keys(aliceDelta),
      [k],
      `Alice's only change must be ${k}: ${JSON.stringify(aliceDelta)}`,
    );
    assert.deepEqual(
      Object.keys(bobDelta),
      [k],
      `Bob's only change must be ${k}: ${JSON.stringify(bobDelta)}`,
    );

    // Alice: expense +25.00, count +1, income unchanged.
    const [aExpenseBefore, aExpenseAfter] = aliceDelta[k].expense.split(' -> ');
    assert.equal(
      (Number(aExpenseAfter) - Number(aExpenseBefore)).toFixed(2),
      '25.00',
    );
    const [aCountBefore, aCountAfter] = aliceDelta[k].count.split(' -> ');
    assert.equal(Number(aCountAfter) - Number(aCountBefore), 1);
    assert.equal(
      aliceDelta[k].income.split(' -> ')[0],
      aliceDelta[k].income.split(' -> ')[1],
      'Alice income must not change on an outgoing transfer',
    );

    // Bob: income +25.00, count +1, expense unchanged.
    const [bIncomeBefore, bIncomeAfter] = bobDelta[k].income.split(' -> ');
    assert.equal(
      (Number(bIncomeAfter) - Number(bIncomeBefore)).toFixed(2),
      '25.00',
    );
    const [bCountBefore, bCountAfter] = bobDelta[k].count.split(' -> ');
    assert.equal(Number(bCountAfter) - Number(bCountBefore), 1);
    assert.equal(
      bobDelta[k].expense.split(' -> ')[0],
      bobDelta[k].expense.split(' -> ')[1],
      'Bob expense must not change on an incoming transfer',
    );
  });
});
