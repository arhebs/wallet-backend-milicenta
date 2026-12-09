/**
 * Unit tests for the pagination contract.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { parsePageRequest, pageKey, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } = await import(
  '../../dist/wallet/domain/pagination.js'
);

test('defaults to 100 rows from offset 0 when no arguments are given', () => {
  assert.deepEqual(parsePageRequest(undefined, undefined), {
    limit: DEFAULT_PAGE_SIZE,
    offset: 0,
  });
  assert.equal(DEFAULT_PAGE_SIZE, 100);
});

test('accepts the documented boundaries', () => {
  assert.deepEqual(parsePageRequest(1, 0), { limit: 1, offset: 0 });
  assert.deepEqual(parsePageRequest(MAX_PAGE_SIZE, 0), { limit: 200, offset: 0 });
  assert.deepEqual(parsePageRequest(200, 5000), { limit: 200, offset: 5000 });
  assert.equal(MAX_PAGE_SIZE, 200);
});

test('rejects a limit above the maximum rather than clamping it', () => {
  // Clamping would let a caller believe it received the whole history.
  assert.throws(() => parsePageRequest(201, 0), /between 1 and 200/);
  assert.throws(() => parsePageRequest(10_000, 0), /between 1 and 200/);
});

test('rejects a non-positive or non-integer limit', () => {
  assert.throws(() => parsePageRequest(0, 0), /between 1 and 200/);
  assert.throws(() => parsePageRequest(-5, 0), /between 1 and 200/);
  assert.throws(() => parsePageRequest(1.5, 0), /integer/);
  assert.throws(() => parsePageRequest('10', 0), /integer/);
});

test('rejects a negative or non-integer offset', () => {
  assert.throws(() => parsePageRequest(10, -1), /zero or greater/);
  assert.throws(() => parsePageRequest(10, 2.5), /integer/);
  assert.throws(() => parsePageRequest(10, '0'), /integer/);
});

test('page keys distinguish windows and never collide', () => {
  assert.equal(pageKey({ limit: 100, offset: 0 }), '100:0');
  assert.equal(pageKey({ limit: 10, offset: 0 }), '10:0');
  assert.notEqual(pageKey({ limit: 1, offset: 23 }), pageKey({ limit: 12, offset: 3 }));
});
