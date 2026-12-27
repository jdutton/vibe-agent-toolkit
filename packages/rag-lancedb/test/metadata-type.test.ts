/**
 * What a metadata column is told it holds, and which later schema can still read it.
 */

import { describe, expect, it } from 'vitest';
import { z, type ZodTypeAny } from 'zod';
import { z as z4 } from 'zod/v4';

import { documentsTableRefusal } from '../src/chunk-table-failure.js';
import { metadataColumns } from '../src/schema.js';

const holds = (field: ZodTypeAny): string => String(metadataColumns(z.object({ field })).holds['field']);

/** The refusal of a table written under `before` and opened under `after`. */
const refusal = (before: ZodTypeAny, after: ZodTypeAny): string | undefined =>
  documentsTableRefusal('db', [{ name: 'field', holds: holds(before), listSize: null }], z.object({ field: after }))?.message;

interface Tree { readonly name: string; readonly children?: readonly Tree[] | undefined }
const TREE: z.ZodType<Tree> = z.lazy(() => z.object({ name: z.string(), children: z.array(TREE).optional() }));
const KNOT: ZodTypeAny = z.object({ name: z.string(), children: z.array(z.lazy(() => KNOT)) });

describe('what a column is told it holds', () => {
  it.each<[ZodTypeAny, Record<string, string[]>]>([
    [z.enum(['a', 'b']).optional(), { column: ['string'] }],
    [z.array(z.date()), { column: ['array'], '[]': ['date'] }],
    [
      z.object({ k: z.string(), at: z.union([z.date(), z.literal(5), z.null()]).default(5) }).brand('b'),
      { column: ['JSON'], '': ['object'], '.k': ['string'], '.at': ['date', 'number'] },
    ],
    [KNOT, { column: ['JSON'], '': ['object'], '.name': ['string'], '.children': ['array'], '.children[]': ['recursive'] }],
  ])('is its whole declared shape', (field, record) => {
    expect(JSON.parse(holds(field))).toEqual(record);
  });
});

describe('a schema that would misread the stored values', () => {
  it.each<[string, ZodTypeAny, ZodTypeAny]>([
    ['text to numbers in a list', z.array(z.string()), z.array(z.number())],
    ['text to dates in a list', z.array(z.string()), z.array(z.date())],
    ['numbers to text in a list', z.array(z.number()), z.array(z.string())],
    ['a property', z.object({ k: z.string() }), z.object({ k: z.number() })],
    ['a property of an item', z.array(z.object({ k: z.string() })), z.array(z.object({ k: z.number() }))],
    ['a record value', z.record(z.string(), z.string()), z.record(z.string(), z.number())],
    ['a tuple member', z.tuple([z.string(), z.string()]), z.tuple([z.string(), z.number()])],
    ['a union member gone', z.union([z.string(), z.number()]), z.union([z.string(), z.boolean()])],
    ['one side of an intersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })), z.object({ b: z.number() })],
    ['a numeric enum to text', z.array(z.nativeEnum({ low: 0, high: 1 })), z.array(z.string())],
    ['anything to text', z.array(z.any()), z.array(z.string())],
    ['plain text to JSON', z.string(), z.union([z.string(), z.number()])],
    ['a tree of itself to a tree of text', KNOT, z.object({ name: z.string(), children: z.array(z.string()) })],
  ])('is refused: %s', (_what, before, after) => {
    expect(refusal(before, after)).toContain("its 'field' column holds");
  });
});

describe('a schema that reads every stored value as it was', () => {
  const object = z.object({ k: z.string(), n: z.number() });
  it.each<[string, ZodTypeAny, ZodTypeAny]>([
    ['wrapped at every level', z.array(z.string()), z.array(z.string().min(1).nullable().default('')).optional().refine(() => true).brand('b')],
    ['properties in another order, one optional', object, z.object({ n: z.number().optional(), k: z.string() })],
    ['a property added', object, object.extend({ more: z.boolean().optional() })],
    ['a property gone', object, object.omit({ n: true })],
    ['text to an enum and a literal, in a list', z.array(z.string()), z.array(z.union([z.enum(['a']), z.literal('b')]))],
    ['a union member added', z.array(z.string()), z.array(z.union([z.number(), z.string()]))],
    ['union members in another order', z.union([z.string(), z.number()]), z.union([z.number(), z.string()])],
    ['text to anything, in a list', z.array(z.string()), z.array(z.unknown())],
    ['Zod 3 to Zod 4', object.extend({ e: z.enum(['a']), l: z.literal(5n), r: z.record(z.string(), z.date()) }),
      z4.object({ k: z4.string(), n: z4.number(), e: z4.enum(['a']), l: z4.literal(5n), r: z4.record(z4.string(), z4.date()) }) as unknown as ZodTypeAny],
    ['a schema that contains itself', TREE, TREE],
  ])('is not refused: %s', (_what, before, after) => {
    expect(refusal(before, after)).toBeUndefined();
    expect(refusal(before, before)).toBeUndefined();
  });
});
