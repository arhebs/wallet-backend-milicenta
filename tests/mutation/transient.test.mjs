/**
 * Transient failures, induced for real.
 *
 * The classifier in `src/wallet/domain/retry-policy.ts` is unit-tested against
 * error objects captured from this stack, but a unit test cannot show that the
 * classifier is actually reached: a service that swallowed the classification,
 * or a resolver that re-labelled it, would still leave every unit test green.
 * These two tests drive the whole path — PostgreSQL raises the error, Prisma
 * wraps it, the service classifies it, the resolver maps it — and assert on the
 * GraphQL response a client would receive.
 *
 * Both use a disposable Compose project (tmpfs database, two replicas) and
 * neither touches the working stack.
 *
 * NOTE ON TRANSACTIONS
 *   The `postgres` driver refuses a bare `BEGIN` on a pooled client
 *   (`UNSAFE_TRANSACTION`). Everything transactional here goes through
 *   `sql.begin()`, which reserves one connection for the callback.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startStack } from './harness.mjs';

let stack;
let sql;

const DEPOSIT = `mutation($input: DepositInput!) {
  deposit(input: $input) { id amount status }
}`;
const TRANSFER = `mutation($input: TransferInput!) {
  transfer(input: $input) { id amount accountFromId accountToId status }
}`;

let seq = 0;
function key(prefix = 'tr') {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function post(port, query, variables) {
  const response = await fetch(`http://127.0.0.1:${port}/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  return { body: await response.json(), instance: response.headers.get('x-instance-id') };
}

async function newAccount(funding = null) {
  const [user] = await sql.unsafe(`INSERT INTO users (name) VALUES ($1) RETURNING id`, [
    `transient-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  ]);
  const [account] = await sql.unsafe(
    `INSERT INTO accounts (user_id, currency) VALUES ($1,'USD') RETURNING id`,
    [user.id],
  );
  if (funding && funding !== '0.00') {
    const r = await post(stack.portA, DEPOSIT, {
      input: { accountId: account.id, amount: funding, idempotencyKey: key('fund') },
    });
    assert.equal(r.body.errors, undefined, JSON.stringify(r.body.errors));
  }
  return account.id;
}

async function ledgerRows(accountId) {
  const rows = await sql.unsafe(
    `SELECT id FROM transactions WHERE account_from=$1 OR account_to=$1`,
    [accountId],
  );
  return rows.length;
}

/**
 * Ledger rows touching ANY of these accounts, counted once each.
 *
 * A transfer row has both account_from and account_to set, so summing the
 * per-account counts above counts it twice. On a two-account scenario that
 * turns an honest 1-row transfer into an apparent 2-row write and makes a
 * correct implementation look like it double-wrote.
 */
async function ledgerRowsAcross(accountIds) {
  const rows = await sql.unsafe(
    `SELECT DISTINCT id FROM transactions
      WHERE account_from = ANY($1::int[]) OR account_to = ANY($1::int[])`,
    [accountIds],
  );
  return rows.length;
}

async function claimCount(k) {
  const rows = await sql.unsafe(
    `SELECT count(*)::int AS n FROM wallet_operations WHERE key=$1`,
    [k],
  );
  return rows[0].n;
}

/** Wait until some backend other than this one is blocked on a lock. */
async function waitForBlockedBackend(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await sql.unsafe(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('no backend ever blocked on a lock');
}

before(async () => {
  stack = await startStack('transient');
  sql = stack.sql;
});

after(async () => {
  // A test that died mid-way could leave the shortened lock_timeout behind.
  // The stack is disposable and about to be torn down, but the reset keeps a
  // failure from cascading into the next suite if teardown is ever skipped.
  try {
    await sql.unsafe(`ALTER DATABASE wallet RESET lock_timeout`);
  } catch {
    // best effort
  }
  await stack?.stop();
});

describe('a real lock timeout reaches the client as a controlled response', () => {
  test('a statement that waits longer than lock_timeout returns OPERATION_TEMPORARILY_UNAVAILABLE', async () => {
    const accountId = await newAccount('10.00');
    const rowsBefore = await ledgerRows(accountId);

    // 600 ms is long enough that a healthy statement never reaches it and
    // short enough that the test does not drag. Set on the DATABASE so new
    // pooled sessions inherit it, then restart the replica: a setting applied
    // only to future sessions would otherwise be invisible to the pool that
    // was opened at boot.
    await sql.unsafe(`ALTER DATABASE wallet SET lock_timeout = '600ms'`);
    stack.restart('app-a');
    await new Promise((resolve) => setTimeout(resolve, 2500));

    const response = await (async () => {
      let release;
      try {
        const holder = sql.begin(async (trx) => {
          await trx.unsafe(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]);
          await release.promise;
        });
        // `sql.begin` resolves only when the callback returns; errors surface
        // through the same promise, so it must be observed immediately.
        const holderDone = holder.catch((error) => error);
        release = deferred();
        // Give the holder time to acquire the row lock before the app asks.
        await new Promise((resolve) => setTimeout(resolve, 300));

        const k = key('locktimeout');
        const pending = post(stack.portA, DEPOSIT, {
          input: { accountId, amount: '1.00', idempotencyKey: k },
        });

        const result = await pending;
        release.resolve();
        const outcome = await holderDone;
        if (outcome instanceof Error) {
          throw outcome;
        }
        result.key = k;
        return result;
      } finally {
        release?.resolve();
        await sql.unsafe(`ALTER DATABASE wallet RESET lock_timeout`);
      }
    })();

    assert.ok(response.body.errors?.length, 'expected a GraphQL error, got data');
    const code = response.body.errors[0].extensions?.code;
    assert.equal(
      code,
      'OPERATION_TEMPORARILY_UNAVAILABLE',
      `expected a controlled transient code, received ${code}: ${response.body.errors[0].message}`,
    );

    // The message must be a client-facing sentence, never SQL, a connection
    // string or a stack frame.
    const message = response.body.errors[0].message;
    for (const leak of [
      'SELECT',
      'FOR UPDATE',
      'postgres://',
      'postgresql://',
      'at Prisma',
      '    at ',
    ]) {
      assert.ok(!message.includes(leak), `the error message leaked "${leak}": ${message}`);
    }

    // Nothing may survive the failure: no ledger row and no idempotency claim.
    assert.equal(await ledgerRows(accountId), rowsBefore, 'a failed operation wrote a ledger row');
    assert.equal(await claimCount(response.key), 0, 'a failed operation left its claim behind');

    // Restore the replica's pool to the default so the deadlock test is not
    // running under a shortened lock_timeout.
    stack.restart('app-a');
    await new Promise((resolve) => setTimeout(resolve, 2500));
  });
});

describe('a real deadlock is retried, not reported as an internal error', () => {
  test('a transfer that deadlocks with a competing writer still completes exactly once', async () => {
    // Two accounts, so the transfer locks both. The application locks them in
    // ascending id order; this test holds the HIGHER one first and then asks
    // for the lower one, which is the classic deadlock shape.
    const low = await newAccount('100.00');
    const high = await newAccount('100.00');
    assert.ok(Number(low) < Number(high), 'expected the second account to have the higher id');

    const accounts = [Number(low), Number(high)];
    const beforeRows = await ledgerRowsAcross(accounts);
    const k = key('deadlock');

    // The cycle has to be closed by the HOLDER asking for `low` inside its own
    // transaction. A third connection cannot do it: it would simply queue
    // behind the application's already-held `low` lock, the holder would sit
    // idle on a client-side promise, and PostgreSQL would have no wait-for
    // cycle to detect — every party then waits forever.
    const lockedHigh = deferred();
    const arm = deferred();
    const holder = sql.begin(async (trx) => {
      await trx.unsafe(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [high]);
      lockedHigh.resolve();
      await arm.promise;
      await trx.unsafe(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [low]);
    });
    const holderDone = holder.catch((error) => error);
    await lockedHigh.promise;

    // The holder owns `high`; start the application's transfer, which takes
    // `low` (ascending order) and then blocks on `high`.
    const pending = post(stack.portA, TRANSFER, {
      input: { fromAccountId: low, toAccountId: high, amount: '5.00', idempotencyKey: k },
    });
    await waitForBlockedBackend();

    // Close the cycle. PostgreSQL picks a victim; either choice is correct,
    // and the application must succeed regardless — by retrying if it was.
    arm.resolve();
    const outcome = await holderDone;
    const holderWasVictim =
      outcome instanceof Error && /40P01|deadlock/i.test(String(outcome.code ?? outcome.message));
    if (outcome instanceof Error && !holderWasVictim) {
      throw outcome;
    }


    const response = await pending;
    assert.equal(
      response.body.errors,
      undefined,
      `the transfer failed instead of retrying: ${JSON.stringify(response.body.errors)}`,
    );
    assert.equal(String(response.body.data.transfer.accountFromId), String(low));
    assert.equal(String(response.body.data.transfer.accountToId), String(high));

    // Exactly one ledger row was added, whichever side was the victim.
    const afterRows = await ledgerRowsAcross(accounts);
    assert.equal(afterRows, beforeRows + 1, 'the retry wrote a second ledger row');
    assert.equal(await claimCount(k), 1, 'the retry created a second idempotency record');

    // A replay of the same key returns the same operation rather than moving
    // money again — the guarantee that makes a client-side retry safe.
    const replay = await post(stack.portA, TRANSFER, {
      input: { fromAccountId: low, toAccountId: high, amount: '5.00', idempotencyKey: k },
    });
    assert.equal(
      String(replay.body.data.transfer.id),
      String(response.body.data.transfer.id),
      'the replay produced a different operation',
    );
    assert.equal(await ledgerRowsAcross(accounts), afterRows);

    // Printed so the receipt shows which branch actually ran; the test is
    // meaningful either way, and a run where the application was the victim is
    // the one that proves the retry executed.
    console.log(
      `  deadlock: the competing holder was the victim = ${holderWasVictim}; ` +
        `the application completed with exactly one ledger row either way`,
    );
  });
});
