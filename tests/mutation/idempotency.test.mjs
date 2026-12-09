/**
 * Persistent idempotency, against real PostgreSQL and two real replicas.
 *
 * The property under test is not "the same key returns the same thing" in the
 * happy case — it is that a unique index, not application memory, decides which
 * of two simultaneous claims wins, and that a rolled-back attempt leaves the
 * key free.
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
  withdraw(input: $input) { id accountFromId accountToId amount currency status }
}`;
const TRANSFER = `mutation($input: TransferInput!) {
  transfer(input: $input) { id accountFromId accountToId amount currency }
}`;

let seq = 0;
function key(prefix = 'idem') {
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
         WHERE status='COMPLETED' AND account_from=$1) AS balance`,
    [accountId],
  );
  const rounded = await sql.unsafe(`SELECT ($1::numeric(18,2))::text AS balance`, [
    rows[0].balance,
  ]);
  return rounded[0].balance;
}

async function newAccount(funding = null) {
  const [user] = await sql.unsafe(
    `INSERT INTO users (name) VALUES ($1) RETURNING id`,
    [`idem-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`],
  );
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
    `SELECT id, amount::text AS amount FROM transactions
     WHERE account_from=$1 OR account_to=$1 ORDER BY id`,
    [accountId],
  );
  return rows;
}

async function claims(k) {
  return sql.unsafe(`SELECT * FROM wallet_operations WHERE key=$1`, [k]);
}

before(async () => {
  stack = await startStack('idem');
  sql = stack.sql;
});

after(async () => {
  await stack?.stop();
});

describe('replay', () => {
  test('a sequential replay returns the original operation, not a second one', async () => {
    const accountId = await newAccount('10.00');
    const rowsBefore = (await ledgerRows(accountId)).length;
    const k = key();
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '5.00', idempotencyKey: k },
    });
    const second = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '5.00', idempotencyKey: k },
    });
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body.errors));
    assert.equal(second.body.data.deposit.id, first.body.data.deposit.id);
    assert.equal(second.body.data.deposit.createdAt, first.body.data.deposit.createdAt);
    // 10.00 of funding plus this 5.00 deposit; a second application would be 20.
    assert.equal(await totals(accountId), '15.00', 'the replay moved money twice');
    assert.equal(
      (await ledgerRows(accountId)).length,
      rowsBefore + 1,
      'the replay wrote a second ledger row',
    );
    assert.equal((await claims(k)).length, 1);
  });

  test('equivalent decimal spellings are the same request', async () => {
    const accountId = await newAccount('0.00');
    const k = key('fmt');
    const a = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '10', idempotencyKey: k },
    });
    const b = await post(stack.portB, DEPOSIT, {
      input: { accountId, amount: '10.0', idempotencyKey: k },
    });
    const c = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '10.00', idempotencyKey: k },
    });
    for (const r of [a, b, c]) {
      assert.equal(r.body.errors, undefined, JSON.stringify(r.body.errors));
    }
    assert.equal(b.body.data.deposit.id, a.body.data.deposit.id);
    assert.equal(c.body.data.deposit.id, a.body.data.deposit.id);
    assert.equal(await totals(accountId), '10.00');
  });

  test('a different GraphQL selection on the replay still returns the operation', async () => {
    const accountId = await newAccount('0.00');
    const k = key('fields');
    const a = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '3.00', idempotencyKey: k },
    });
    const b = await post(
      stack.portB,
      `mutation($input: DepositInput!) { deposit(input: $input) { id status } }`,
      { input: { accountId, amount: '3.00', idempotencyKey: k } },
    );
    assert.equal(b.body.errors, undefined, JSON.stringify(b.body.errors));
    assert.equal(b.body.data.deposit.id, a.body.data.deposit.id);
    assert.equal(b.body.data.deposit.status, 'COMPLETED');
  });

  test('a replay after the balance changed still returns the original operation', async () => {
    const accountId = await newAccount('20.00');
    const k = key('after');
    const first = await post(stack.portA, WITHDRAW, {
      input: { accountId, amount: '10.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body.errors));
    // Spend the rest under a different key.
    const second = await post(stack.portA, WITHDRAW, {
      input: { accountId, amount: '10.00', idempotencyKey: key('spend') },
    });
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body.errors));
    assert.equal(await totals(accountId), '0.00');

    // The replay must resolve from the claim, NOT re-check available funds.
    const replay = await post(stack.portB, WITHDRAW, {
      input: { accountId, amount: '10.00', idempotencyKey: k },
    });
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body.errors));
    assert.equal(replay.body.data.withdraw.id, first.body.data.withdraw.id);
    assert.equal(await totals(accountId), '0.00');
  });
});

describe('conflict', () => {
  test('same key, different amount is IDEMPOTENCY_CONFLICT', async () => {
    const accountId = await newAccount('0.00');
    const k = key('amt');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '1.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined);
    const second = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '2.00', idempotencyKey: k },
    });
    assert.equal(second.body.errors[0].extensions.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await totals(accountId), '1.00');
    assert.equal((await ledgerRows(accountId)).length, 1);
  });

  test('same key, different destination is IDEMPOTENCY_CONFLICT', async () => {
    const a = await newAccount('10.00');
    const b = await newAccount('0.00');
    const c = await newAccount('0.00');
    const k = key('dest');
    const first = await post(stack.portA, TRANSFER, {
      input: { fromAccountId: a, toAccountId: b, amount: '1.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body.errors));
    const second = await post(stack.portA, TRANSFER, {
      input: { fromAccountId: a, toAccountId: c, amount: '1.00', idempotencyKey: k },
    });
    assert.equal(second.body.errors[0].extensions.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await totals(b), '1.00');
    assert.equal(await totals(c), '0.00');
  });

  test('same key, different operation type is IDEMPOTENCY_CONFLICT', async () => {
    const accountId = await newAccount('10.00');
    const k = key('type');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '1.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined);
    const second = await post(stack.portA, WITHDRAW, {
      input: { accountId, amount: '1.00', idempotencyKey: k },
    });
    assert.equal(second.body.errors[0].extensions.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await totals(accountId), '11.00');
  });
});

describe('concurrency', () => {
  test('two identical requests on different replicas create one ledger row', async () => {
    const accountId = await newAccount('0.00');
    const k = key('race');
    const input = { accountId, amount: '7.00', idempotencyKey: k };

    const [a, b] = await Promise.all([
      post(stack.portA, DEPOSIT, { input }),
      post(stack.portB, DEPOSIT, { input }),
    ]);
    assert.equal(a.body.errors, undefined, JSON.stringify(a.body.errors));
    assert.equal(b.body.errors, undefined, JSON.stringify(b.body.errors));
    assert.equal(a.body.data.deposit.id, b.body.data.deposit.id);
    assert.notEqual(a.instance, b.instance, 'the two requests must hit different replicas');

    assert.equal((await ledgerRows(accountId)).length, 1);
    assert.equal((await claims(k)).length, 1);
    assert.equal(await totals(accountId), '7.00');
    const claim = (await claims(k))[0];
    assert.ok(claim.transaction_id, 'the claim must point at the ledger row');
  });

  test('simultaneous conflicting payloads: one wins, one conflicts', async () => {
    const accountId = await newAccount('0.00');
    const k = key('conflict-race');
    const [a, b] = await Promise.all([
      post(stack.portA, DEPOSIT, {
        input: { accountId, amount: '4.00', idempotencyKey: k },
      }),
      post(stack.portB, DEPOSIT, {
        input: { accountId, amount: '9.00', idempotencyKey: k },
      }),
    ]);
    const winners = [a, b].filter((r) => r.body.errors === undefined);
    const losers = [a, b].filter((r) => r.body.errors !== undefined);
    assert.equal(winners.length, 1, 'exactly one payload must win');
    assert.equal(losers.length, 1);
    assert.equal(losers[0].body.errors[0].extensions.code, 'IDEMPOTENCY_CONFLICT');

    const amount = winners[0].body.data.deposit.amount;
    assert.equal(await totals(accountId), amount);
    assert.equal((await ledgerRows(accountId)).length, 1);
    assert.equal((await claims(k)).length, 1);
  });

  test('twenty identical requests across both replicas create one row', async () => {
    const accountId = await newAccount('0.00');
    const k = key('fanout');
    const input = { accountId, amount: '2.50', idempotencyKey: k };
    const ports = [stack.portA, stack.portB];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => post(ports[i % 2], DEPOSIT, { input })),
    );
    for (const r of results) {
      assert.equal(r.body.errors, undefined, JSON.stringify(r.body.errors));
    }
    const ids = new Set(results.map((r) => r.body.data.deposit.id));
    assert.equal(ids.size, 1, 'every success must reference the same operation');
    assert.equal((await ledgerRows(accountId)).length, 1);
    assert.equal((await claims(k)).length, 1);
    assert.equal(await totals(accountId), '2.50');
  });
});

describe('failure semantics', () => {
  test('a failed operation does not consume the key', async () => {
    const accountId = await newAccount('5.00');
    const k = key('retry');

    const failed = await post(stack.portA, WITHDRAW, {
      input: { accountId, amount: '50.00', idempotencyKey: k },
    });
    assert.equal(failed.body.errors[0].extensions.code, 'INSUFFICIENT_FUNDS');
    assert.equal((await claims(k)).length, 0, 'a rolled-back claim must not persist');

    // Fund the account and retry the SAME key: it must now succeed.
    const funded = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '100.00', idempotencyKey: key('topup') },
    });
    assert.equal(funded.body.errors, undefined);

    const retried = await post(stack.portB, WITHDRAW, {
      input: { accountId, amount: '50.00', idempotencyKey: k },
    });
    assert.equal(retried.body.errors, undefined, JSON.stringify(retried.body.errors));
    assert.equal(await totals(accountId), '55.00');
    assert.equal((await claims(k)).length, 1);
  });

  test('a replay after the handling replica restarts still resolves', async () => {
    const accountId = await newAccount('0.00');
    const k = key('restart');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '6.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined);

    // Restart the process that served it. The claim lives in PostgreSQL, so
    // nothing about the replay depends on process memory surviving.
    stack.restart('app-a');
    for (let i = 0; i < 60; i += 1) {
      try {
        const health = await fetch(`http://127.0.0.1:${stack.portA}/health`);
        if (health.ok) {
          break;
        }
      } catch {
        // still restarting
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    const replay = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '6.00', idempotencyKey: k },
    });
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body.errors));
    assert.equal(replay.body.data.deposit.id, first.body.data.deposit.id);
    assert.equal(await totals(accountId), '6.00');
    assert.equal((await ledgerRows(accountId)).length, 1);
  });
});

/**
 * IMMUTABILITY OF A COMPLETED OPERATION
 *
 * These three properties are what make "an idempotent replay returns the
 * original operation" a guarantee rather than a description of today's schema:
 *
 *   - the currency is recorded with the operation, so it survives a change to
 *     the account it moved money for;
 *   - the ledger row it points at cannot be deleted while the operation
 *     references it, so a successful replay target cannot disappear;
 *   - the database refuses a half-completed claim, so no writer can create one.
 */
describe('immutable completed operations', () => {
  test('currency is captured at completion and survives an account currency change', async () => {
    const accountId = await newAccount('25.00');
    const k = key('cur');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '7.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body.errors));
    assert.equal(first.body.data.deposit.currency, 'USD');

    // The public API cannot change an account's currency, which is exactly why
    // this defect was latent. Change it underneath the application to prove the
    // replay no longer derives its answer from the account row.
    await sql.unsafe(`UPDATE accounts SET currency='EUR' WHERE id=$1`, [accountId]);

    const replay = await post(stack.portB, DEPOSIT, {
      input: { accountId, amount: '7.00', idempotencyKey: k },
    });
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body.errors));
    assert.equal(
      replay.body.data.deposit.currency,
      'USD',
      'the replay reported the account current currency instead of the operation own',
    );
    assert.equal(replay.body.data.deposit.id, first.body.data.deposit.id);

    // And the persisted column really is the source of that answer.
    const [claim] = await claims(k);
    assert.equal(claim.currency, 'USD');
    assert.equal(
      Number(claim.transaction_id),
      Number(first.body.data.deposit.id),
    );

    await sql.unsafe(`UPDATE accounts SET currency='USD' WHERE id=$1`, [accountId]);
  });

  test('a ledger row referenced by a completed operation cannot be deleted', async () => {
    const accountId = await newAccount('12.00');
    const k = key('fk');
    const created = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '3.00', idempotencyKey: k },
    });
    assert.equal(created.body.errors, undefined);
    const transactionId = Number(created.body.data.deposit.id);

    // ON DELETE SET NULL would have turned this into an incomplete claim and
    // left the replay reporting "being processed" forever. RESTRICT refuses.
    await assert.rejects(
      () => sql.unsafe(`DELETE FROM transactions WHERE id=$1`, [transactionId]),
      /foreign key constraint|violates foreign key/i,
      'a referenced ledger row was deleted',
    );

    const [claim] = await claims(k);
    assert.equal(
      Number(claim.transaction_id),
      transactionId,
      'the claim lost its transaction',
    );

    // The operation is still replayable after the refused delete.
    const replay = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '3.00', idempotencyKey: k },
    });
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body.errors));
    // A GraphQL ID is a string on the wire; compare numerically.
    assert.equal(Number(replay.body.data.deposit.id), transactionId);
  });

  test('the database refuses a half-completed claim', async () => {
    // The application never writes this, but the constraint is what makes that
    // true for every writer, including a future one.
    await assert.rejects(
      () =>
        sql.unsafe(
          `INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id)
           VALUES ($1, 'DEPOSIT', 'x', 1)`,
          [key('half')],
        ),
      /wallet_operations_completion_complete/,
    );
    await assert.rejects(
      () =>
        sql.unsafe(
          `INSERT INTO wallet_operations (key, operation_type, fingerprint, currency)
           VALUES ($1, 'DEPOSIT', 'x', 'USD')`,
          [key('half2')],
        ),
      /wallet_operations_completion_complete/,
    );
  });

  test('a concurrent replay after an account currency change still agrees with the original', async () => {
    const accountId = await newAccount('40.00');
    const k = key('currace');
    const first = await post(stack.portA, DEPOSIT, {
      input: { accountId, amount: '9.00', idempotencyKey: k },
    });
    assert.equal(first.body.errors, undefined);

    await sql.unsafe(`UPDATE accounts SET currency='GBP' WHERE id=$1`, [accountId]);

    const replays = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        post(i % 2 === 0 ? stack.portA : stack.portB, DEPOSIT, {
          input: { accountId, amount: '9.00', idempotencyKey: k },
        }),
      ),
    );
    for (const r of replays) {
      assert.equal(r.body.errors, undefined, JSON.stringify(r.body.errors));
      assert.equal(r.body.data.deposit.id, first.body.data.deposit.id);
      assert.equal(r.body.data.deposit.currency, 'USD');
    }
    // 40.00 of funding plus this 9.00 deposit; a second application would be 58.
    assert.equal(await totals(accountId), '49.00', 'a replay moved money again');

    await sql.unsafe(`UPDATE accounts SET currency='USD' WHERE id=$1`, [accountId]);
  });
});
