/**
 * What a metadata column is told it holds, and which later schema can still read it.
 */

import { describe, expect, it } from 'vitest';
import { z, type ZodType } from 'zod';

import { documentsTableRefusal } from '../src/chunk-table-failure.js';
import { metadataColumns } from '../src/schema.js';

const holds = (field: ZodType): string => String(metadataColumns(z.object({ field })).holds['field']);

/** The refusal of a table written under `before` and opened under `after`. */
const refusal = (before: ZodType, after: ZodType): string | undefined =>
  documentsTableRefusal('db', [{ name: 'field', holds: holds(before), listSize: null }], z.object({ field: after }))?.message;

interface Tree { readonly name: string; readonly children?: readonly Tree[] | undefined }
const TREE: z.ZodType<Tree> = z.lazy(() => z.object({ name: z.string(), children: z.array(TREE).optional() }));
const KNOT: ZodType = z.object({ name: z.string(), children: z.array(z.lazy(() => KNOT)) });

describe('what a column is told it holds', () => {
  it.each<[ZodType, Record<string, string[]>]>([
    [z.enum(['a', 'b']).optional(), { column: ['string'] }],
    [z.array(z.date()), { column: ['array'], '[]': ['date'] }],
    [
      z.object({ k: z.string(), at: z.union([z.date(), z.literal(5), z.null()]).default(5) }).brand('b'),
      { column: ['JSON'], '': ['object'], '.k': ['string'], '.at': ['date', 'number'] },
    ],
    [z.object({ k: z.custom<string>(() => true) }), { column: ['JSON'], '': ['object'], '.k': ['any'] }],
    [KNOT, { column: ['JSON'], '': ['object'], '.name': ['string'], '.children': ['array'], '.children[]': ['recursive'] }],
  ])('is its whole declared shape', (field, record) => {
    expect(JSON.parse(holds(field))).toEqual(record);
  });

  // Read as an unknown type, its values would be stored as JSON and never compare with a filter.
  it('refuses a field another major version of Zod declares', () => {
    const fromZod3 = { _def: { typeName: 'ZodString' }, safeParse: () => ({ success: true }) } as unknown as ZodType;
    expect(() => holds(fromZod3)).toThrow(/not a Zod 4 schema/u);
  });

  it('refuses a refinement on the metadata as a whole, which no field could enforce', () => {
    const range = z.object({ from: z.number(), to: z.number() });
    expect(() => metadataColumns(range)).not.toThrow();
    expect(() => metadataColumns(range.refine(({ from, to }) => from <= to))).toThrow(/^metadataSchema has a refinement on the whole object/u);
  });
});

describe('a schema that would misread the stored values', () => {
  it.each<[string, ZodType, ZodType]>([
    ['text to numbers in a list', z.array(z.string()), z.array(z.number())],
    ['text to dates in a list', z.array(z.string()), z.array(z.date())],
    ['numbers to text in a list', z.array(z.number()), z.array(z.string())],
    ['a property', z.object({ k: z.string() }), z.object({ k: z.number() })],
    ['a property of an item', z.array(z.object({ k: z.string() })), z.array(z.object({ k: z.number() }))],
    ['a record value', z.record(z.string(), z.string()), z.record(z.string(), z.number())],
    ['a tuple member', z.tuple([z.string(), z.string()]), z.tuple([z.string(), z.number()])],
    ['a union member gone', z.union([z.string(), z.number()]), z.union([z.string(), z.boolean()])],
    ['one side of an intersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })), z.object({ b: z.number() })],
    ['a numeric enum to text', z.array(z.enum({ low: 0, high: 1 })), z.array(z.string())],
    ['anything to text', z.array(z.any()), z.array(z.string())],
    ['plain text to JSON', z.string(), z.union([z.string(), z.number()])],
    ['a tree of itself to a tree of text', KNOT, z.object({ name: z.string(), children: z.array(z.string()) })],
  ])('is refused: %s', (_what, before, after) => {
    expect(refusal(before, after)).toContain("its 'field' column holds");
  });
});

describe('a schema that reads every stored value as it was', () => {
  const object = z.object({ k: z.string(), n: z.number() });
  it.each<[string, ZodType, ZodType]>([
    ['wrapped at every level', z.array(z.string()), z.array(z.string().min(1).nullable().default('')).optional().refine(() => true).brand('b')],
    ['properties in another order, one optional', object, z.object({ n: z.number().optional(), k: z.string() })],
    ['a property added', object, object.extend({ more: z.boolean().optional() })],
    ['a property gone', object, object.omit({ n: true })],
    ['text to an enum and a literal, in a list', z.array(z.string()), z.array(z.union([z.enum(['a']), z.literal('b')]))],
    ['a union member added', z.array(z.string()), z.array(z.union([z.number(), z.string()]))],
    ['union members in another order', z.union([z.string(), z.number()]), z.union([z.number(), z.string()])],
    ['text to anything, in a list', z.array(z.string()), z.array(z.unknown())],
    ['a schema that contains itself', TREE, TREE],
  ])('is not refused: %s', (_what, before, after) => {
    expect(refusal(before, after)).toBeUndefined();
    expect(refusal(before, before)).toBeUndefined();
  });
});
