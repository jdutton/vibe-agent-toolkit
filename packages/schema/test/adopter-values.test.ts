import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { isoTimestamp, keyedRecord, numberOrInfinity, textUpTo, toJsonSchema, wholeNumber } from '../src/index.js';

const EMOJI = '\u{1F600}';
const INFINITE = Number.POSITIVE_INFINITY;

describe('wholeNumber', () => {
  it.each([
    [2 ** 53, true],
    [-3, true],
    [1.5, false],
    [INFINITE, false],
    [Number.NaN, false],
    ['1', false],
  ])('%s: accepted is %s', (value, accepted) => {
    expect(wholeNumber().safeParse(value).success).toBe(accepted);
  });

  it('chains the bounds of a number', () => {
    expect(wholeNumber().positive().safeParse(0).success).toBe(false);
  });
});

describe('numberOrInfinity', () => {
  it.each([
    [1.5, true],
    [INFINITE, true],
    [Number.NEGATIVE_INFINITY, true],
    [Number.NaN, false],
    ['1', false],
    [undefined, false],
  ])('%s: accepted is %s', (value, accepted) => {
    expect(numberOrInfinity().safeParse(value).success).toBe(accepted);
  });
});

describe('textUpTo', () => {
  const schema = textUpTo(4, 'too long');

  it('counts UTF-16 code units', () => {
    expect(schema.safeParse(EMOJI.repeat(2)).success).toBe(true);
    expect(schema.safeParse(EMOJI.repeat(3)).success).toBe(false);
  });

  // The frontmatter validator maps `too_big` on a string to its own finding code.
  it.each([['xxxxx'], [EMOJI.repeat(3)]])('refuses %s once, as a string that is too big', (text) => {
    expect(schema.safeParse(text).error?.issues).toMatchObject([{ code: 'too_big', origin: 'string', maximum: 4, message: 'too long' }]);
  });
});

describe('isoTimestamp', () => {
  it.each([
    ['2026-01-04T12:00:00Z', true, true],
    ['2026-01-04T12:00Z', true, true],
    ['2026-01-04T12:00:00.123456Z', true, true],
    ['2026-01-04T12:00:00+02:00', false, true],
    ['2026-01-04T12:00:00-0200', false, true],
    ['2026-01-04T12:00:00', false, false],
    ['2026-02-30T12:00:00Z', false, false],
    ['2026-01-04T24:00:00Z', false, false],
    ['2026-01-04 12:00:00Z', false, false],
    ['2026-01-04', false, false],
    ['', false, false],
  ])('%s: accepted is %s, and %s with offsets', (text, plain, withOffset) => {
    expect(isoTimestamp().safeParse(text).success).toBe(plain);
    expect(isoTimestamp({ offset: true }).safeParse(text).success).toBe(withOffset);
  });
});

describe('keyedRecord', () => {
  const lettersOnly = z.string().regex(/^[a-z]+$/, 'letters only');
  // Described and optional, as the config's records are: each wrapper copies the schema.
  const schema = keyedRecord(lettersOnly, z.strictObject({ size: z.number() })).describe('sizes').optional();
  const issuesOf = (value: unknown) => schema.safeParse(value).error?.issues.map(({ code, path, message }) => ({ code, path, message }));

  it('accepts what a record accepts', () => {
    expect(schema.safeParse({ a: { size: 1 } })).toMatchObject({ success: true, data: { a: { size: 1 } } });
    expect(schema.safeParse(undefined).success).toBe(true);
  });

  it('reports a refused key as its own schema does, and every error under it', () => {
    expect(issuesOf({ A1: { size: 'x' }, b: { size: 'y' } })).toEqual([
      { code: 'invalid_format', path: ['A1'], message: 'letters only' },
      { code: 'invalid_type', path: ['A1', 'size'], message: expect.stringContaining('expected number') },
      { code: 'invalid_type', path: ['b', 'size'], message: expect.stringContaining('expected number') },
    ]);
  });

  it('refuses a `__proto__` key, whatever it holds', () => {
    expect(issuesOf(JSON.parse('{"__proto__": {"size": 1}}'))).toMatchObject([{ code: 'custom', path: ['__proto__'] }]);
    expect(issuesOf(JSON.parse('{"__proto__": 7}'))).toMatchObject([{ path: ['__proto__'] }, { code: 'invalid_type', path: ['__proto__'] }]);
  });

  it('waits for an asynchronous value schema under a key it refuses', async () => {
    const later = keyedRecord(lettersOnly, z.string().refine((value) => Promise.resolve(value === 'ok'), 'not ok'));
    const parsed = await later.safeParseAsync(JSON.parse('{"a": "ok", "B1": "bad", "__proto__": "bad", "c": "bad"}'));

    expect(parsed.error?.issues.map(({ path, message }) => [path, message])).toEqual([
      [['B1'], 'letters only'],
      [['B1'], 'not ok'],
      [['c'], 'not ok'],
      [['__proto__'], '`__proto__` cannot be used as a key here: rename it'],
      [['__proto__'], 'not ok'],
    ]);
    // As every schema of Zod's does when it is not awaited.
    expect(() => later.safeParse({ B1: 'bad' })).toThrow(z.core.$ZodAsyncError);
  });

  it('refuses a value that is no record', () => {
    expect(issuesOf('text')).toMatchObject([{ code: 'invalid_type', message: expect.stringContaining('expected record') }]);
  });

  it('keeps the key rule in the published JSON Schema', () => {
    expect(toJsonSchema(schema)).toMatchObject({ propertyNames: { pattern: '^[a-z]+$' } });
  });
});
