/**
 * Why LanceDB failed a read of the chunk table, decided at the cause rather
 * than from LanceDB's message — every LanceDB failure is the same
 * `GenericFailure`, so the message is all it offers. Each cause has its own
 * remedy, and a wrong one costs the operator their data or their time:
 *
 * - a file or directory the OS will not let this process read: fix its
 *   permissions. Removing the database fails on the same files.
 * - a table whose columns are not the ones this provider writes (another
 *   tool's table, a build with another metadata schema or embedding model):
 *   remove it and index again.
 * - otherwise, damaged files: remove it and index again.
 */

import type { Dirent } from 'node:fs';

import { fsFaultOf, RAG_DATABASE_UNREADABLE_CODE, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { outside } from '@vibe-agent-toolkit/utils/io';
import type { ZodObject, ZodRawShape } from 'zod';

import { DOCUMENTS_TABLE_NAME, TABLE_NAME } from './database-directory.js';
import type { RagField, RagTable } from './lancedb-primitives.js';
import { type HeldKinds, misreading } from './metadata-type.js';
import { metadataColumns, type LanceDBRow } from './schema.js';

/** The core columns every chunk row this provider writes carries (`chunkToLanceRow`). */
const CORE_CHUNK_COLUMNS = [
  'vector', 'chunkid', 'resourceid', 'content', 'contenthash', 'tokencount', 'chunkindex', 'totalchunks',
  'embeddingmodel', 'embeddedat', 'previouschunkid', 'nextchunkid', 'resourcecontenthash',
] as const satisfies ReadonlyArray<keyof LanceDBRow>;

/** The core columns of a document record (`createDocumentRecord`). */
const CORE_DOCUMENT_COLUMNS = ['resourceid', 'filepath', 'content', 'contenthash', 'tokencount', 'totalchunks', 'indexedat'] as const;

/** What this provider expects of the chunk table it reads. */
export interface ChunkTableShape {
  readonly dbPath: string;
  readonly metadataSchema: ZodObject<ZodRawShape>;
  /** The embedding model's vector length. */
  readonly dimensions: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RefusedPath {
  readonly path: string;
  readonly errno: string;
}

function permissionRefusal(path: string, error: unknown): RefusedPath | undefined {
  const fault = fsFaultOf(error);
  return fault?.faultClass === 'refused' ? { path, errno: fault.errno } : undefined;
}

function refusedFile(path: string): RefusedPath | undefined {
  try {
    outside.accessSync('operatorPath', path, ['read']);
    return undefined;
  } catch (error) {
    return permissionRefusal(path, error);
  }
}

/** The first entry under `dir` (or `dir` itself) the OS will not let this process list or read. */
function firstRefusedPath(dir: string): RefusedPath | undefined {
  let entries: Dirent[];
  try {
    entries = outside.readdirSync('operatorPath', dir, { withFileTypes: true });
  } catch (error) {
    return permissionRefusal(dir, error);
  }
  for (const entry of entries) {
    // LanceDB writes no links into a table, and what one names is not the table's to judge.
    if (entry.isSymbolicLink()) continue;
    const path = safePath.join(dir, entry.name);
    let refused: RefusedPath | undefined;
    if (entry.isDirectory()) refused = firstRefusedPath(path);
    else if (entry.isFile()) refused = refusedFile(path);
    if (refused) return refused;
  }
  return undefined;
}

/** The table's columns as its schema reports them, or why the schema would not read. */
type StoredColumns = { readonly fields: readonly RagField[] } | { readonly schemaError: unknown };

async function storedColumns(table: RagTable): Promise<StoredColumns> {
  try {
    return { fields: await table.fields() };
  } catch (schemaError) {
    return { schemaError };
  }
}

/** How a table that does not store a missing field as null is described in a refusal. */
const STAND_IN_VALUES = 'it does not mark missing metadata, so a stand-in value for it (an empty text, -1, false) would read as a real one';

/** What a column says it holds, as this build writes it; `null` when it says nothing, or in another build's way. */
function heldBy({ holds }: RagField): HeldKinds | null {
  try {
    return holds === null ? null : (JSON.parse(holds) as HeldKinds);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

/**
 * How the metadata columns a table has differ from what `schema` stores in them. Not from their Arrow types,
 * which a date shares with a boolean, and text with a bigint. A column only one side has is no difference
 * here, nor is one of `core`, which a metadata field of the same name never writes.
 */
function metadataDifferences(fields: readonly RagField[], schema: ZodObject<ZodRawShape>, core: readonly string[]): string[] {
  const { holds } = metadataColumns(schema);
  const shared = fields.filter(({ name }) => !core.includes(name) && holds[name] !== undefined);
  const changed = shared.flatMap((field) => {
    const difference = misreading(heldBy(field) ?? {}, JSON.parse(holds[field.name] ?? '{}') as HeldKinds);
    return difference === undefined ? [] : [`its '${field.name}' column holds ${difference}`];
  });
  return shared.some((field) => heldBy(field) === null) ? [...changed, STAND_IN_VALUES] : changed;
}

/**
 * The refusal for a documents table whose metadata would be misread or lost; undefined when it would not.
 */
export function documentsTableRefusal(dbPath: string, fields: readonly RagField[], schema: ZodObject<ZodRawShape>): VatError | undefined {
  const differences = metadataDifferences(fields, schema, CORE_DOCUMENT_COLUMNS);
  return differences.length === 0 ? undefined : notThisBuilds(`The '${DOCUMENTS_TABLE_NAME}' table at ${dbPath}`, differences);
}

function notThisBuilds(table: string, differences: readonly string[], cause?: unknown): VatError {
  return new VatError(
    RAG_DATABASE_UNREADABLE_CODE,
    `${table} is not one this build of vat rag index writes: ${differences.join('; ')}. ` +
      'Another tool, an earlier build, or a build with another metadata schema or embedding model, wrote it. Remove the database (vat rag clear) and index again.',
    cause === undefined ? undefined : { cause },
  );
}

/**
 * How the table's stored columns differ from the ones this provider writes.
 *
 * @returns One phrase per difference; empty when they match
 */
function columnDifferences(fields: readonly RagField[], shape: ChunkTableShape): string[] {
  const present = new Set(fields.map((field) => field.name));
  const missing = [...CORE_CHUNK_COLUMNS, ...Object.keys(metadataColumns(shape.metadataSchema).holds)].filter((column) => !present.has(column));
  const differences = missing.length > 0 ? [`it has no ${missing.join(', ')} column${missing.length === 1 ? '' : 's'}`] : [];
  const listSize = fields.find((field) => field.name === 'vector')?.listSize ?? null;
  if (listSize !== null && listSize !== shape.dimensions) {
    differences.push(`its vectors have ${listSize} dimensions and the embedding model makes ${shape.dimensions}`);
  }
  return [...differences, ...metadataDifferences(fields, shape.metadataSchema, CORE_CHUNK_COLUMNS)];
}

/**
 * The refusal for a chunk table whose columns or vector size are not this
 * provider's; undefined when they are. A table of another vector size reads
 * without error, so every verb checks up front, not only after a failed read.
 */
export function foreignTableRefusal(
  shape: ChunkTableShape,
  fields: readonly RagField[],
  cause?: unknown,
): VatError | undefined {
  const differences = columnDifferences(fields, shape);
  return differences.length === 0 ? undefined : notThisBuilds(`The '${TABLE_NAME}' table at ${shape.dbPath}`, differences, cause);
}

/**
 * The refusal for a failed read of the chunk table, naming its cause.
 *
 * @param shape - Where the database is and what this provider expects of it
 * @param cause - What LanceDB threw
 * @param table - The open table, when the failure was a read of one (not the open)
 * @returns A `RAG_DATABASE_UNREADABLE` error whose message says why and what to do
 */
export async function chunkTableReadFailure(shape: ChunkTableShape, cause: unknown, table?: RagTable): Promise<VatError> {
  const where = `The '${TABLE_NAME}' table at ${shape.dbPath}`;
  const refused = firstRefusedPath(safePath.join(shape.dbPath, `${TABLE_NAME}.lance`));
  if (refused) {
    return new VatError(
      RAG_DATABASE_UNREADABLE_CODE,
      `${where} cannot be read: the OS refuses ${refused.path} (${refused.errno}). ` +
        'Fix its permissions and ownership; removing the database would fail on the same files.',
      { cause },
    );
  }
  const stored = table === undefined ? undefined : await storedColumns(table);
  const foreign = stored !== undefined && 'fields' in stored ? foreignTableRefusal(shape, stored.fields, cause) : undefined;
  if (foreign) return foreign;
  const schemaFailure = stored !== undefined && 'schemaError' in stored ? ` (its schema will not read either: ${messageOf(stored.schemaError)})` : '';
  return new VatError(
    RAG_DATABASE_UNREADABLE_CODE,
    `${where} cannot be read (its files are damaged): ${messageOf(cause)}${schemaFailure}. ` +
      'Remove the database (vat rag clear) and index again.',
    { cause },
  );
}

export const __internal = { CORE_CHUNK_COLUMNS, CORE_DOCUMENT_COLUMNS } as const;
