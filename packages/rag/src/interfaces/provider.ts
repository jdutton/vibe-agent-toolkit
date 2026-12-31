/**
 * RAG Provider interfaces
 *
 * Defines the contract for RAG (Retrieval-Augmented Generation) providers.
 * Separates read operations (RAGQueryProvider) from write operations (RAGAdminProvider).
 */

import type { ResourceMetadata, RunContentCache } from '@vibe-agent-toolkit/resources';

import type { IndexResult } from '../schemas/admin.js';
import type { CoreRAGChunk } from '../schemas/core-chunk.js';
import type { DefaultRAGMetadata } from '../schemas/default-metadata.js';

/**
 * A value to match for any of the metadata fields; `null` matches what has no such field
 */
export type RAGMetadataFilter<TMetadata extends Record<string, unknown> = DefaultRAGMetadata> = {
  [Field in keyof TMetadata]?: TMetadata[Field] | null;
};

/**
 * Query for RAG database
 *
 * Generic over metadata type for type-safe filtering.
 */
export interface RAGQuery<TMetadata extends Record<string, unknown> = DefaultRAGMetadata> {
  /** Search query text */
  text: string;

  /** Maximum results to return (default: 10) */
  limit?: number;

  /**
   * Filters
   *
   * 🔑 `resourceId` and `metadata` are the only two keys; `RAGQuerySchema` is strict and
   * refuses any other.
   */
  filters?: {
    /** Filter by resource ID(s) */
    resourceId?: string | string[];

    /** Metadata filters (type-safe based on TMetadata) */
    metadata?: RAGMetadataFilter<TMetadata>;
  };
}

/**
 * Chunk returned from RAG query
 * Note: Full schema defined in schemas/chunk.ts
 *
 * Re-exported here for convenience.
 */
export type { RAGChunk } from './chunk.js';

/**
 * Result from RAG query
 *
 * Generic over metadata type - chunks have type CoreRAGChunk & TMetadata.
 */
export interface RAGResult<TMetadata extends Record<string, unknown> = DefaultRAGMetadata> {
  /** Matched chunks, sorted by relevance */
  chunks: Array<CoreRAGChunk & TMetadata>;

  /** Search statistics */
  stats: {
    totalMatches: number;
    searchDurationMs: number;
    embedding?: {
      model: string;
      tokensUsed?: number;
    };
  };
}

/**
 * RAG database statistics
 */
export interface RAGStats {
  totalChunks: number;
  totalResources: number;
  dbSizeBytes: number;
  embeddingModel: string;
  lastIndexed: Date;
}

/**
 * Progress update during indexing operation
 */
export interface IndexProgress {
  /** Current resource being processed (1-indexed) */
  current: number;
  /** Total resources to process */
  total: number;
  /** Resources indexed so far */
  resourcesIndexed: number;
  /** Resources skipped so far */
  resourcesSkipped: number;
  /** Resources updated so far */
  resourcesUpdated: number;
  /** Resources that chunked to nothing so far (see {@link IndexResult.resourcesEmpty}) */
  resourcesEmpty: number;
  /** Resources left out so far for being on the credentials list */
  resourcesWithheld: number;
  /** Chunks created so far */
  chunksCreated: number;
  /** Elapsed time in milliseconds */
  elapsedMs: number;
  /** Estimated time remaining in milliseconds (null if not enough data) */
  estimatedRemainingMs: number | null;
  /** Current resource ID */
  resourceId: string;
  /** Errors encountered so far */
  errors: Array<{ resourceId: string; error: string }>;
}

/**
 * Progress callback for indexing operations
 */
export type ProgressCallback = (progress: IndexProgress) => void;

/**
 * Full document record stored alongside chunks.
 *
 * When `storeDocuments` is enabled on the provider, the complete source
 * document is persisted so consumers can retrieve it after finding
 * relevant chunks via vector search.
 */
export interface DocumentResult {
  /** Source resource ID */
  resourceId: string;
  /** Absolute file path of the source document */
  filePath: string;
  /** Full document content (transformed if contentTransform was configured) */
  content: string;
  /** SHA-256 hash of the stored content */
  contentHash: string;
  /** Token count of the full document content */
  tokenCount: number;
  /** Number of chunks produced from this document */
  totalChunks: number;
  /** When the document was indexed */
  indexedAt: Date;
  /** Custom metadata from frontmatter */
  metadata: Record<string, unknown>;
}

/**
 * RAG Query Provider (read-only)
 *
 * This is what agents use at runtime to query the RAG database.
 * Generic over metadata type for type-safe queries and results.
 */
export interface RAGQueryProvider<TMetadata extends Record<string, unknown> = DefaultRAGMetadata> {
  /**
   * Query the RAG database
   */
  query(query: RAGQuery<TMetadata>): Promise<RAGResult<TMetadata>>;

  /**
   * Get database statistics
   */
  getStats(): Promise<RAGStats>;

  /**
   * Retrieve the full source document by resource ID.
   *
   * Only available when the provider was configured with `storeDocuments: true`.
   * Returns `null` if the document is not found or document storage is not enabled.
   *
   * @param resourceId - ID of the resource to retrieve
   * @returns Full document record or null
   */
  getDocument?(resourceId: string): Promise<DocumentResult | null>;
}

/**
 * RAG Admin Provider (read/write)
 *
 * This is what build tools and admin processes use to index/update the RAG database.
 * Extends RAGQueryProvider to include write operations.
 * Generic over metadata type for type-safe operations.
 */
export interface RAGAdminProvider<TMetadata extends Record<string, unknown> = DefaultRAGMetadata>
  extends RAGQueryProvider<TMetadata> {
  /**
   * Index resources into the RAG database
   * - Detects changes via content hash
   * - Deletes old chunks for changed resources
   * - Skips unchanged resources
   *
   * @param resources - Resources to index
   * @param content - The run's content reader that admitted `resources`: each resource's text is
   *   read through it, so the text indexed is the run's one read of the file, the bytes its facts
   *   were parsed from
   * @param onProgress - Optional callback for progress updates (called after each resource)
   */
  indexResources(resources: ResourceMetadata[], content: RunContentCache, onProgress?: ProgressCallback): Promise<IndexResult>;

  /**
   * Update a specific resource
   */
  updateResource(resourceId: string): Promise<void>;

  /**
   * Delete a specific resource and all its chunks
   */
  deleteResource(resourceId: string): Promise<void>;

  /**
   * Clear the entire database
   */
  clear(): Promise<void>;

  /**
   * Close database connection
   */
  close(): Promise<void>;
}
