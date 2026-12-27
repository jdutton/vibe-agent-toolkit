/**
 * @vibe-agent-toolkit/rag
 *
 * Abstract RAG interfaces and shared implementations for vibe-agent-toolkit.
 */

// Interfaces
export type {
  DocumentResult,
  RAGMetadataFilter,
  RAGQuery,
  RAGChunk,
  RAGResult,
  RAGStats,
  IndexResult,
  IndexWarning,
  IndexProgress,
  ProgressCallback,
  RAGQueryProvider,
  RAGAdminProvider,
  EmbeddingProvider,
  TokenCounter,
} from './interfaces/index.js';

// A batch the store refused partway, carrying what it had done
export { IndexBatchRefusedError, partialIndexResultOf } from './index-refusal.js';

// Query guard (a supplied filter that produced no condition)
export { assertFiltersProducedConditions } from './query-support.js';

// Schemas (Zod)
export {
  CoreRAGChunkSchema,
  type CoreRAGChunk,
  DefaultRAGMetadataSchema,
  type DefaultRAGMetadata,
  RAGChunkSchema,
  RAGQuerySchema,
  RAGResultSchema,
  RAGStatsSchema,
  IndexResultSchema,
  createCustomRAGChunkSchema,
} from './schemas/index.js';

// JSON Schemas
export {
  RAGChunkJsonSchema,
  RAGQueryJsonSchema,
  RAGResultJsonSchema,
  RAGStatsJsonSchema,
  IndexResultJsonSchema,
  jsonSchemas,
} from './schemas/json-schema.js';

// Token Counters
export { ApproximateTokenCounter, FastTokenCounter } from './token-counters/index.js';

// Embedding Providers
export {
  OpenAIEmbeddingProvider,
  OnnxEmbeddingProvider,
  type OpenAIEmbeddingConfig,
  type OnnxEmbeddingConfig,
  type TruncationEvent,
  type TruncationStats,
} from './embedding-providers/index.js';

// Chunking
export {
  calculateEffectiveTarget,
  chunkByTokens,
  chunkResource,
  enrichChunks,
  generateChunkId,
  generateContentHash,
  splitByLines,
  splitByParagraphs,
  splitBySentences,
  splitByWords,
  type ChunkableResource,
  type ChunkingConfig,
  type ChunkingResult,
  type RawChunk,
} from './chunking/index.js';
