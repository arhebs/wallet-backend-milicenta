/**
 * Concurrency: the tests these guarantees rest on.
 *
 * Every scenario here runs against TWO REAL PROCESSES sharing ONE PostgreSQL
 * database. Requests are released together through a barrier rather than by
 * sleeping, because a sleep-based "race" mostly measures the scheduler.
 *
 * The snapshot test is the important one. It holds an account lock in a raw
 * database transaction, starts a withdrawal through the application, commits a
 * competing ledger row, and only then releases the lock. If the application's
 * balance read used the snapshot it took BEFORE waiting, it would compute the
 * old available balance and approve a withdrawal that should fail. That single
 * behaviour is why mutations run at READ COMMITTED with the lock and the
 * aggregate as separate statements.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startStack } from './harness.mjs';

let stack;
let sql;

const DEPOSIT = `mutation($input: DepositInput!) {
  deposit(input: $input) { id amount }
}`;
const WITHDRAW = `mutation($input: WithdrawInput!) {
  withdraw(input: $input) { id amount accountFromId }
}`;
const TRANSFER = `mutation($input: TransferInput!) {
  transfer(input: $input) { id amount accountFromId accountToId }
}`;

let seq = 0;
function key(prefix = 'cc') {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

async function post(port, query, variables) {
  const response = await fetch(`http://127.0.0.1:${port}/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  return {
    body: await response.json(),
    instance: response.headers.get('x-instance-id'),
  };
}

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
  const rounded = await sql.unsafe(
    `SELECT ($1::numeric(18,2))::text AS balance, ($2::numeric(18,2))::text AS available`,
    [rows[0].balance, rows[0].available],
  );
  return rounded[0];
}

async function newAccount(currency = 'USD', funding = null) {
  const [user] = await sql.unsafe(
    `INSERT INTO users (name) VALUES ($1) RETURNING id`,
    [`cc-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`],
  );
  const [account] = await sql.unsafe(
    `INSERT INTO accounts (user_id, currency) VALUES ($1,$2) RETURNING id`,
    [user.id, currency],
  );
  if (funding && funding !== '0.00') {
    const r = await post(stack.portA, DEPOSIT, {
      input: { accountId: account.id, amount: funding, idempotencyKey: key('fund') },
    });
    assert.equal(r.body.errors, undefined, JSON.stringify(r.body.errors));
  }
  return account.id;
}

/**
 * Successful WITHDRAWAL rows: outgoing, no destination account.
 *
 * Named precisely because the number it returns is not "the ledger rows for
 * this account". An account funded by one deposit and debited by ten
 * withdrawals has eleven rows in total; ten of them are withdrawals and one is
 * the funding credit. Asserting `withdrawalRows === 10` is a statement about
 * the ten operations, and the funding row is counted separately below.
 */
async function withdrawalRows(accountId) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS n FROM transactions
     WHERE account_from=$1 AND account_to IS NULL`,
    [accountId],
  );
  return rows[0].n;
}

/**
 * Every row touching the account, classified by the SHAPE of the row.
 *
 * Not by whether it carries a claim: the funding deposit in these scenarios is
 * made through the mutation API, so it has a claim as well. "funding" means
 * money arrived from outside the bank; "withdrawals" means an outgoing row with
 * no destination account.
 */
async function rowBreakdown(accountId) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE account_to = $1 AND account_from IS NULL)::int AS funding,
            count(*) FILTER (WHERE account_from = $1 AND account_to IS NULL)::int AS withdrawals
     FROM transactions
     WHERE account_from=$1 OR account_to=$1`,
    [accountId],
  );
  return rows[0];
}

async function claimRows(prefix) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS n FROM wallet_operations WHERE key LIKE $1`,
    [`${prefix}%`],
  );
  return rows[0].n;
}

/**
 * A barrier: every participant awaits `arrive()`, which resolves for all of
 * them in the same tick. No fixed sleep decides when the race starts.
 */
function barrier(parties) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === parties) {
      release();
    }
    await gate;
  };
}

before(async () => {
  stack = await startStack('cc');
  sql = stack.sql;
});

after(async () => {
  await stack?.stop();
});

describe('cross-replica withdrawal races', () => {
  test('two withdrawals of 80.00 from 100.00: one succeeds, one is refused', async () => {
    // Repeated on fresh fixtures: a single pass can pass by luck.
    for (let round = 0; round < 5; round += 1) {
      const accountId = await newAccount('USD', '100.00');
      const start = await totals(accountId);
      assert.equal(start.available, '100.00');

      const ready = barrier(2);
      const attempt = async (port) => {
        await ready();
        return post(port, WITHDRAW, {
          input: { accountId, amount: '80.00', idempotencyKey: key('wd') },
        });
      };
      const [a, b] = await Promise.all([attempt(stack.portA), attempt(stack.portB)]);

      assert.notEqual(a.instance, b.instance, 'both requests hit the same replica');

      const winners = [a, b].filter((r) => r.body.errors === undefined);
      const losers = [a, b].filter((r) => r.body.errors !== undefined);
      assert.equal(winners.length, 1, `round ${round}: expected exactly one winner, got ${winners.length}`);
      assert.equal(losers.length, 1);
      assert.equal(
        losers[0].body.errors[0].extensions.code,
        'INSUFFICIENT_FUNDS',
        `round ${round}: ${JSON.stringify(losers[0].body.errors)}`,
      );

      const end = await totals(accountId);
      assert.equal(end.balance, '20.00', `round ${round}: balance`);
      assert.equal(end.available, '20.00', `round ${round}: available`);
      assert.equal(
        await withdrawalRows(accountId),
        1,
        `round ${round}: successful withdrawal rows`,
      );
      const rows = await rowBreakdown(accountId);
      assert.equal(rows.funding, 1, `round ${round}: exactly one funding deposit`);
      assert.equal(rows.withdrawals, 1, `round ${round}: exactly one withdrawal`);
      assert.equal(
        rows.total,
        2,
        `round ${round}: total ledger rows = 1 funding + 1 withdrawal`,
      );
    }
  });

  test('twenty simultaneous withdrawals of 10.00 from 100.00: exactly ten succeed', async () => {
    const accountId = await newAccount('USD', '100.00');
    const parties = 20;
    const ready = barrier(parties);

    const results = await Promise.all(
      Array.from({ length: parties }, async (_, i) => {
        await ready();
        const port = i % 2 === 0 ? stack.portA : stack.portB;
        const r = await post(port, WITHDRAW, {
          input: {
            accountId,
            amount: '10.00',
            idempotencyKey: key(`hc-${i}`),
          },
        });
        return { ...r, index: i };
      }),
    );

    const instances = new Set(results.map((r) => r.instance));
    assert.equal(instances.size, 2, 'the load must actually reach both replicas');

    const successes = results.filter((r) => r.body.errors === undefined);
    const failures = results.filter((r) => r.body.errors !== undefined);
    assert.equal(successes.length, 10, `expected 10 successes, got ${successes.length}`);
    assert.equal(failures.length, 10, `expected 10 refusals, got ${failures.length}`);

    for (const failure of failures) {
      assert.equal(
        failure.body.errors[0].extensions.code,
        'INSUFFICIENT_FUNDS',
        `unexpected failure code: ${JSON.stringify(failure.body.errors)}`,
      );
    }

    const end = await totals(accountId);
    assert.equal(end.balance, '0.00');
    assert.equal(end.available, '0.00');
    assert.equal(
      await withdrawalRows(accountId),
      10,
      'successful withdrawal rows must equal successes',
    );
    const rows = await rowBreakdown(accountId);
    assert.equal(rows.funding, 1, 'exactly one funding deposit');
    assert.equal(rows.withdrawals, 10, 'exactly ten withdrawal rows');
    assert.equal(
      rows.total,
      11,
      'total ledger rows must be 1 funding deposit + 10 withdrawals',
    );
    assert.equal(
      await claimRows('hc-'),
      10,
      'one idempotency record per successful withdrawal',
    );

    // No duplicate operation: every success names a distinct ledger row.
    const ids = new Set(successes.map((r) => r.body.data.withdraw.id));
    assert.equal(ids.size, 10, 'two successes shared one ledger row');
  });
});

describe('opposing transfers', () => {
  test('20 transfers each way between two funded accounts conserve funds', async () => {
    const a = await newAccount('USD', '1000.00');
    const b = await newAccount('USD', '1000.00');
    const parties = 40;
    const ready = barrier(parties);

    const results = await Promise.all(
      Array.from({ length: parties }, async (_, i) => {
        await ready();
        // Half the transfers run A->B, half B->A, alternating replicas, so the
        // two directions really do overlap in time on different processes.
        const forward = i < parties / 2;
        const port = i % 2 === 0 ? stack.portA : stack.portB;
        return post(port, TRANSFER, {
          input: {
            fromAccountId: forward ? a : b,
            toAccountId: forward ? b : a,
            amount: '10.00',
            idempotencyKey: key(`opp-${i}`),
          },
        });
      }),
    );

    const errors = results.filter((r) => r.body.errors !== undefined);
    assert.equal(
      errors.length,
      0,
      `every valid transfer must commit; failures: ${JSON.stringify(errors.map((e) => e.body.errors))}`,
    );

    const ends = { a: await totals(a), b: await totals(b) };
    assert.equal(ends.a.balance, '1000.00', 'funds were not conserved');
    assert.equal(ends.b.balance, '1000.00');
    assert.equal(
      await claimRows('opp-'),
      parties,
      'every transfer must leave exactly one completed claim',
    );

    const rows = await sql.unsafe(
      `SELECT count(*)::int AS n FROM transactions
       WHERE (account_from=$1 AND account_to=$2) OR (account_from=$2 AND account_to=$1)`,
      [a, b],
    );
    assert.equal(rows[0].n, parties, 'one ledger row per transfer');
  });
});

describe('snapshot correctness', () => {
  test('a withdrawal that waited on a lock reads the balance committed by the winner', async () => {
    // This is the regression the whole design exists for.
    //
    //   1. A raw transaction locks the account and holds the lock.
    //   2. The application starts a withdrawal, which blocks on that lock.
    //   3. The raw transaction inserts a COMPLETED withdrawal of the whole
    //      balance and commits, releasing the lock.
    //   4. The application's withdrawal must observe the NEW available balance
    //      -- zero -- and refuse. Under REPEATABLE READ it would read the
    //      snapshot from before the wait, see 100.00, and approve.
    const accountId = await newAccount('USD', '100.00');

    const holder = await sql.reserve();
    let applicationResult;
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe(
        'SELECT id FROM accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );

      // Start the application's withdrawal while the lock is held. It will park
      // on the account row.
      const inFlight = post(stack.portA, WITHDRAW, {
        input: { accountId, amount: '90.00', idempotencyKey: key('snap') },
      });

      // Give it time to reach the lock and block, then commit a competing row.
      // The wait is not the proof: the assertion below is, and it fails if the
      // application read a stale snapshot regardless of timing.
      await new Promise((resolve) => setTimeout(resolve, 1500));

      await holder.unsafe(
        `INSERT INTO transactions (account_from, account_to, amount, status)
         VALUES ($1, NULL, 100.00, 'COMPLETED')`,
        [accountId],
      );
      await holder.unsafe('COMMIT');

      applicationResult = await inFlight;
    } finally {
      await holder.release();
    }

    // The account now has balance 0.00 (100 funded, 100 withdrawn by the holder
    // transaction), so a 90.00 withdrawal cannot be funded.
    const state = await totals(accountId);
    assert.equal(state.balance, '0.00', 'the competing transaction must have committed');

    assert.ok(
      applicationResult.body.errors?.length,
      'the waiting withdrawal must be refused, not approved on a stale balance',
    );
    assert.equal(
      applicationResult.body.errors[0].extensions.code,
      'INSUFFICIENT_FUNDS',
    );
    assert.equal(
      await withdrawalRows(accountId),
      1,
      'only the holder transaction wrote a withdrawal row',
    );
  });

  test('a withdrawal that waited on a lock succeeds when the winner left enough', async () => {
    // The mirror image: the same blocking shape, but the competing row leaves
    // 60.00 available, so a 50.00 withdrawal must be approved. This proves the
    // waiting statement sees the new row rather than merely refusing.
    const accountId = await newAccount('USD', '100.00');

    const holder = await sql.reserve();
    let applicationResult;
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe(
        'SELECT id FROM accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      const inFlight = post(stack.portB, WITHDRAW, {
        input: { accountId, amount: '50.00', idempotencyKey: key('snap2') },
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await holder.unsafe(
        `INSERT INTO transactions (account_from, account_to, amount, status)
         VALUES ($1, NULL, 40.00, 'COMPLETED')`,
        [accountId],
      );
      await holder.unsafe('COMMIT');
      applicationResult = await inFlight;
    } finally {
      await holder.release();
    }

    assert.equal(
      applicationResult.body.errors,
      undefined,
      JSON.stringify(applicationResult.body.errors),
    );
    const state = await totals(accountId);
    assert.equal(state.balance, '10.00', '100 funded - 40 - 50');
  });
});

describe('atomicity', () => {
  test('a failure after the ledger insert rolls back both writes', async () => {
    // A database trigger makes the claim-completion step fail. The ledger row
    // and the claim must both disappear: a committed claim pointing at nothing,
    // or a ledger row with no claim, are both corruption.
    const accountId = await newAccount('USD', '100.00');
    const before = await totals(accountId);
    const k = key('atomic');

    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION fail_claim_completion() RETURNS trigger AS $$
      BEGIN
        IF NEW.transaction_id IS NOT NULL AND OLD.transaction_id IS NULL THEN
          RAISE EXCEPTION 'injected failure completing the idempotency record';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await sql.unsafe(`
      CREATE TRIGGER fail_claim_completion
      BEFORE UPDATE ON wallet_operations
      FOR EACH ROW EXECUTE FUNCTION fail_claim_completion();
    `);

    try {
      const result = await post(stack.portA, DEPOSIT, {
        input: { accountId, amount: '5.00', idempotencyKey: k },
      });
      assert.ok(result.body.errors?.length, 'the injected failure must surface as an error');
      assert.equal(result.body.errors[0].extensions.code, 'INTERNAL_SERVER_ERROR');
    } finally {
      await sql.unsafe('DROP TRIGGER IF EXISTS fail_claim_completion ON wallet_operations');
      await sql.unsafe('DROP FUNCTION IF EXISTS fail_claim_completion()');
    }

    const afterState = await totals(accountId);
    assert.equal(afterState.balance, before.balance, 'the ledger row was not rolled back');
    assert.equal(
      (await sql.unsafe('SELECT count(*)::int AS n FROM wallet_operations WHERE key=$1', [k]))[0].n,
      0,
      'the claim was not rolled back',
    );

    // And the key is still usable: the failure consumed nothing.
    const retried = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '5.00', idempotencyKey: k },
    });
    assert.equal(retried.body.errors, undefined, JSON.stringify(retried.body.errors));
    assert.equal((await totals(accountId)).balance, '105.00');
  });
});

describe('read consistency during concurrent writes', () => {
  const USER = `query($name: String!) {
    user(name: $name) {
      accounts { id currency balance available }
      monthlyStats { month currency income expense count }
    }
  }`;

  /** The account row and the current UTC month's USD group, or null. */
  function snapshotOf(body) {
    const user = body.data?.user;
    if (!user) return null;
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const group = user.monthlyStats.find((r) => r.month === month && r.currency === 'USD');
    return {
      accounts: user.accounts.map((a) => ({
        id: String(a.id),
        balance: a.balance,
        available: a.available,
      })),
      income: group?.income ?? '0.00',
      count: group?.count ?? 0,
    };
  }

  test('a read stalled mid-transaction does not see a write committed while it waited', async () => {
    // This is deterministic rather than a fuzz: a reader is blocked
    // on its FIRST statement, a deposit commits underneath it, and the read then
    // completes. Because readUser runs at REPEATABLE READ, its snapshot predates
    // the commit, so the whole response -- balance, available AND monthlyStats --
    // must describe the state before the deposit. A reader that opened a new
    // snapshot per statement would see the new balance and the new income in the
    // same response, which is the inconsistency this test exists to catch.
    // A user of our own, so no other test's rows can move the numbers.
    const name = `readcons-${Date.now()}`;
    const [user] = await sql.unsafe(`INSERT INTO users (name) VALUES ($1) RETURNING id`, [name]);
    const [account] = await sql.unsafe(
      `INSERT INTO accounts (user_id, currency) VALUES ($1,'USD') RETURNING id`,
      [user.id],
    );
    const accountId = account.id;
    const funded = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '100.00', idempotencyKey: key('rc-fund') },
    });
    assert.equal(funded.body.errors, undefined, JSON.stringify(funded.body.errors));

    const before = snapshotOf((await post(stack.portA, USER, { name })).body);
    assert.ok(before, 'the user must be readable');
    assert.equal(before.accounts[0].balance, '100.00');
    const incomeBefore = before.income;
    const countBefore = before.count;

    // Hold ACCESS EXCLUSIVE on users. The read's first statement is the user
    // lookup, so it parks here before it has read anything else. The deposit
    // never touches users, so it proceeds.
    const holder = await sql.reserve();
    let stalled;
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');

      stalled = post(stack.portA, USER, { name });
      // Let it reach the lock and park there.
      await new Promise((resolve) => setTimeout(resolve, 1200));

      const deposit = await post(stack.portB, DEPOSIT, {
        input: { accountId, amount: '25.00', idempotencyKey: key('rc-write') },
      });
      assert.equal(deposit.body.errors, undefined, JSON.stringify(deposit.body.errors));

      await holder.unsafe('COMMIT');
    } finally {
      await holder.release();
    }

    const during = snapshotOf((await stalled).body);
    assert.ok(during, 'the stalled read must return a payload');

    // The read must describe the PRE-deposit state, consistently.
    assert.equal(
      during.accounts[0].balance,
      '100.00',
      'the stalled read observed a commit that landed after its snapshot',
    );
    assert.equal(during.accounts[0].available, '100.00');
    assert.equal(
      during.income,
      incomeBefore,
      'monthlyStats disagreed with the balance inside one response',
    );
    assert.equal(during.count, countBefore);
    assert.equal(during.accounts[0].balance, before.accounts[0].balance);
    assert.equal(during.income, before.income);

    // And a fresh read afterwards must show the deposit, proving it really
    // committed and the test is not passing because nothing happened.
    const after = snapshotOf((await post(stack.portA, USER, { name })).body);
    assert.equal(after.accounts[0].balance, '125.00');
    assert.equal(Number(after.income) - Number(incomeBefore), 25);
  });

  test('every response stays internally consistent while writes are landing', async () => {
    // The fuzz half of that pair: readers and writers run together and each
    // response must satisfy an invariant that spans two aggregates. All writes
    // here are deposits to one account, so within any single snapshot
    //   (balance - baseline) == (income - baselineIncome)
    // A response assembled from two different snapshots violates it.
    const name = `readrace-${Date.now()}`;
    const [user] = await sql.unsafe(`INSERT INTO users (name) VALUES ($1) RETURNING id`, [name]);
    const [account] = await sql.unsafe(
      `INSERT INTO accounts (user_id, currency) VALUES ($1,'USD') RETURNING id`,
      [user.id],
    );
    const accountId = account.id;
    const funded = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '1000.00', idempotencyKey: key('rr-fund') },
    });
    assert.equal(funded.body.errors, undefined, JSON.stringify(funded.body.errors));

    const base = snapshotOf((await post(stack.portA, USER, { name })).body);
    assert.ok(base);

    const writers = 25;
    const readers = 40;
    const ready = barrier(writers + readers);

    const writeJobs = Array.from({ length: writers }, async (_, i) => {
      await ready();
      return post(i % 2 === 0 ? stack.portA : stack.portB, DEPOSIT, {
        input: { accountId, amount: '1.00', idempotencyKey: key(`rr-w-${i}`) },
      });
    });
    const readJobs = Array.from({ length: readers }, async (_, i) => {
      await ready();
      const r = await post(i % 2 === 0 ? stack.portA : stack.portB, USER, { name });
      return { ...r, index: i };
    });

    const [writes, reads] = await Promise.all([
      Promise.all(writeJobs),
      Promise.all(readJobs),
    ]);

    for (const w of writes) {
      assert.equal(w.body.errors, undefined, JSON.stringify(w.body.errors));
    }

    let checked = 0;
    for (const r of reads) {
      const snap = snapshotOf(r.body);
      assert.ok(snap, `read ${r.index} returned no user`);
      const balanceDelta = Number(snap.accounts[0].balance) - Number(base.accounts[0].balance);
      const incomeDelta = Number(snap.income) - Number(base.income);
      assert.equal(
        balanceDelta.toFixed(2),
        incomeDelta.toFixed(2),
        `read ${r.index} was assembled from more than one snapshot: ` +
          `balance moved ${balanceDelta} but income moved ${incomeDelta}`,
      );
      // Deposits are the only writes, so the count must track the income too.
      assert.equal(
        snap.count - base.count,
        Math.round(incomeDelta),
        `read ${r.index}: count and income disagree`,
      );
      checked += 1;
    }
    assert.equal(checked, readers);

    const end = snapshotOf((await post(stack.portA, USER, { name })).body);
    assert.equal(end.accounts[0].balance, '1025.00');
  });
});
