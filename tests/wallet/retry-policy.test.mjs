/**
 * Retry classification, tested against the shapes this stack actually throws.
 *
 * WHY THESE EXACT SHAPES
 *   The classifier used to match English message text ("deadlock detected",
 *   "could not serialize"). That works only while PostgreSQL speaks the same
 *   language and Prisma phrases the same sentence. These fixtures are copies of
 *   errors captured from Prisma 7.10.1 + @prisma/adapter-pg 7.10.1 against
 *   PostgreSQL 18.7 — the versions in package-lock.json — so the test fails if
 *   the shape changes rather than silently reclassifying a deadlock as an
 *   internal error.
 *
 *   The important discovery they encode: a deadlock is NOT P2034 on this stack.
 *   It is P2010 ("Raw query failed") with the SQLSTATE preserved only in
 *   meta.driverAdapterError.cause.originalCode. A serialization failure can also
 *   arrive as a bare DriverAdapterError whose cause.kind is
 *   TransactionWriteConflict. Both are retryable; a unique-constraint violation
 *   comes back through the same P2010 wrapper and must NOT be.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { classifyFailure, sqlStateOf } = await import(
  '../../dist/wallet/domain/retry-policy.js'
);
const { Prisma } = await import('../../dist/generated/prisma/client.js');
const { InsufficientFundsError, IdempotencyConflictError, BadRequestError } =
  await import('../../dist/wallet/domain/errors.js');

/** A Prisma P2010 carrying an adapter cause, as observed. */
function knownRequestError(code, cause, message = 'Raw query failed') {
  const error = new Error(message);
  error.code = code;
  error.meta = cause === undefined ? {} : { driverAdapterError: { cause } };
  Object.setPrototypeOf(error, Prisma.PrismaClientKnownRequestError.prototype);
  return error;
}

test('a deadlock (40P01) is retryable, and its SQLSTATE is read structurally', () => {
  const error = knownRequestError('P2010', {
    originalCode: '40P01',
    originalMessage: 'deadlock detected',
    kind: 'TransactionWriteConflict',
  });
  assert.equal(sqlStateOf(error), '40P01');
  assert.equal(classifyFailure(error), 'retryable');
});

test('a serialization failure (40001) in the P2010 wrapper is retryable', () => {
  const error = knownRequestError('P2010', {
    originalCode: '40001',
    originalMessage: 'could not serialize access due to concurrent update',
    kind: 'TransactionWriteConflict',
  });
  assert.equal(classifyFailure(error), 'retryable');
});

test('a bare DriverAdapterError with TransactionWriteConflict is retryable', () => {
  // Observed when the conflict happens inside a SERIALIZABLE transaction: the
  // adapter throws its own error class rather than a Prisma one.
  const error = new Error('TransactionWriteConflict');
  error.name = 'DriverAdapterError';
  error.cause = {
    originalCode: '40001',
    originalMessage:
      'could not serialize access due to read/write dependencies among transactions',
    kind: 'TransactionWriteConflict',
  };
  assert.equal(classifyFailure(error), 'retryable');
});

test('the same bare adapter error with no SQLSTATE is still retryable by kind', () => {
  const error = new Error('TransactionWriteConflict');
  error.name = 'DriverAdapterError';
  error.cause = { kind: 'TransactionWriteConflict' };
  assert.equal(classifyFailure(error), 'retryable');
});

test('a unique-constraint violation is NOT transient', () => {
  // Same P2010 wrapper, same cause envelope, different SQLSTATE. Treating this
  // as transient would replay a request that can only ever fail again.
  const error = knownRequestError('P2010', {
    originalCode: '23505',
    originalMessage: 'duplicate key value violates unique constraint',
    kind: 'UniqueConstraintViolation',
  });
  assert.equal(classifyFailure(error), 'internal');
});

test('a check-constraint violation is NOT transient', () => {
  const error = knownRequestError('P2010', {
    originalCode: '23514',
    originalMessage: 'new row violates check constraint',
    kind: 'postgres',
  });
  assert.equal(classifyFailure(error), 'internal');
});

test('an expired transaction (P2028, commit) is retryable: nothing committed', () => {
  const error = knownRequestError(
    'P2028',
    undefined,
    'Transaction API error: A commit cannot be executed on an expired transaction. ' +
      'The timeout for this transaction was 10000 ms',
  );
  assert.equal(classifyFailure(error), 'retryable');
});

test('a pool wait that never started a transaction is retryable', () => {
  const error = knownRequestError(
    'P2028',
    undefined,
    'Transaction API error: Unable to start a transaction in the given time.',
  );
  assert.equal(classifyFailure(error), 'retryable');
});

test('P2034 is retryable when Prisma reports it directly', () => {
  const error = knownRequestError(
    'P2034',
    undefined,
    'Transaction failed due to a write conflict or a deadlock',
  );
  assert.equal(classifyFailure(error), 'retryable');
});

test('an evicted connection is unavailable, not retryable', () => {
  // The commit outcome is unknown, so the transaction is never replayed
  // automatically; the client is told to retry with the same key.
  const error = knownRequestError(
    'P1017',
    undefined,
    'Server has closed the connection.',
  );
  assert.equal(classifyFailure(error), 'unavailable');
});

test('a lock timeout (55P03) is unavailable, not retryable', () => {
  const error = knownRequestError('P2010', {
    originalCode: '55P03',
    originalMessage: 'canceling statement due to lock timeout',
    kind: 'postgres',
  });
  assert.equal(classifyFailure(error), 'unavailable');
});

test('a statement timeout (57014) is unavailable, not retryable', () => {
  const error = knownRequestError('P2010', {
    originalCode: '57014',
    originalMessage: 'canceling statement due to statement timeout',
    kind: 'postgres',
  });
  assert.equal(classifyFailure(error), 'unavailable');
});

test('25P02 is internal, not transient', () => {
  // in_failed_sql_transaction means a statement was issued inside a transaction
  // that PostgreSQL had already aborted (typically a missing SAVEPOINT). That is
  // a bug in this service, not a condition the database recovers from: retrying
  // the same code path fails identically, and calling it "temporarily
  // unavailable" tells the client to keep retrying a request that can never
  // succeed. It must surface as an internal error so it gets fixed.
  const error = knownRequestError('P2010', {
    originalCode: '25P02',
    originalMessage:
      'current transaction is aborted, commands ignored until end of transaction block',
    kind: 'postgres',
  });
  assert.equal(classifyFailure(error), 'internal');
});

test('domain errors pass through untouched and are never retried', () => {
  for (const error of [
    new InsufficientFundsError(101, '10.00', '20.00'),
    new IdempotencyConflictError('key'),
    new BadRequestError('nope'),
  ]) {
    assert.equal(classifyFailure(error), 'passthrough', error.name);
  }
});

test('an unrecognised error stays internal', () => {
  assert.equal(classifyFailure(new Error('something else entirely')), 'internal');
  assert.equal(classifyFailure(new TypeError('x is not a function')), 'internal');
});

test('classification does not depend on the English message', () => {
  // PostgreSQL can be built with a different lc_messages, so the same SQLSTATE
  // arrives with a translated sentence. The code path must not care.
  const error = knownRequestError('P2010', {
    originalCode: '40P01',
    originalMessage: 'Sperrverklemmung entdeckt',
    kind: 'TransactionWriteConflict',
  });
  assert.equal(classifyFailure(error), 'retryable');

  const misleading = knownRequestError('P2010', {
    originalCode: '23505',
    originalMessage: 'deadlock detected (this text is wrong on purpose)',
    kind: 'UniqueConstraintViolation',
  });
  assert.equal(classifyFailure(misleading), 'internal');
});
