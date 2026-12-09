import { createHash } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { BadRequestError } from './errors.js';

/**
 * Canonical identity of a financial operation.
 *
 * TWO PURPOSES, ONE STRING
 *
 *   1. It is what an idempotency key is compared against on replay: same key +
 *      same fingerprint is a replay, same key + different fingerprint is a
 *      conflict.
 *   2. It is deliberately NOT derived from the GraphQL request text. Aliases,
 *      field order and formatting are transport details; they must not turn one
 *      operation into two.
 *
 * The tuple is fixed-order and the amount is canonicalised to two decimals, so
 * "10", "10.0" and "10.00" all produce the same fingerprint. Hashing keeps the
 * stored value a fixed length regardless of the key, and avoids putting account
 * ids and amounts into an index verbatim.
 */

export type OperationType = 'DEPOSIT' | 'WITHDRAW' | 'TRANSFER';

export interface OperationIdentity {
  type: OperationType;
  accountFromId: number | null;
  accountToId: number | null;
  amount: Prisma.Decimal;
}

export function requestFingerprint(identity: OperationIdentity): string {
  const canonical = [
    identity.type,
    identity.accountFromId === null ? '' : String(identity.accountFromId),
    identity.accountToId === null ? '' : String(identity.accountToId),
    identity.amount.toFixed(2),
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Idempotency keys.
 *
 * A global namespace, because this API is unauthenticated: there is no
 * principal to scope a key to. In a deployment with authentication the key
 * would be unique per principal, not globally — two users choosing
 * "transfer-1" must not collide.
 *
 * The character policy is deliberately narrow. A key is opaque data that ends
 * up in a primary key and in log lines, so control characters, whitespace and
 * anything needing escaping are refused rather than sanitised.
 */
export const IDEMPOTENCY_KEY_MIN_LENGTH = 1;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

const KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

export function assertValidIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string') {
    throw new BadRequestError('idempotencyKey must be a string');
  }
  if (key.length < IDEMPOTENCY_KEY_MIN_LENGTH) {
    throw new BadRequestError('idempotencyKey must not be empty');
  }
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new BadRequestError(
      `idempotencyKey must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters; received ${key.length}`,
    );
  }
  if (!KEY_PATTERN.test(key)) {
    throw new BadRequestError(
      'idempotencyKey may contain only letters, digits, and the characters . _ : -',
    );
  }
  return key;
}

/** Account ids are positive 32-bit integers; the column is a PostgreSQL int4. */
export function assertValidAccountId(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new BadRequestError(`${field} must be an integer`);
  }
  if (value <= 0 || value > 2_147_483_647) {
    throw new BadRequestError(`${field} must be a positive 32-bit integer`);
  }
  return value;
}
