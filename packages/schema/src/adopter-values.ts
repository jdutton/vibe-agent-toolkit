/**
 * Schemas for values an adopter, or a tool that is not VAT, wrote: a config file,
 * a skill's frontmatter, a registry Claude Code maintains.
 *
 * Zod's own checks are narrower than what these documents may hold: `z.int()` stops at
 * 2^53, `z.number()` has no infinity, `z.iso.datetime()` demands seconds, and `.max(n)`
 * counts code points. A value VAT itself produced uses Zod's checks directly.
 */

import { z } from 'zod';

/**
 * An integer of any size.
 *
 * @returns A number schema, so `.min()`, `.positive()` and the like chain onto it
 */
export function wholeNumber(): z.ZodNumber {
  return z.number()
    .refine((value) => Number.isInteger(value), { error: 'Invalid input: expected int, received number' })
    .meta({ type: 'integer' });
}

/**
 * A number, infinity included: YAML writes one as `.inf`, where it means "no limit".
 */
export function numberOrInfinity(): z.ZodCustom<number, number> {
  return z.custom<number>((value) => typeof value === 'number' && !Number.isNaN(value), {
    error: (issue) => `Invalid input: expected number, received ${typeof issue.input}`,
  }).meta({ type: 'number' });
}

/**
 * Text of at most `limit` UTF-16 code units, the unit JavaScript's `length` and VAT's messages
 * count: `.max()` counts an emoji once where `length` counts it twice.
 *
 * @param limit - The most code units the text may hold
 * @param error - What to tell the author of longer text
 * @returns A string schema other checks chain onto
 */
export function textUpTo(limit: number, error: string): z.ZodString {
  return z.string().max(limit, { error, abort: true }).check((context) => {
    if (context.value.length <= limit) return;
    context.issues.push({ code: 'too_big', origin: 'string', maximum: limit, inclusive: true, input: context.value, message: error });
  });
}

/** The date of an ISO 8601 date-time, a real day of its month included. */
const REAL_DAY = z.iso.date();

/** The hour and minute of one. */
const HOUR_AND_MINUTE = /^(?:[01]\d|2[0-3]):[0-5]\d/;

/** Its seconds, which may be left out, and their fraction. */
const SECONDS = /^:[0-5]\d\.\d+|^:[0-5]\d/;

/** An offset from UTC, with or without its colon. */
const UTC_OFFSET = /^[+-]\d{2}:?\d{2}$/;

function isIsoTimestamp(value: string, offset: boolean): boolean {
  const separator = value.indexOf('T');
  if (separator === -1 || !REAL_DAY.safeParse(value.slice(0, separator)).success) return false;
  const time = value.slice(separator + 1);
  if (!HOUR_AND_MINUTE.test(time)) return false;
  const zone = time.replace(HOUR_AND_MINUTE, '').replace(SECONDS, '');
  return zone === 'Z' || (offset && UTC_OFFSET.test(zone));
}

/**
 * An ISO 8601 date-time in UTC, written with `Z`. Its seconds are optional.
 *
 * @param options - What else is accepted
 * @param options.offset - Whether an offset from UTC (`+02:00`, `+0200`) may stand in for the `Z`
 */
export function isoTimestamp(options: { offset?: boolean } = {}): z.ZodString {
  return z.string()
    .refine((value) => isIsoTimestamp(value, options.offset === true), { error: 'Invalid datetime' })
    .meta({ format: 'date-time' });
}

/**
 * The `error` of a record whose key schema says why a key is refused: Zod reports a refused key
 * as "Invalid key in record" and holds the key schema's own answer beneath it.
 *
 * @param issue - The record's issue
 * @returns The key schema's message, or `undefined` for any other issue, which keeps Zod's
 */
export function recordKeyMessage(issue: z.core.$ZodRawIssue): string | undefined {
  return issue.code === 'invalid_key' ? issue.issues[0]?.message : undefined;
}
