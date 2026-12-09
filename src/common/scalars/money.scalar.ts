import { GraphQLError, GraphQLScalarType, Kind, ValueNode } from 'graphql';
import { Prisma } from '../../generated/prisma/client.js';

/**
 * A fixed-point monetary amount, carried on the wire as a canonical decimal
 * string with exactly two fractional digits.
 *
 *   "0.00"      zero
 *   "2500.10"   two thousand five hundred and ten cents
 *   "-45.67"    negative (used for outgoing amounts in account history)
 *
 * WHY A STRING AND NOT Float OR Int
 *
 * A GraphQL `Float` is an IEEE-754 double. 0.1 has no exact binary
 * representation, so 0.1 + 0.2 = 0.30000000000000004, and a money type that
 * can silently be 4e-17 wrong is not a money type. `Int` cannot represent the
 * fractional part at all. A decimal string moves the value losslessly: the
 * database stores NUMERIC(18,2), this scalar reads and writes the same decimal
 * digits, and nothing in the path touches a binary float.
 *
 * INPUT: STRINGS ONLY
 *
 * The scalar used to accept JavaScript numbers by converting them with
 * String(value). That is unsafe for mutations for a reason no amount of
 * validation inside this file can fix: by the time a JSON number reaches the
 * server, the parser has already rounded it to a double. `9999999999999999.99`
 * arrives as 10000000000000000, and `0.1 + 0.2` arithmetic done client-side
 * arrives as 0.30000000000000004. Validating the wreckage is not the same as
 * refusing it, so numbers are rejected outright and the only accepted input is
 * a string of decimal digits.
 *
 *   accepts  "10", "10.5", "10.50", "0.01", "-3.07",
 *            "9999999999999999.99"
 *   rejects  10.50 (a number), "10.001", "1e3", "0x10", "1,000", "NaN",
 *            "Infinity", " 10.00 " (surrounding whitespace), ".5", "1.",
 *            "+5", and anything outside NUMERIC(18,2)
 *
 * Rejection is deliberate rather than rounding: a client that sends 10.005 is
 * telling us something we cannot represent, and silently turning it into 10.00
 * or 10.01 loses money. Parsing goes through Prisma.Decimal (decimal.js), which
 * is exact — never through Number() or parseFloat().
 *
 * OUTPUT: EXACT, NEVER ROUNDED
 *
 * The previous serialiser called toFixed(2) on any value, so a value carrying
 * a third decimal place was silently rounded on the way out — 0.005 became
 * "0.01" and -0.001 became "0.00". That hides a bug in whatever produced the
 * value. Serialisation now requires at most two fractional digits and throws
 * otherwise.
 *
 * Aggregates are NOT limited to the precision of one NUMERIC(18,2) row:
 * PostgreSQL's SUM over NUMERIC can legitimately exceed 16 integer digits, and
 * a balance or monthly total is allowed to be larger than any single
 * transaction.
 */

/** NUMERIC(18,2): at most 16 integer digits and 2 fractional digits. */
const MAX_INTEGER_DIGITS = 16;

/**
 * Longest string worth parsing: a sign, 16 digits, a point and 2 digits is 20.
 * The bound is checked BEFORE the decimal parser is constructed, so an
 * adversarial megabyte of digits never reaches decimal.js.
 */
const MAX_INPUT_LENGTH = 24;

/**
 * Plain decimal only. No exponent, no hex, no separators, no sign other than a
 * leading minus, no whitespace — and at most two fractional digits.
 */
const DECIMAL_PATTERN = /^-?\d{1,16}(?:\.\d{1,2})?$/;

/** Thrown for values the Money contract cannot represent. */
function moneyError(message: string): GraphQLError {
  return new GraphQLError(message, {
    extensions: { code: 'BAD_USER_INPUT' },
  });
}

/**
 * Validate a value that is already a trusted decimal.
 *
 * Used by the internal path (Prisma rows, aggregate results) and by the
 * helpers that accept `Prisma.Decimal` directly, so a caller cannot bypass the
 * precision rules by constructing a Decimal first.
 */
export function assertRepresentableMoney(
  value: Prisma.Decimal,
): Prisma.Decimal {
  assertFiniteAndPrecise(value);
  const digits = value
    .abs()
    .trunc()
    .toFixed(0)
    .replace(/^0+(?=\d)/, '').length;
  if (digits > MAX_INTEGER_DIGITS) {
    throw moneyError(
      `Money exceeds the maximum of ${MAX_INTEGER_DIGITS} integer digits`,
    );
  }
  return value;
}

/**
 * The checks that apply to a value that is merely being PRINTED.
 *
 * No integer-digit cap here, and that asymmetry is deliberate. NUMERIC(18,2)
 * bounds one stored transaction, but `balance` and `income` are SUMs over
 * NUMERIC, and PostgreSQL lets a sum exceed the precision of its inputs. A
 * serialiser that refused them would turn a legitimate aggregate into a 500.
 */
function assertFiniteAndPrecise(value: Prisma.Decimal): void {
  if (!value.isFinite()) {
    throw moneyError('Money cannot be NaN or Infinity');
  }
  if (value.decimalPlaces() > 2) {
    throw moneyError(
      `Money cannot carry more than 2 decimal places; received "${value.toString()}"`,
    );
  }
}

/**
 * Parse an external GraphQL input value.
 *
 * Strings only. A JavaScript number is refused with an explanation rather than
 * converted, because the precision it may already have lost is unrecoverable.
 */
export function parseMoneyLiteral(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) {
    return assertRepresentableMoney(value);
  }
  if (typeof value === 'number') {
    throw moneyError(
      'Money must be a decimal string, not a number: a JSON number has already ' +
        'been rounded to a binary float before the server sees it. Send ' +
        '"10.50" instead of 10.50.',
    );
  }
  if (typeof value !== 'string') {
    throw moneyError(
      `Money must be a decimal string, received ${value === null ? 'null' : typeof value}`,
    );
  }

  if (value.length === 0) {
    throw moneyError('Money cannot be an empty string');
  }
  if (value.length > MAX_INPUT_LENGTH) {
    throw moneyError(
      `Money must be at most ${MAX_INPUT_LENGTH} characters; received ${value.length}`,
    );
  }
  if (value !== value.trim()) {
    throw moneyError(
      `Money must not have surrounding whitespace; received "${value}"`,
    );
  }
  if (!DECIMAL_PATTERN.test(value)) {
    throw moneyError(
      'Money must be a plain decimal string with at most 2 decimal places, ' +
        `such as "10.50"; received "${value}"`,
    );
  }

  return assertRepresentableMoney(new Prisma.Decimal(value));
}

/**
 * Like {@link parseMoneyLiteral}, but for a mutation amount: strictly positive.
 *
 * The scalar itself has to carry negative values, because account history is
 * signed. Every mutation route calls this instead, so "amount > 0" is a
 * property of the operation rather than of the type.
 */
export function parsePositiveMoney(value: unknown): Prisma.Decimal {
  const amount = parseMoneyLiteral(value);
  if (amount.lte(0)) {
    throw moneyError(
      `Amount must be greater than zero; received "${amount.toFixed(2)}"`,
    );
  }
  return amount;
}

/**
 * Expand exponential notation that decimal.js emits for very large or very
 * small magnitudes. A balance is never written in scientific notation: a
 * client parsing these strings as decimals must not have to know about it.
 */
function expandExponent(text: string): string {
  if (!/[eE]/.test(text)) {
    return text;
  }
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [mantissa = '0', exponentText = '0'] = unsigned.split(/[eE]/);
  const exponent = Number(exponentText);
  const [integerPart = '0', fractionPart = ''] = mantissa.split('.');
  const digits = integerPart + fractionPart;
  const pointIndex = integerPart.length + exponent;

  let plain: string;
  if (pointIndex <= 0) {
    plain = `0.${'0'.repeat(-pointIndex)}${digits}`;
  } else if (pointIndex >= digits.length) {
    plain = digits + '0'.repeat(pointIndex - digits.length);
  } else {
    plain = `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
  }
  return negative ? `-${plain}` : plain;
}

/** Canonical wire form: two fractional digits, no exponent, no negative zero. */
export function serializeMoney(
  decimal: Prisma.Decimal | string | null | undefined,
): string {
  if (decimal === null || decimal === undefined) {
    // A required Money field reaching here is a programming error, not a
    // client error: say so instead of inventing "0.00".
    throw new Error(
      'Money cannot serialize null or undefined; a required field was not resolved',
    );
  }
  const value =
    decimal instanceof Prisma.Decimal ? decimal : new Prisma.Decimal(decimal);

  assertFiniteAndPrecise(value);

  // `toFixed(2)` is exact here: decimalPlaces() <= 2 was just enforced, so
  // there is nothing left to round.
  const text = expandExponent(value.toFixed(2));
  return text === '-0.00' ? '0.00' : text;
}

/**
 * GraphQL literals: a quoted string and nothing else.
 *
 * `10.50` written directly in a query is a FLOAT literal and `10` is an INT
 * literal. Neither is refused because GraphQL has already rounded it — a
 * literal arrives here as a `ValueNode` carrying the source text
 * (`ast.value === "10.50"`), so no binary float has been produced yet.
 *
 * They are refused for two other reasons that are just as decisive:
 *
 *   1. Consistent typing. If a literal were accepted and a variable were not,
 *      the same operation would behave differently depending on how the client
 *      sent it — and clients that build documents by interpolation would
 *      silently take the unsafe path.
 *   2. Predictable precision. The only way to guarantee a caller never relies
 *      on float rounding is to have no path where a number-shaped money value
 *      is accepted at all, so the rule is one sentence with no exceptions.
 *
 * The string-only contract is the correct design regardless of where the
 * rounding would happen; these are the reasons it holds here.
 */
function parseLiteral(ast: ValueNode): Prisma.Decimal {
  if (ast.kind === Kind.STRING) {
    return parseMoneyLiteral(ast.value);
  }
  if (ast.kind === Kind.INT || ast.kind === Kind.FLOAT) {
    throw moneyError(
      'Money literals must be quoted decimal strings such as "10.50"; a numeric ' +
        'literal is not accepted, so that a value is never carried as a binary float',
    );
  }
  throw moneyError(
    'Money literals must be quoted decimal strings such as "10.50"',
  );
}

export const MONEY_SCALAR_NAME = 'Money';

const DESCRIPTION =
  'Exact monetary amount as a decimal string with exactly two fractional ' +
  'digits, e.g. "2500.10". Never a Float: binary floating point cannot ' +
  'represent 0.10 exactly, and money must not gain or lose a cent in transit. ' +
  'Input must be a quoted string. The two numeric forms are rejected for ' +
  'different reasons: a numeric JSON variable has already been parsed into a ' +
  'binary float by the JSON layer before this scalar sees it, so any precision ' +
  'it once had is gone; a numeric GraphQL literal arrives as an AST node that ' +
  'still carries its source text, and it is rejected on contract rather than ' +
  'on precision, so that exactly one written form of every amount is accepted.';

/**
 * The scalar instance itself, referenced directly by `@Field(() => MoneyScalar)`.
 *
 * WHY AN INSTANCE AND NOT A DECORATED CLASS
 *   Nest's schema builder determines a field's output type from what the type
 *   thunk returns. A `GraphQLScalarType` instance is a scalar; a class carrying
 *   `@Scalar` is not, and using one in `() =>` fails at bootstrap with
 *   "Cannot determine a GraphQL output type". Registering the instance in a
 *   module's providers additionally makes it visible to the schema printer.
 */
export const MoneyScalar = new GraphQLScalarType<Prisma.Decimal, string>({
  name: MONEY_SCALAR_NAME,
  description: DESCRIPTION,
  serialize: (value) => serializeMoney(value as Prisma.Decimal | string),
  parseValue: (value) => parseMoneyLiteral(value),
  parseLiteral,
});
