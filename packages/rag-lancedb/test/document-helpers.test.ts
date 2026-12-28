/**
 * Unit tests for document-helpers.ts pure logic functions.
 *
 * Tests overlayChunkMetadata and createDocumentRecord without
 * requiring a LanceDB connection.
 */

import type { CoreRAGChunk, TokenCounter } from '@vibe-agent-toolkit/rag';
import type { ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { testContentKey } from '@vibe-agent-toolkit/resources/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { __internal, documentsTableRefusal } from '../src/chunk-table-failure.js';
import {
  createDocumentRecord,
  metadataWarnings,
  missingDocumentColumns,
  overlayChunkMetadata,
} from '../src/document-helpers.js';
import type { RagField } from '../src/lancedb-primitives.js';

/** Minimal stub token counter for tests */
const stubTokenCounter: TokenCounter = {
  name: 'stub',
  count: (text: string) => text.split(/\s+/).length,
  countBatch: (texts: string[]) => texts.map((t) => t.split(/\s+/).length),
};

/** Schema with two metadata fields for testing */
const testSchema = z.object({
  category: z.string(),
  priority: z.number(),
});

function makeChunk(overrides?: Partial<CoreRAGChunk>): CoreRAGChunk {
  return {
    chunkId: 'chunk-1',
    content: 'test content',
    contentHash: 'hash-1',
    resourceId: 'res-1',
    embedding: [0.1, 0.2],
    embeddingModel: 'test-model',
    embeddedAt: new Date(),
    tokenCount: 2,
    chunkIndex: 0,
    totalChunks: 1,
    ...overrides,
  };
}

function makeResource(overrides?: Partial<ResourceMetadata>): ResourceMetadata {
  return {
    id: 'res-1',
    filePath: '/test/fixtures/test.md',
    links: [],
    headings: [],
    sizeBytes: 100,
    estimatedTokenCount: 20,
    modifiedAt: new Date(),
    contentKey: testContentKey('markdown', 'a'),
    ...overrides,
  };
}

describe('overlayChunkMetadata', () => {
  it('should return chunks unchanged when frontmatter is undefined', () => {
    const chunks = [makeChunk()];
    const result = overlayChunkMetadata(chunks, undefined, testSchema);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ chunkId: 'chunk-1', content: 'test content' });
    expect(result[0]).not.toHaveProperty('category');
    expect(result[0]).not.toHaveProperty('priority');
  });

  it('should overlay matching frontmatter fields from the schema', () => {
    const chunks = [makeChunk()];
    const frontmatter = { category: 'guide', priority: 1, unrelated: 'ignored' };
    const result = overlayChunkMetadata(chunks, frontmatter, testSchema);

    expect(result[0]).toMatchObject({
      chunkId: 'chunk-1',
      category: 'guide',
      priority: 1,
    });
    // unrelated is not in schema, should not be overlaid
    expect(result[0]).not.toHaveProperty('unrelated');
  });

  it('should overlay only fields present in frontmatter', () => {
    const chunks = [makeChunk()];
    const frontmatter = { category: 'tutorial' }; // priority not present
    const result = overlayChunkMetadata(chunks, frontmatter, testSchema);

    expect(result[0]).toMatchObject({ category: 'tutorial' });
    expect(result[0]).not.toHaveProperty('priority');
  });

  it('should overlay metadata onto multiple chunks', () => {
    const chunks = [
      makeChunk({ chunkId: 'c1' }),
      makeChunk({ chunkId: 'c2' }),
      makeChunk({ chunkId: 'c3' }),
    ];
    const frontmatter = { category: 'api', priority: 5 };
    const result = overlayChunkMetadata(chunks, frontmatter, testSchema);

    expect(result).toHaveLength(3);
    for (const chunk of result) {
      expect(chunk).toMatchObject({ category: 'api', priority: 5 });
    }
  });

  it('should return empty array for empty chunks input', () => {
    const result = overlayChunkMetadata([], { category: 'x' }, testSchema);
    expect(result).toEqual([]);
  });
});

describe('createDocumentRecord', () => {
  it('should create a basic document record', () => {
    const resource = makeResource();
    const record = createDocumentRecord(resource, 'hello world', 'hash-1', 3, stubTokenCounter, testSchema);

    expect(record.resourceid).toBe('res-1');
    expect(record.filepath).toBe('/test/fixtures/test.md');
    expect(record.content).toBe('hello world');
    expect(record.contenthash).toBe('hash-1');
    expect(record.tokencount).toBe(2); // "hello world" = 2 words
    expect(record.totalchunks).toBe(3);
    expect(record.indexedat).toBeGreaterThan(0);
  });

  it('should overlay string and number frontmatter fields', () => {
    const resource = makeResource({
      frontmatter: { category: 'guide', priority: 1 },
    });
    const record = createDocumentRecord(resource, 'content', 'hash', 1, stubTokenCounter, testSchema);

    expect(record['category']).toBe('guide');
    expect(record['priority']).toBe(1);
  });

  /**
   * Serialization is the SCHEMA's call, exactly as it is for chunk rows: an
   * array field declared as one is stored comma-joined, and a value that does
   * not match its declared type is stored as null rather than
   * as a JSON string the reader would then have to guess at.
   */
  it('serializes frontmatter values by their declared type, as chunk rows do', () => {
    const arraySchema = z.object({ tags: z.array(z.string()), priority: z.number() });
    const resource = makeResource({
      frontmatter: { tags: ['a', 'b'], priority: 3 },
    });
    const record = createDocumentRecord(resource, 'content', 'hash', 1, stubTokenCounter, arraySchema);

    expect(record['tags']).toBe('a,b');
    expect(record['priority']).toBe(3);
  });

  it('should not include frontmatter fields not in schema', () => {
    const resource = makeResource({
      frontmatter: { category: 'ref', extraField: 'ignored' },
    });
    const record = createDocumentRecord(resource, 'content', 'hash', 1, stubTokenCounter, testSchema);

    expect(record['category']).toBe('ref');
    expect(record).not.toHaveProperty('extrafield');
    expect(record).not.toHaveProperty('extraField');
  });

  /**
   * Every schema column is present on every record, null or not: the
   * documents table's columns come from the first record written, and LanceDB
   * refuses a later one with a column the table lacks.
   */
  it('writes every schema column even when the resource has no frontmatter', () => {
    const resource = makeResource({ frontmatter: undefined });
    const record = createDocumentRecord(resource, 'some text here', 'hash', 2, stubTokenCounter, testSchema);

    expect(record.resourceid).toBe('res-1');
    expect(record.tokencount).toBe(3); // "some text here" = 3 words
    expect(record).toMatchObject({ category: null, priority: null });
  });

  it('should lowercase frontmatter field keys', () => {
    const upperSchema = z.object({ Title: z.string() });
    const resource = makeResource({
      frontmatter: { Title: 'My Doc' },
    });
    const record = createDocumentRecord(resource, 'x', 'h', 1, stubTokenCounter, upperSchema);

    expect(record['title']).toBe('My Doc');
    expect(record).not.toHaveProperty('Title');
  });
});

/** The answer comes from the table's own column list against the schema: no stored version number. */
describe('missingDocumentColumns', () => {
  it('names every metadata column the table lacks, by its lowercased name, with a value of its type', () => {
    const missing = missingDocumentColumns([...__internal.CORE_DOCUMENT_COLUMNS, 'category'], testSchema.extend({ Due: z.date().optional() }));

    expect(missing).toMatchObject({ samples: { priority: 0, due: 0 }, holds: { priority: '{"column":["number"]}', due: '{"column":["date"]}' } });
    expect(missing?.samples).not.toHaveProperty('category');
  });

  it('is nothing for a table that has every column, one the schema no longer names included', () => {
    expect(missingDocumentColumns([...__internal.CORE_DOCUMENT_COLUMNS, 'category', 'priority', 'retired'], testSchema)).toBeUndefined();
  });
});

describe('documentsTableRefusal', () => {
  /** A column a table was told holds `kind`; `null` is one it was told nothing of. */
  const field = (name: string, kind: string | null): RagField => ({ name, holds: kind === null ? null : JSON.stringify({ column: [kind] }), listSize: null });
  const refusal = (...fields: RagField[]): string => String(documentsTableRefusal('/srv/rag/db', fields, testSchema));

  it('names every column whose type changed, both types, the table and the remedy', () => {
    const message = refusal(field('category', 'date'), field('priority', 'bigint'));

    expect(message).toContain("The 'rag_documents' table at /srv/rag/db");
    expect(message).toContain("its 'category' column holds date and the metadata schema declares string");
    expect(message).toContain("its 'priority' column holds bigint and the metadata schema declares number");
    expect(message).toContain('vat rag clear');
  });

  it('refuses a column that does not say what it holds, or not as this build does', () => {
    expect(refusal(field('category', null))).toContain('does not mark missing metadata');
    expect(refusal({ name: 'category', holds: 'string', listSize: null })).toContain('does not mark missing metadata');
  });

  it('refuses nothing for a column only one side has, or one a core field owns', () => {
    const core = __internal.CORE_DOCUMENT_COLUMNS.map((name) => field(name, null));

    expect(documentsTableRefusal('/db', [...core, field('retired', 'date'), field('category', 'string')], testSchema)).toBeUndefined();
    expect(documentsTableRefusal('/db', core, z.object({ filePath: z.string(), content: z.number() }))).toBeUndefined();
  });

  it('knows every core column a record has', () => {
    const record = createDocumentRecord(makeResource(), 'x', 'h', 1, stubTokenCounter, z.object({}));
    expect(Object.keys(record)).toEqual(__internal.CORE_DOCUMENT_COLUMNS);
  });
});

describe('metadataWarnings', () => {
  const schema = z.object({ rank: z.number().optional(), owner: z.string(), kin: z.string().nullable() });
  const messages = (frontmatter: Record<string, unknown> | undefined, ...rows: Record<string, unknown>[]): string[] =>
    metadataWarnings({ id: 'a', frontmatter }, rows, schema).map(({ message }) => message);

  it('is nothing for what is stored, or missing where the schema allows it', () => {
    expect(messages({ owner: 'me', kin: null }, { rank: null, owner: 'me', kin: null })).toEqual([]);
  });

  it('names a field once however many rows lack it, a required one that is absent included', () => {
    const row = { rank: null, owner: null, kin: null };
    expect(messages({ rank: 'high' }, row, row)).toEqual([
      "Metadata field 'rank' is not stored: expected number, found \"high\" (Invalid input: expected number, received string)",
      "Metadata field 'owner' is not stored: expected string, found nothing",
      "Metadata field 'kin' is not stored: expected string, found nothing",
    ]);
    expect(messages(undefined, row)).toHaveLength(2);
  });

  it('names a field that one row holds and another lacks', () => {
    expect(messages({ kin: 'x' }, { owner: 'me', kin: 'x' }, { owner: null, kin: 'x' })).toEqual([
      "Metadata field 'owner' is not stored: expected string, found nothing",
    ]);
  });

  it('says where in the value, and why, when the type alone does not', () => {
    const nested = z.object({ size: z.number().max(3), at: z.array(z.date()), check: z.string().refine(() => { throw new Error('no answer'); }) });
    const frontmatter = { size: 5, at: ['2025-01-01', '2025-02-30'], check: 'a' };
    const row = { size: null, at: null, check: null };
    expect(metadataWarnings({ id: 'a', frontmatter }, [row], nested).map(({ message }) => message)).toEqual([
      "Metadata field 'size' is not stored: expected number, found 5 (Too big: expected number to be <=3)",
      `Metadata field 'at' is not stored: expected array, found ["2025-01-01","2025-02-30"] (1: Invalid input: expected date, received Date)`,
      `Metadata field 'check' is not stored: expected string, found "a" (the schema threw: no answer)`,
    ]);
  });

  it('quotes a number no column holds, and the start of a long value', () => {
    const row = { rank: null, owner: null, kin: 'x' };
    const [rank, owner] = messages({ rank: Number.POSITIVE_INFINITY, owner: ['x'.repeat(100)] }, row);
    expect(rank).toMatch(/found Infinity \(/u);
    expect(owner).toMatch(/found \["x{58}\.{3} \(/u);
  });
});
