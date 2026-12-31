/**
 * Admin-related Zod schemas (RAGStats, IndexResult)
 */

import { z } from 'zod';

/**
 * RAGStats Schema
 *
 * Database statistics for monitoring and debugging.
 */
export const RAGStatsSchema = z.strictObject({
  totalChunks: z.number().describe('Total number of chunks in database'),
  totalResources: z.number().describe('Total number of resources indexed'),
  dbSizeBytes: z.number().describe('Database size in bytes'),
  embeddingModel: z.string().describe('Current embedding model'),
  lastIndexed: z.date().describe('When database was last indexed'),
});

/**
 * RAGStats TypeScript type
 */
export type RAGStats = z.infer<typeof RAGStatsSchema>;

/** A whole, non-negative count — what every `IndexResult` counter is. */
const count = (description: string) => z.int().nonnegative().describe(description);

const IndexWarningSchema = z.strictObject({
  code: z.enum(['RAG_CHUNKING_CONFIG_ADJUSTED', 'RAG_METADATA_NOT_STORED', 'RAG_DOCUMENT_WITHHELD']).describe('Which finding it is: the provider adjusted or doubts its own configuration, a document is indexed without a metadata field, or one is left out for being on the credentials list'),
  message: z.string().describe('What happened'),
  resourceId: z.string().optional().describe('Resource ID it is about; absent when it is about the whole run'),
});

/**
 * One entry of `IndexResult.warnings`
 */
export type IndexWarning = z.infer<typeof IndexWarningSchema>;

/**
 * IndexResult Schema
 *
 * Result from an indexing operation. This is the ONE definition of the shape;
 * the provider interface's `IndexResult` is inferred from it, so the counters,
 * their descriptions and the published JSON Schema cannot drift apart.
 *
 * Every resource in the batch lands in exactly one of `resourcesIndexed`,
 * `resourcesSkipped`, `resourcesEmpty`, `resourcesWithheld` or `errors`. `resourcesUpdated` is not a
 * bucket: it counts resources whose previous chunks were deleted because
 * their content changed, and each of those is ALSO indexed (new chunks written)
 * or empty (the new content has no prose).
 *
 * Strict: a field the shape does not declare is refused rather than passed
 * through, and a counter is a whole non-negative number or it is refused.
 */
export const IndexResultSchema = z.strictObject({
  resourcesIndexed: count('Resources that had chunks written this run — new content and changed (updated) content alike'),
  resourcesSkipped: count('Resources left untouched because their content hash matched the index'),
  resourcesUpdated: count('Resources whose previous chunks were deleted because their content changed; each is also counted in resourcesIndexed or resourcesEmpty'),
  resourcesEmpty: count('Resources that chunked to nothing (frontmatter-only or blank); not an error, not indexed, and not skipped'),
  resourcesWithheld: count('Resources left out for being on the list of files that hold credentials; each is one RAG_DOCUMENT_WITHHELD warning'),
  chunksCreated: count('Chunks written this run'),
  chunksDeleted: count('Chunks removed this run, all belonging to resourcesUpdated or resourcesWithheld'),
  durationMs: count('Wall-clock time for the whole batch, in milliseconds'),
  errors: z.array(z.strictObject({
    resourceId: z.string().describe('Resource ID that failed'),
    error: z.string().describe('Error message'),
  })).optional().describe('Resources that could not be indexed, with the reason for each'),
  warnings: z.array(IndexWarningSchema).optional().describe('What the caller should know of a run that did its work; a provider prints nothing itself'),
});

/**
 * IndexResult TypeScript type
 */
export type IndexResult = z.infer<typeof IndexResultSchema>;
