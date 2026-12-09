import { BadRequestError } from './errors.js';

/**
 * Bounded offset pagination for account transaction history.
 *
 * WHY OFFSET/LIMIT AND NOT CURSORS
 *
 * History is read for one account at a time and the seeded accounts hold a few
 * hundred rows at most. Offset pagination is one SQL clause, it is trivially
 * explainable, and it lets a caller ask for "the first 100" without knowing
 * anything about cursors. The cost — a deep offset re-scans — is irrelevant at
 * this size and is named as a limitation in the README rather than hidden.
 *
 * THE CONTRACT
 *
 *   transactions(limit: Int = 100, offset: Int = 0)
 *
 *   limit   1..200, default 100
 *   offset  >= 0,  default 0
 *
 * Both are validated. A limit above 200 is rejected rather than clamped,
 * because a caller that asks for 10 000 rows and silently receives 200 cannot
 * tell whether it has the whole history.
 */
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 200;

export interface PageRequest {
  limit: number;
  offset: number;
}

export function parsePageRequest(limit: unknown, offset: unknown): PageRequest {
  const resolvedLimit =
    limit === undefined || limit === null ? DEFAULT_PAGE_SIZE : limit;
  const resolvedOffset = offset === undefined || offset === null ? 0 : offset;

  if (typeof resolvedLimit !== 'number' || !Number.isInteger(resolvedLimit)) {
    throw new BadRequestError('limit must be an integer');
  }
  if (resolvedLimit < 1 || resolvedLimit > MAX_PAGE_SIZE) {
    throw new BadRequestError(
      `limit must be between 1 and ${MAX_PAGE_SIZE}; received ${resolvedLimit}`,
    );
  }

  if (typeof resolvedOffset !== 'number' || !Number.isInteger(resolvedOffset)) {
    throw new BadRequestError('offset must be an integer');
  }
  if (resolvedOffset < 0) {
    throw new BadRequestError(
      `offset must be zero or greater; received ${resolvedOffset}`,
    );
  }

  return { limit: resolvedLimit, offset: resolvedOffset };
}

/** Stable cache key for a page, used to key preloaded history by its arguments. */
export function pageKey(page: PageRequest): string {
  return `${page.limit}:${page.offset}`;
}
