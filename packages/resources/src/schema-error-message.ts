/**
 * One message builder for Ajv errors, shared by frontmatter and data validation.
 */

import type { ValidationMode } from './schemas/project-config.js';

/** The slice of an Ajv error the message builder reads. */
export interface SchemaErrorLike {
  readonly instancePath: string;
  readonly keyword: string;
  readonly message?: string;
  readonly params?: Record<string, unknown>;
  readonly propertyName?: string;
}

/** Ajv's params of one error, as a phrase reads them. */
type Params = Readonly<Record<string, unknown>>;

/**
 * One keyword's wording: the params it reads and the words built from them. A phrase is handed
 * those params alone ({@link pickParams}), so one that reads a param it does not declare reads
 * nothing, and what a stored data verdict keeps ({@link renderedParams}) is what the phrase reads.
 */
interface Phrase {
  readonly params: readonly string[];
  readonly words: (params: Params) => string | undefined;
}

/** A rendered quote of a key, keyword or schema value: never a value from the validated file. */
const quote = (value: unknown): string => JSON.stringify(value);

/** `Must be <comparison> <limit>`: the four numeric bounds. */
const BOUND: Phrase = { params: ['comparison', 'limit'], words: (params) => `Must be ${String(params['comparison'])} ${String(params['limit'])}` };

/** `Must have at least|at most <limit> <unit>`: the length, item and property counts. */
const counted = (side: 'least' | 'most', unit: string): Phrase => ({ params: ['limit'], words: (params) => `Must have at ${side} ${String(params['limit'])} ${unit}` });

/** A phrase whose words read no param. */
const plain = (words: string): Phrase => ({ params: [], words: () => words });

/** The schemas a `oneOf` error says passed, in words. */
function passingSchemas(params: Params): string {
  const passing = params['passingSchemas'];
  return Array.isArray(passing) ? `schemas ${passing.map(String).join(' and ')}` : 'none';
}

/**
 * Phrases that win over Ajv's own message, each only when its param is present: a frontmatter
 * error carrying no such param falls back to Ajv's message.
 */
const DEDICATED_PHRASES: Readonly<Record<string, Phrase>> = {
  enum: {
    params: ['allowedValues'],
    words: (params) => (params['allowedValues'] ? `Expected one of: ${(params['allowedValues'] as unknown[]).map((v: unknown) => JSON.stringify(v)).join(', ')}` : undefined),
  },
  pattern: { params: ['pattern'], words: (params) => (params['pattern'] ? `Must match pattern: ${JSON.stringify(params['pattern'])}` : undefined) },
  type: { params: ['type'], words: (params) => (params['type'] ? `Expected type: ${JSON.stringify(params['type'])}` : undefined) },
  required: {
    params: ['missingProperty'],
    words: (params) => (params['missingProperty'] ? `Missing required property: ${JSON.stringify(params['missingProperty'])}` : undefined),
  },
};

/**
 * A phrase per common keyword, rendered from Ajv's `params` alone. Each quotes only what the schema
 * or the file's structure names (a key, a limit, a format, a schema value), never a value from the
 * validated file, so a stored data verdict renders without one.
 */
const KEYWORD_PHRASES: Readonly<Record<string, Phrase>> = {
  additionalProperties: { params: ['additionalProperty'], words: (params) => `Property ${quote(params['additionalProperty'])} is not allowed` },
  unevaluatedProperties: {
    params: ['unevaluatedProperty'],
    words: (params) => `Property ${quote(params['unevaluatedProperty'])} is not allowed: no subschema evaluates it`,
  },
  minimum: BOUND,
  maximum: BOUND,
  exclusiveMinimum: BOUND,
  exclusiveMaximum: BOUND,
  multipleOf: { params: ['multipleOf'], words: (params) => `Must be a multiple of ${String(params['multipleOf'])}` },
  minLength: counted('least', 'characters'),
  maxLength: counted('most', 'characters'),
  minItems: counted('least', 'items'),
  maxItems: counted('most', 'items'),
  minProperties: counted('least', 'properties'),
  maxProperties: counted('most', 'properties'),
  uniqueItems: { params: ['i', 'j'], words: (params) => `Must not have duplicate items: items ${String(params['j'])} and ${String(params['i'])} are equal` },
  const: { params: ['allowedValue'], words: (params) => `Must equal ${quote(params['allowedValue'])}` },
  format: { params: ['format'], words: (params) => `Must match format ${quote(params['format'])}` },
  dependentRequired: {
    params: ['property', 'missingProperty'],
    words: (params) => `Property ${quote(params['property'])} requires property ${quote(params['missingProperty'])}`,
  },
  propertyNames: { params: ['propertyName'], words: (params) => `Property name ${quote(params['propertyName'])} is invalid` },
  oneOf: { params: ['passingSchemas'], words: (params) => `Must match exactly one schema in oneOf, and matches ${passingSchemas(params)}` },
  anyOf: plain('Must match at least one schema in anyOf'),
  not: plain('Must not match the schema in not'),
  if: { params: ['failingKeyword'], words: (params) => `Must match the ${quote(params['failingKeyword'])} schema of if` },
};

/** Every keyword {@link KEYWORD_PHRASES} holds a phrase for, so a test can cover each one. */
export const PHRASED_KEYWORDS: readonly string[] = Object.keys(KEYWORD_PHRASES);

/** Every param any phrase reads: the only params a stored data verdict may hold. */
export const RENDERED_PARAM_NAMES: readonly string[] = [
  ...new Set([...Object.values(DEDICATED_PHRASES), ...Object.values(KEYWORD_PHRASES)].flatMap(({ params }) => params)),
];

/** The params of `params` that `names` lists and `params` holds. */
function pickParams(params: Params | undefined, names: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const name of names) {
    if (params !== undefined && Object.hasOwn(params, name)) picked[name] = params[name];
  }
  return picked;
}

/** One phrase table's words for `error`, read from the params its phrase declares. */
function phraseOf(table: Readonly<Record<string, Phrase>>, error: SchemaErrorLike): string | undefined {
  if (!Object.hasOwn(table, error.keyword)) return undefined;
  const phrase = table[error.keyword] as Phrase;
  return phrase.words(pickParams(error.params, phrase.params));
}

/**
 * The params of an error a message is rendered from: those its keyword's phrases read, and no
 * other. A data error keeps only these, so what it stores is what renders.
 *
 * @param keyword - The error's keyword
 * @param params - Ajv's params of it
 * @returns The params the message reads, in phrase order
 */
export function renderedParams(keyword: string, params: Params): Record<string, unknown> {
  const names = [DEDICATED_PHRASES, KEYWORD_PHRASES].flatMap((table) => (Object.hasOwn(table, keyword) ? (table[keyword] as Phrase).params : []));
  return pickParams(params, names);
}

/**
 * Fallback for a keyword with no dedicated phrase: Ajv's message when the error carries one (a
 * frontmatter error), else the keyword's phrase, else the keyword bare. Never the raw params: a
 * keyword this table does not know may carry a value from the file in them.
 */
function fallbackPhrase(error: SchemaErrorLike): string {
  if (error.message !== undefined) return error.message;
  return phraseOf(KEYWORD_PHRASES, error) ?? `Fails schema keyword '${error.keyword}'`;
}

/**
 * Build the message for one schema error.
 *
 * @param subject - What was validated
 * @param fieldName - Field label to show
 * @param got - The offending value; the `(got: ...)` part appears only when given
 * @param error - The Ajv error
 * @param context - Validation mode and schema path (the schema context is omitted without a path)
 */
export function schemaErrorMessage(
  subject: 'Frontmatter' | 'Data',
  fieldName: string,
  got: { readonly value: unknown } | undefined,
  error: SchemaErrorLike,
  context: { readonly mode: ValidationMode; readonly schemaPath: string | undefined },
): string {
  let gotPart = '';
  if (got !== undefined) {
    gotPart = ` (got: ${got.value === undefined ? 'undefined' : JSON.stringify(got.value)})`;
  }
  const phrase = phraseOf(DEDICATED_PHRASES, error) ?? fallbackPhrase(error);
  const schemaContext = context.schemaPath ? ` (schema: ${context.schemaPath}, mode: ${context.mode})` : '';
  return `${subject} validation failed for '${fieldName}'${gotPart}. ${phrase}${schemaContext}`;
}
