/**
 * A `rag_documents` table made under another metadata schema: a column it lacks is added, a column it
 * types differently is refused, and both before anything is deleted. LanceDB refuses a record with a
 * column the table does not have, and casts one of another type without a word, so a check after the
 * `update` path had removed the old rows would lose the document. (A table an earlier build wrote is
 * refused outright: `missing-metadata.integration.test.ts`.)
 *
 * Real LanceDB, on purpose: the refusal and the cast are its own.
 */

import * as lancedb from '@lancedb/lancedb';
import type { ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z, type ZodObject, type ZodRawShape } from 'zod';

import { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import {
  createStubEmbeddingProvider,
  createTestMarkdownFile,
  createTestResource,
  setupLanceDBTestSuite,
} from '../test-helpers.js';


const DOCUMENTS_TABLE = 'rag_documents';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

/**
 * @param metadataSchema - The metadata schema to open with (default: the default schema)
 * @returns A provider over the suite's database with document storage on and a runtime-free embedder
 */
function openWithDocuments(metadataSchema?: ZodObject<ZodRawShape>): Promise<LanceDBRAGProvider> {
  return LanceDBRAGProvider.create({
    dbPath: suite.dbPath,
    storeDocuments: true,
    embeddingProvider: createStubEmbeddingProvider(),
    ...(metadataSchema ? { metadataSchema } : {}),
  });
}

/** Index one resource under `schema`, then close that provider. */
async function indexUnder(schema: ZodObject<ZodRawShape>, resource: ResourceMetadata): Promise<void> {
  const provider = await openWithDocuments(schema);
  expect((await provider.indexResources([resource], suite.content)).errors).toEqual([]);
  await provider.close();
}

describe('documents table made under another metadata schema', () => {
  // Frontmatter-only documents make no chunk table, whose own check would refuse the changed schema first.
  it('gains the columns it lacks, which read back as missing for the rows already there', async () => {
    const a = await createTestResource(await createTestMarkdownFile(suite.tempDir, 'a.md', '---\ntitle: A\n---\n'), 'a');
    const b = await createTestResource(await createTestMarkdownFile(suite.tempDir, 'b.md', '---\ntitle: B\nrank: 0\nnote: ""\n---\n'), 'b');
    await indexUnder(z.object({ title: z.string() }), a);

    suite.provider = await openWithDocuments(z.object({ title: z.string(), rank: z.number().optional(), note: z.string().optional() }));
    const result = await suite.provider.indexResources([a, b], suite.content);

    expect(result).toMatchObject({ errors: [], resourcesEmpty: 2 });
    expect((await suite.provider.getDocument('a'))?.metadata).toEqual({ title: 'A' });
    expect((await suite.provider.getDocument('b'))?.metadata).toEqual({ title: 'B', rank: 0, note: '' });
  });

  it.each([
    { label: 'text, now a boolean', line: 'field: "yes"', before: z.string(), after: z.boolean(), storedType: 'Utf8', expectedType: 'Float64' },
    { label: 'a number, now text', line: 'field: 2024', before: z.number(), after: z.string(), storedType: 'Float64', expectedType: 'Utf8' },
  ])('refuses a column that was $label, naming both types and the remedy, and deletes nothing', async ({ line, before, after, storedType, expectedType }) => {
    const path = await createTestMarkdownFile(suite.tempDir, 'a.md', `---\n${line}\n---\n\nprose\n`);
    await indexUnder(z.object({ field: before }), await createTestResource(path, 'a'));
    await createTestMarkdownFile(suite.tempDir, 'a.md', `---\n${line}\n---\n\nprose CHANGED\n`);
    const changed = await createTestResource(path, 'a');

    suite.provider = await openWithDocuments(z.object({ field: after }));
    const refusal = String(await suite.provider.indexResources([changed], suite.content).catch((error: unknown) => error));

    expect(refusal).toContain(`'field' is stored as ${storedType} but this build writes ${expectedType}`);
    expect(refusal).toContain('vat rag clear');
    expect((await suite.provider.getStats()).totalChunks).toBe(1);
    const kept = await suite.provider.getDocument('a');
    expect(kept?.content).toContain('prose');
    expect(kept?.content).not.toContain('CHANGED');
  });

  it('is a no-op on a table this build wrote', async () => {
    const path = await createTestMarkdownFile(suite.tempDir, 'c.md', '# C\n\nprose c\n');
    const c = await createTestResource(path, 'c');

    suite.provider = await openWithDocuments();
    await suite.provider.indexResources([c], suite.content);
    const connection = await lancedb.connect(suite.dbPath);
    const table = await connection.openTable(DOCUMENTS_TABLE);
    const versionBefore = await table.version();
    connection.close();

    // A second run over an unchanged corpus commits nothing to the documents table.
    const rerun = await suite.provider.indexResources([c], suite.content);
    expect(rerun.resourcesSkipped).toBe(1);

    const again = await lancedb.connect(suite.dbPath);
    expect(await (await again.openTable(DOCUMENTS_TABLE)).version()).toBe(versionBefore);
    again.close();
  });
});
