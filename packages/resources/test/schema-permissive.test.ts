/**
 * Permissive mode lets an object schema admit properties it does not name, for
 * schema layering. It opens what VAT's permissive mode has always opened (an
 * object schema at the root and under `properties`, `allOf`, `anyOf`, `oneOf`
 * and `items`), with one change: a schema-valued `additionalProperties` or
 * `unevaluatedProperties` is a constraint, kept and walked, never replaced.
 */
import { describe, expect, it } from 'vitest';

import { compileSchema } from '../src/schema-loader.js';
import { makeSchemaPermissive } from '../src/schema-permissive.js';

const CLOSED = { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } };
const OPEN_DOC = { a: 'x', extra: 1 };

/** Whether `value` validates against `schema` compiled in `mode`. */
function accepts(schema: object, mode: 'strict' | 'permissive', value: unknown): boolean {
  return compileSchema(schema, { mode, strictSchema: false }).validate(value) === true;
}

/** For each place permissive mode opens: a schema closed only there, and a value that shows it opened. */
const OPENED_CASES: Readonly<Record<string, readonly [object, unknown]>> = {
  'the root': [CLOSED, OPEN_DOC],
  properties: [{ type: 'object', properties: { p: CLOSED } }, { p: OPEN_DOC }],
  items: [{ type: 'array', items: CLOSED }, [OPEN_DOC]],
  'tuple items': [{ type: 'array', items: [CLOSED] }, [OPEN_DOC]],
  allOf: [{ allOf: [CLOSED] }, OPEN_DOC],
  anyOf: [{ anyOf: [CLOSED] }, OPEN_DOC],
  oneOf: [{ oneOf: [CLOSED] }, OPEN_DOC],
  'a schema-valued additionalProperties': [{ type: 'object', additionalProperties: CLOSED }, { x: OPEN_DOC }],
};

describe('makeSchemaPermissive', () => {
  it.each(Object.entries(OPENED_CASES))('opens a closed object at %s', (_where, [schema, value]) => {
    expect(accepts(schema, 'strict', value)).toBe(false);
    expect(accepts(schema, 'permissive', value)).toBe(true);
  });

  it('accepts a document that one oneOf branch names and no branch closes it to', () => {
    const branch = (name: string): object => ({ type: 'object', required: [name], properties: { [name]: {} }, additionalProperties: false });
    const schema = { oneOf: [branch('a'), branch('b')] };

    expect(accepts(schema, 'strict', { a: 1, c: 1 })).toBe(false);
    expect(accepts(schema, 'permissive', { a: 1, c: 1 })).toBe(true);
  });

  it.each([
    ['$defs', { $ref: '#/$defs/c', $defs: { c: CLOSED } }],
    ['not', { not: CLOSED }],
    ['if', { if: CLOSED, then: { required: ['zz'] } }],
  ])('leaves a closed object under %s as written, as permissive mode always has', (_keyword, schema) => {
    expect(makeSchemaPermissive(schema)).toEqual(schema);
  });

  it('keeps a schema-valued additionalProperties: it is a constraint, not a closure', () => {
    const schema = { type: 'object', additionalProperties: { type: 'string' } };

    expect(accepts(schema, 'permissive', { x: 'ok' })).toBe(true);
    expect(accepts(schema, 'permissive', { x: 5 })).toBe(false);
  });

  it('keeps and walks a schema-valued unevaluatedProperties', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      unevaluatedProperties: { type: 'object', properties: { n: { type: 'number' } }, additionalProperties: false },
    };

    expect(accepts(schema, 'strict', { x: { n: 1, extra: true } })).toBe(false);
    expect(accepts(schema, 'permissive', { x: { n: 1, extra: true } })).toBe(true);
    expect(accepts(schema, 'permissive', { x: 'text' })).toBe(false);
  });

  it('never mutates its input', () => {
    const schema = { type: 'object', properties: { p: CLOSED } };
    const before = structuredClone(schema);

    makeSchemaPermissive(schema);

    expect(schema).toEqual(before);
  });

  it('leaves data keywords alone: a const that looks like a closed schema keeps its shape', () => {
    const schema = { const: { additionalProperties: false } };

    expect(makeSchemaPermissive(schema)).toEqual(schema);
  });
});
