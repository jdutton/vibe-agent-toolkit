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

/** Phrase for keywords with a dedicated wording, or undefined when none applies. */
function dedicatedPhrase(error: SchemaErrorLike): string | undefined {
  const params = error.params;
  if (error.keyword === 'enum' && params?.['allowedValues']) {
    const allowed = (params['allowedValues'] as unknown[]).map((v: unknown) => JSON.stringify(v)).join(', ');
    return `Expected one of: ${allowed}`;
  }
  if (error.keyword === 'pattern' && params?.['pattern']) {
    return `Must match pattern: ${JSON.stringify(params['pattern'])}`;
  }
  if (error.keyword === 'type' && params?.['type']) {
    return `Expected type: ${JSON.stringify(params['type'])}`;
  }
  if (error.keyword === 'required' && params?.['missingProperty']) {
    return `Missing required property: ${JSON.stringify(params['missingProperty'])}`;
  }
  return undefined;
}

/** Ajv's params of one error, read by a keyword phrase. */
type Params = Readonly<Record<string, unknown>>;

/** A rendered quote of a key, keyword or schema value: never a value from the validated file. */
const quote = (value: unknown): string => JSON.stringify(value);

/** `Must be <comparison> <limit>`: the four numeric bounds. */
const bound = (params: Params): string => `Must be ${String(params['comparison'])} ${String(params['limit'])}`;

/** `Must have at least|at most <limit> <unit>`: the length, item and property counts. */
const counted = (side: 'least' | 'most', unit: string) => (params: Params): string => `Must have at ${side} ${String(params['limit'])} ${unit}`;

/** The schemas a `oneOf` error says passed, in words. */
function passingSchemas(params: Params): string {
  const passing = params['passingSchemas'];
  return Array.isArray(passing) ? `schemas ${passing.map(String).join(' and ')}` : 'none';
}

/**
 * A phrase per common keyword, rendered from Ajv's `params` alone. Each quotes only what the schema
 * or the file's structure names (a key, a limit, a format, a schema value), never a value from the
 * validated file, so a stored data verdict renders without one.
 */
const KEYWORD_PHRASES: Readonly<Record<string, (params: Params) => string>> = {
  additionalProperties: (params) => `Property ${quote(params['additionalProperty'])} is not allowed`,
  unevaluatedProperties: (params) => `Property ${quote(params['unevaluatedProperty'])} is not allowed: no subschema evaluates it`,
  minimum: bound,
  maximum: bound,
  exclusiveMinimum: bound,
  exclusiveMaximum: bound,
  multipleOf: (params) => `Must be a multiple of ${String(params['multipleOf'])}`,
  minLength: counted('least', 'characters'),
  maxLength: counted('most', 'characters'),
  minItems: counted('least', 'items'),
  maxItems: counted('most', 'items'),
  minProperties: counted('least', 'properties'),
  maxProperties: counted('most', 'properties'),
  uniqueItems: (params) => `Must not have duplicate items: items ${String(params['j'])} and ${String(params['i'])} are equal`,
  const: (params) => `Must equal ${quote(params['allowedValue'])}`,
  format: (params) => `Must match format ${quote(params['format'])}`,
  dependentRequired: (params) => `Property ${quote(params['property'])} requires property ${quote(params['missingProperty'])}`,
  propertyNames: (params) => `Property name ${quote(params['propertyName'])} is invalid`,
  oneOf: (params) => `Must match exactly one schema in oneOf, and matches ${passingSchemas(params)}`,
  anyOf: () => 'Must match at least one schema in anyOf',
  not: () => 'Must not match the schema in not',
  if: (params) => `Must match the ${quote(params['failingKeyword'])} schema of if`,
};

/** Every keyword {@link KEYWORD_PHRASES} holds a phrase for, so a test can cover each one. */
export const PHRASED_KEYWORDS: readonly string[] = Object.keys(KEYWORD_PHRASES);

/**
 * Fallback for a keyword with no dedicated phrase: Ajv's message when the error carries one (a
 * frontmatter error), else the keyword's phrase, else the keyword bare. Never the raw params: a
 * keyword this table does not know may carry a value from the file in them.
 */
function fallbackPhrase(error: SchemaErrorLike): string {
  if (error.message !== undefined) return error.message;
  const phrase = KEYWORD_PHRASES[error.keyword];
  return phrase === undefined ? `Fails schema keyword '${error.keyword}'` : phrase(error.params ?? {});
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
  const phrase = dedicatedPhrase(error) ?? fallbackPhrase(error);
  const schemaContext = context.schemaPath ? ` (schema: ${context.schemaPath}, mode: ${context.mode})` : '';
  return `${subject} validation failed for '${fieldName}'${gotPart}. ${phrase}${schemaContext}`;
}
