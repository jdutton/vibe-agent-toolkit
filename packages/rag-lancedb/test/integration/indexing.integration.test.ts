/**
 * Integration tests for LanceDB RAG provider
 *
 * These tests use real LanceDB and OnnxEmbeddingProvider to verify:
 * - Admin operations (indexing, deletion, clearing)
 * - Query operations (semantic search, filtering)
 * - Statistics and database management
 * - Error handling and edge cases
 *
 * NOTE: Tests for multi-resource indexing and change detection are covered by
 * CLI system tests in test/system/cli-dogfooding.system.test.ts, which use
 * Node.js runtime to avoid Bun + Apache Arrow buffer issues.
 *
 * Related Issues:
 * - Apache Arrow buffer issues: https://github.com/apache/arrow/issues/35355
 * - LanceDB JS issues: https://github.com/lancedb/lancedb/issues/882
 * - Arrow memory docs: https://arrow.apache.org/docs/python/api/memory.html
 *
 * The "Buffer is already detached" error occurs in Bun when querying LanceDB
 * after table modifications. This is a Bun-specific runtime issue, not a logic
 * error. The code works correctly in Node.js and in production where provider
 * connections are long-lived.
 */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';

import { computeContentKey } from '@vibe-agent-toolkit/resources';
import { testDecision } from '@vibe-agent-toolkit/resources/testing';
import { RAG_DATABASE_UNREADABLE_CODE, safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ZodObject, z } from 'zod';

import { onnxModelUnreachable } from '../../../rag/test/onnx-model-gate.js';
import { resolveChunkingConfig } from '../../src/chunking-config.js';
import { LanceDBRAGProvider } from '../../src/lancedb-rag-provider.js';
import { createTempDir, createTestMarkdownFile, createTestResource, indexReader } from '../test-helpers.js';


const TEST_MARKDOWN_CONTENT_FOR_METADATA = '# Test\n\nContent here.';

/**
 * Helper to create and index test chunks with custom metadata
 */
async function indexTestChunksWithMetadata<TMetadata extends Record<string, unknown>>(
  provider: LanceDBRAGProvider<TMetadata>,
  tempDir: string,
  schema: ZodObject,
  metadataValues: TMetadata
): Promise<void> {
  const doc = await createTestMarkdownFile(tempDir, 'doc.md', TEST_MARKDOWN_CONTENT_FOR_METADATA);

  const { chunkToLanceRow, tableColumnsFor } = await import('../../src/schema.js');
  const { enrichChunks, chunkResource, generateContentHash } = await import('@vibe-agent-toolkit/rag');
  const { ApproximateTokenCounter } = await import('@vibe-agent-toolkit/rag');

  const resource = await createTestResource(doc, 'test-doc');
  const parseResult = await import('@vibe-agent-toolkit/resources').then((m) =>
    m.parseFileCached(testDecision(doc, 'markdown'), { dispatcher: undefined })
  );
  const chunks = chunkResource(
    { ...resource, content: parseResult.content, frontmatter: {} },
    resolveChunkingConfig({
      embeddingProvider: provider['config'].embeddingProvider,
      tokenCounter: new ApproximateTokenCounter(),
      targetChunkSize: undefined,
      paddingFactor: undefined,
    }).config
  );
  const embeddings = await provider['config'].embeddingProvider.embedBatch(
    chunks.chunks.map((c) => c.content)
  );
  const ragChunks = enrichChunks(
    chunks.chunks,
    { ...resource, content: parseResult.content, frontmatter: {} },
    embeddings,
    provider['config'].embeddingProvider.model
  );

  const rows = ragChunks.map((chunk) => {
    return chunkToLanceRow<TMetadata>(
      { ...chunk, ...metadataValues },
      generateContentHash(parseResult.content),
      schema
    );
  });

  if (!provider['table'] && provider['connection']) {
    provider['table'] = await provider['connection'].createTable('rag_chunks', rows, tableColumnsFor(rows[0] ?? {}, schema));
  }
}

describe('LanceDB Indexing Integration', () => {
  const SPECIFIC_RESOURCE_ID = 'specific-resource-id';

  let tempDir: string;
  let dbPath: string;
  let testFilePath: string;
  let provider: LanceDBRAGProvider;

  beforeEach(async () => {
    // Create temporary directory for test database and files
    tempDir = await createTempDir();
    dbPath = safePath.join(tempDir, 'db');

    // Create a test markdown file
    testFilePath = await createTestMarkdownFile(
      tempDir,
      'test.md',
      `# Test Document

This is a test document for RAG indexing.

## Section 1

Some content in section 1.

## Section 2

More content in section 2.`
    );
  });

  afterEach(async () => {
    if (provider) {
      await provider.close();
    }
    // Clean up temporary directory
    await rm(tempDir, { recursive: true, force: true });
  });

  it.skipIf(onnxModelUnreachable())('should index a simple resource', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create test resource
    const resource = await createTestResource(testFilePath);

    const result = await provider.indexResources([resource], indexReader());

    // Debug: Print errors if any
    if (result.errors && result.errors.length > 0) {
      console.error('Indexing errors:', result.errors);
    }

    expect(result.errors).toEqual([]);
    expect(result.resourcesIndexed).toBe(1);
    expect(result.chunksCreated).toBeGreaterThan(0);
  });

  it.skipIf(onnxModelUnreachable())('should query indexed resources', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create and index test resource
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());

    // Query
    const queryResult = await provider.query({
      text: 'test document',
      limit: 5,
    });

    expect(queryResult.chunks).toBeDefined();
    expect(queryResult.chunks.length).toBeGreaterThan(0);
    expect(queryResult.stats.totalMatches).toBeGreaterThan(0);
  });


  it.skipIf(onnxModelUnreachable())('should get database statistics', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create and index test resource
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());

    const stats = await provider.getStats();

    expect(stats.totalChunks).toBeGreaterThan(0);
    expect(stats.totalResources).toBe(1);
    expect(stats.embeddingModel).toBeTruthy();
  });

  it.skipIf(onnxModelUnreachable())('should calculate database size in bytes', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Empty database should have 0 size (no files created yet)
    let stats = await provider.getStats();
    expect(stats.dbSizeBytes).toBe(0);

    // Index a resource
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());

    // Database should now have non-zero size
    stats = await provider.getStats();
    expect(stats.dbSizeBytes).toBeGreaterThan(0);

    // Size should be reasonable (not absurdly large or negative)
    expect(stats.dbSizeBytes).toBeLessThan(100 * 1024 * 1024); // Less than 100MB for test data
  });

  it('should throw error when querying empty database', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    await expect(provider.query({ text: 'test' })).rejects.toThrow('No data indexed yet');
    // Coded at the cause, so `vat rag query` refuses it as the input's (INPUT_UNREADABLE), not as a VAT defect.
    await expect(provider.query({ text: 'test' })).rejects.toMatchObject({ code: 'RAG_INDEX_EMPTY' });
  });

  it.skipIf(onnxModelUnreachable())('should enforce readonly mode', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create and index test resource
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());
    await provider.close();

    // Reopen in readonly mode
    provider = await LanceDBRAGProvider.create({ dbPath, readonly: true });

    // Should be able to query
    const result = await provider.query({ text: 'test' });
    expect(result.chunks).toBeDefined();

    // Should not be able to index
    await expect(provider.indexResources([resource], indexReader())).rejects.toThrow('readonly mode');

    // Should not be able to delete
    await expect(provider.deleteResource('test-1')).rejects.toThrow('readonly mode');

    // Should not be able to clear
    await expect(provider.clear()).rejects.toThrow('readonly mode');
  });


  it.skipIf(onnxModelUnreachable())('should clear database', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Index a resource
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());

    // Verify data exists
    let stats = await provider.getStats();
    expect(stats.totalChunks).toBeGreaterThan(0);
    expect(stats.totalResources).toBe(1);

    // Clear database
    await provider.clear();

    // Verify empty
    stats = await provider.getStats();
    expect(stats.totalChunks).toBe(0);
    expect(stats.totalResources).toBe(0);

    // Query should fail on empty DB
    await expect(provider.query({ text: 'test' })).rejects.toThrow('No data indexed yet');
  });

  // `clear()` removes recursively: a dbPath that holds anything a database does not
  // (a project, a home directory) must be refused with everything left in place.
  it.skipIf(onnxModelUnreachable())('refuses to clear a directory holding anything but its tables, and removes nothing', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });
    await provider.indexResources([await createTestResource(testFilePath)], indexReader());
    await writeFile(safePath.join(dbPath, 'keep.txt'), 'precious');

    await expect(provider.clear()).rejects.toThrow(/not a RAG database \(it holds keep\.txt\)/);
    expect(await readFile(safePath.join(dbPath, 'keep.txt'), 'utf8')).toBe('precious');
    expect(existsSync(safePath.join(dbPath, 'rag_chunks.lance'))).toBe(true);
  });


  // Damaged data files behind an intact manifest fail on the first READ of the chunk table.
  // In `indexResources` that read is change detection, inside the per-resource catch: the
  // store's failure was reported as one content failure per resource, never as the store's.
  it.skipIf(onnxModelUnreachable())('refuses an index into a database whose data files are damaged, as the store\'s failure', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });
    const resource = await createTestResource(testFilePath);
    await provider.indexResources([resource], indexReader());
    await provider.close();
    const data = safePath.join(dbPath, 'rag_chunks.lance', 'data');
    for (const file of readdirSync(data)) writeFileSync(safePath.join(data, file), 'garbage');

    provider = await LanceDBRAGProvider.create({ dbPath });
    await expect(provider.indexResources([resource], indexReader())).rejects.toMatchObject({ code: RAG_DATABASE_UNREADABLE_CODE });
  });

  it.skipIf(onnxModelUnreachable())('should respect limit parameter in queries', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create a document with multiple chunks
    const largePath = await createTestMarkdownFile(
      tempDir,
      'large.md',
      `# Large Document

## Section 1
Content for section 1 with lots of text to create multiple chunks.

## Section 2
Content for section 2 with more text.

## Section 3
Content for section 3 with additional text.

## Section 4
Content for section 4 with even more text.`
    );

    const resource = await createTestResource(largePath);
    await provider.indexResources([resource], indexReader());

    // Query with limit
    const result = await provider.query({ text: 'content', limit: 2 });
    expect(result.chunks.length).toBeLessThanOrEqual(2);
  });

  it.skipIf(onnxModelUnreachable())('should filter queries by single resourceId', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    const resource = await createTestResource(testFilePath, SPECIFIC_RESOURCE_ID);
    await provider.indexResources([resource], indexReader());

    // Query with resourceId filter
    const result = await provider.query({
      text: 'content',
      filters: { resourceId: SPECIFIC_RESOURCE_ID },
    });

    expect(result.chunks.every(chunk => chunk.resourceId === SPECIFIC_RESOURCE_ID)).toBe(true);
  });

  // @ts-expect-error - Bun global is available at runtime
  it.skipIf(typeof Bun !== 'undefined' || onnxModelUnreachable())(
    'should handle empty resourceId filter array',
    async () => {
      provider = await LanceDBRAGProvider.create({ dbPath });

      const resource = await createTestResource(testFilePath);
      await provider.indexResources([resource], indexReader());

      // Close and reopen to avoid Bun + Arrow buffer detachment
      await provider.close();
      provider = await LanceDBRAGProvider.create({ dbPath });

      // Query with empty resourceId array (should match nothing via "1 = 0" clause)
      const result = await provider.query({
        text: 'content',
        filters: { resourceId: [] },
      });

      expect(result.chunks).toHaveLength(0);
    }
  );

  // @ts-expect-error - Bun global is available at runtime
  it.skipIf(typeof Bun !== 'undefined' || onnxModelUnreachable())('should delete specific resource', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    const resource = await createTestResource(testFilePath, 'resource-to-delete');
    await provider.indexResources([resource], indexReader());

    // Close and reopen to avoid Bun + Arrow buffer detachment after indexing
    await provider.close();
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Verify resource exists
    let stats = await provider.getStats();
    expect(stats.totalChunks).toBeGreaterThan(0);

    // Delete the resource
    await provider.deleteResource('resource-to-delete');

    // Close and reopen again after deletion
    await provider.close();
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Verify empty after deletion
    stats = await provider.getStats();
    expect(stats.totalChunks).toBe(0);
  });

  it.skipIf(onnxModelUnreachable())('should skip indexing unchanged resources', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    const resource = await createTestResource(testFilePath);

    // Index first time
    const result1 = await provider.indexResources([resource], indexReader());
    expect(result1.resourcesIndexed).toBe(1);
    expect(result1.resourcesSkipped).toBe(0);

    // Index again (should skip)
    const result2 = await provider.indexResources([resource], indexReader());
    expect(result2.resourcesIndexed).toBe(0);
    expect(result2.resourcesSkipped).toBe(1);
  });

  it.skipIf(onnxModelUnreachable())('should update changed resources', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    const resource = await createTestResource(testFilePath);

    // Index first time
    await provider.indexResources([resource], indexReader());

    // Modify file content
    const modifiedPath = await createTestMarkdownFile(
      tempDir,
      'test-modified.md',
      '# Modified Document\n\nThis is completely different content.'
    );
    const modifiedResource = await createTestResource(modifiedPath, resource.id);

    // Index again (should update)
    const result = await provider.indexResources([modifiedResource], indexReader());
    expect(result.resourcesUpdated).toBe(1);
    expect(result.chunksDeleted).toBeGreaterThan(0);
    expect(result.chunksCreated).toBeGreaterThan(0);
  });

  it('should handle indexing errors gracefully', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    // Create resource with non-existent file (missing required fields will cause error)
    const badResource = {
      id: 'bad-resource',
      filePath: safePath.join(tempDir, 'nonexistent.md'),
      links: [],
      headings: [],
      sizeBytes: 0,
      estimatedTokenCount: 0,
      modifiedAt: new Date(),
      contentKey: computeContentKey(new Uint8Array(), 'markdown'),
    };

    const result = await provider.indexResources([badResource], indexReader());
    expect(result.errors?.length).toBeGreaterThan(0);
    expect(result.errors?.[0]?.resourceId).toBe('bad-resource');
  });

  it('should get stats for empty database', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    const stats = await provider.getStats();
    expect(stats.totalChunks).toBe(0);
    expect(stats.totalResources).toBe(0);
    expect(stats.embeddingModel).toBeTruthy();
  });

  it('should throw error for updateResource', async () => {
    provider = await LanceDBRAGProvider.create({ dbPath });

    await expect(provider.updateResource('test-id')).rejects.toThrow('Not implemented');
  });

  describe('Custom Metadata Filtering', () => {
    it.skipIf(onnxModelUnreachable())('should filter by string metadata field', async () => {
      // Define custom metadata schema
      type CustomMetadata = { domain: string; priority: number };
      const CustomSchema = z.object({
        domain: z.string(),
        priority: z.number(),
      });

      // Create provider with custom metadata schema (use local variable for custom type)
      const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomSchema,
      });

      // Create test resources with custom metadata
      const securityDoc = await createTestMarkdownFile(
        tempDir,
        'security.md',
        '# Security Document\n\nThis is about security.'
      );
      const apiDoc = await createTestMarkdownFile(
        tempDir,
        'api.md',
        '# API Document\n\nThis is about the API.'
      );

      // Import chunkToLanceRow to create records with custom metadata
      const { chunkToLanceRow, tableColumnsFor } = await import('../../src/schema.js');
      const { enrichChunks, chunkResource, generateContentHash } = await import('@vibe-agent-toolkit/rag');
      const { ApproximateTokenCounter } = await import('@vibe-agent-toolkit/rag');

      // Index security document
      const securityResource = await createTestResource(securityDoc, 'security-doc');
      const securityParseResult = await import('@vibe-agent-toolkit/resources').then((m) =>
        m.parseFileCached(testDecision(securityDoc, 'markdown'), { dispatcher: undefined })
      );
      const securityChunks = chunkResource(
        { ...securityResource, content: securityParseResult.content, frontmatter: {} },
        resolveChunkingConfig({
          embeddingProvider: customProvider['config'].embeddingProvider,
          tokenCounter: new ApproximateTokenCounter(),
          targetChunkSize: undefined,
          paddingFactor: undefined,
        }).config
      );
      const securityEmbeddings = await customProvider['config'].embeddingProvider.embedBatch(
        securityChunks.chunks.map((c) => c.content)
      );
      const securityRAGChunks = enrichChunks(
        securityChunks.chunks,
        { ...securityResource, content: securityParseResult.content, frontmatter: {} },
        securityEmbeddings,
        customProvider['config'].embeddingProvider.model
      );

      // Add custom metadata to security chunks
      const securityRows = securityRAGChunks.map((chunk) => {
        const row = chunkToLanceRow<CustomMetadata>(
          { ...chunk, domain: 'security', priority: 1 },
          generateContentHash(securityParseResult.content),
          CustomSchema
        );
        return row;
      });

      // Index API document
      const apiResource = await createTestResource(apiDoc, 'api-doc');
      const apiParseResult = await import('@vibe-agent-toolkit/resources').then((m) =>
        m.parseFileCached(testDecision(apiDoc, 'markdown'), { dispatcher: undefined })
      );
      const apiChunks = chunkResource(
        { ...apiResource, content: apiParseResult.content, frontmatter: {} },
        resolveChunkingConfig({
          embeddingProvider: customProvider['config'].embeddingProvider,
          tokenCounter: new ApproximateTokenCounter(),
          targetChunkSize: undefined,
          paddingFactor: undefined,
        }).config
      );
      const apiEmbeddings = await customProvider['config'].embeddingProvider.embedBatch(
        apiChunks.chunks.map((c) => c.content)
      );
      const apiRAGChunks = enrichChunks(
        apiChunks.chunks,
        { ...apiResource, content: apiParseResult.content, frontmatter: {} },
        apiEmbeddings,
        customProvider['config'].embeddingProvider.model
      );

      // Add custom metadata to API chunks
      const apiRows = apiRAGChunks.map((chunk) => {
        const row = chunkToLanceRow<CustomMetadata>(
          { ...chunk, domain: 'api', priority: 2 },
          generateContentHash(apiParseResult.content),
          CustomSchema
        );
        return row;
      });

      // Insert both into database
      if (!customProvider['table'] && customProvider['connection']) {
        customProvider['table'] = await customProvider['connection'].createTable('rag_chunks', [
          ...securityRows,
          ...apiRows,
        ], tableColumnsFor(apiRows[0] ?? {}, CustomSchema));
      } else if (customProvider['table']) {
        await customProvider['table'].add([...securityRows, ...apiRows]);
      }

      // Query with domain filter
      const result = await customProvider.query({
        text: 'document',
        filters: { metadata: { domain: 'security' } },
      });

      // All results should be from security domain
      expect(result.chunks.length).toBeGreaterThan(0);
      expect(
        result.chunks.every((chunk) => chunk.domain === 'security')
      ).toBe(true);

      // Clean up
      await customProvider.close();
    });

    it.skipIf(onnxModelUnreachable())('should filter by number metadata field', async () => {
      type CustomMetadata = { priority: number };
      const CustomSchema = z.object({ priority: z.number() });

      const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomSchema,
      });

      await indexTestChunksWithMetadata(customProvider, tempDir, CustomSchema, { priority: 1 });

      // Query with priority filter
      const result = await customProvider.query({
        text: 'content',
        filters: { metadata: { priority: 1 } },
      });

      expect(result.chunks.length).toBeGreaterThan(0);
      expect(
        result.chunks.every((chunk) => chunk.priority === 1)
      ).toBe(true);

      // Clean up
      await customProvider.close();
    });

    it.skipIf(onnxModelUnreachable())('should filter by boolean metadata field', async () => {
      type CustomMetadata = { active: boolean };
      const CustomSchema = z.object({ active: z.boolean() });

      const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomSchema,
      });

      await indexTestChunksWithMetadata(customProvider, tempDir, CustomSchema, { active: true });

      // Query with active filter
      const result = await customProvider.query({
        text: 'content',
        filters: { metadata: { active: true } },
      });

      expect(result.chunks.length).toBeGreaterThan(0);
      expect(
        result.chunks.every((chunk) => chunk.active === true)
      ).toBe(true);

      // Clean up
      await customProvider.close();
    });

    it.skipIf(onnxModelUnreachable())('should filter by array metadata field with LIKE query', async () => {
      type CustomMetadata = { tags: string[] };
      const CustomSchema = z.object({ tags: z.array(z.string()) });

      const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomSchema,
      });

      await indexTestChunksWithMetadata(customProvider, tempDir, CustomSchema, {
        tags: ['auth', 'security', 'api'],
      });

      // Query with tags filter (should match substring)
      const result = await customProvider.query({
        text: 'content',
        // @ts-expect-error -- deliberately a bare string for an array field: the filter matches it as a substring of the stored CSV
        filters: { metadata: { tags: 'auth' } },
      });

      expect(result.chunks.length).toBeGreaterThan(0);
      // Tags are stored as CSV, so we can't directly check array membership
      // but we verified the LIKE query works in unit tests

      // Clean up
      await customProvider.close();
    });

    it.skipIf(onnxModelUnreachable())('should combine multiple metadata filters', async () => {
      type CustomMetadata = { domain: string; priority: number };
      const CustomSchema = z.object({
        domain: z.string(),
        priority: z.number(),
      });

      const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomSchema,
      });

      await indexTestChunksWithMetadata(customProvider, tempDir, CustomSchema, {
        domain: 'security',
        priority: 1,
      });

      // Query with multiple filters
      const result = await customProvider.query({
        text: 'content',
        filters: { metadata: { domain: 'security', priority: 1 } },
      });

      expect(result.chunks.length).toBeGreaterThan(0);
      expect(
        result.chunks.every((chunk) => chunk.domain === 'security')
      ).toBe(true);
      expect(
        result.chunks.every((chunk) => chunk.priority === 1)
      ).toBe(true);

      // Clean up
      await customProvider.close();
    });
  });

  describe('SQL Injection Prevention', () => {
    it.skipIf(onnxModelUnreachable())('should safely handle resourceId with SQL injection attempt', async () => {
      provider = await LanceDBRAGProvider.create({ dbPath });

      // Create resource with malicious ID containing SQL injection
      const maliciousId = "doc' OR '1'='1' --";
      const normalId = 'safe-doc-id';

      const maliciousResource = await createTestResource(testFilePath, maliciousId);
      const normalResource = await createTestResource(testFilePath, normalId);

      // Index both resources
      await provider.indexResources([maliciousResource, normalResource], indexReader());

      // Query should only return chunks for the malicious ID, not all chunks
      const result = await provider.query({
        text: 'content',
        filters: { resourceId: maliciousId },
      });

      // Should only get chunks from malicious resource (single quotes properly escaped)
      expect(result.chunks.every(chunk => chunk.resourceId === maliciousId)).toBe(true);
      expect(result.chunks.some(chunk => chunk.resourceId === normalId)).toBe(false);

      // Delete should only delete the malicious resource, not all resources
      await provider.deleteResource(maliciousId);

      // Normal resource should still exist
      const afterDelete = await provider.query({
        text: 'content',
        filters: { resourceId: normalId },
      });
      expect(afterDelete.chunks.length).toBeGreaterThan(0);

      // Malicious resource should be deleted
      const maliciousDeleted = await provider.query({
        text: 'content',
        filters: { resourceId: maliciousId },
      });
      expect(maliciousDeleted.chunks).toHaveLength(0);
    });

    it.skipIf(onnxModelUnreachable())('should handle resource IDs with multiple single quotes', async () => {
      provider = await LanceDBRAGProvider.create({ dbPath });

      const complexId = "it's a 'test' doc";
      const resource = await createTestResource(testFilePath, complexId);

      // Should successfully index without SQL errors
      const indexResult = await provider.indexResources([resource], indexReader());
      expect(indexResult.resourcesIndexed).toBe(1);

      // Should successfully query
      const queryResult = await provider.query({
        text: 'content',
        filters: { resourceId: complexId },
      });
      expect(queryResult.chunks.length).toBeGreaterThan(0);
      expect(queryResult.chunks.every(chunk => chunk.resourceId === complexId)).toBe(true);

      // Should successfully delete
      await provider.deleteResource(complexId);
      const afterDelete = await provider.query({
        text: 'content',
        filters: { resourceId: complexId },
      });
      expect(afterDelete.chunks).toHaveLength(0);
    });
  });

  describe('Frontmatter Indexing', () => {
    // The two tests over a custom `title`/`category`/`priority` schema hold their provider here: its
    // type is not the suite's default-metadata `provider`. Closed before the suite removes tempDir.
    let customProvider: LanceDBRAGProvider<{ title: string; category: string; priority: number }> | undefined;

    afterEach(async () => {
      await customProvider?.close();
      customProvider = undefined;
    });

    it.skipIf(onnxModelUnreachable())('should preserve default metadata fields from frontmatter', async () => {
      // RED: This is the ACTUAL bug!
      // enrichChunks() receives frontmatter: {} instead of parseResult.frontmatter
      // So default fields (tags, type, title) are LOST even though they're in the file

      provider = await LanceDBRAGProvider.create({ dbPath });

      const fileWithDefaultMeta = await createTestMarkdownFile(
        tempDir,
        'with-default-meta.md',
        `---
tags: [security, authentication]
type: guide
title: Security Best Practices
---

# Security Guide

Important security information.`
      );

      const resource = await createTestResource(fileWithDefaultMeta, 'security-doc');

      // Verify frontmatter is present
      console.log('Frontmatter before indexing:', resource.frontmatter);
      expect(resource.frontmatter).toBeDefined();
      expect(resource.frontmatter?.['tags']).toEqual(['security', 'authentication']);
      expect(resource.frontmatter?.['type']).toBe('guide');
      expect(resource.frontmatter?.['title']).toBe('Security Best Practices');

      // Index the resource
      const indexResult = await provider.indexResources([resource], indexReader());
      expect(indexResult.resourcesIndexed).toBe(1);

      // Query and check if default metadata was preserved
      const queryResult = await provider.query({ text: 'security' });
      expect(queryResult.chunks.length).toBeGreaterThan(0);

      const chunk = queryResult.chunks[0];
      console.log('Chunk after indexing:', {
        tags: chunk?.tags,
        type: chunk?.type,
        title: chunk?.title,
      });

      // BUG: These will FAIL because enrichChunks receives frontmatter: {}
      expect(chunk?.tags).toEqual(['security', 'authentication']);
      expect(chunk?.type).toBe('guide');
      expect(chunk?.title).toBe('Security Best Practices');
    });

    it.skipIf(onnxModelUnreachable())('refuses a table an index with another metadata schema wrote, before writing to it', async () => {
      // An adopter had an existing LanceDB table and indexed with custom metadata into it. The table
      // has no custom columns, so the batch is refused up front naming them — never one per-resource
      // "Found field not in schema" error after an update had already deleted the resource's chunks.

      const { DefaultRAGMetadataSchema } = await import('@vibe-agent-toolkit/rag');

      // First: Create table with DEFAULT schema (no custom fields)
      const defaultProvider = await LanceDBRAGProvider.create({
        dbPath,
        metadataSchema: DefaultRAGMetadataSchema,
      });

      const plainFile = await createTestMarkdownFile(
        tempDir,
        'plain.md',
        `# Test\n\nContent here.`
      );
      const plainResource = await createTestResource(plainFile, 'doc-1');
      plainResource.frontmatter = {};

      await defaultProvider.indexResources([plainResource], indexReader());
      await defaultProvider.close();

      // Now: Try to index with CUSTOM schema (has extra fields)
      const CustomMetadataSchema = z.object({
        title: z.string(),
        category: z.string(),
      });

      const customProvider = await LanceDBRAGProvider.create({
        dbPath, // Same database!
        metadataSchema: CustomMetadataSchema,
      });

      const fileWithMeta = await createTestMarkdownFile(
        tempDir,
        'meta.md',
        `---
title: Guide
category: docs
---

# Guide

Content.`
      );

      const resourceWithMeta = await createTestResource(fileWithMeta, 'doc-2');

      await expect(customProvider.indexResources([resourceWithMeta], indexReader())).rejects.toMatchObject({
        code: RAG_DATABASE_UNREADABLE_CODE,
        message: expect.stringContaining('it has no category column'),
      });
      await customProvider.close();
    });

    it.skipIf(onnxModelUnreachable())('should handle missing frontmatter on first resource then present on second', async () => {
      // RED: This test exposes the REAL bug
      // If the first resource has no frontmatter, LanceDB infers schema without custom fields
      // Then second resource with frontmatter fails: "Found field not in schema"

      const CustomMetadataSchema = z.object({
        title: z.string(),
        category: z.string(),
        priority: z.number(),
      });

      type CustomMetadata = z.infer<typeof CustomMetadataSchema>;

      customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomMetadataSchema,
      });

      // First resource: NO frontmatter (plain markdown)
      const fileWithoutFrontmatter = await createTestMarkdownFile(
        tempDir,
        'plain.md',
        `# Plain Document\n\nNo frontmatter here.`
      );

      const plainResource = await createTestResource(fileWithoutFrontmatter, 'plain-doc');
      // Ensure no frontmatter
      plainResource.frontmatter = undefined;

      // Index first resource (creates table with NO custom metadata columns)
      const result1 = await customProvider.indexResources([plainResource], indexReader());
      expect(result1.resourcesIndexed).toBe(1);

      // Second resource: HAS frontmatter
      const fileWithFrontmatter = await createTestMarkdownFile(
        tempDir,
        'with-meta.md',
        `---
title: Security Guide
category: guide
priority: 1
---

# Security

Authentication and authorization.`
      );

      const resourceWithMeta = await createTestResource(fileWithFrontmatter, 'security-guide');

      // BUG: This should succeed but will fail with "Found field not in schema: title"
      // because the table was created from first resource without custom columns
      const result2 = await customProvider.indexResources([resourceWithMeta], indexReader());
      expect(result2.resourcesIndexed).toBe(1); // Should succeed
      expect(result2.errors?.length ?? 0).toBe(0); // Should have no errors
    });

    it.skipIf(onnxModelUnreachable())('should index custom metadata from resource frontmatter', async () => {
      // RED: Write failing test first
      // This test demonstrates the bug: frontmatter is being overwritten with {}
      // in indexResource() method, so custom metadata never gets indexed

      // Define custom metadata schema
      const CustomMetadataSchema = z.object({
        title: z.string(),
        category: z.string(),
        priority: z.number(),
      });

      type CustomMetadata = z.infer<typeof CustomMetadataSchema>;

      // Create provider with custom schema
      customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
        dbPath,
        metadataSchema: CustomMetadataSchema,
      });

      // Create markdown file with frontmatter
      const fileWithFrontmatter = await createTestMarkdownFile(
        tempDir,
        'doc-with-frontmatter.md',
        `---
title: Security Guide
category: guide
priority: 1
---

# Security Best Practices

This document covers authentication and authorization.`
      );

      // Create resource with frontmatter
      const resource = await createTestResource(fileWithFrontmatter, 'security-guide');

      // Manually parse to get frontmatter (simulating what ResourceRegistry does)
      await import('@vibe-agent-toolkit/resources').then((m) =>
        m.parseFileCached(testDecision(fileWithFrontmatter, 'markdown'), { dispatcher: undefined })
      );

      // Verify frontmatter is actually in the resource before indexing
      console.log('Resource frontmatter before indexing:', resource.frontmatter);
      expect(resource.frontmatter).toBeDefined();
      expect(resource.frontmatter).toHaveProperty('title');

      // Index the resource
      const indexResult = await customProvider.indexResources([resource], indexReader());
      expect(indexResult.resourcesIndexed).toBe(1);
      expect(indexResult.chunksCreated).toBeGreaterThan(0);

      // Query and verify custom metadata was indexed
      const queryResult = await customProvider.query({
        text: 'authentication',
      });

      expect(queryResult.chunks.length).toBeGreaterThan(0);

      // BUG: These assertions will FAIL because frontmatter is being overwritten with {}
      const firstChunk = queryResult.chunks[0];
      expect(firstChunk).toHaveProperty('title');
      expect(firstChunk).toHaveProperty('category');
      expect(firstChunk).toHaveProperty('priority');

      // Verify actual values
      expect((firstChunk as unknown as CustomMetadata).title).toBe('Security Guide');
      expect((firstChunk as unknown as CustomMetadata).category).toBe('guide');
      expect((firstChunk as unknown as CustomMetadata).priority).toBe(1);
    });
  });
});
