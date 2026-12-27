/**
 * A metadata field a document does not have, through a real LanceDB table: it reads back as missing,
 * no filter for a value selects it, and an index that stored a stand-in value instead is refused.
 */

import * as lancedb from '@lancedb/lancedb';
import type { ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { RAG_DATABASE_UNREADABLE_CODE } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import { createBareResource, createStubEmbeddingProvider, createTestMarkdownFile, setupLanceDBTestSuite } from '../test-helpers.js';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

const Schema = z.object({
  status: z.enum(['draft', 'final']).optional(),
  active: z.boolean().optional(),
  title: z.string().optional(),
  rank: z.number().optional(),
  due: z.date().optional(),
  tags: z.array(z.string()).optional(),
  owner: z.object({ name: z.string() }).optional(),
});
type Metadata = z.infer<typeof Schema>;

const PRESENT: Metadata = {
  status: 'draft', active: false, title: '', rank: -1, due: new Date(-1), tags: [], owner: { name: '' },
};

async function open(): Promise<LanceDBRAGProvider<Metadata>> {
  const provider = await LanceDBRAGProvider.create<Metadata>({
    dbPath: suite.dbPath, metadataSchema: Schema, storeDocuments: true, embeddingProvider: createStubEmbeddingProvider(),
  });
  suite.provider = provider as unknown as LanceDBRAGProvider;
  return provider;
}

async function resource(id: string, frontmatter: Metadata): Promise<ResourceMetadata> {
  const path = await createTestMarkdownFile(suite.tempDir, `${id}.md`, `# ${id}\n\nprose\n`);
  return { ...createBareResource(id, path), frontmatter };
}

/** Index a document with no metadata FIRST, so the tables are made from a row of nothing but nulls. */
async function indexBoth(): Promise<LanceDBRAGProvider<Metadata>> {
  const provider = await open();
  const result = await provider.indexResources([await resource('bare', {}), await resource('full', PRESENT)], suite.content);
  expect(result).toMatchObject({ errors: [], resourcesIndexed: 2 });
  return provider;
}

/** Rewrite a table as an earlier build made it: '' or -1 for a missing field, and columns inferred from the rows. */
async function rewriteWithStandIns(name: string): Promise<void> {
  const connection = await lancedb.connect(suite.dbPath);
  const stored = await connection.openTable(name);
  const numeric = new Set((await stored.schema()).fields.filter((field) => String(field.type) === 'Float64').map((field) => field.name));
  // eslint-disable-next-line unicorn/prefer-structured-clone -- Arrow rows are proxies, which only their own toJSON copies
  const rows = JSON.parse(JSON.stringify(await stored.query().toArray())) as Record<string, unknown>[];
  await connection.dropTable(name);
  await connection.createTable(name, rows.map((row) =>
    Object.fromEntries(Object.entries(row).map(([column, value]) => [column, value ?? (numeric.has(column) ? -1 : '')]))));
  connection.close();
}

describe('missing metadata in a LanceDB table', () => {
  it('reads back as missing, and a present value unchanged, from a query and from a stored document', async () => {
    const provider = await indexBoth();

    const { chunks } = await provider.query({ text: 'prose' });
    const metadataOf = (id: string): Metadata => Schema.parse(chunks.find((chunk) => chunk.resourceId === id));

    expect(metadataOf('bare')).toEqual({});
    expect(metadataOf('full')).toEqual(PRESENT);
    expect((await provider.getDocument('bare'))?.metadata).toEqual({});
    expect((await provider.getDocument('full'))?.metadata).toEqual(PRESENT);
  });

  it.each(['status', 'active', 'title', 'rank', 'due', 'owner'] as const)('a filter on %s selects the row that has the value, never the one without it', async (key) => {
    const provider = await indexBoth();

    const found = await provider.query({ text: 'prose', filters: { metadata: { [key]: PRESENT[key] } } });

    expect(found.chunks.map((chunk) => chunk.resourceId)).toEqual(['full']);
  });

  describe('an index an earlier build wrote, with a stand-in value for what was missing', () => {
    it.each([
      ['query', 'rag_chunks', (provider: LanceDBRAGProvider<Metadata>) => provider.query({ text: 'prose' })],
      ['getStats', 'rag_chunks', (provider: LanceDBRAGProvider<Metadata>) => provider.getStats()],
      ['indexResources', 'rag_chunks', (provider: LanceDBRAGProvider<Metadata>) => provider.indexResources([], suite.content)],
      ['indexResources', 'rag_documents', (provider: LanceDBRAGProvider<Metadata>) => provider.indexResources([], suite.content)],
      ['getDocument', 'rag_documents', (provider: LanceDBRAGProvider<Metadata>) => provider.getDocument('bare')],
    ])('%s refuses such a %s table, with the remedy', async (_verb, table, run) => {
      await (await indexBoth()).close();
      await rewriteWithStandIns(table);

      const provider = await open();

      const refusal: unknown = await run(provider).catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: RAG_DATABASE_UNREADABLE_CODE });
      expect(String(refusal)).toContain(`'${table}'`);
      expect(String(refusal)).toMatch(/does not mark missing metadata.*vat rag clear/su);
    });
  });
});
