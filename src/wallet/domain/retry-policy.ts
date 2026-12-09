import { Prisma } from '../../generated/prisma/client.js';
import { WalletDomainError } from './errors.js';

/**
 * What to do with a failed mutation transaction.
 *
 *   retryable    PostgreSQL rolled the transaction back and nothing was
 *                committed, so replaying the whole transaction (same
 *                idempotency key, same fingerprint) is safe.
 *   unavailable  A transient condition whose outcome is NOT known to be
 *                uncommitted. Never retried automatically; reported to the
 *                client as OPERATION_TEMPORARILY_UNAVAILABLE so it can retry
 *                with the SAME idempotency key, which is safe by construction:
 *                if the first attempt did commit, the replay returns it.
 *   passthrough  A domain error the caller caused. Never retried, never
 *                rewritten.
 *   internal     Anything unrecognised. Reported as INTERNAL_SERVER_ERROR.
 *
 * WHY THIS IS STRUCTURAL AND NOT A MESSAGE MATCH
 *
 * Prisma 7 with the `@prisma/adapter-pg` driver adapter does not surface a
 * raw PostgreSQL SQLSTATE on the error object. Every driver failure is wrapped
 * in a `DriverAdapterError` whose shape is:
 *
 *   { name: 'DriverAdapterError',
 *     cause: { kind: 'TransactionWriteConflict' | ...,
 *              originalCode: '40001', originalMessage: '...' } }
 *
 * and on the Prisma error path that wrapper is nested one level deeper:
 *
 *   PrismaClientKnownRequestError
 *     .code  = 'P2010'                     <-- NOT the SQLSTATE
 *     .meta  = { driverAdapterError: { cause: { originalCode: '40001', ... } } }
 *
 * So a deadlock arrives as P2010, not P2034, and the only place the SQLSTATE
 * survives is `meta.driverAdapterError.cause.originalCode`. Matching the
 * English text ("deadlock detected") happened to work and would stop working
 * the moment PostgreSQL was configured with a different `lc_messages`. The
 * code below reads the structured fields and falls back to text only for the
 * two Prisma-internal conditions that have no SQLSTATE at all.
 *
 * Observed on this stack (recorded in tests/wallet/retry-policy.test.mjs):
 *   deadlock               -> P2010 + originalCode 40P01
 *   serialization failure  -> P2010 + originalCode 40001
 *                          -> or a bare DriverAdapterError, cause.kind
 *                             TransactionWriteConflict, originalCode 40001
 *   transaction expired    -> P2028, meta.operation 'commit'
 *   pool wait exhausted    -> P2028, meta {} , 'Unable to start a transaction'
 */

export type FailureClass =
  'retryable' | 'unavailable' | 'passthrough' | 'internal';

/**
 * SQLSTATEs where PostgreSQL guarantees the transaction did not commit and a
 * complete replay is therefore safe.
 *
 *   40001  serialization_failure
 *   40P01  deadlock_detected
 */
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

/**
 * SQLSTATEs that are transient but say nothing about whether a COMMIT already
 * reached the server. Reported as unavailable, never replayed automatically.
 *
 *   55P03  lock_not_available          (a lock_timeout fired; statement rolled back)
 *   57014  query_canceled              (a statement_timeout fired; statement rolled back)
 *   57P01  admin_shutdown              (server is going away)
 *   08000  connection_exception
 *   08003  connection_does_not_exist
 *   08006  connection_failure
 */
const UNAVAILABLE_SQLSTATES = new Set([
  '55P03',
  '57014',
  '57P01',
  '08000',
  '08003',
  '08006',
]);

/** Prisma's own codes for a closed/expired transaction and a pool timeout. */
const PRISMA_RETRYABLE_CODES = new Set(['P2034', 'P2024', 'P2028']);
const PRISMA_UNAVAILABLE_CODES = new Set(['P1017', 'P1001', 'P1002', 'P1008']);

interface DriverCause {
  kind?: unknown;
  originalCode?: unknown;
  originalMessage?: unknown;
}

/** The `DriverAdapterError` cause, wherever Prisma has nested it. */
function driverCause(error: unknown): DriverCause | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const candidate: {
    cause?: unknown;
    meta?: { driverAdapterError?: { cause?: unknown } };
  } = error;

  const nested = candidate.meta?.driverAdapterError?.cause;
  if (nested && typeof nested === 'object') {
    return nested;
  }
  const direct = candidate.cause;
  if (direct && typeof direct === 'object') {
    return direct;
  }
  return null;
}

/** The PostgreSQL SQLSTATE, from the structured fields only. */
export function sqlStateOf(error: unknown): string | null {
  const cause = driverCause(error);
  if (
    cause &&
    typeof cause.originalCode === 'string' &&
    /^[0-9A-Z]{5}$/.test(cause.originalCode)
  ) {
    return cause.originalCode;
  }

  // A raw pg error (not wrapped by the adapter) carries the SQLSTATE directly.
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
  }
  return null;
}

/** The adapter's own classification, e.g. `TransactionWriteConflict`. */
function driverKindOf(error: unknown): string | null {
  const cause = driverCause(error);
  return cause && typeof cause.kind === 'string' ? cause.kind : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

/**
 * Prisma's P2028 covers one code for several distinct conditions, and only the
 * message distinguishes them. These markers are Prisma's own stable strings,
 * not PostgreSQL's localised ones.
 */
function classifyP2028(error: unknown): FailureClass {
  const message = messageOf(error);

  // "A commit cannot be executed on an expired transaction." Prisma checks its
  // own deadline BEFORE sending COMMIT, so nothing was committed and the
  // transaction is already rolled back. Safe to replay.
  if (/expired transaction/i.test(message)) {
    return 'retryable';
  }
  // "Unable to start a transaction in the given time." = maxWait/pool wait.
  if (/Unable to (start|acquire)/i.test(message)) {
    return 'retryable';
  }
  // "Transaction already closed" — the transaction was rolled back before the
  // statement ran. Safe to replay.
  if (/Transaction already closed/i.test(message)) {
    return 'retryable';
  }
  // Anything else under P2028 is not understood well enough to replay.
  return 'unavailable';
}

/** Classify a failed mutation attempt. Pure; no I/O, no logging. */
export function classifyFailure(error: unknown): FailureClass {
  if (error instanceof WalletDomainError) {
    return 'passthrough';
  }

  const state = sqlStateOf(error);

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (state !== null) {
      if (RETRYABLE_SQLSTATES.has(state)) return 'retryable';
      if (UNAVAILABLE_SQLSTATES.has(state)) return 'unavailable';
    }
    if (error.code === 'P2028') {
      return classifyP2028(error);
    }
    if (PRISMA_RETRYABLE_CODES.has(error.code)) {
      return 'retryable';
    }
    if (PRISMA_UNAVAILABLE_CODES.has(error.code)) {
      return 'unavailable';
    }
    // P2002/P2003/P2011 and friends: a constraint the values violated. That is
    // a caller problem or a bug, never something a replay fixes.
    return 'internal';
  }

  if (state !== null) {
    if (RETRYABLE_SQLSTATES.has(state)) return 'retryable';
    if (UNAVAILABLE_SQLSTATES.has(state)) return 'unavailable';
  }

  const kind = driverKindOf(error);
  if (kind === 'TransactionWriteConflict') {
    // The adapter's own name for 40001/40P01. If a SQLSTATE is present the
    // branches above already decided; reaching here means it was omitted.
    return 'retryable';
  }
  if (kind === 'ConnectionClosed' || kind === 'SocketTimeout') {
    return 'unavailable';
  }

  return 'internal';
}

/**
 * A short, non-sensitive description for a log line.
 *
 * Deliberately excludes the error message and the query. A Prisma message can
 * quote the failing SQL, and `$queryRaw` errors embed the invocation path; none
 * of that should be written to a log that might be shipped somewhere.
 */
export function describeFailure(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : typeof error;
  const state = sqlStateOf(error);
  const kind = driverKindOf(error);
  const prismaCode =
    error instanceof Prisma.PrismaClientKnownRequestError ? error.code : null;
  return [
    name,
    prismaCode === null ? null : `prisma=${prismaCode}`,
    state === null ? null : `sqlstate=${state}`,
    kind === null ? null : `kind=${kind}`,
  ]
    .filter((part): part is string => part !== null)
    .join(' ');
}
