/**
 * What a metadata field's Zod type says: the type a column holds, whether a value fits it, and which
 * stored values it reads. By duck typing, for Zod 3 and 4 alike.
 */

import { getZodTypeName, ZodTypeNames } from '@vibe-agent-toolkit/utils';
import type { ZodTypeAny } from 'zod';

/** What the definitions of the types that hold others name them by; Zod 3 and 4 differ. */
interface TypeDef {
  readonly innerType?: ZodTypeAny;
  readonly schema?: ZodTypeAny;
  readonly type?: unknown;
  readonly in?: ZodTypeAny;
  readonly out?: ZodTypeAny;
  readonly getter?: () => ZodTypeAny;
  readonly items?: readonly ZodTypeAny[];
  readonly options?: readonly ZodTypeAny[];
  readonly left?: ZodTypeAny;
  readonly right?: ZodTypeAny;
  readonly valueType?: ZodTypeAny;
  readonly coerce?: boolean;
  readonly value?: unknown;
  readonly values?: readonly unknown[];
}

const defOf = (zodType: ZodTypeAny): TypeDef => zodType._def as TypeDef;

/** What `zodType` wraps, on the side a document's value goes in; `undefined` when it wraps nothing. */
function wrappedType(zodType: ZodTypeAny): ZodTypeAny | undefined {
  const def = defOf(zodType);
  // An array names its item type as a brand names what it wraps, so a brand is known by its name.
  if (getZodTypeName(zodType) === ZodTypeNames.BRANDED) return def.type as ZodTypeAny;
  // Zod 4 writes `preprocess` as a pipe out of a bare function, which has no type of its own.
  const piped = getZodTypeName(def.in) === 'ZodTransform' ? def.out : def.in;
  return def.innerType ?? def.schema ?? piped ?? def.getter?.();
}

/** The type a column holds: `zodType` without its wrappers (optional, a default, a refinement, a brand...). */
export function columnTypeOf(zodType: ZodTypeAny): ZodTypeAny {
  const inner = wrappedType(zodType);
  return inner === undefined ? zodType : columnTypeOf(inner);
}

/** The types an unwrapped type is made of, each with where its value is; at `''` when it is the value itself. */
function partsOf(type: ZodTypeAny): ReadonlyArray<readonly [string, ZodTypeAny]> {
  const { items, options, left, right, valueType } = defOf(type);
  const name = getZodTypeName(type);
  if (name === ZodTypeNames.ARRAY) return [['[]', (type as unknown as { element: ZodTypeAny }).element]];
  if (name === ZodTypeNames.OBJECT) return Object.entries(shapeOf(type)).map(([key, property]) => [`.${key}`, property]);
  if (left && right) return [['', left], ['', right]];
  if (options) return options.map((option) => ['', option]);
  if (items) return items.map((item, index) => [`[${index}]`, item]);
  return valueType ? [['.*', valueType]] : [];
}

function shapeOf(type: ZodTypeAny): Readonly<Record<string, ZodTypeAny>> {
  return (type as unknown as { shape: Record<string, ZodTypeAny> }).shape;
}

const ANY = 'any';

/** What a value of an unwrapped type is, as a column is told it: members count as what they are, null as nothing. */
function kindsOf(type: ZodTypeAny): string[] {
  const { value, values = [value] } = defOf(type);
  const name = getZodTypeName(type);
  if (name === ZodTypeNames.ENUM || name === ZodTypeNames.NATIVENUM) {
    return Object.values((type as unknown as { enum: object }).enum).map((member) => typeof member);
  }
  if (name === ZodTypeNames.LITERAL) return values.filter((member) => member !== null && member !== undefined).map((member) => typeof member);
  if (name === ZodTypeNames.NULL || name === ZodTypeNames.UNDEFINED) return [];
  return [name === ZodTypeNames.UNKNOWN ? ANY : typeLabel(type)];
}

/** A type's name as a message says it: `date`. */
export function typeLabel(zodType: ZodTypeAny): string {
  return getZodTypeName(columnTypeOf(zodType))?.replace(/^Zod/u, '').toLowerCase() ?? 'another type';
}

/** What is stored at each place in a field's value (`''`, `[]`, `.key`); a union has several kinds at one. */
export type HeldKinds = Readonly<Record<string, readonly string[]>>;

/** The whole declared shape of `zodType`, one entry for each place in it. */
export function heldKinds(zodType: ZodTypeAny, path = '', within: readonly ZodTypeAny[] = [], held: Record<string, string[]> = {}): HeldKinds {
  const type = columnTypeOf(zodType);
  // A lazy type may make what it holds anew each time, so the lazy type itself is looked for too.
  const again = within.includes(type) || within.includes(zodType);
  const parts = again ? [] : partsOf(type);
  if (!parts.some(([place]) => place === '')) {
    const kinds = again ? ['recursive'] : kindsOf(type);
    held[path] = [...new Set([...(held[path] ?? []), ...kinds])];
  }
  for (const [place, part] of parts) heldKinds(part, `${path}${place}`, [...within, zodType, type], held);
  return held;
}

/**
 * How values stored as `held` would be misread as `declared`; `undefined` when every one reads as it was.
 * A place only one side has holds nothing the other reads.
 */
export function misreading(held: HeldKinds, declared: HeldKinds): string | undefined {
  for (const [place, kinds] of Object.entries(held)) {
    const now = declared[place];
    if (now === undefined || now.includes(ANY) || kinds.every((kind) => now.includes(kind))) continue;
    const at = place.startsWith('.') || place.startsWith('[') ? ` at '${place}'` : '';
    return `${kinds.join(' or ')}${at} and the metadata schema declares ${now.join(' or ')}`;
  }
  return undefined;
}

const ISO_DAY = /^\d{4}-\d\d-\d\d$/u;
const ISO_TIMES = [/^$/u, /^T\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)?$/u, /^T\d\d:\d\d:\d\d\.\d+(?:Z|[+-]\d\d:\d\d)?$/u];
const NO_ZONE = /^T[\d:.]+$/u;

/** The one date rule: an ISO 8601 date or date-time that names a real day, in UTC unless it says otherwise. */
function dateOf(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = typeof value === 'string' ? value : '';
  const day = text.slice(0, 10);
  const time = text.slice(10);
  // `Date` reads February 30 as March 2, so the day must come back as it was.
  const real = ISO_DAY.test(day) && ISO_TIMES.some((form) => form.test(time)) && new Date(day).toJSON()?.startsWith(day);
  if (real !== true) return new Date(Number.NaN);
  return new Date(NO_ZONE.test(time) ? `${text}Z` : text);
}

/**
 * A document's value as its type means it, for the schema to judge: Markdown has no date and no bigint,
 * and a date written as text, wherever it is, is a date where the schema says so. What is no date is an
 * invalid one, which every schema refuses, `z.coerce.date()` too.
 */
export function asDeclared(zodType: ZodTypeAny, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const type = columnTypeOf(zodType);
  const { items, options, left, right, valueType, coerce } = defOf(type);
  const name = getZodTypeName(type);
  if (name === ZodTypeNames.DATE) return dateOf(value);
  if (name === ZodTypeNames.BIGINT && Number.isSafeInteger(value)) return BigInt(value as number);
  if (left && right) return asDeclared(right, asDeclared(left, value));
  if (options) return options.map((option) => asDeclared(option, value)).find((item, index) => accepts(options[index] as ZodTypeAny, item)) ?? value;
  if (Array.isArray(value)) {
    const element = partsOf(type)[0]?.[1];
    return value.map((item: unknown, index) => {
      const itemType = items ? items[index] : element;
      return itemType === undefined ? item : asDeclared(itemType, item);
    });
  }
  const shape = name === ZodTypeNames.OBJECT ? shapeOf(type) : {};
  if ((name === ZodTypeNames.OBJECT || name === ZodTypeNames.RECORD) && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      const itemType = Object.hasOwn(shape, key) ? shape[key] : valueType;
      return [key, itemType === undefined ? item : asDeclared(itemType, item)];
    }));
  }
  return coerce === true && accepts(type, value) ? type.safeParse(value).data : value;
}

/**
 * Why a field of `zodType` may not be `value`; `undefined` when it may. A schema that throws, or that has
 * to be awaited, has not accepted the value, and says so here instead of stopping the run.
 */
function refusalOf(zodType: ZodTypeAny, value: unknown): string | undefined {
  try {
    const issue = zodType.safeParse(value).error?.issues[0];
    return issue && [issue.path.join('.'), issue.message].filter((part) => part !== '').join(': ');
  } catch (error) {
    return `the schema threw: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Whether a field of `zodType` may be `value`. */
export function accepts(zodType: ZodTypeAny, value: unknown): boolean {
  return refusalOf(zodType, value) === undefined;
}

/**
 * Why a document's present value is not one of its field's; `undefined` when it is. The type under the
 * wrappers is asked as well: `.catch()` accepts anything, and the column holds what the document gave.
 */
export function misfitOf(zodType: ZodTypeAny, declared: unknown): string | undefined {
  return refusalOf(columnTypeOf(zodType), declared) ?? refusalOf(zodType, declared);
}
