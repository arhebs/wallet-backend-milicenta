/**
 * Unit tests for the Money scalar.
 *
 * These import the compiled JavaScript from dist/ on purpose: the scalar is
 * TypeScript in src/, the project has no ts-node, and testing the built output
 * is closer to what runs in the container than a transpile-on-the-fly loader
 * would be. `npm run build` must therefore have run; `npm test` does that.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { parseMoneyLiteral, serializeMoney, MoneyScalar } = await import(
  '../../dist/common/scalars/money.scalar.js'
);

test('serialises exact decimal strings with two fractional digits', () => {
  assert.equal(serializeMoney('0'), '0.00');
  assert.equal(serializeMoney('2500.1'), '2500.10');
  assert.equal(serializeMoney('0.10'), '0.10');
  assert.equal(serializeMoney('199.99'), '199.99');
  assert.equal(serializeMoney('-45.67'), '-45.67');
  assert.equal(serializeMoney('1012'), '1012.00');
});

test('normalises negative zero so equal amounts compare equal', () => {
  // "-0.00" and "0.00" are the same number; emitting both would make a client
  // that groups by string see two groups.
  assert.equal(serializeMoney('-0'), '0.00');
  assert.equal(serializeMoney('-0.0'), '0.00');
  assert.equal(serializeMoney('0'), '0.00');
});

test('refuses to round a value that carries more than two decimal places', () => {
  // This is the corrected contract. The previous implementation called
  // toFixed(2) unconditionally, which turned 0.005 into "0.01" and -0.001 into
  // "0.00" -- inventing a value rather than reporting that the caller sent
  // something unrepresentable.
  assert.throws(() => serializeMoney('0.005'), /2 decimal places/);
  assert.throws(() => serializeMoney('-0.001'), /2 decimal places/);
  assert.throws(() => serializeMoney('0.004'), /2 decimal places/);
  assert.throws(() => serializeMoney('1.234'), /2 decimal places/);
});

test('never emits exponent notation, even for very large magnitudes', () => {
  // decimal.js switches to exponential form above 21 digits; an aggregate can
  // legitimately reach that (SUM is not bounded by NUMERIC(18,2)), and a
  // client parsing money as a plain decimal must not meet "1e+21".
  assert.equal(serializeMoney('1000000000000000'), '1000000000000000.00');
  assert.equal(
    serializeMoney('100000000000000000000'),
    '100000000000000000000.00',
  );
  const big = serializeMoney('123456789012345678901234');
  assert.ok(!/[eE]/.test(big), `must not use an exponent: ${big}`);
});

test('aggregate totals are not limited to a single transaction amount', () => {
  // NUMERIC(18,2) caps one row at 16 integer digits. A balance is a SUM, so it
  // may be larger, and serialising it must not fail on that account.
  assert.equal(
    serializeMoney('9999999999999999.99'),
    '9999999999999999.99',
  );
  assert.equal(
    serializeMoney('10000000000000000.00'),
    '10000000000000000.00',
  );
});

test('a null or undefined money value is a programming error, not zero', () => {
  assert.throws(() => serializeMoney(null), /null or undefined/);
  assert.throws(() => serializeMoney(undefined), /null or undefined/);
});

test('serialises the seeded values exactly', () => {
  // Regression guard for the numbers the assessment calls out.
  const seeded = ['0.10', '0.20', '0.30', '2500.10', '199.99', '33.33', '64.50', '1012.00'];
  for (const value of seeded) {
    assert.equal(serializeMoney(value), value, `${value} must round-trip unchanged`);
  }
});

test('parses valid decimal strings', () => {
  assert.equal(parseMoneyLiteral('10').toFixed(2), '10.00');
  assert.equal(parseMoneyLiteral('10.5').toFixed(2), '10.50');
  assert.equal(parseMoneyLiteral('10.50').toFixed(2), '10.50');
  assert.equal(parseMoneyLiteral('-3.07').toFixed(2), '-3.07');
  assert.equal(parseMoneyLiteral('0').toFixed(2), '0.00');
});

test('rejects malformed, imprecise and out-of-range input', () => {
  const rejected = [
    '', ' ', 'abc', '1e3', '0x10', 'NaN', 'Infinity', '-Infinity',
    '10.005', '10.001', '.5', '1.', '1,000', '10 20', '--5',
    '10000000000000000', // 17 integer digits, exceeds NUMERIC(18,2)
  ];
  for (const value of rejected) {
    assert.throws(
      () => parseMoneyLiteral(value),
      /Money/,
      `"${value}" must be rejected rather than rounded or truncated`,
    );
  }
});

test('rejects every JavaScript number, including finite ones', () => {
  // The corrected contract. A JSON number has already been rounded to a double
  // before this function is called, so accepting it would accept the rounding.
  for (const value of [10.5, 10, 0, -3.07, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => parseMoneyLiteral(value),
      /decimal string, not a number/,
      `${String(value)} must be rejected as a number`,
    );
  }
});

test('rejects surrounding whitespace instead of trimming it', () => {
  // Previously documented as tolerated. It is now a rejection: " 10.00 " is a
  // formatting accident that no correct client produces, and accepting it makes
  // " 10.00" and "10.00" the same request with two different representations.
  assert.throws(() => parseMoneyLiteral(' 10 '), /whitespace/);
  assert.throws(() => parseMoneyLiteral('10.00 '), /whitespace/);
  assert.throws(() => parseMoneyLiteral(' 10.00'), /whitespace/);
  assert.throws(() => parseMoneyLiteral('\t10.00'), /whitespace/);
});

test('rejects non-string values that are not numbers', () => {
  assert.throws(() => parseMoneyLiteral(null), /must be a decimal string/);
  assert.throws(() => parseMoneyLiteral(undefined), /must be a decimal string/);
  assert.throws(() => parseMoneyLiteral({}), /must be a decimal string/);
  assert.throws(() => parseMoneyLiteral(true), /must be a decimal string/);
});

test('bounds the input length before parsing', () => {
  const long = `1${'0'.repeat(5000)}`;
  assert.throws(() => parseMoneyLiteral(long), /at most 24 characters/);
});

test('rejects hex, grouping separators and a leading plus', () => {
  for (const value of ['0x10', '1,000', '1,000.00', '+5', '1_000']) {
    assert.throws(() => parseMoneyLiteral(value), /Money/, value);
  }
});

test('rejects GraphQL numeric literals and accepts string literals', () => {
  const stringLiteral = { kind: 'StringValue', value: '10.50' };
  const floatLiteral = { kind: 'FloatValue', value: '10.50' };
  const intLiteral = { kind: 'IntValue', value: '10' };
  assert.equal(MoneyScalar.parseLiteral(stringLiteral).toFixed(2), '10.50');
  assert.throws(() => MoneyScalar.parseLiteral(floatLiteral), /quoted decimal/);
  assert.throws(() => MoneyScalar.parseLiteral(intLiteral), /quoted decimal/);
});

test('parsePositiveMoney requires an amount strictly greater than zero', async () => {
  const { parsePositiveMoney } = await import(
    '../../dist/common/scalars/money.scalar.js'
  );
  assert.equal(parsePositiveMoney('0.01').toFixed(2), '0.01');
  assert.equal(parsePositiveMoney('9999999999999999.99').toFixed(2), '9999999999999999.99');
  for (const value of ['0', '0.00', '-0.01', '-10']) {
    assert.throws(() => parsePositiveMoney(value), /greater than zero/, value);
  }
});

test('0.10 + 0.20 is exactly 0.30 through the scalar path', () => {
  // The reason the scalar exists: these are parsed as decimals and added as
  // decimals, so the result is exact. The same addition on doubles gives
  // 0.30000000000000004.
  const a = parseMoneyLiteral('0.10');
  const b = parseMoneyLiteral('0.20');
  assert.equal(serializeMoney(a.plus(b)), '0.30');
  assert.notEqual(0.1 + 0.2, 0.3, 'sanity: the float path really does drift');
});

test('the exposed scalar is a GraphQLScalarType named Money', () => {
  assert.equal(MoneyScalar.name, 'Money');
  assert.equal(typeof MoneyScalar.serialize, 'function');
  assert.equal(typeof MoneyScalar.parseValue, 'function');
});
