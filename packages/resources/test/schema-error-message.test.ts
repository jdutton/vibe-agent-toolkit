import { describe, expect, it } from 'vitest';

import { PHRASED_KEYWORDS, schemaErrorMessage } from '../src/schema-error-message.js';

const ctx = { mode: 'strict', schemaPath: 's.json' } as const;

/** The phrase a data error with no Ajv message renders for `keyword` and `params`. */
function dataPhrase(keyword: string, params: Record<string, unknown>): string {
  const text = schemaErrorMessage('Data', '/n', undefined, { instancePath: '/n', keyword, params }, { mode: 'strict', schemaPath: undefined });
  return text.slice("Data validation failed for '/n'. ".length);
}

describe('schemaErrorMessage', () => {
  it('renders a type error for data without a got part', () => {
    expect(
      schemaErrorMessage('Data', '/spec/name', undefined,
        { instancePath: '/spec/name', keyword: 'type', params: { type: 'string' } }, ctx),
    ).toBe(`Data validation failed for '/spec/name'. Expected type: "string" (schema: s.json, mode: strict)`);
  });

  it('shows got: undefined when a got value is supplied', () => {
    const text = schemaErrorMessage('Data', '/n', { value: undefined },
      { instancePath: '/n', keyword: 'type', params: { type: 'string' } }, ctx);
    expect(text).toContain('(got: undefined)');
  });

  it('keeps the Ajv message when one is carried', () => {
    const text = schemaErrorMessage('Frontmatter', 'n', { value: 5 },
      { instancePath: '/n', keyword: 'maximum', message: 'must be <= 3', params: { limit: 3 } }, ctx);
    expect(text).toBe(`Frontmatter validation failed for 'n' (got: 5). must be <= 3 (schema: s.json, mode: strict)`);
  });
});

/** One case per phrased keyword at least: the phrase each renders from `params` alone. */
const PHRASE_CASES = [
  ['additionalProperties', { additionalProperty: 'extra' }, 'Property "extra" is not allowed'],
  ['unevaluatedProperties', { unevaluatedProperty: 'z' }, 'Property "z" is not allowed: no subschema evaluates it'],
  ['minimum', { comparison: '>=', limit: 1 }, 'Must be >= 1'],
  ['maximum', { comparison: '<=', limit: 3 }, 'Must be <= 3'],
  ['exclusiveMinimum', { comparison: '>', limit: 0 }, 'Must be > 0'],
  ['exclusiveMaximum', { comparison: '<', limit: 9 }, 'Must be < 9'],
  ['multipleOf', { multipleOf: 5 }, 'Must be a multiple of 5'],
  ['minLength', { limit: 2 }, 'Must have at least 2 characters'],
  ['maxLength', { limit: 8 }, 'Must have at most 8 characters'],
  ['minItems', { limit: 3 }, 'Must have at least 3 items'],
  ['maxItems', { limit: 4 }, 'Must have at most 4 items'],
  ['minProperties', { limit: 1 }, 'Must have at least 1 properties'],
  ['maxProperties', { limit: 2 }, 'Must have at most 2 properties'],
  ['uniqueItems', { i: 3, j: 1 }, 'Must not have duplicate items: items 1 and 3 are equal'],
  ['const', { allowedValue: 'v1' }, 'Must equal "v1"'],
  ['format', { format: 'email' }, 'Must match format "email"'],
  ['dependentRequired', { property: 'a', missingProperty: 'b', depsCount: 1, deps: 'b' }, 'Property "a" requires property "b"'],
  ['propertyNames', { propertyName: 'Bad' }, 'Property name "Bad" is invalid'],
  ['oneOf', { passingSchemas: null }, 'Must match exactly one schema in oneOf, and matches none'],
  ['oneOf', { passingSchemas: [0, 2] }, 'Must match exactly one schema in oneOf, and matches schemas 0 and 2'],
  ['anyOf', {}, 'Must match at least one schema in anyOf'],
  ['not', {}, 'Must not match the schema in not'],
  ['if', { failingKeyword: 'then' }, 'Must match the "then" schema of if'],
] as const;

describe('schemaErrorMessage: keyword phrases rendered from params when no message is carried', () => {
  it('covers every keyword the phrase table holds, and no other', () => {
    expect(new Set(PHRASE_CASES.map(([keyword]) => keyword))).toEqual(new Set(PHRASED_KEYWORDS));
  });

  it.each(PHRASE_CASES)('%s %j', (keyword, params, phrase) => {
    expect(dataPhrase(keyword, params)).toBe(phrase);
  });

  it('names a keyword with no phrase bare, never echoing its params', () => {
    expect(dataPhrase('somethingNew', { value: 'from-the-file' })).toBe("Fails schema keyword 'somethingNew'");
  });
});
