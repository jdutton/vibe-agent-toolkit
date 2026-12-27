/**
 * Tests for LanceDB schema mapping
 */

import type { CoreRAGChunk, DefaultRAGMetadata } from '@vibe-agent-toolkit/rag';
import { DefaultRAGMetadataSchema } from '@vibe-agent-toolkit/rag';
import { describe, it, expect, vi } from 'vitest';
import { z, type ZodObject, type ZodRawShape, type ZodTypeAny } from 'zod';
import { z as z4 } from 'zod/v4';

import {
  chunkToLanceRow,
  lanceRowToChunk,
  serializeMetadata,
  deserializeMetadata,
} from '../src/schema.js';

// Test constants
const TEST_CHUNK_ID = 'chunk-1';
const TEST_RESOURCE_ID = 'resource-1';
const TEST_FILE_PATH = '/test.md';
const TEST_MODEL = 'test-model';
const TEST_CONTENT_HASH = 'abc123';
const TEST_RESOURCE_CONTENT_HASH = 'def456';
const TEST_CONTENT = 'Test content';
const TEST_HEADING_PATH = 'Main > Sub';
const TEST_EMBEDDING = [0.1, 0.2, 0.3];
const TEST_DATE = new Date('2025-01-01T00:00:00.000Z');
const TEST_DOCUMENTATION_TYPE = 'documentation';
const TEST_TITLE = 'Test Title';

// Custom metadata schema for testing serialization
const CustomMetadataSchema = z.object({
  author: z.string(),
  publishedAt: z.date(),
  version: z.number(),
  categories: z.array(z.string()),
  config: z.object({ key: z.string() }),
});

type CustomMetadata = z.infer<typeof CustomMetadataSchema>;

// Create test chunk with custom metadata
function createTestChunkWithCustomMetadata(): CoreRAGChunk & CustomMetadata {
  return {
    chunkId: TEST_CHUNK_ID,
    resourceId: TEST_RESOURCE_ID,
    content: TEST_CONTENT,
    contentHash: TEST_CONTENT_HASH,
    tokenCount: 5,
    embedding: TEST_EMBEDDING,
    embeddingModel: TEST_MODEL,
    embeddedAt: TEST_DATE,
    author: 'Alice',
    publishedAt: TEST_DATE,
    version: 2,
    categories: ['tech', 'docs'],
    config: { key: 'value' },
  };
}

// Create test row factory with custom metadata parameter
// Metadata fields are spread at top level (flattened schema)
// Note: All column names are lowercase (SQL convention)
function createTestRow(metadata: Record<string, unknown>) {
  return {
    chunkid: TEST_CHUNK_ID,
    resourceid: TEST_RESOURCE_ID,
    content: TEST_CONTENT,
    contenthash: TEST_CONTENT_HASH,
    resourcecontenthash: TEST_RESOURCE_CONTENT_HASH,
    tokencount: 5,
    chunkindex: -1,
    totalchunks: -1,
    vector: TEST_EMBEDDING,
    embeddingmodel: TEST_MODEL,
    embeddedat: TEST_DATE.getTime(),
    previouschunkid: '',
    nextchunkid: '',
    ...metadata, // Spread metadata fields at top level (lowercase)
  };
}

// Convenience wrappers for different metadata scenarios
// Note: Keys are lowercase (database column names)
const createTestRowWithDefaultMetadata = () =>
  createTestRow({
    filepath: TEST_FILE_PATH,
    tags: 'test,example',
    type: TEST_DOCUMENTATION_TYPE,
    title: TEST_TITLE,
    headingpath: TEST_HEADING_PATH,
    headinglevel: 2,
    startline: 10,
    endline: 20,
  });

const createTestRowWithMissingValues = () =>
  createTestRow({
    filepath: TEST_FILE_PATH,
    tags: null,
    type: null,
    title: null,
    headingpath: null,
    headinglevel: null,
    startline: null,
    endline: null,
  });

const createTestRowWithCustomMetadata = () =>
  createTestRow({
    author: 'Alice',
    publishedat: TEST_DATE.getTime(),
    version: 2,
    categories: 'tech,docs',
    config: JSON.stringify({ key: 'value' }),
  });

describe('serializeMetadata', () => {
  it('should serialize strings', () => {
    const schema = z.object({ name: z.string() });
    const result = serializeMetadata({ name: 'Alice' }, schema);
    expect(result).toEqual({ name: 'Alice' });
  });

  it('should serialize numbers', () => {
    const schema = z.object({ age: z.number() });
    const result = serializeMetadata({ age: 42 }, schema);
    expect(result).toEqual({ age: 42 });
  });

  it('should serialize arrays to comma-separated strings', () => {
    const schema = z.object({ tags: z.array(z.string()) });
    const result = serializeMetadata({ tags: ['a', 'b', 'c'] }, schema);
    expect(result).toEqual({ tags: 'a,b,c' });
  });

  it('should serialize empty arrays to empty string', () => {
    const schema = z.object({ tags: z.array(z.string()) });
    const result = serializeMetadata({ tags: [] }, schema);
    expect(result).toEqual({ tags: '' });
  });

  it('should serialize dates to Unix timestamps', () => {
    const schema = z.object({ createdAt: z.date() });
    const result = serializeMetadata({ createdAt: TEST_DATE }, schema);
    expect(result).toEqual({ createdat: TEST_DATE.getTime() });
  });

  it('should serialize objects to JSON strings', () => {
    const schema = z.object({ config: z.object({ key: z.string() }) });
    const result = serializeMetadata({ config: { key: 'value' } }, schema);
    expect(result).toEqual({ config: JSON.stringify({ key: 'value' }) });
  });

  it('should serialize booleans to numbers', () => {
    const schema = z.object({ active: z.boolean() });
    const result = serializeMetadata({ active: true }, schema);
    expect(result).toEqual({ active: 1 });
  });
});

describe('deserializeMetadata', () => {
  it('should deserialize strings', () => {
    const schema = z.object({ name: z.string() });
    const result = deserializeMetadata({ name: 'Alice' }, schema);
    expect(result).toEqual({ name: 'Alice' });
  });

  it('should deserialize numbers', () => {
    const schema = z.object({ age: z.number() });
    const result = deserializeMetadata({ age: 42 }, schema);
    expect(result).toEqual({ age: 42 });
  });

  it('should deserialize comma-separated strings to arrays', () => {
    const schema = z.object({ tags: z.array(z.string()) });
    const result = deserializeMetadata({ tags: 'a,b,c' }, schema);
    expect(result).toEqual({ tags: ['a', 'b', 'c'] });
  });

  it('should deserialize Unix timestamps to dates', () => {
    const schema = z.object({ createdAt: z.date() });
    const result = deserializeMetadata({ createdat: TEST_DATE.getTime() }, schema);
    expect(result).toEqual({ createdAt: TEST_DATE });
  });

  it('should deserialize JSON strings to objects', () => {
    const schema = z.object({ config: z.object({ key: z.string() }) });
    const result = deserializeMetadata({ config: JSON.stringify({ key: 'value' }) }, schema);
    expect(result).toEqual({ config: { key: 'value' } });
  });

  it('should deserialize numbers to booleans', () => {
    const schema = z.object({ active: z.boolean() });
    const result = deserializeMetadata({ active: 1 }, schema);
    expect(result).toEqual({ active: true });
  });
});

describe('a value and its column', () => {
  it.each([
    ['an array of objects', z.array(z.object({ id: z.number() })), [{ id: 1 }, { id: 2 }], '[{"id":1},{"id":2}]'],
    ['an array of text that starts like JSON', z.array(z.string()), ['[draft', 'final'], '[draft,final'],
    ['an enum', z.enum(['draft', 'final']), 'final', 'final'],
    ['a false boolean', z.boolean(), false, 0],
    ['a union, which has no column type of its own', z.union([z.string(), z.number()]), 'text', '"text"'],
    ['a record, which has none either', z.record(z.string(), z.number()), { a: 1 }, '{"a":1}'],
  ])('%s is stored and read back', (_what, field, value, stored) => {
    const schema = z.object({ field });
    expect(serializeMetadata({ field: value }, schema)).toEqual({ field: stored });
    expect(deserializeMetadata({ field: stored }, schema)).toEqual({ field: value });
  });

  it.each([
    ['text that is not JSON', 'plain text'],
  ])('a column of no modelled type gives back %s as it is', (_what, stored) => {
    expect(deserializeMetadata({ field: stored }, z.object({ field: z.union([z.string(), z.number()]) }))).toEqual({ field: stored });
  });

  it.each([
    ['text', z.string(), 5],
    ['a number', z.number(), 'five'],
    ['a number', z.number(), Number.POSITIVE_INFINITY],
    ['a bigint', z.bigint(), 1.5],
    ['a bigint, being too large to be exact', z.bigint(), 1e21],
    ['a date', z.date(), 'soon'],
    ['a date, being a year that would be read as milliseconds', z.date(), 2025],
    ['an invalid date', z.date(), new Date(Number.NaN)],
    ['an array', z.array(z.string()), 'a,b'],
    ['a boolean', z.boolean(), 'true'],
    ['an enum', z.enum(['a']), true],
    ['an enum, being no member', z.enum(['p', 'q']), 'zzz'],
    ['an enum with a fallback, being no member', z.enum(['p', 'q']).catch('p'), 'zzz'],
    ['a literal', z.literal('a'), 'zzz'],
    ['an array of numbers', z.array(z.number()), ['a', 'b']],
    ['an array of dates', z.array(z.date()), ['2025-01-01', 'soon']],
    ['an object', z.object({ k: z.string() }), { k: 5 }],
    ['a union', z.union([z.string(), z.number()]), [true]],
    ['a refinement', z.number().max(3), 5],
    ['Zod 4\'s idea of an enum', z4.enum(['p']) as unknown as ZodTypeAny, 'zzz'],
    ['a schema that throws', z.string().refine(() => { throw new Error('no answer'); }), 'a'],
    ['a schema that has to be awaited', z.string().refine(() => Promise.resolve(true)), 'a'],
  ])('a value that does not fit %s is stored as missing', (_what, field, value) => {
    expect(serializeMetadata({ field: value }, z.object({ field }))).toEqual({ field: null });
  });

  it.each([
    ['text', z.string(), 5],
    ['a number', z.number(), 'five'],
    ['a date', z.date(), 'today'],
    ['an array', z.array(z.string()), 5],
    ['an object', z.object({}), 5],
  ])('a column that does not hold %s is read as missing, never as an invented value', (_what, field, stored) => {
    expect(deserializeMetadata({ field: stored }, z.object({ field }))).toEqual({});
    expect(deserializeMetadata({ field: stored }, z.object({ field: field.optional() }))).toEqual({});
  });
});

enum Level { Low, High }

/** One field of each type, with the present values a stand-in for "missing" would be mistaken for. */
const FIELD_TYPES: ReadonlyArray<{ type: string; field: ZodTypeAny; present: readonly unknown[] }> = [
  { type: 'string', field: z.string(), present: ['', 'null', 'text'] },
  { type: 'number', field: z.number(), present: [0, -1, 1.5] },
  { type: 'bigint', field: z.bigint(), present: [0n, -1n, 9_007_199_254_740_993n] },
  { type: 'boolean', field: z.boolean(), present: [false, true] },
  { type: 'date', field: z.date(), present: [new Date(0), new Date(-1), TEST_DATE] },
  { type: 'enum', field: z.enum(['', 'draft']), present: ['', 'draft'] },
  { type: 'numeric enum', field: z.nativeEnum(Level), present: [Level.Low, Level.High] },
  { type: 'array of text', field: z.array(z.string()), present: [[], [''], ['a', 'b'], ['a, b', 'say "c"'], ['[1]']] },
  { type: 'array of numbers', field: z.array(z.number()), present: [[], [0], [1, 2]] },
  { type: 'object', field: z.object({ key: z.string().optional() }), present: [{}, { key: '' }] },
  { type: 'union', field: z.union([z.string(), z.number()]), present: ['', '7', 7, 0] },
  { type: 'array of bigints', field: z.array(z.bigint()), present: [[], [0n], [1n, 9_007_199_254_740_993n]] },
  { type: 'array of dates', field: z.array(z.date()), present: [[], [TEST_DATE, new Date(-1)]] },
  { type: 'object of bigint and date', field: z.object({ id: z.bigint(), at: z.date() }), present: [{ id: 1n, at: TEST_DATE }] },
  { type: 'bigint literal', field: z.literal(5n), present: [5n] },
  { type: 'union with a date', field: z.union([z.string(), z.date()]), present: [TEST_DATE, TEST_DATE.toISOString()] },
];

/** What `metadata` reads back as, checked against its own schema. */
function roundTrip(field: ZodTypeAny, metadata: Record<string, unknown>): Record<string, unknown> {
  const schema = z.object({ field });
  const restored = deserializeMetadata(serializeMetadata(metadata, schema), schema);
  expect(schema.safeParse(restored).error?.issues).toBeUndefined();
  return restored;
}

/** Every wrapper Zod puts around a type, none of which changes what a document holds. */
const WRAPPERS: ReadonlyArray<[string, (field: ZodTypeAny) => ZodTypeAny]> = [
  ['refine', (field) => field.refine(() => true)],
  ['transform', (field) => field.transform((value: unknown) => value)],
  ['preprocess', (field) => z.preprocess((value) => value, field)],
  ['pipe', (field) => field.pipe(z.any())],
  ['brand', (field) => field.brand('b')],
  ['readonly', (field) => field.readonly()],
  ['catch', (field) => field.catch(null)],
  ['lazy', (field) => z.lazy(() => field)],
  ['several at once', (field) => field.refine(() => true).optional().readonly().default(null).brand('b')],
];

/** The same wrappers from Zod 4, whose types an adopter may pass. */
const WRAPPERS_4: ReadonlyArray<[string, (field: z4.ZodType) => z4.ZodType]> = [
  ['refine', (field) => field.refine(() => true)],
  ['transform', (field) => field.transform((value: unknown) => value)],
  ['preprocess', (field) => z4.preprocess((value) => value, field)],
  ['pipe', (field) => field.pipe(z4.any())],
  ['readonly', (field) => field.readonly()],
  ['catch', (field) => field.catch(null)],
  ['lazy', (field) => z4.lazy(() => field)],
  ['prefault', (field) => field.prefault(null)],
];

describe('a wrapped type is stored as the type itself', () => {
  it.each(WRAPPERS)('under %s', (_wrapper, wrap) => {
    expect(serializeMetadata({ field: TEST_DATE }, z.object({ field: wrap(z.date()) }))).toEqual({ field: TEST_DATE.getTime() });
    expect(roundTrip(wrap(z.date()), { field: TEST_DATE })).toEqual({ field: TEST_DATE });
    expect(roundTrip(wrap(z.bigint()), { field: 5n })).toEqual({ field: 5n });
  });

  it.each(WRAPPERS_4)('under Zod 4 %s', (_wrapper, wrap) => {
    const schema = z4.object({ date: wrap(z4.date()), big: wrap(z4.bigint()) }) as unknown as ZodObject<ZodRawShape>;
    const stored = serializeMetadata({ date: TEST_DATE, big: 5n }, schema);
    expect(stored).toEqual({ date: TEST_DATE.getTime(), big: '5' });
    expect(deserializeMetadata(stored, schema)).toEqual({ date: TEST_DATE, big: 5n });
  });
});

describe('a date a document gives as text', () => {
  it.each([z.date(), z.coerce.date(), z.date().optional()])('is stored as that date', (field) => {
    expect(roundTrip(field, { field: '2025-01-01' })).toEqual({ field: TEST_DATE });
  });

  it.each([
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['2025-01-01T10:00', '2025-01-01T10:00:00.000Z'],
    ['2025-01-01T10:00:30.25', '2025-01-01T10:00:30.250Z'],
    ['2025-01-01T10:00:00Z', '2025-01-01T10:00:00.000Z'],
    ['2025-01-01T10:00:00+01:00', '2025-01-01T09:00:00.000Z'],
  ])('%s is %s on a machine in any time zone', (text, utc) => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(serializeMetadata({ field: text }, z.object({ field: z.date() }))).toEqual({ field: Date.parse(utc) });
    vi.unstubAllEnvs();
  });

  it.each(['2025-02-30', '2025-02-30T10:00Z', '2025-13-01', '2025-01-01T25:00', '2023-02-29', 'Sprint 3', '2025', '01/02/2025', ' 2025-01-01'])(
    '%s is no date, to a coercing schema either',
    (text) => {
      const schema = z.object({ plain: z.date(), coerced: z.coerce.date(), list: z.array(z.coerce.date()) });
      expect(serializeMetadata({ plain: text, coerced: text, list: [text] }, schema)).toEqual({ plain: null, coerced: null, list: null });
    },
  );

  it.each<[string, ZodTypeAny, unknown, unknown]>([
    ['a list', z.array(z.date()), ['2025-01-01'], [TEST_DATE]],
    ['an object', z.object({ at: z.date().optional(), note: z.string() }), { at: '2025-01-01', note: '2025-01-01' }, { at: TEST_DATE, note: '2025-01-01' }],
    ['a record', z.record(z.string(), z.date()), { at: '2025-01-01' }, { at: TEST_DATE }],
    ['an intersection', z.intersection(z.object({ at: z.date() }), z.object({ k: z.string() })), { at: '2025-01-01', k: '' }, { at: TEST_DATE, k: '' }],
    ['a tuple', z.tuple([z.string(), z.date()]), ['2025-01-01', '2025-01-01'], ['2025-01-01', TEST_DATE]],
    ['a union, whose first fitting member decides', z.array(z.union([z.number(), z.date(), z.string()])), ['2025-01-01', 'soon'], [TEST_DATE, 'soon']],
  ])('is stored as that date in %s', (_where, field, given, stored) => {
    expect(roundTrip(field, { field: given })).toEqual({ field: stored });
  });
});

describe('a value the schema converts', () => {
  it.each<[string, ZodTypeAny, unknown, unknown]>([
    ['a whole number, which is how Markdown gives a bigint', z.bigint(), 5, 5n],
    ['text for z.coerce.number()', z.coerce.number(), '5', 5],
    ['a number for z.coerce.string()', z.array(z.coerce.string()), [5], ['5']],
  ])('is stored converted: %s', (_what, field, given, stored) => {
    expect(roundTrip(field, { field: given })).toEqual({ field: stored });
  });

  it('is left alone where an object has a key the schema does not name', () => {
    expect(roundTrip(z.object({ k: z.string() }), { field: { k: 'a', constructor: 'b' } })).toEqual({ field: { k: 'a', constructor: 'b' } });
  });
});

describe('a schema that cannot be asked about a missing value', () => {
  it('leaves the field out', () => {
    const field = z.string().optional().transform((value) => (value as string).trim());
    expect(deserializeMetadata({ field: null }, z.object({ field }))).toEqual({});
  });
});

describe('a missing field and a present one', () => {
  describe.each(FIELD_TYPES)('$type', ({ field, present }) => {
    it('missing reads back as missing, optional or with a default', () => {
      expect(roundTrip(field.optional(), {})).toEqual({});
      expect(roundTrip(field.default(present[0]), {})).toEqual({});
    });

    it('a present value reads back unchanged under every wrapper', () => {
      for (const value of present) {
        for (const wrapped of [field, field.optional(), field.nullable(), field.default(present[0])]) {
          expect(roundTrip(wrapped, { field: value })).toEqual({ field: value });
        }
      }
    });

    it('null reads back as null, or as missing where the schema takes both', () => {
      expect(roundTrip(field.nullable(), { field: null })).toEqual({ field: null });
      expect(roundTrip(field.nullish(), { field: null })).toEqual({});
    });
  });
});

describe('chunkToLanceRow (generic)', () => {
  it('should convert chunk with default metadata to LanceDB row', () => {
    const chunk: CoreRAGChunk & { filePath: string; tags?: string[]; type?: string; title?: string } = {
      chunkId: TEST_CHUNK_ID,
      resourceId: TEST_RESOURCE_ID,
      content: TEST_CONTENT,
      contentHash: TEST_CONTENT_HASH,
      tokenCount: 5,
      embedding: TEST_EMBEDDING,
      embeddingModel: TEST_MODEL,
      embeddedAt: TEST_DATE,
      filePath: TEST_FILE_PATH,
      tags: ['test', 'example'],
      type: TEST_DOCUMENTATION_TYPE,
      title: TEST_TITLE,
    };

    const row = chunkToLanceRow(chunk, TEST_RESOURCE_CONTENT_HASH, DefaultRAGMetadataSchema);

    // Core fields are lowercase
    expect(row.chunkid).toBe(TEST_CHUNK_ID);
    expect(row.resourceid).toBe(TEST_RESOURCE_ID);
    expect(row.content).toBe(TEST_CONTENT);
    expect(row.contenthash).toBe(TEST_CONTENT_HASH);
    expect(row.resourcecontenthash).toBe(TEST_RESOURCE_CONTENT_HASH);
    expect(row.vector).toEqual(TEST_EMBEDDING);
    expect(row.embeddingmodel).toBe(TEST_MODEL);
    expect(row.embeddedat).toBe(TEST_DATE.getTime());
    // Metadata fields are now at top level with lowercase column names
    expect(row['filepath']).toBe(TEST_FILE_PATH);
    expect(row['tags']).toBe('test,example');
    expect(row['type']).toBe(TEST_DOCUMENTATION_TYPE);
    expect(row['title']).toBe(TEST_TITLE);
  });

  it('stores every missing metadata field as null', () => {
    const chunk: CoreRAGChunk & DefaultRAGMetadata = {
      chunkId: TEST_CHUNK_ID,
      resourceId: TEST_RESOURCE_ID,
      content: TEST_CONTENT,
      contentHash: TEST_CONTENT_HASH,
      tokenCount: 5,
      embedding: TEST_EMBEDDING,
      embeddingModel: TEST_MODEL,
      embeddedAt: TEST_DATE,
      filePath: TEST_FILE_PATH,
    };

    const row = chunkToLanceRow(chunk, TEST_RESOURCE_CONTENT_HASH, DefaultRAGMetadataSchema);

    // Metadata fields are now at top level with lowercase column names
    expect(row).toMatchObject({ tags: null, type: null, title: null, headinglevel: null, startline: null, endline: null });
  });

  it('should serialize custom metadata types', () => {
    const chunk = createTestChunkWithCustomMetadata();
    const row = chunkToLanceRow(chunk, TEST_RESOURCE_CONTENT_HASH, CustomMetadataSchema);

    // Metadata fields are now at top level with lowercase column names
    expect(row['author']).toBe('Alice');
    expect(row['publishedat']).toBe(TEST_DATE.getTime());
    expect(row['version']).toBe(2);
    expect(row['categories']).toBe('tech,docs');
    expect(row['config']).toBe(JSON.stringify({ key: 'value' }));
  });
});

describe('lanceRowToChunk (generic)', () => {
  it('should convert LanceDB row to chunk with default metadata', () => {
    const row = createTestRowWithDefaultMetadata();
    const chunk = lanceRowToChunk(row, DefaultRAGMetadataSchema);

    expect(chunk.chunkId).toBe(TEST_CHUNK_ID);
    expect(chunk.embedding).toEqual(TEST_EMBEDDING);
    expect(chunk.embeddedAt).toEqual(TEST_DATE);
    expect(chunk['filePath']).toBe(TEST_FILE_PATH);
    expect(chunk['tags']).toEqual(['test', 'example']);
    expect(chunk['type']).toBe(TEST_DOCUMENTATION_TYPE);
    expect(chunk['title']).toBe(TEST_TITLE);
    expect(chunk['headingPath']).toBe(TEST_HEADING_PATH);
    expect(chunk['headingLevel']).toBe(2);
    expect(chunk['startLine']).toBe(10);
    expect(chunk['endLine']).toBe(20);
  });

  it('leaves out every field whose column is null', () => {
    const row = createTestRowWithMissingValues();
    const chunk = lanceRowToChunk(row, DefaultRAGMetadataSchema);

    expect(chunk['filePath']).toBe(TEST_FILE_PATH);
    expect(chunk['tags']).toBeUndefined();
    expect(chunk['type']).toBeUndefined();
    expect(chunk['title']).toBeUndefined();
    expect(chunk['headingPath']).toBeUndefined();
    expect(chunk['headingLevel']).toBeUndefined();
    expect(chunk['startLine']).toBeUndefined();
    expect(chunk['endLine']).toBeUndefined();
  });

  it.each([
    [0, 1],
    [1, 0.5],
    [3, 0.25],
  ])('scores a search result at distance %d as %d', (distance, score) => {
    const chunk = lanceRowToChunk({ ...createTestRowWithDefaultMetadata(), _distance: distance }, DefaultRAGMetadataSchema);
    expect(chunk).toMatchObject({ _distance: distance, score });
    expect(lanceRowToChunk(createTestRowWithDefaultMetadata(), DefaultRAGMetadataSchema)).not.toHaveProperty('score');
  });

  it('should deserialize custom metadata types', () => {
    const row = createTestRowWithCustomMetadata();
    const chunk = lanceRowToChunk(row, CustomMetadataSchema);

    expect(chunk['author']).toBe('Alice');
    expect(chunk['publishedAt']).toEqual(TEST_DATE);
    expect(chunk['version']).toBe(2);
    expect(chunk['categories']).toEqual(['tech', 'docs']);
    expect(chunk['config']).toEqual({ key: 'value' });
  });
});

describe('round-trip serialization', () => {
  it('should preserve all data through serialize → deserialize cycle (default metadata)', () => {
    const original = {
      filePath: TEST_FILE_PATH,
      tags: ['test', 'example'],
      type: 'documentation',
      title: TEST_TITLE,
      headingPath: TEST_HEADING_PATH,
      headingLevel: 2,
      startLine: 10,
      endLine: 20,
    };

    const serialized = serializeMetadata(original, DefaultRAGMetadataSchema);
    const deserialized = deserializeMetadata(serialized, DefaultRAGMetadataSchema);

    expect(deserialized).toEqual(original);
  });

  it('should preserve optional fields as undefined through round-trip', () => {
    const original = {
      filePath: TEST_FILE_PATH,
      // All optional fields omitted
    };

    const serialized = serializeMetadata(original, DefaultRAGMetadataSchema);
    const deserialized = deserializeMetadata(serialized, DefaultRAGMetadataSchema);

    expect(deserialized).toEqual({ filePath: TEST_FILE_PATH });
    // Access via index signature for optional fields
    const metadata = deserialized as Record<string, unknown>;
    expect(metadata['tags']).toBeUndefined();
    expect(metadata['type']).toBeUndefined();
    expect(metadata['title']).toBeUndefined();
    expect(metadata['headingPath']).toBeUndefined();
    expect(metadata['headingLevel']).toBeUndefined();
  });

  it('should preserve custom metadata through round-trip', () => {
    const ExtendedMetadataSchema = CustomMetadataSchema.extend({
      isPublic: z.boolean().optional(),
    });

    const original = {
      author: 'Alice',
      publishedAt: TEST_DATE,
      version: 2,
      categories: ['tech', 'docs'],
      config: { key: 'value' },
      isPublic: true,
    };

    const serialized = serializeMetadata(original, ExtendedMetadataSchema);
    const deserialized = deserializeMetadata(serialized, ExtendedMetadataSchema);

    expect(deserialized).toEqual(original);
  });

  it('should preserve full chunk through chunkToLanceRow → lanceRowToChunk cycle', () => {
    const chunk: CoreRAGChunk & {
      filePath: string;
      tags?: string[];
      type?: string;
      title?: string;
      headingPath?: string;
      headingLevel?: number;
    } = {
      chunkId: TEST_CHUNK_ID,
      resourceId: TEST_RESOURCE_ID,
      content: TEST_CONTENT,
      contentHash: TEST_CONTENT_HASH,
      tokenCount: 5,
      chunkIndex: 2,
      totalChunks: 5,
      embedding: TEST_EMBEDDING,
      embeddingModel: TEST_MODEL,
      embeddedAt: TEST_DATE,
      previousChunkId: 'prev-chunk',
      nextChunkId: 'next-chunk',
      filePath: TEST_FILE_PATH,
      tags: ['test', 'example'],
      type: TEST_DOCUMENTATION_TYPE,
      title: TEST_TITLE,
      headingPath: TEST_HEADING_PATH,
      headingLevel: 2,
    };

    const row = chunkToLanceRow(chunk, TEST_RESOURCE_CONTENT_HASH, DefaultRAGMetadataSchema);
    const restored = lanceRowToChunk(row, DefaultRAGMetadataSchema);

    // Core fields
    expect(restored.chunkId).toBe(chunk.chunkId);
    expect(restored.resourceId).toBe(chunk.resourceId);
    expect(restored.content).toBe(chunk.content);
    expect(restored.contentHash).toBe(chunk.contentHash);
    expect(restored.tokenCount).toBe(chunk.tokenCount);
    expect(restored.chunkIndex).toBe(chunk.chunkIndex);
    expect(restored.totalChunks).toBe(chunk.totalChunks);
    expect(restored.embedding).toEqual(chunk.embedding);
    expect(restored.embeddingModel).toBe(chunk.embeddingModel);
    expect(restored.embeddedAt).toEqual(chunk.embeddedAt);
    expect(restored.previousChunkId).toBe(chunk.previousChunkId);
    expect(restored.nextChunkId).toBe(chunk.nextChunkId);

    // Metadata fields
    expect(restored.filePath).toBe(chunk.filePath);
    expect(restored.tags).toEqual(chunk.tags);
    expect(restored.type).toBe(chunk.type);
    expect(restored.title).toBe(chunk.title);
    expect(restored.headingPath).toBe(chunk.headingPath);
    expect(restored.headingLevel).toBe(chunk.headingLevel);
  });

  it('should deserialize sentinel values (-1) for chunkIndex and totalChunks as undefined', () => {
    const row = createTestRowWithDefaultMetadata();
    // Simulate row with sentinel values for chunk position
    const rowWithSentinels = { ...row, chunkindex: -1, totalchunks: -1 };
    const chunk = lanceRowToChunk(rowWithSentinels, DefaultRAGMetadataSchema);

    expect(chunk.chunkIndex).toBeUndefined();
    expect(chunk.totalChunks).toBeUndefined();
  });

  it('should not allow custom metadata to overwrite core chunk fields', () => {
    // Schema that collides with core field names (chunkindex, totalchunks)
    const CollidingSchema = z.object({
      chunkindex: z.number().optional(),
      totalchunks: z.number().optional(),
    });

    const chunk: CoreRAGChunk & { chunkindex?: number; totalchunks?: number } = {
      chunkId: TEST_CHUNK_ID,
      resourceId: TEST_RESOURCE_ID,
      content: TEST_CONTENT,
      contentHash: TEST_CONTENT_HASH,
      tokenCount: 5,
      chunkIndex: 5,
      totalChunks: 10,
      embedding: TEST_EMBEDDING,
      embeddingModel: TEST_MODEL,
      embeddedAt: TEST_DATE,
      // User does NOT set these metadata fields — they are undefined,
      // so serializeMetadata stores them as null
    };

    const row = chunkToLanceRow(chunk, TEST_RESOURCE_CONTENT_HASH, CollidingSchema);

    // Core values (5 and 10) must win over metadata nulls
    expect(row.chunkindex).toBe(5);
    expect(row.totalchunks).toBe(10);
  });
});
