/**
 * Metadata as Markdown gives it, indexed for real: a date written as text is a date, a list of bigints
 * does not cost the document its place in the index, and a value the index could not hold is reported.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createTestMarkdownFile, createTestResource, indexField, openWithSchema, setupLanceDBTestSuite } from '../test-helpers.js';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

const Schema = z.object({
  due: z.date().optional(),
  seen: z.coerce.date().optional(),
  rank: z.number().optional(),
  owner: z.string(),
});

const NOT_STORED = 'RAG_METADATA_NOT_STORED';

describe('metadata from Markdown', () => {
  it('reads a date written as text back as a date, and a filter finds it', async () => {
    const path = await createTestMarkdownFile(suite.tempDir, 'a.md', '---\ndue: 2025-01-01\nseen: 2025-02-01\nowner: me\n---\n\nprose\n');
    const provider = suite.provider = await openWithSchema(suite, Schema);

    const result = await provider.indexResources([await createTestResource(path, 'a')], suite.content);

    expect(result).toMatchObject({ errors: [], resourcesIndexed: 1 });
    expect(result.warnings).toBeUndefined();
    const due = new Date('2025-01-01');
    const { chunks } = await provider.query({ text: 'prose', filters: { metadata: { due } as Record<string, unknown> } });
    expect(chunks).toEqual([expect.objectContaining({ due, seen: new Date('2025-02-01') })]);
  });

  it('reports each value it could not store, and a required one that is absent, once per document on every run', async () => {
    const prose = 'word '.repeat(600);
    const path = await createTestMarkdownFile(suite.tempDir, 'a.md', `---\ndue: soon\nrank: high\n---\n\n${prose}\n\n${prose}\n`);
    const resource = await createTestResource(path, 'a');
    const provider = suite.provider = await openWithSchema(suite, Schema);

    const first = await provider.indexResources([resource], suite.content);
    const second = await provider.indexResources([resource], suite.content);

    expect(first).toMatchObject({ errors: [], resourcesIndexed: 1 });
    expect(first.chunksCreated).toBeGreaterThan(1);
    expect(second).toMatchObject({ errors: [], resourcesSkipped: 1 });
    for (const { warnings } of [first, second]) {
      expect(warnings).toEqual([
        { code: NOT_STORED, resourceId: 'a', message: `Metadata field 'due' is not stored: expected date, found "soon" (Invalid input: expected date, received Date)` },
        { code: NOT_STORED, resourceId: 'a', message: `Metadata field 'rank' is not stored: expected number, found "high" (Invalid input: expected number, received string)` },
        { code: NOT_STORED, resourceId: 'a', message: `Metadata field 'owner' is not stored: expected string, found nothing` },
      ]);
    }
  });

  it('reports it for a stored document that has no chunk too', async () => {
    const path = await createTestMarkdownFile(suite.tempDir, 'a.md', '---\nrank: high\nowner: me\n---\n');
    const provider = suite.provider = await openWithSchema(suite, Schema);

    const result = await provider.indexResources([await createTestResource(path, 'a')], suite.content);

    expect(result).toMatchObject({ resourcesEmpty: 1, warnings: [{ code: NOT_STORED, resourceId: 'a' }] });
  });

  it('indexes a document with a list of bigints, and reads the list back', async () => {
    const big = [1n, 9_007_199_254_740_993n];

    await indexField(suite, z.array(z.bigint()), big);

    const provider = suite.provider = await openWithSchema(suite, z.object({ field: z.array(z.bigint()) }));
    expect((await provider.query({ text: 'prose' })).chunks).toEqual([expect.objectContaining({ field: big })]);
    expect((await provider.getDocument('a'))?.metadata).toEqual({ field: big });
  });
});
