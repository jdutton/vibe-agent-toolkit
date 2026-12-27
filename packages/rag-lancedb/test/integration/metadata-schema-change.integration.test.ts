/**
 * An index made under one metadata schema and opened under another: a field whose type changed is
 * refused before its old values are misread or its new ones lost, and an index that changed nothing is not.
 *
 * Real LanceDB, on purpose: what a table keeps of its columns is LanceDB's own.
 */

import { forEachInOrder, RAG_DATABASE_UNREADABLE_CODE } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z, type ZodTypeAny } from 'zod';

import type { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import { indexField, openWithSchema, setupLanceDBTestSuite } from '../test-helpers.js';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

const VERBS: ReadonlyArray<readonly [string, (provider: LanceDBRAGProvider) => Promise<unknown>]> = [
  ['query', (provider) => provider.query({ text: 'prose' })],
  ['getStats', (provider) => provider.getStats()],
  ['indexResources', (provider) => provider.indexResources([], suite.content)],
  ['getDocument', (provider) => provider.getDocument('a')],
];

/** Open the suite's database with `field` declared as `type`, kept on the suite. */
async function reopen(type: ZodTypeAny): Promise<LanceDBRAGProvider> {
  suite.provider = await openWithSchema(suite, z.object({ field: type }));
  return suite.provider;
}

describe('a metadata field whose type changed', () => {
  it.each<{ was: string; before: ZodTypeAny; now: string; after: ZodTypeAny; value: unknown }>([
    { was: 'string', before: z.string(), now: 'boolean', after: z.boolean(), value: 'yes' },
    { was: 'number', before: z.number(), now: 'string', after: z.string(), value: 2024 },
    { was: 'string', before: z.string(), now: 'date', after: z.date(), value: 'soon' },
    { was: 'date', before: z.date(), now: 'boolean', after: z.boolean(), value: new Date(1) },
    { was: 'string', before: z.string(), now: 'bigint', after: z.bigint(), value: 'not a number' },
  ])('from $was to $now is refused by every verb, naming both and the remedy', async ({ was, before, now, after, value }) => {
    await indexField(suite, before, value);
    const provider = await reopen(after.optional());

    await forEachInOrder(VERBS, async ([verb, run]) => {
      const refusal: unknown = await run(provider).catch((error: unknown) => error);
      expect(refusal, verb).toMatchObject({ code: RAG_DATABASE_UNREADABLE_CODE });
      expect(String(refusal), verb).toContain(`its 'field' column holds ${was} and the metadata schema declares ${now}`);
      expect(String(refusal), verb).toContain('vat rag clear');
    });
  });
});

describe('a list or an object whose contents changed type', () => {
  it.each<[string, ZodTypeAny, ZodTypeAny, unknown]>([
    ["string at '[]' and the metadata schema declares number", z.array(z.string()), z.array(z.number()), ['1']],
    ["string at '.k' and the metadata schema declares number", z.object({ k: z.string() }), z.object({ k: z.number() }), { k: 'a' }],
  ])('is refused: %s', async (difference, before, after, value) => {
    await indexField(suite, before, value);
    const provider = await reopen(after);

    await expect(provider.query({ text: 'prose' })).rejects.toThrow(`its 'field' column holds ${difference}`);
  });
});

describe('an index that is still this build\'s', () => {
  it.each<[string, ZodTypeAny, ZodTypeAny, unknown, unknown]>([
    ['whole numbers, then a fraction', z.number(), z.number(), 1, 1.5],
    ['nothing but nulls, then a value', z.boolean().optional(), z.boolean().optional(), undefined, true],
    ['a string, now one of a list', z.string(), z.enum(['a', 'b']), 'a', 'b'],
    ['an object, now with one more optional property', z.object({ k: z.string() }), z.object({ n: z.number().optional(), k: z.string().optional() }), { k: 'a' }, { k: 'b', n: 1 }],
    ['a number, now optional', z.number(), z.number().int().optional(), 1, 2],
  ])('is read and added to: %s', async (_what, before, after, first, second) => {
    await indexField(suite, before, first);

    await indexField(suite, after, second, 'b');

    const { chunks } = await (await reopen(after)).query({ text: 'prose' });
    const read = new Map(chunks.map((chunk) => [chunk.resourceId, (chunk as Record<string, unknown>)['field']]));
    expect(read).toEqual(new Map([['a', first], ['b', second]]));
  });
});
