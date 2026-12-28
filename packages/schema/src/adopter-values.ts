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

/** What a record says of the one key it could only drop: assigning it sets an object's prototype. */
const PROTO_KEY = '__proto__';
const PROTO_KEY_REFUSAL = '`__proto__` cannot be used as a key here: rename it';

type AnyRecord = z.ZodRecord<z.core.$ZodRecordKey, z.core.$ZodType>;

type RawIssues = readonly z.core.$ZodRawIssue[];

/** The issues an entry whose key the record refused is reported with: the key's own, then its value's, once it has them. */
function refusedEntry(
  record: AnyRecord,
  key: PropertyKey,
  keyIssues: RawIssues,
  value: unknown,
  context: z.core.ParseContextInternal,
): RawIssues | Promise<RawIssues> {
  const reported = (checked: z.core.ParsePayload): RawIssues => z.core.util.prefixIssues(key, [...keyIssues, ...checked.issues]);
  const checked = record._zod.def.valueType._zod.run({ value, issues: [] }, context);
  return checked instanceof Promise ? checked.then(reported) : reported(checked);
}

/**
 * Zod's record, but for the entries whose key it refuses. A subclass rather than a wrapper, so
 * `.describe()`, `.optional()` and every reader of a record's definition treat it as a record.
 */
const KeyedRecord: z.core.$constructor<AnyRecord> = z.core.$constructor('KeyedRecord', (inst, def) => {
  z.ZodRecord.init(inst, def);
  const parseRecord = inst._zod.parse;

  // A promise when a refused entry's value answers later, as Zod's own record answers with one:
  // whoever parses without awaiting is then told so by Zod.
  const withRefusedEntries = (
    payload: z.core.ParsePayload,
    input: Record<PropertyKey, unknown>,
    context: z.core.ParseContextInternal,
  ): z.core.ParsePayload | Promise<z.core.ParsePayload> => {
    const reports = payload.issues.map((issue) => {
      const [key] = issue.path ?? [];
      if (issue.code !== 'invalid_key' || issue.inst !== inst || key === undefined) return [issue];
      return refusedEntry(inst, key, issue.issues.map((own) => ({ ...own, input: key }) as z.core.$ZodRawIssue), input[key], context);
    });
    if (Object.prototype.propertyIsEnumerable.call(input, PROTO_KEY)) {
      // `continue`, as a refinement's issue has it: the value is a record, so a union reports this issue and not every option it is not.
      const refusal: z.core.$ZodRawIssue = { code: 'custom', input: PROTO_KEY, inst, message: PROTO_KEY_REFUSAL, continue: true };
      reports.push(refusedEntry(inst, PROTO_KEY, [refusal], input[PROTO_KEY], context));
    }
    const withIssues = (settled: readonly RawIssues[]): z.core.ParsePayload => {
      payload.issues = settled.flat();
      return payload;
    };
    return reports.some((report) => report instanceof Promise)
      ? Promise.all(reports.map((report) => Promise.resolve(report))).then(withIssues)
      : withIssues(reports as RawIssues[]);
  };

  inst._zod.parse = (payload, context) => {
    const input: unknown = payload.value;
    const parsed = parseRecord(payload, context);
    if (!z.core.util.isPlainObject(input)) return parsed;
    return parsed instanceof Promise
      ? parsed.then((settled) => withRefusedEntries(settled, input, context))
      : withRefusedEntries(parsed, input, context);
  };
});

/**
 * A record an adopter writes, whose author sees everything wrong with an entry at once.
 *
 * Zod's `z.record()` reports a refused key only as "Invalid key in record", leaves the entry's
 * value unchecked, and drops a `__proto__` key without a word. This one reports the key schema's
 * own issues at the key, then the value's, and refuses `__proto__`.
 *
 * @param keyType - What a key may be, with the message for one that is not
 * @param valueType - What each entry holds
 */
export function keyedRecord<K extends z.core.$ZodRecordKey, V extends z.core.$ZodType>(keyType: K, valueType: V): z.ZodRecord<K, V> {
  return new KeyedRecord({ type: 'record', keyType, valueType }) as z.ZodRecord<K, V>;
}
