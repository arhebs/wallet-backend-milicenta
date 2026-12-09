/**
 * Migration verification.
 *
 * Two things are checked, and they are different:
 *
 *   1. A CLEAN database: every migration in prisma/migrations applies in order
 *      and produces the expected shape.
 *   2. An UPGRADE: a database left at the original schema (the two historical
 *      migrations only) can be migrated forward without losing a row. That is
 *      the path that matters in production, and it is the one a reset-based
 *      test would never exercise.
 *
 * Both run in throwaway databases created by isolated-db.mjs. The development
 * database is never touched.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedDatabase, dropIsolatedDatabase } from '../wallet/isolated-db.mjs';

const require = createRequire(import.meta.url);
const postgres = require('postgres');

let clean;
let upgraded;

const ORIGINAL_MIGRATIONS = [
  '20261201132416_init',
  '20261201132417_data',
];

before(async () => {
  clean = await createIsolatedDatabase('mig_clean');
  // Deliberately NOT pre-migrated: the upgrade test applies the original
  // migrations itself so it can prove the starting point really is that schema.
  upgraded = await createIsolatedDatabase('mig_upgrade', { migrate: false });
});

after(async () => {
  await dropIsolatedDatabase(clean);
  await dropIsolatedDatabase(upgraded);
});

test('a clean database has the amount column as NUMERIC(18,2)', async () => {
  const rows = await clean.sql`
    SELECT data_type, numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_name = 'transactions' AND column_name = 'amount'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].data_type, 'numeric');
  assert.equal(Number(rows[0].numeric_precision), 18);
  assert.equal(Number(rows[0].numeric_scale), 2);
});

test('a clean database is seeded with every user, account and transaction', async () => {
  const [counts] = await clean.sql`
    SELECT (SELECT COUNT(*)::int FROM users) AS users,
           (SELECT COUNT(*)::int FROM accounts) AS accounts,
           (SELECT COUNT(*)::int FROM transactions) AS transactions`;
  assert.deepEqual(counts, { users: 10, accounts: 19, transactions: 70 });
});

test('all three sequences are ahead of the data, so an insert without an id works', async () => {
  for (const [table, seq] of [
    ['users', 'users_id_seq'],
    ['accounts', 'accounts_id_seq'],
    ['transactions', 'transactions_id_seq'],
  ]) {
    const [row] = await clean.sql.unsafe(
      `SELECT (SELECT last_value FROM ${seq}) AS last_value,
              (SELECT COALESCE(MAX(id), 0) FROM ${table}) AS max_id`,
    );
    assert.ok(
      Number(row.last_value) >= Number(row.max_id),
      `${seq} (${row.last_value}) must be at or ahead of max(${table}.id) (${row.max_id})`,
    );
  }

  // The real proof: an insert that supplies no id at all must succeed.
  const [user] = await clean.sql`INSERT INTO users (name) VALUES ('SequenceProbe') RETURNING id`;
  assert.ok(Number(user.id) > 10, 'a generated id must not collide with a seeded one');
  await clean.sql`DELETE FROM users WHERE id = ${user.id}`;
});

test('the constraints reject invalid rows', async () => {
  const [u] = await clean.sql`INSERT INTO users (name) VALUES ('ConstraintProbe') RETURNING id`;
  const [a1] = await clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'USD') RETURNING id`;
  const [a2] = await clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'USD') RETURNING id`;

  // Amount must be strictly positive.
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a2.id}, 0, 'COMPLETED', now())`,
    /transactions_amount_positive/,
  );
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a2.id}, -5, 'COMPLETED', now())`,
    /transactions_amount_positive/,
  );

  // Non-finite values. PostgreSQL's NUMERIC permits NaN, Infinity and
  // -Infinity; `amount > 0` alone accepts all three because NaN sorts above
  // every ordinary numeric value. Migration 20261208230000 adds explicit
  // exclusions, and this is the regression that proves they are enforced.
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a2.id}, 'NaN'::numeric, 'COMPLETED', now())`,
    /transactions_amount_positive/,
  );
  // Infinity and -Infinity are rejected one layer earlier: NUMERIC(18,2) cannot
  // hold magnitudes that large, so the assignment itself overflows before any
  // CHECK is evaluated. Both are still refusals; they are just a different
  // mechanism, and the test asserts the mechanism that actually fires rather
  // than pretending the constraint caught them.
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a2.id}, 'Infinity'::numeric, 'COMPLETED', now())`,
    /numeric field overflow/,
  );
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a2.id}, '-Infinity'::numeric, 'COMPLETED', now())`,
    /numeric field overflow/,
  );

  // At least one endpoint.
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (amount, status, created_at)
      VALUES (10, 'COMPLETED', now())`,
    /transactions_has_endpoint/,
  );

  // No self-transfer.
  await assert.rejects(
    () => clean.sql`
      INSERT INTO transactions (account_from, account_to, amount, status, created_at)
      VALUES (${a1.id}, ${a1.id}, 10, 'COMPLETED', now())`,
    /transactions_endpoints_differ/,
  );

  // Currency must be three uppercase letters.
  await assert.rejects(
    () => clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'usd')`,
    /accounts_currency_iso4217/,
  );
  await assert.rejects(
    () => clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'US')`,
    /accounts_currency_iso4217/,
  );

  // User names are unique and CASE-SENSITIVE: 'Alice' and 'alice' both exist in
  // the seed, so a case-insensitive index would have broken the seed itself.
  const duplicates = await clean.sql`SELECT COUNT(*)::int AS n FROM users WHERE name IN ('Alice','alice')`;
  assert.equal(duplicates[0].n, 2, 'the seed must keep both Alice and alice');
  await assert.rejects(
    () => clean.sql`INSERT INTO users (name) VALUES ('Alice')`,
    /users_name_key/,
  );

  // Cleanup in foreign-key order: accounts reference the user with ON DELETE
  // RESTRICT, so the accounts (and any transactions) go first.
  await clean.sql`DELETE FROM transactions WHERE account_from IN (${a1.id}, ${a2.id}) OR account_to IN (${a1.id}, ${a2.id})`;
  await clean.sql`DELETE FROM accounts WHERE id IN (${a1.id}, ${a2.id})`;
  await clean.sql`DELETE FROM users WHERE id = ${u.id}`;
});

test('the expected indexes exist', async () => {
  const rows = await clean.sql`
    SELECT indexname FROM pg_indexes
    WHERE tablename IN ('transactions', 'accounts', 'users')
    ORDER BY indexname`;
  const names = rows.map((r) => r.indexname);
  for (const expected of [
    'users_name_key',
    'accounts_user_id_id_idx',
    'transactions_account_from_created_at_id_idx',
    'transactions_account_to_created_at_id_idx',
    'transactions_parent_id_status_idx',
    'transactions_status_created_at_idx',
  ]) {
    assert.ok(names.includes(expected), `missing index ${expected}; saw ${names.join(', ')}`);
  }
});

test('the idempotency table enforces its key and its link', async () => {
  await clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint) VALUES ('dup-key', 'DEPOSIT', 'fp')`;
  await assert.rejects(
    () => clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint) VALUES ('dup-key', 'DEPOSIT', 'fp')`,
    /wallet_operations_pkey|duplicate key/,
  );

  // One ledger row can back at most one operation. A completed
  // claim also carries the operation's currency (all-or-nothing CHECK).
  const [u] = await clean.sql`INSERT INTO users (name) VALUES ('IdemProbe') RETURNING id`;
  const [a] = await clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'USD') RETURNING id`;
  const [t] = await clean.sql`
    INSERT INTO transactions (account_to, amount, status)
    VALUES (${a.id}, 1.00, 'COMPLETED') RETURNING id`;
  await clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id, currency)
                  VALUES ('first', 'DEPOSIT', 'fp', ${t.id}, 'USD')`;
  await assert.rejects(
    () => clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id, currency)
                    VALUES ('second', 'DEPOSIT', 'fp', ${t.id}, 'USD')`,
    /wallet_operations_transaction_id_key|duplicate key/,
  );
});

test('the completion constraint requires both completion columns', async () => {
  const [u] = await clean.sql`INSERT INTO users (name) VALUES ('HalfProbe') RETURNING id`;
  const [a] = await clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'USD') RETURNING id`;
  const [t] = await clean.sql`
    INSERT INTO transactions (account_to, amount, status)
    VALUES (${a.id}, 1.00, 'COMPLETED') RETURNING id`;

  await assert.rejects(
    () => clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id)
                    VALUES ('half-a', 'DEPOSIT', 'fp', ${t.id})`,
    /wallet_operations_completion_complete/,
  );
  await assert.rejects(
    () => clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint, currency)
                    VALUES ('half-b', 'DEPOSIT', 'fp', 'USD')`,
    /wallet_operations_completion_complete/,
  );
  await assert.rejects(
    () => clean.sql`INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id, currency)
                    VALUES ('bad-cur', 'DEPOSIT', 'fp', ${t.id}, 'usd')`,
    /wallet_operations_currency_iso4217/,
  );
});

test('the wallet_operations foreign key is RESTRICT, not SET NULL', async () => {
  const rows = await clean.sql`
    SELECT confdeltype FROM pg_constraint
    WHERE conname = 'wallet_operations_transaction_id_fkey'`;
  assert.equal(rows.length, 1, 'the foreign key must exist');
  // 'r' = RESTRICT, 'a' = NO ACTION, 'n' = SET NULL, 'c' = CASCADE.
  assert.equal(rows[0].confdeltype, 'r', 'deleting a referenced ledger row must be refused');
});

test('created_at defaults to the server clock', async () => {
  const [u] = await clean.sql`INSERT INTO users (name) VALUES ('ClockProbe') RETURNING id`;
  const [a] = await clean.sql`INSERT INTO accounts (user_id, currency) VALUES (${u.id}, 'USD') RETURNING id`;
  // No created_at in the insert: the column default must supply it.
  const [t] = await clean.sql`
    INSERT INTO transactions (account_to, amount, status)
    VALUES (${a.id}, 1.00, 'COMPLETED') RETURNING created_at AS "createdAt"`;
  assert.ok(t.createdAt instanceof Date && !Number.isNaN(t.createdAt.getTime()));
  const delta = Math.abs(Date.now() - t.createdAt.getTime());
  assert.ok(delta < 120_000, `default timestamp is ${delta}ms away from now`);
});

test('a database at the original schema upgrades without losing data', async () => {
  // Build a database that really is at the original schema: copy only the two
  // historical migrations into a scratch directory and deploy against a
  // throwaway Prisma config that points at it. Then apply the real migration
  // chain on top and check that nothing was lost.
  const fs = require('node:fs');
  const path = require('node:path');

  const prunedDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-original-migrations-'));
  for (const name of ORIGINAL_MIGRATIONS) {
    fs.cpSync(`prisma/migrations/${name}`, path.join(prunedDir, name), { recursive: true });
  }
  fs.copyFileSync(
    'prisma/migrations/migration_lock.toml',
    path.join(prunedDir, 'migration_lock.toml'),
  );

  // The config must live inside the repo so `prisma/config` resolves.
  const configPath = path.join(prunedDir, 'prisma.config.ts');
  fs.writeFileSync(
    configPath,
    `import { defineConfig } from 'prisma/config';\n` +
      `export default defineConfig({\n` +
      `  schema: ${JSON.stringify(path.resolve('prisma/schema.prisma'))},\n` +
      `  migrations: { path: ${JSON.stringify(prunedDir)} },\n` +
      `  datasource: { url: process.env.DATABASE_URL },\n` +
      `});\n`,
  );

  const originalUrl = upgraded.url.replace(/\?.*$/, '') + '?schema=public';

  try {
    // 1. Deploy ONLY the original migrations.
    execFileSync('npx', ['prisma', 'migrate', 'deploy', '--config', configPath], {
      env: { ...process.env, DATABASE_URL: originalUrl },
      stdio: 'pipe',
    });

    // Precondition: this really is the original schema, i.e. still a float.
    const before = await upgraded.sql`
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'transactions' AND column_name = 'amount'`;
    assert.equal(
      before[0].data_type,
      'double precision',
      'the upgrade test must start from the original float column, not an already-migrated one',
    );

    const [seeded] = await upgraded.sql`
      SELECT (SELECT COUNT(*)::int FROM users) AS users,
             (SELECT COUNT(*)::int FROM accounts) AS accounts,
             (SELECT COUNT(*)::int FROM transactions) AS transactions`;
    assert.deepEqual(seeded, { users: 10, accounts: 19, transactions: 70 });

    // And the original defect is present before the upgrade.
    const [brokenSeq] = await upgraded.sql`
      SELECT (SELECT last_value FROM users_id_seq)::int AS last_value,
             (SELECT MAX(id) FROM users)::int AS max_id`;
    assert.ok(
      Number(brokenSeq.last_value) < Number(brokenSeq.max_id),
      'the original database should still have the sequence behind the data',
    );

    // 2. Apply the real chain on top — the upgrade path.
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: originalUrl },
      stdio: 'pipe',
    });

    // 3. Every row survived, with exact values.
    const [after] = await upgraded.sql`
      SELECT (SELECT COUNT(*)::int FROM users) AS users,
             (SELECT COUNT(*)::int FROM accounts) AS accounts,
             (SELECT COUNT(*)::int FROM transactions) AS transactions`;
    assert.deepEqual(after, { users: 10, accounts: 19, transactions: 70 });

    const col = await upgraded.sql`
      SELECT data_type, numeric_precision, numeric_scale FROM information_schema.columns
      WHERE table_name = 'transactions' AND column_name = 'amount'`;
    assert.equal(col[0].data_type, 'numeric');
    assert.equal(Number(col[0].numeric_precision), 18);
    assert.equal(Number(col[0].numeric_scale), 2);

    // The seeded decimals are exact after the conversion, not merely close.
    const checks = await upgraded.sql`
      SELECT id, amount::text AS amount FROM transactions
      WHERE id IN (2, 3, 7, 8, 12, 14, 20, 24) ORDER BY id`;
    assert.deepEqual(
      checks.map((r) => [Number(r.id), r.amount]),
      [
        [2, '0.10'], [3, '0.20'], [7, '2500.10'], [8, '199.99'],
        [12, '0.30'], [14, '33.33'], [20, '1012.00'], [24, '64.50'],
      ],
    );

    // And the sequence is repaired by the migration.
    const [fixedSeq] = await upgraded.sql`
      SELECT (SELECT last_value FROM users_id_seq)::int AS last_value,
             (SELECT MAX(id) FROM users)::int AS max_id`;
    assert.ok(Number(fixedSeq.last_value) >= Number(fixedSeq.max_id));
  } finally {
    fs.rmSync(prunedDir, { recursive: true, force: true });
  }
});

test('a database at the idempotency schema upgrades without losing replay', async () => {
  // The upgrade that matters is not "empty -> latest": it is a
  // database that already holds COMPLETED idempotency records pointing at real
  // ledger rows. Those rows must keep their link and gain a correct currency,
  // or a client that retries an old key would get a different answer than the
  // one it got the first time.
  const fs = require('node:fs');
  const path = require('node:path');

  const intermediate = await createIsolatedDatabase('mig_interim', { migrate: false });
  const prunedDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-intermediate-migrations-'));
  const INTERMEDIATE_MIGRATIONS = [
    '20261201132416_init',
    '20261201132417_data',
    '20261208210000_exact_money_constraints_indexes',
    '20261208230000_finite_amounts_and_created_at_default',
    '20261208230500_wallet_operations_idempotency',
  ];
  for (const name of INTERMEDIATE_MIGRATIONS) {
    fs.cpSync(`prisma/migrations/${name}`, path.join(prunedDir, name), { recursive: true });
  }
  fs.copyFileSync(
    'prisma/migrations/migration_lock.toml',
    path.join(prunedDir, 'migration_lock.toml'),
  );
  const configPath = path.join(prunedDir, 'prisma.config.ts');
  fs.writeFileSync(
    configPath,
    `import { defineConfig } from 'prisma/config';\n` +
      `export default defineConfig({\n` +
      `  schema: ${JSON.stringify(path.resolve('prisma/schema.prisma'))},\n` +
      `  migrations: { path: ${JSON.stringify(prunedDir)} },\n` +
      `  datasource: { url: process.env.DATABASE_URL },\n` +
      `});\n`,
  );
  const url = intermediate.url.replace(/\?.*$/, '') + '?schema=public';

  try {
    // 1. Deploy only through the intermediate migration.
    execFileSync('npx', ['prisma', 'migrate', 'deploy', '--config', configPath], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });

    // 2. Write a successful operation exactly as the intermediate application would:
    //    a COMPLETED ledger row plus a completed claim, in one transaction.
    const amount = '17.25';
    // `sql.begin` (not BEGIN/COMMIT through `unsafe`) because the driver
    // refuses raw transaction statements on a pooled client.
    const tx = await intermediate.sql.begin(async (trx) => {
      const [acct] = await trx`
        INSERT INTO accounts (user_id, currency) VALUES (1, 'EUR') RETURNING id`;
      const [row] = await trx`
        INSERT INTO transactions (account_to, amount, status, created_at)
        VALUES (${acct.id}, ${amount}, 'COMPLETED', now()) RETURNING id`;
      await trx`
        INSERT INTO wallet_operations (key, operation_type, fingerprint, transaction_id)
        VALUES ('interim-key', 'DEPOSIT', 'fp-interim', ${row.id})`;
      return row;
    });

    // Precondition: this really is the intermediate shape, i.e. the column does not
    // exist yet. Querying it would fail, which is the proof.
    const beforeCol = await intermediate.sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'wallet_operations' AND column_name = 'currency'`;
    assert.equal(beforeCol.length, 0, 'the upgrade test must start before the final migration');

    // 3. Apply the real chain (final migration on top).
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });

    // 4. The record survived, kept its transaction, and gained the currency of
    //    the ledger row it points at.
    const [after] = await intermediate.sql`
      SELECT w.key, w.transaction_id, w.currency, t.amount::text AS amount
      FROM wallet_operations w JOIN transactions t ON t.id = w.transaction_id
      WHERE w.key = 'interim-key'`;
    assert.equal(Number(after.transaction_id), Number(tx.id));
    assert.equal(after.currency, 'EUR');
    assert.equal(after.amount, amount);

    // 5. Replay still resolves: the join the replay path uses finds the row.
    const [replay] = await intermediate.sql`
      SELECT t.id, t.amount::text AS amount, w.currency
      FROM wallet_operations w JOIN transactions t ON t.id = w.transaction_id
      WHERE w.key = 'interim-key'`;
    assert.equal(Number(replay.id), Number(tx.id));
    assert.equal(replay.amount, amount);

    // 6. And the restrictive foreign key is active on the upgraded database.
    await assert.rejects(
      () => intermediate.sql`DELETE FROM transactions WHERE id = ${tx.id}`,
      /foreign key constraint|violates foreign key/i,
    );
  } finally {
    fs.rmSync(prunedDir, { recursive: true, force: true });
    await dropIsolatedDatabase(intermediate);
  }
});

test('Prisma reports no drift between the migrated database and schema.prisma', () => {
  // `migrate diff --from-config-datasource --to-schema` renders the SQL that
  // would reconcile the live database with the Prisma schema. `--exit-code`
  // makes an empty diff exit 0 and a non-empty one exit 2, so this is an
  // assertion rather than a log line.
  //
  // The database compared is the throwaway one this file created and migrated,
  // never the development database.
  const url = clean.url.replace(/\?.*$/, '') + '?schema=public';
  let code = 0;
  let out = '';
  try {
    out = execFileSync(
      'npx',
      [
        'prisma',
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      ],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    code = error.status ?? 1;
    out = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  assert.equal(code, 0, `migrations and schema disagree:\n${out}`);
  assert.match(out, /No difference detected/, out);
});
