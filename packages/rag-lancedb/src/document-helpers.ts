/**
 * Pure logic helpers for document storage and metadata overlay.
 *
 * Extracted from LanceDBRAGProvider to enable direct unit testing
 * without LanceDB dependencies.
 */

import type { CoreRAGChunk, IndexWarning, TokenCounter } from '@vibe-agent-toolkit/rag';
import type { ResourceMetadata } from '@vibe-agent-toolkit/resources';
import type { ZodObject, ZodRawShape } from 'zod';

import type { TableColumns } from './lancedb-primitives.js';
import { accepts, asDeclared, misfitOf, typeLabel } from './metadata-type.js';
import { metadataColumns, serializeMetadata, toJson } from './schema.js';

/**
 * Accumulated document record collected during indexing.
 * Stored to rag_documents table when storeDocuments is enabled.
 */
export interface DocumentRecord {
  resourceid: string;
  filepath: string;
  content: string;
  contenthash: string;
  tokencount: number;
  totalchunks: number;
  indexedat: number;
  [key: string]: string | number | null;
}

/**
 * Overlay custom metadata from resource frontmatter onto enriched RAG chunks.
 *
 * Copies matching frontmatter values (per the metadata schema keys) onto
 * each chunk, producing typed chunks with metadata included.
 *
 * @param ragChunks - Enriched RAG chunks to augment
 * @param frontmatter - Resource frontmatter (may be undefined)
 * @param metadataSchema - Zod schema defining the metadata fields
 * @returns Chunks with metadata overlaid
 */
export function overlayChunkMetadata<TMetadata extends Record<string, unknown>>(
  ragChunks: CoreRAGChunk[],
  frontmatter: Record<string, unknown> | undefined,
  metadataSchema: ZodObject<ZodRawShape>,
): (CoreRAGChunk & TMetadata)[] {
  return ragChunks.map((chunk) => {
    const chunkWithMetadata: Record<string, unknown> = { ...chunk };

    if (frontmatter) {
      for (const key of Object.keys(metadataSchema.shape)) {
        if (key in frontmatter) {
          chunkWithMetadata[key] = frontmatter[key];
        }
      }
    }

    return chunkWithMetadata as CoreRAGChunk & TMetadata;
  });
}

/**
 * The metadata columns a document record carries that a documents table lacks: LanceDB refuses a record
 * with a column the table does not have. Answered from the table's own column list, not a version number.
 *
 * @param tableColumns - The column names the documents table has now
 * @param metadataSchema - Zod schema defining the metadata fields
 * @returns The columns to add; undefined when the table has them all
 */
export function missingDocumentColumns(
  tableColumns: readonly string[],
  metadataSchema: ZodObject<ZodRawShape>,
): TableColumns | undefined {
  const { samples, holds } = metadataColumns(metadataSchema);
  const missing = Object.entries(samples).filter(([name]) => !tableColumns.includes(name));
  return missing.length === 0 ? undefined : { samples: Object.fromEntries(missing), holds };
}

/** The longest a value is quoted in a warning. */
const QUOTED_LENGTH = 60;

function quoted(value: unknown): string {
  if (value === undefined || value === null) return 'nothing';
  const text = typeof value === 'number' ? String(value) : String(toJson(value));
  return text.length > QUOTED_LENGTH ? `${text.slice(0, QUOTED_LENGTH)}...` : text;
}

/**
 * One warning for each metadata field a row of a document holds nothing for, though the document gave a
 * value (which the schema does not accept) or the schema requires one.
 *
 * @param resource - The document, its frontmatter the metadata it gave
 * @param rows - What is stored for it
 * @param metadataSchema - Zod schema defining the metadata fields
 */
export function metadataWarnings(
  { id, frontmatter = {} }: Pick<ResourceMetadata, 'id' | 'frontmatter'>,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  metadataSchema: ZodObject<ZodRawShape>,
): IndexWarning[] {
  return Object.entries(metadataSchema.shape).flatMap(([field, zodType]) => {
    const value = frontmatter[field] ?? null;
    const allowed = value === null && (accepts(zodType, undefined) || (field in frontmatter && accepts(zodType, null)));
    if (allowed || rows.every((row) => (row[field.toLowerCase()] ?? null) !== null)) return [];
    const misfit = value === null ? undefined : misfitOf(zodType, asDeclared(zodType, value));
    const why = misfit === undefined ? '' : ` (${misfit})`;
    return [{ code: 'RAG_METADATA_NOT_STORED', resourceId: id, message: `Metadata field '${field}' is not stored: expected ${typeLabel(zodType)}, found ${quoted(value)}${why}` }];
  });
}

/**
 * Create a DocumentRecord for the rag_documents table.
 *
 * Builds the record from resource metadata, transformed content, and every
 * metadata field the schema declares — serialized exactly as chunk rows
 * serialize theirs, null included when the document's frontmatter lacks
 * the field. The documents table's columns are inferred from the FIRST row
 * written, so a record that carried only the keys its own document had gave
 * the table the first document's shape, and any later document with a key the
 * first lacked was refused at insert time.
 *
 * @param resource - Resource metadata (id, filePath, frontmatter)
 * @param content - Transformed content to store
 * @param contentHash - Content hash for change detection
 * @param totalChunks - Number of chunks created from this document
 * @param tokenCounter - Token counter for computing token count
 * @param metadataSchema - Zod schema defining the metadata fields
 * @returns DocumentRecord ready for LanceDB insertion
 */
export function createDocumentRecord(
  resource: ResourceMetadata,
  content: string,
  contentHash: string,
  totalChunks: number,
  tokenCounter: TokenCounter,
  metadataSchema: ZodObject<ZodRawShape>,
): DocumentRecord {
  // Metadata first, core fields after, so a metadata schema that reuses a core
  // column name cannot overwrite the core value — the same order chunk rows use.
  return {
    ...serializeMetadata(resource.frontmatter ?? {}, metadataSchema),
    resourceid: resource.id,
    filepath: resource.filePath,
    content,
    contenthash: contentHash,
    tokencount: tokenCounter.count(content),
    totalchunks: totalChunks,
    indexedat: Date.now(),
  };
}
