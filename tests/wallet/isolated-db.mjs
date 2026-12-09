/**
 * Creates a disposable PostgreSQL database for tests that need to write.
 *
 * WHY A SEPARATE DATABASE AND NOT A TRANSACTION-ROLLBACK
 *   Prisma's pool and this test's own `postgres` client are different
 *   connections, so a rollback in one cannot undo the other. A dedicated
 *   database per test file gives real isolation: if a test leaves a row behind,
 *   the next run creates a fresh database anyway.
 *
 * SAFETY
 *   The name is prefixed `wallet_test_` and carries a timestamp plus pid, and
 *   `dropIsolatedDatabase` refuses to drop anything without that prefix. The
 *   development database (`wallet`) can never be selected by this helper.
 *
 * The migration chain is applied with `prisma migrate deploy` against the new
 * database, so a schema error surfaces here rather than in production.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const PREFIX = 'wallet_test_';

/** Host/port of the database the tests can reach. */
function connectionParts() {
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL (or DATABASE_URL) must point at a PostgreSQL server the tests may create databases on',
    );
  }
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    url,
  };
}

/**
 * URL for the `postgres` client.
 *
 * `?schema=public` is a Prisma-only parameter: Prisma strips it before
 * connecting, but a plain driver sends it as a startup option and PostgreSQL
 * rejects it with "unrecognized configuration parameter schema". So the query
 * string is dropped for the driver and kept only for `prisma migrate deploy`.
 */
function driverUrl(parts, database) {
  const u = new URL(parts.url);
  u.pathname = `/${database}`;
  u.search = '';
  return u.toString();
}

/** URL for Prisma, which wants the schema parameter. */
function prismaUrl(parts, database) {
  const u = new URL(driverUrl(parts, database));
  u.search = '?schema=public';
  return u.toString();
}

/**
 * @param {string} label  short tag in the database name
 * @param {{migrate?: boolean}} [options]  `migrate: false` creates an EMPTY
 *   database, which is what the upgrade test needs: it must apply the original
 *   migrations itself, or it would start already upgraded and assert nothing.
 */
export async function createIsolatedDatabase(label, options = {}) {
  const shouldMigrate = options.migrate !== false;
  const parts = connectionParts();
  const name = `${PREFIX}${label}_${Date.now()}_${process.pid}`;
  if (!name.startsWith(PREFIX)) {
    throw new Error(`refusing to create a database not named ${PREFIX}*: ${name}`);
  }

  const postgres = require('postgres');
  // Connect to `postgres`, the maintenance database, to create ours.
  const admin = postgres(driverUrl(parts, 'postgres'), { max: 1 });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end({ timeout: 5 });
  }

  const dbUrl = driverUrl(parts, name);

  if (shouldMigrate) {
    // Apply the real migration chain to the fresh database.
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: prismaUrl(parts, name) },
      stdio: 'pipe',
    });
  }

  const sql = postgres(dbUrl, { max: 4 });
  return { name, url: dbUrl, sql };
}

export async function dropIsolatedDatabase(ctx) {
  if (!ctx) {
    return;
  }
  if (!ctx.name.startsWith(PREFIX)) {
    throw new Error(`refusing to drop a database not named ${PREFIX}*: ${ctx.name}`);
  }
  await ctx.sql.end({ timeout: 5 });

  const parts = connectionParts();
  const admin = require('postgres')(driverUrl(parts, 'postgres'), { max: 1 });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${ctx.name}" WITH (FORCE)`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}
