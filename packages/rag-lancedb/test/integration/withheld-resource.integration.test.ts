/**
 * A file on the credentials list is in no index: `vat rag index` counts it, names it, and removes what
 * an index built before kept of it. The database folder is searched byte by byte, with an ordinary
 * document beside it as the control. Every secret here is made up.
 */

import { readdirSync, readFileSync } from 'node:fs';

import { computeContentKey, type ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import { createStubEmbeddingProvider, createTestMarkdownFile, createTestResource, setupLanceDBTestSuite } from '../test-helpers.js';

const TOKEN = 'vatMadeUpToken05';
const PLAIN = 'vatPlainIndexed05';

const suite = setupLanceDBTestSuite();
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

/** Whether some file of the database holds `text`. */
function databaseHolds(text: string): boolean {
  return readdirSync(suite.dbPath, { recursive: true, withFileTypes: true }).some((entry) => {
    if (entry.isSymbolicLink()) throw new Error(`A database holds no link: ${entry.name}`);
    return entry.isFile() && readFileSync(safePath.join(entry.parentPath, entry.name)).includes(text);
  });
}

describe.each([false, true])('a resource on the credentials list (storeDocuments: %s)', (storeDocuments) => {
  /** The two documents, and a provider over the suite's database. */
  async function open(): Promise<{ provider: LanceDBRAGProvider; listed: ResourceMetadata; plain: ResourceMetadata }> {
    const provider = await LanceDBRAGProvider.create({ dbPath: suite.dbPath, embeddingProvider: createStubEmbeddingProvider(), storeDocuments });
    suite.provider = provider;
    return {
      provider,
      listed: await createTestResource(await createTestMarkdownFile(suite.tempDir, '.env.md', `# ${TOKEN}\n\nSome ${TOKEN} prose.\n`), 'listed'),
      plain: await createTestResource(await createTestMarkdownFile(suite.tempDir, 'plain.md', `# ${PLAIN}\n\nSome prose.\n`), 'plain'),
    };
  }

  it('is counted and named, and none of its text is in the database', async () => {
    const { provider, listed, plain } = await open();
    const progress: number[] = [];
    const result = await provider.indexResources([listed, plain], suite.content, ({ resourcesWithheld }) => { progress.push(resourcesWithheld); });

    expect(progress).toEqual([1, 1]);
    expect(result).toMatchObject({ resourcesIndexed: 1, resourcesWithheld: 1, chunksDeleted: 0, errors: [] });
    expect(result.warnings?.map(({ code, resourceId }) => [code, resourceId])).toEqual([['RAG_DOCUMENT_WITHHELD', 'listed']]);
    expect(result.warnings?.[0]?.message).toMatch(/^Not indexed: .* Rename the file .* to have it indexed\.$/);
    expect(databaseHolds(PLAIN)).toBe(true);
    expect(databaseHolds(TOKEN)).toBe(false);
  });

  it('loses the rows an earlier index has of it, and is found by no query', async () => {
    const { provider, listed, plain } = await open();
    // The index as a version before this rule made it: the file keyed, and indexed, as any markdown is.
    const before = { ...listed, contentKey: computeContentKey(readFileSync(listed.filePath), 'markdown') };
    expect(await provider.indexResources([before, plain], suite.content)).toMatchObject({ resourcesIndexed: 2, errors: [] });

    const result = await provider.indexResources([listed, plain], suite.content);
    expect(result).toMatchObject({ resourcesWithheld: 1, resourcesSkipped: 1, chunksDeleted: 1, errors: [] });
    expect((await provider.query({ text: 'prose', limit: 5 })).chunks.map(({ resourceId }) => resourceId)).toEqual(['plain']);
    expect((await provider.getStats()).totalResources).toBe(1);
    if (storeDocuments) expect(await provider.getDocument('listed')).toBeNull();

    const again = await provider.indexResources([listed, plain], suite.content);
    expect(again).toMatchObject({ resourcesWithheld: 1, resourcesSkipped: 1, chunksDeleted: 0, errors: [] });
  });
});

it('loses the document record of one an earlier index held no chunk of', async () => {
  const provider = await LanceDBRAGProvider.create({ dbPath: suite.dbPath, embeddingProvider: createStubEmbeddingProvider(), storeDocuments: true });
  suite.provider = provider;
  const listed = await createTestResource(await createTestMarkdownFile(suite.tempDir, '.env.md', `---\npw: ${TOKEN}\n---\n`), 'listed');
  const before = { ...listed, contentKey: computeContentKey(readFileSync(listed.filePath), 'markdown') };
  expect(await provider.indexResources([before], suite.content)).toMatchObject({ resourcesEmpty: 1, chunksCreated: 0, errors: [] });
  expect(await provider.getDocument('listed')).not.toBeNull();

  expect(await provider.indexResources([listed], suite.content)).toMatchObject({ resourcesWithheld: 1, resourcesEmpty: 0, chunksDeleted: 0, errors: [] });
  expect(await provider.getDocument('listed')).toBeNull();
});
