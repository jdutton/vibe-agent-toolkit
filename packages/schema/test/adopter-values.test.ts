import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { isoTimestamp, numberOrInfinity, recordKeyMessage, textUpTo, wholeNumber } from '../src/index.js';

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

describe('recordKeyMessage', () => {
  const schema = z.record(z.string().regex(/^[a-z]+$/, 'letters only'), z.number(), { error: recordKeyMessage });

  it('says why the key is refused', () => {
    expect(schema.safeParse({ A1: 1 }).error?.issues).toMatchObject([{ code: 'invalid_key', path: ['A1'], message: 'letters only' }]);
  });

  it('leaves every other message to Zod', () => {
    expect(schema.safeParse('text').error?.issues[0]?.message).toContain('expected record');
  });
});
