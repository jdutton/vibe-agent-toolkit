import { z } from 'zod';

import { keyedRecord } from './adopter-values.js';
import type { ParameterSpec, ParameterSpecs, ReadColumn } from './module-types.js';

const nullable = z.exactOptional(z.literal(true));
/** The texts a column or a parameter may hold. */
export const OneOfSchema = z.array(z.string().refine((text) => !text.includes('\0') && text.isWellFormed(), 'SQLite would change a text with a NUL or half of a surrogate pair')).min(1, 'List a text');
// No text that is read is held to its `max`.
const readMax = z.number().min(1, 'Use a number from 1');
const columns = [
  z.strictObject({ nullable, type: z.enum(['integer', 'real', 'boolean']) }),
  z.strictObject({ nullable, type: z.literal('text'), max: z.exactOptional(readMax), oneOf: z.exactOptional(OneOfSchema.readonly()) }),
] as const;

export const ReadColumnSchema = z.discriminatedUnion('type', columns);

/**
 * A name an adopter writes: a parameter, a table, a column it writes, a map or a reduce. In SQL a table is
 * `<module>__<table>`, so a name neither holds `__` nor ends in `_`: `a_` and `b` would read as `a` and `_b`.
 */
export const AdopterNameSchema: z.ZodString = z.string()
  .regex(/^[a-z][a-z0-9_]*$/, { error: 'Use only lower-case letters, digits and `_`, starting with a letter', abort: true })
  .regex(/^(?!.*__)/, { error: 'Use a single `_`: two together separate a module from its table in SQL', abort: true })
  .regex(/[^_]$/, 'End the name in a letter or a digit, not `_`')
  .regex(/^(?!vat_)/, 'Do not start the name with `vat_`: VAT keeps that for its own');

/** The parameters a module declares, checked before anything is read from them: a module may be plain JavaScript. */
export const ParameterSpecsSchema = keyedRecord(
  AdopterNameSchema,
  z.discriminatedUnion('type', [...columns, z.strictObject({ nullable, type: z.literal('list'), of: ReadColumnSchema })]),
);

/** A parameter's value as a module receives it. */
type Scalar = string | number | boolean | null;
export type ParameterValue = Scalar | readonly Scalar[];

/** Every declared parameter, or one sentence that names all that is wrong. */
export type ParametersRead =
  | { readonly ok: true; readonly parameters: Readonly<Record<string, ParameterValue>> }
  | { readonly ok: false; readonly problem: string };

/** What a value of `spec` must be, but for null. It names no value, not even one the module lists. */
function form(spec: ParameterSpec): string {
  switch (spec.type) {
    case 'integer': return 'an integer';
    case 'real': return 'a finite number';
    case 'boolean': return 'true or false';
    case 'list': return 'a list';
    case 'text': return spec.oneOf === undefined ? 'text' : 'one of the texts its module lists';
  }
}

const expected = (spec: ParameterSpec): string => (spec.nullable === true ? `${form(spec)}, or null` : form(spec));

function isValueOf(column: ReadColumn, value: unknown): value is Scalar {
  if (value === null) return column.nullable === true;
  switch (column.type) {
    case 'integer': return Number.isSafeInteger(value);
    case 'real': return Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'text': return typeof value === 'string' && (column.oneOf?.includes(value) ?? true);
  }
}

/** What is wrong with `value`, one entry for each misfit part of it. */
function misfits(name: string, spec: ParameterSpec, value: unknown): string[] {
  if (spec.type !== 'list') return isValueOf(spec, value) ? [] : [`\`${name}\` must be ${expected(spec)}`];
  if (value === null && spec.nullable === true) return [];
  if (!Array.isArray(value)) return [`\`${name}\` must be ${expected(spec)}`];
  return value.flatMap((item, at) => misfits(`${name}[${String(at)}]`, spec.of, item));
}

/** What is wrong with the parameter `name`, given or not. */
function problemsOf(name: string, spec: ParameterSpec, given: Readonly<Record<string, unknown>>): string[] {
  if (Object.hasOwn(given, name)) return misfits(name, spec, given[name]);
  return spec.nullable === true ? [] : [`\`${name}\` is missing: it must be ${form(spec)}`];
}

/**
 * The parameters config gives a module, held to the ones it declares: every unknown, missing and
 * misfit one is in one problem, by name and never by value.
 *
 * @param specs - What the module declares, already passed by {@link ParameterSpecsSchema}
 * @param given - What config gives; `{}` when it gives none
 */
export function readParameters(specs: ParameterSpecs, given: Readonly<Record<string, unknown>>): ParametersRead {
  const problems = [
    ...Object.keys(given).filter((name) => !Object.hasOwn(specs, name)).map((name) => `\`${name}\` is not declared`),
    ...Object.entries(specs).flatMap(([name, spec]) => problemsOf(name, spec, given)),
  ];
  if (problems.length > 0) return { ok: false, problem: problems.join('; ') };
  const parameters = Object.fromEntries(Object.keys(specs).map((name) => [name, Object.hasOwn(given, name) ? given[name] : null]));
  return { ok: true, parameters: parameters as Record<string, ParameterValue> };
}
