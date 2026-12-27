/**
 * LanceDB schema mapping
 *
 * Converts between RAGChunk and LanceDB row format with generic metadata support.
 * Uses duck typing for Zod v3/v4 compatibility.
 */

import type { CoreRAGChunk, DefaultRAGMetadata } from '@vibe-agent-toolkit/rag';
import { getZodTypeName, ZodTypeNames } from '@vibe-agent-toolkit/utils';
import type { ZodObject, ZodRawShape, ZodTypeAny } from 'zod';

import type { TableColumns } from './lancedb-primitives.js';

/**
 * Helper type: Serializes metadata to Arrow-compatible types with lowercase keys
 *
 * - Keys → lowercase (SQL convention)
 * - Array<T> → string (comma-separated)
 * - Date → number (Unix timestamp)
 * - Object → string (JSON)
 * - Missing field → null, in a column of any type
 */
export type SerializedMetadata<T extends Record<string, unknown>> = {
  [K in keyof T as Lowercase<string & K>]: (T[K] extends Array<infer _U>
    ? string
    : T[K] extends Date
      ? number
      : T[K] extends object
        ? string
        : T[K] extends string | undefined
          ? string
          : T[K] extends number | undefined
            ? number
            : T[K]) | null;
};

/**
 * LanceDB row format (generic over metadata type)
 *
 * LanceDB stores data in Apache Arrow format with specific type requirements.
 * Custom metadata fields are stored as top-level columns for efficient filtering.
 *
 * BREAKING CHANGE v0.2.0: All column names are now lowercase (SQL convention).
 * BREAKING CHANGE v0.1.8: Metadata is now flattened to top-level columns instead of
 * nested under a `metadata` struct. This enables scale-efficient filtering on
 * indexes with 1000+ chunks.
 *
 * @template TMetadata - Custom metadata type (fields stored as top-level columns with lowercase names)
 */
export type LanceDBRow<TMetadata extends Record<string, unknown> = DefaultRAGMetadata> = {
  // Required by LanceDB for vector search
  vector: number[];

  // CoreRAGChunk fields (lowercase column names)
  chunkid: string;
  resourceid: string;
  content: string;
  contenthash: string;
  tokencount: number;
  chunkindex: number;
  totalchunks: number;
  embeddingmodel: string;
  embeddedat: number; // Unix timestamp
  previouschunkid: string; // Empty string sentinel
  nextchunkid: string; // Empty string sentinel

  // Resource content hash (for change detection)
  resourcecontenthash: string;

  // Vector search result fields (optional, only present in query results)
  _distance?: number; // Distance metric from LanceDB vector search
} & SerializedMetadata<TMetadata>; // Metadata fields spread at top level (lowercase)

/** What a metadata column holds; `null` is a field the document does not have. */
type ColumnValue = string | number | null;

/** How one Zod type is held in a column. */
interface ColumnFormat {
  /** What a table is told the column holds. Two formats that misread each other's values never share a name. */
  readonly holds: string;
  /** A value of the column's type, which LanceDB infers that type from. */
  readonly sample: string | number;
  /** The stored form of a value; `null` when the value is not of the type. */
  readonly store: (value: unknown) => ColumnValue;
  readonly read: (stored: never, type: ZodTypeAny) => unknown;
}

const BIGINT_TAG = 'vat:bigint';
const DATE_TAG = 'vat:date';

/** JSON text of a value, in which a bigint and a date, wherever they are, say what they are: JSON has neither. */
export function toJson(value: unknown): string | undefined {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
    // `item` is a date's own JSON text by now; the date is still in `this`.
    if (this[key] instanceof Date && item !== null) return { [DATE_TAG]: item };
    return typeof item === 'bigint' ? { [BIGINT_TAG]: String(item) } : item;
  });
}

function fromJson(text: string): unknown {
  return JSON.parse(text, (_key, item: unknown) => {
    if (typeof item !== 'object' || item === null) return item;
    const { [BIGINT_TAG]: integer, [DATE_TAG]: date } = item as Record<string, unknown>;
    if (typeof integer === 'string') return BigInt(integer);
    return typeof date === 'string' ? new Date(date) : item;
  });
}

/**
 * Comma-joined text when that reads back as the same list, else JSON: a list of anything
 * but text, or one whose items hold a comma or are empty.
 */
function storeArray(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const json = toJson(value);
  const joined = value.join(',');
  return toJson(readArray(joined)) === json ? joined : (json ?? null);
}

function readArray(stored: string): unknown[] {
  if (stored === '') return [];
  // A comma-joined list whose first item begins with `[` is the one `[`-led text that is not
  // JSON. JSON.parse throws nothing but SyntaxError, so anything else here is a bug.
  if (stored.startsWith('[')) {
    try {
      return fromJson(stored) as unknown[];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return stored.split(',');
}

function readJson(stored: string): unknown {
  try {
    return fromJson(stored);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return stored;
  }
}

/** A date, or text `Date` reads as one: Markdown has no other way to give a date. A number says no unit, so it is none. */
function storeDate(value: unknown): number | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

const STRING_FORMAT: ColumnFormat = {
  holds: 'string',
  sample: '',
  store: (value) => (typeof value === 'string' ? value : null),
  read: (stored: string) => stored,
};

const ENUM_FORMAT: ColumnFormat = {
  ...STRING_FORMAT,
  store: (value) => (typeof value === 'string' || typeof value === 'number' ? String(value) : null),
  // The enum itself says whether a member stored as `1` was the text or the number.
  read: (stored: string, type) => (!type.safeParse(stored).success && type.safeParse(Number(stored)).success ? Number(stored) : stored),
};

/** A type with no format of its own (an object, a union, a literal, a record). */
const JSON_FORMAT: ColumnFormat = { holds: 'JSON', sample: '', store: (value) => toJson(value) ?? null, read: readJson };

const COLUMN_FORMATS: ReadonlyMap<string | undefined, ColumnFormat> = new Map<string | undefined, ColumnFormat>([
  [ZodTypeNames.STRING, STRING_FORMAT],
  // Finite only: a row is read through JSON, which has no infinity.
  [ZodTypeNames.NUMBER, { holds: 'number', sample: 0, store: (value) => (Number.isFinite(value) ? (value as number) : null), read: (stored: number) => stored }],
  // As text: a column of numbers holds an integer past 2^53 only nearly. A number past it is already another integer.
  [ZodTypeNames.BIGINT, {
    holds: 'bigint',
    sample: '',
    store: (value) => (typeof value === 'bigint' || Number.isSafeInteger(value) ? String(value) : null),
    read: (stored: string) => BigInt(stored),
  }],
  [ZodTypeNames.BOOLEAN, { holds: 'boolean', sample: 0, store: (value) => (typeof value === 'boolean' ? Number(value) : null), read: (stored: number) => stored === 1 }],
  [ZodTypeNames.DATE, { holds: 'date', sample: 0, store: storeDate, read: (stored: number) => new Date(stored) }],
  [ZodTypeNames.ARRAY, { holds: 'array', sample: '', store: storeArray, read: readArray }],
  [ZodTypeNames.ENUM, ENUM_FORMAT],
  [ZodTypeNames.NATIVENUM, ENUM_FORMAT],
]);

/** The definition of a type that wraps another, in Zod 3 and 4: each names what it wraps by one of these. */
interface WrapperDef {
  readonly innerType?: ZodTypeAny;
  readonly schema?: ZodTypeAny;
  readonly type?: unknown;
  readonly in?: ZodTypeAny;
  readonly out?: ZodTypeAny;
  readonly getter?: () => ZodTypeAny;
}

/** What `zodType` wraps, on the side a document's value goes in; `undefined` when it wraps nothing. */
function wrappedType(zodType: ZodTypeAny): ZodTypeAny | undefined {
  const def = zodType._def as WrapperDef;
  // An array names its item type as a brand names what it wraps, so a brand is known by its name.
  if (getZodTypeName(zodType) === ZodTypeNames.BRANDED) return def.type as ZodTypeAny;
  // Zod 4 writes `preprocess` as a pipe out of a bare function, which has no type of its own.
  const piped = getZodTypeName(def.in) === 'ZodTransform' ? def.out : def.in;
  return def.innerType ?? def.schema ?? piped ?? def.getter?.();
}

/** The type a column holds: `zodType` without its wrappers (optional, a default, a refinement, a brand...). */
export function columnTypeOf(zodType: ZodTypeAny): ZodTypeAny {
  const inner = wrappedType(zodType);
  return inner === undefined ? zodType : columnTypeOf(inner);
}

function columnFormatOf(columnType: ZodTypeAny): ColumnFormat {
  return COLUMN_FORMATS.get(getZodTypeName(columnType)) ?? JSON_FORMAT;
}

/** Whether a field of `zodType` may be `value`. A transform that trips over a missing value has not refused it. */
export function accepts(zodType: ZodTypeAny, value: null | undefined): boolean {
  try {
    return zodType.safeParse(value).success;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return true;
  }
}

/**
 * The stored form of one metadata value: what its column holds, and what a filter compares with.
 *
 * @returns `null` for a missing value, and for one that is not of the type
 */
export function serializeMetadataValue(value: unknown, zodType: ZodTypeAny): ColumnValue {
  return value === undefined || value === null ? null : columnFormatOf(columnTypeOf(zodType)).store(value);
}

/** The value a column's stored form was made from; `undefined` when the document has none. */
function deserializeMetadataValue(stored: ColumnValue | undefined, zodType: ZodTypeAny): unknown {
  if (stored === null || stored === undefined) {
    // A field that takes null but not absence was null; one that takes both reads as absent.
    return !accepts(zodType, undefined) && accepts(zodType, null) ? null : undefined;
  }
  const columnType = columnTypeOf(zodType);
  const { sample, read } = columnFormatOf(columnType);
  return typeof stored === typeof sample ? read(stored as never, columnType) : undefined;
}

/** The metadata columns of a table: a value of each one's type, and what the table is told each holds. */
export function metadataColumns(schema: ZodObject<ZodRawShape>): TableColumns {
  const formats = Object.entries(schema.shape).map(([key, zodType]) => [key.toLowerCase(), columnFormatOf(columnTypeOf(zodType))] as const);
  return {
    samples: Object.fromEntries(formats.map(([name, { sample }]) => [name, sample])),
    holds: Object.fromEntries(formats.map(([name, { holds }]) => [name, holds])),
  };
}

/** The columns of a new table for `record`, whose own values type the columns that are not metadata. */
export function tableColumnsFor(record: Record<string, unknown>, schema: ZodObject<ZodRawShape>): TableColumns {
  const { samples, holds } = metadataColumns(schema);
  return { samples: { ...samples, ...Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) }, holds };
}

/**
 * Serialize metadata object to Arrow-compatible format
 *
 * Uses Zod schema to introspect field types and apply correct serialization.
 */
export function serializeMetadata<TMetadata extends Record<string, unknown>>(
  metadata: TMetadata,
  schema: ZodObject<ZodRawShape>,
): SerializedMetadata<TMetadata> {
  const serialized: Record<string, ColumnValue> = {};

  for (const [key, zodType] of Object.entries(schema.shape)) {
    const value = metadata[key];
    // Lowercase the key for database storage (SQL convention)
    serialized[key.toLowerCase()] = serializeMetadataValue(value, zodType);
  }

  return serialized as SerializedMetadata<TMetadata>;
}

/**
 * Deserialize metadata object from Arrow format to TypeScript types
 *
 * Uses Zod schema to introspect field types and apply correct deserialization.
 */
export function deserializeMetadata<TMetadata extends Record<string, unknown>>(
  serialized: SerializedMetadata<TMetadata>,
  schema: ZodObject<ZodRawShape>,
): TMetadata {
  const metadata: Record<string, unknown> = {};

  for (const [key, zodType] of Object.entries(schema.shape)) {
    // Lookup using lowercase key (database column name)
    const value = serialized[key.toLowerCase() as keyof SerializedMetadata<TMetadata>];
    const deserialized = deserializeMetadataValue(value as ColumnValue | undefined, zodType);
    if (deserialized !== undefined) {
      // Return with original case preserved (camelCase)
      metadata[key] = deserialized;
    }
  }

  return metadata as TMetadata;
}

/**
 * Convert CoreRAGChunk + Metadata to LanceDB row format
 *
 * Generic over metadata type. Uses Zod schema for runtime introspection.
 *
 * BREAKING CHANGE: Metadata fields are now spread at top level instead of
 * nested under `metadata` struct. This enables efficient filtering at scale.
 *
 * @param chunk - Chunk with CoreRAGChunk fields + custom metadata
 * @param resourceContentHash - Hash of the full resource content (for change detection)
 * @param metadataSchema - Zod schema for metadata type
 * @returns LanceDB row with metadata fields at top level
 */
export function chunkToLanceRow<TMetadata extends Record<string, unknown>>(
  chunk: CoreRAGChunk & TMetadata,
  resourceContentHash: string,
  metadataSchema: ZodObject<ZodRawShape>,
): LanceDBRow<TMetadata> {
  // Extract and serialize metadata by collecting all fields from the schema
  const metadata: Record<string, unknown> = {};
  for (const key of Object.keys(metadataSchema.shape)) {
    if (key in chunk) {
      metadata[key] = chunk[key as keyof typeof chunk];
    }
  }

  const serializedMetadata = serializeMetadata(metadata as TMetadata, metadataSchema);

  // Spread metadata first, then core fields override any collisions.
  // This prevents custom metadata schemas that reuse core column names
  // (e.g., chunkindex, totalchunks) from overwriting correctly populated values.
  // Use lowercase for all column names (SQL convention).
  // Type assertion needed: TS cannot verify intersection of explicit props + generic spread
  return {
    ...serializedMetadata,
    vector: chunk.embedding,
    chunkid: chunk.chunkId,
    resourceid: chunk.resourceId,
    content: chunk.content,
    contenthash: chunk.contentHash,
    resourcecontenthash: resourceContentHash,
    tokencount: chunk.tokenCount,
    chunkindex: chunk.chunkIndex ?? -1,
    totalchunks: chunk.totalChunks ?? -1,
    embeddingmodel: chunk.embeddingModel,
    embeddedat: chunk.embeddedAt.getTime(),
    previouschunkid: chunk.previousChunkId ?? '',
    nextchunkid: chunk.nextChunkId ?? '',
  } as LanceDBRow<TMetadata>;
}

/**
 * Convert LanceDB row to CoreRAGChunk + Metadata
 *
 * Generic over metadata type. Uses Zod schema for runtime introspection.
 *
 * BREAKING CHANGE: Metadata fields are now extracted from top level instead of
 * nested `metadata` struct.
 *
 * @param row - LanceDB row with metadata fields at top level
 * @param metadataSchema - Zod schema for metadata type
 * @returns Chunk with CoreRAGChunk fields + custom metadata
 */
export function lanceRowToChunk<TMetadata extends Record<string, unknown>>(
  row: LanceDBRow<TMetadata>,
  metadataSchema: ZodObject<ZodRawShape>,
): CoreRAGChunk & TMetadata {
  // Read from lowercase column names (SQL convention)
  const rowData = row as unknown as Record<string, unknown>;
  const coreChunk: CoreRAGChunk = {
    chunkId: rowData['chunkid'] as string,
    resourceId: rowData['resourceid'] as string,
    content: rowData['content'] as string,
    contentHash: rowData['contenthash'] as string,
    tokenCount: rowData['tokencount'] as number,
    embedding: rowData['vector'] as number[],
    embeddingModel: rowData['embeddingmodel'] as string,
    embeddedAt: new Date(rowData['embeddedat'] as number),
  };

  // Add chunk position fields if present
  const chunkIndex = rowData['chunkindex'] as number;
  if (chunkIndex >= 0) {
    coreChunk.chunkIndex = chunkIndex;
  }
  const totalChunks = rowData['totalchunks'] as number;
  if (totalChunks >= 0) {
    coreChunk.totalChunks = totalChunks;
  }

  // Add optional context fields if present
  const previousChunkId = rowData['previouschunkid'] as string;
  if (previousChunkId && previousChunkId.length > 0) {
    coreChunk.previousChunkId = previousChunkId;
  }
  const nextChunkId = rowData['nextchunkid'] as string;
  if (nextChunkId && nextChunkId.length > 0) {
    coreChunk.nextChunkId = nextChunkId;
  }

  // Add search result metrics if present (from vector search results)
  if (row._distance !== undefined) {
    coreChunk._distance = row._distance;
    // Compute similarity score: score = 1 / (1 + distance)
    // Range: 0-1 where 1 is perfect match, approaches 0 as distance increases
    coreChunk.score = 1 / (1 + row._distance);
  }

  // Extract serialized metadata from top-level row fields
  // Row has lowercase column names, so use lowercase to lookup
  const serializedMetadata: Record<string, ColumnValue> = {};
  for (const key of Object.keys(metadataSchema.shape)) {
    const lowercaseKey = key.toLowerCase();
    if (lowercaseKey in row) {
      serializedMetadata[lowercaseKey] = row[lowercaseKey as keyof typeof row] as ColumnValue;
    }
  }

  // Deserialize metadata
  const metadata = deserializeMetadata(
    serializedMetadata as SerializedMetadata<TMetadata>,
    metadataSchema
  );

  return { ...coreChunk, ...metadata };
}
