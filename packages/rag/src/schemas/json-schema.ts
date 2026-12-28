/**
 * JSON Schema generation from Zod schemas
 *
 * Exports JSON schemas for use by external tools and documentation.
 */

import { toJsonSchema } from '@vibe-agent-toolkit/schema';

import { IndexResultSchema, RAGStatsSchema } from './admin.js';
import { RAGChunkSchema } from './chunk.js';
import { RAGQuerySchema, RAGResultSchema } from './query.js';

/**
 * Generate JSON Schema for RAGChunk
 */
export const RAGChunkJsonSchema = toJsonSchema(RAGChunkSchema, {
  name: 'RAGChunk',
  target: 'draft-07',
});

/**
 * Generate JSON Schema for RAGQuery
 */
export const RAGQueryJsonSchema = toJsonSchema(RAGQuerySchema, {
  name: 'RAGQuery',
  target: 'draft-07',
});

/**
 * Generate JSON Schema for RAGResult
 */
export const RAGResultJsonSchema = toJsonSchema(RAGResultSchema, {
  name: 'RAGResult',
  target: 'draft-07',
});

/**
 * Generate JSON Schema for RAGStats
 */
export const RAGStatsJsonSchema = toJsonSchema(RAGStatsSchema, {
  name: 'RAGStats',
  target: 'draft-07',
});

/**
 * Generate JSON Schema for IndexResult
 */
export const IndexResultJsonSchema = toJsonSchema(IndexResultSchema, {
  name: 'IndexResult',
  target: 'draft-07',
});

/**
 * All JSON Schemas exported as a collection
 */
export const jsonSchemas = {
  RAGChunk: RAGChunkJsonSchema,
  RAGQuery: RAGQueryJsonSchema,
  RAGResult: RAGResultJsonSchema,
  RAGStats: RAGStatsJsonSchema,
  IndexResult: IndexResultJsonSchema,
};
