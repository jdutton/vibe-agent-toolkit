/**
 * Tests for JSON Schema utilities
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { presenceImplies, toJsonSchema } from '../src/index.js';

describe('presenceImplies', () => {
  it('spells "a present key implies a schema" with no conditional keyword', () => {
    const rule = presenceImplies('allowEmpty', { required: ['examined'] });

    expect(rule).toStrictEqual({ anyOf: [{ not: { required: ['allowEmpty'] } }, { required: ['examined'] }] });
    expect(JSON.stringify(rule)).not.toMatch(/"(if|then|else)"/);
  });
});

describe('toJsonSchema', () => {
  it('converts Zod schema to JSON Schema', () => {
    const schema = z.object({
      name: z.string().describe('User name'),
      age: z.number().min(0).describe('User age'),
    });

    const result = toJsonSchema(schema);

    expect(result).toMatchObject({
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'User name',
        },
        age: {
          type: 'number',
          minimum: 0,
          description: 'User age',
        },
      },
      required: ['name', 'age'],
    });
  });

  it('adds $schema by default', () => {
    const schema = z.string();
    const result = toJsonSchema(schema) as Record<string, unknown>;

    expect(result['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
  });

  it('renders draft-07 when asked', () => {
    expect(toJsonSchema(z.string(), { target: 'draft-07' })['$schema']).toBe('http://json-schema.org/draft-07/schema#');
  });

  it('includes toolkit metadata when requested', () => {
    const schema = z.string();
    const result = toJsonSchema(schema, {
      includeToolkitMetadata: true,
    }) as Record<string, unknown>;

    expect(result['x-vat-version']).toBe('0.1.1');
  });

  it('does not include toolkit metadata by default', () => {
    const schema = z.string();
    const result = toJsonSchema(schema) as Record<string, unknown>;

    expect(result['x-vat-version']).toBeUndefined();
  });

  const Inner = z.object({ value: z.string() });
  const Outer = z.object({ first: Inner, second: Inner });

  it('writes a repeated subschema out at each place by default', () => {
    expect(JSON.stringify(toJsonSchema(Outer))).not.toContain('$ref');
  });

  it('writes a repeated subschema once when asked for refs', () => {
    const text = JSON.stringify(toJsonSchema(Outer, { repeated: 'ref' }));

    expect(text.split('"value":')).toHaveLength(2);
    expect(text.split('"$ref"')).toHaveLength(3);
  });

  it.each([
    ['draft-07', 'definitions'],
    ['draft-2020-12', '$defs'],
  ] as const)('holds a named %s schema under %s, beside what it refers to', (target, definitions) => {
    const tree: z.ZodType = z.lazy(() => z.object({ children: z.array(tree) }));
    const document = toJsonSchema(z.object({ tree }), { name: 'forest', target });

    expect(document['$ref']).toBe(`#/${definitions}/forest`);
    const held = document[definitions] as Record<string, unknown>;
    const [, recursive] = Object.keys(held);
    expect(Object.keys(held)).toStrictEqual(['forest', recursive]);
    expect(JSON.stringify(held)).toContain(`"$ref":"#/${definitions}/${recursive ?? ''}"`);
  });

  /** One property's rendering. */
  const rendered = (schema: z.ZodType): unknown => (toJsonSchema(z.object({ field: schema }))['properties'] as Record<string, unknown>)['field'];

  it.each([
    ['a date as the text a row holds', z.date(), { type: 'string', format: 'date-time' }],
    ['a whole number without the bounds of a safe integer', z.int(), { type: 'integer' }],
    ['a whole number with the bounds it declares', z.int().min(1).max(6), { type: 'integer', minimum: 1, maximum: 6 }],
    ['an email address by its format alone', z.email(), { type: 'string', format: 'email' }],
    ['a transformed value as it is written', z.string().transform(Number), { type: 'string' }],
  ])('renders %s', (_what, schema, expected) => {
    expect(rendered(schema)).toStrictEqual(expected);
  });

  it('closes an object that drops unknown keys, and leaves a loose one open', () => {
    expect(toJsonSchema(z.object({ a: z.string() }))['additionalProperties']).toBe(false);
    expect(toJsonSchema(z.strictObject({ a: z.string() }))['additionalProperties']).toBe(false);
    expect(toJsonSchema(z.looseObject({ a: z.string() }))['additionalProperties']).toBe(true);
  });

  it('leaves a defaulted field optional and states its default', () => {
    const document = toJsonSchema(z.object({ a: z.string().default('x') }));

    expect(document['required']).toBeUndefined();
    expect(document['properties']).toStrictEqual({ a: { type: 'string', default: 'x' } });
  });
});
