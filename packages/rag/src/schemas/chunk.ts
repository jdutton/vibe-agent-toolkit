/**
 * RAGChunk Zod schema
 *
 * Backward-compatible schema combining CoreRAGChunkSchema + DefaultRAGMetadataSchema.
 */

import type { z } from 'zod';

import { CoreRAGChunkSchema } from './core-chunk.js';
import { DefaultRAGMetadataSchema } from './default-metadata.js';

/**
 * RAGChunkSchema
 *
 * Standard RAG chunk schema with default metadata.
 * Composed from CoreRAGChunkSchema + DefaultRAGMetadataSchema.
 */
export const RAGChunkSchema = CoreRAGChunkSchema.extend(DefaultRAGMetadataSchema.shape);

/**
 * RAGChunk TypeScript type (inferred from schema)
 */
export type RAGChunk = z.infer<typeof RAGChunkSchema>;

/**
 * Helper function to create custom RAG chunk schemas
 *
 * @param metadataSchema - Custom metadata schema. A refinement on it judges the whole chunk, core fields included
 * @returns Merged schema (CoreRAGChunk + custom metadata)
 *
 * @example
 * const MyMetadataSchema = z.object({
 *   domain: z.string(),
 *   category: z.string().optional(),
 * });
 *
 * const MyChunkSchema = createCustomRAGChunkSchema(MyMetadataSchema);
 * type MyChunk = z.infer<typeof MyChunkSchema>;
 */
export function createCustomRAGChunkSchema<T extends z.core.$ZodLooseShape>(
  metadataSchema: z.ZodObject<T>
): z.ZodObject<z.core.util.Extend<typeof CoreRAGChunkSchema.shape, z.core.util.Writeable<T>>, z.core.$strip> {
  // `.extend()` takes the fields alone; the refinements on the object as a whole are its checks.
  const refinements = (metadataSchema.def.checks ?? []) as z.core.$ZodCheck<unknown>[];
  return CoreRAGChunkSchema.extend(metadataSchema.shape).check(...refinements);
}
