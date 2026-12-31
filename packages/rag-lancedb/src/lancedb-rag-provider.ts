/**
 * LanceDB RAG Provider
 *
 * Implements both RAGQueryProvider and RAGAdminProvider using LanceDB.
 */

import type {
  ChunkingConfig,
  DefaultRAGMetadata,
  DocumentResult,
  EmbeddingProvider,
  IndexProgress,
  IndexResult,
  IndexWarning,
  RAGAdminProvider,
  RAGQuery,
  RAGResult,
  RAGStats,
} from '@vibe-agent-toolkit/rag';
import {
  ApproximateTokenCounter,
  chunkResource,
  DefaultRAGMetadataSchema,
  enrichChunks,
  generateContentHash,
  IndexBatchRefusedError,
  OnnxEmbeddingProvider,
  RAGQuerySchema,
} from '@vibe-agent-toolkit/rag';
import {
  decideKeyed,
  isWithheld,
  transformContent,
  type ContentTransformOptions,
  type ResourceMetadata,
  type RunContentCache,
  wayOffCredentialsList,
} from '@vibe-agent-toolkit/resources';
import {
  appendAll,
  forEachInOrder,
  isVatError,
  RAG_DATABASE_UNREADABLE_CODE,
  RAG_INDEX_EMPTY_CODE,
  VatError,
  withFsFault,
} from '@vibe-agent-toolkit/utils';
import type { ZodObject } from 'zod';

import { chunkTableReadFailure, type ChunkTableShape, documentsTableRefusal, foreignTableRefusal } from './chunk-table-failure.js';
import { resolveChunkingConfig } from './chunking-config.js';
import { DOCUMENTS_TABLE_NAME, removeRagDatabase, TABLE_NAME } from './database-directory.js';
import { getDirectorySize } from './directory-size.js';
import {
  createDocumentRecord,
  metadataWarnings,
  missingDocumentColumns,
  overlayChunkMetadata,
  type DocumentRecord,
} from './document-helpers.js';
import { buildWhereClause, escapeSQLString } from './filter-builder.js';
import { openRagStore, type RagStore, type RagTable } from './lancedb-primitives.js';
import { OperationGate } from './operation-gate.js';
import {
  chunkToLanceRow,
  deserializeMetadata,
  lanceRowToChunk,
  type LanceDBRow,
  type SerializedMetadata,
  tableColumnsFor,
} from './schema.js';

/**
 * Configuration for LanceDBRAGProvider (generic over metadata type)
 */
export interface LanceDBConfig<_TMetadata extends Record<string, unknown> = DefaultRAGMetadata> {
  /** Path to LanceDB database directory */
  dbPath: string;

  /** Readonly mode (query only) */
  readonly?: boolean;

  /** Embedding provider (default: OnnxEmbeddingProvider — local WASM embeddings) */
  embeddingProvider?: EmbeddingProvider;

  /**
   * Target chunk size in tokens.
   *
   * Defaults to the embedding provider's own `maxInputTokens` — 256 for the
   * default local model, not a fixed 512. A value above the provider's limit is
   * clamped with a warning, because text past that limit never reaches the model.
   */
  targetChunkSize?: number;

  /**
   * Padding factor for token estimation.
   *
   * Defaults to a value derived from the provider's limit that keeps a full
   * chunk inside it even after the chunker's cl100k count is re-tokenized by
   * the model's own (coarser) tokenizer. Override only with a reason — see
   * {@link resolveChunkingConfig}.
   */
  paddingFactor?: number;

  /** Metadata schema for validation and serialization (defaults to DefaultRAGMetadataSchema) */
  metadataSchema?: ZodObject;

  /**
   * Content transform options applied before chunking and storage.
   *
   * When configured, content is transformed (e.g., links rewritten) before
   * computing the content hash, chunking, embedding, and persisting.
   * This means the stored chunks contain the transformed content, and the
   * content hash reflects the transformed output (not the raw file content).
   *
   * If not provided, content is stored as-is (original behavior).
   */
  contentTransform?: ContentTransformOptions;

  /**
   * Store full document content in a separate `rag_documents` table.
   *
   * When enabled, the complete source document is persisted alongside chunks
   * so consumers can retrieve the full content after finding relevant chunks
   * via vector search. Use `getDocument(resourceId)` to retrieve.
   *
   * @default false
   */
  storeDocuments?: boolean;
}

/**
 * Render a thrown value as a message.
 *
 * @param error - The caught value
 * @returns Its message if it is an Error, otherwise its string form
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One progress report, assembled from the batch counters plus where the loop is.
 *
 * Extracted from the indexing loop rather than inlined: the loop's own branching
 * is now load-bearing (a failed parser LOAD is rethrown while a failed document
 * is recorded), and this arithmetic contributed nothing to that decision while
 * pushing the function past the complexity gate.
 *
 * @param result - The batch counters as they stand
 * @param at - Where the loop is: ordinal, total, elapsed time, current resource
 * @returns The progress payload a caller's callback receives
 */
function progressAfter(
  result: IndexResult,
  at: { current: number; total: number; elapsedMs: number; resourceId: string },
): IndexProgress {
  const remaining = at.total - at.current;
  return {
    current: at.current,
    total: at.total,
    resourcesIndexed: result.resourcesIndexed,
    resourcesSkipped: result.resourcesSkipped,
    resourcesUpdated: result.resourcesUpdated,
    resourcesEmpty: result.resourcesEmpty,
    resourcesWithheld: result.resourcesWithheld,
    chunksCreated: result.chunksCreated,
    elapsedMs: at.elapsedMs,
    // Extrapolated from the average so far, and zero once nothing is left —
    // never a negative number from a total that has been passed.
    estimatedRemainingMs: remaining > 0 ? Math.round((at.elapsedMs / at.current) * remaining) : 0,
    resourceId: at.resourceId,
    errors: result.errors ?? [],
  };
}

/**
 * What the documents table remembers about a resource, minus its content.
 *
 * `contenthash` and `totalchunks` together say "seen at this hash, and it
 * chunked to this many" — which is the whole record a zero-chunk resource
 * leaves, since it has no chunk rows to be recognised by.
 */
interface DocumentedResource {
  contenthash: string;
  totalchunks: number;
}

/** Per-batch view of the documents table, or null when document storage is off. */
type DocumentedResources = ReadonlyMap<string, DocumentedResource> | null;

/**
 * Required configuration after defaults applied
 */
interface RequiredLanceDBConfig<_TMetadata extends Record<string, unknown>> {
  dbPath: string;
  readonly: boolean;
  embeddingProvider: EmbeddingProvider;
  /** Caller override only — the default is derived from `embeddingProvider`. */
  targetChunkSize?: number;
  /** Caller override only — the default is derived from `embeddingProvider`. */
  paddingFactor?: number;
  metadataSchema: ZodObject;
  contentTransform?: ContentTransformOptions;
  storeDocuments: boolean;
}

/**
 * LanceDBRAGProvider (generic over metadata type)
 *
 * Complete RAG implementation using LanceDB for vector storage.
 * Users must explicitly specify the metadata type when using custom schemas.
 */
export class LanceDBRAGProvider<TMetadata extends Record<string, unknown> = DefaultRAGMetadata>
  implements RAGAdminProvider<TMetadata> {
  private readonly config: RequiredLanceDBConfig<TMetadata>;
  private readonly metadataSchema: ZodObject;
  private connection: RagStore | null = null;
  private table: RagTable | null = null;
  private readonly tokenCounter = new ApproximateTokenCounter();

  /** Resolved once from the embedding provider's real limit. */
  private resolvedChunkingConfig: ChunkingConfig | null = null;

  /** What resolving it warned about — returned in each batch's `IndexResult.warnings`, never printed. */
  private chunkingWarnings: readonly string[] = [];

  /** Opened lazily and reused: the documents table is written once per resource. */
  private documentsTable: RagTable | null = null;

  /** Every public operation runs through it: `close()` and `clear()` overlap none. */
  private readonly gate = new OperationGate();

  private constructor(config: LanceDBConfig<TMetadata>) {
    this.config = {
      readonly: false,
      embeddingProvider: new OnnxEmbeddingProvider(),
      metadataSchema: DefaultRAGMetadataSchema,
      storeDocuments: false,
      ...config,
    };
    this.metadataSchema = this.config.metadataSchema;
  }

  /**
   * The chunking budget for this provider's embedder.
   *
   * Derived from `embeddingProvider.maxInputTokens` rather than assumed, and
   * memoized. Its warnings are kept for the batch result, never printed: the
   * caller reports them. (Only `close()` writes to the console, having no result.)
   *
   * @returns Resolved chunking configuration
   */
  private getChunkingConfig(): ChunkingConfig {
    if (!this.resolvedChunkingConfig) {
      const { config, warnings } = resolveChunkingConfig({
        embeddingProvider: this.config.embeddingProvider,
        tokenCounter: this.tokenCounter,
        targetChunkSize: this.config.targetChunkSize,
        paddingFactor: this.config.paddingFactor,
      });

      this.chunkingWarnings = warnings;
      this.resolvedChunkingConfig = config;
    }

    return this.resolvedChunkingConfig;
  }

  /**
   * Create and initialize LanceDBRAGProvider
   *
   * For custom metadata types, specify the type parameter explicitly:
   *
   * @param config - Configuration with optional metadataSchema
   * @returns Initialized provider
   *
   * @example
   * ```typescript
   * // Default metadata (DefaultRAGMetadata)
   * const provider = await LanceDBRAGProvider.create({
   *   dbPath: './db',
   * });
   *
   * // Custom metadata (explicit type parameter required)
   * type CustomMetadata = { domain: string; priority: number };
   * const CustomSchema = z.object({ domain: z.string(), priority: z.number() });
   * const customProvider = await LanceDBRAGProvider.create<CustomMetadata>({
   *   dbPath: './db',
   *   metadataSchema: CustomSchema,
   * });
   * ```
   */
  static async create<TMetadata extends Record<string, unknown> = DefaultRAGMetadata>(
    config: LanceDBConfig<TMetadata>
  ): Promise<LanceDBRAGProvider<TMetadata>> {
    const provider = new LanceDBRAGProvider<TMetadata>(config);
    await provider.initialize();
    return provider;
  }

  /**
   * Initialize database connection and table
   */
  private async initialize(): Promise<void> {
    await this.reconnectAndOpenTable();
  }

  /**
   * Reconnect and open table (workaround for a @lancedb/lancedb + Bun Arrow
   * buffer lifecycle bug: a stale connection's buffers can detach after table
   * modifications, so we re-open the connection before reading).
   *
   * @returns The connection just opened
   */
  private async reconnectAndOpenTable(): Promise<RagStore> {
    const connection = await openRagStore(this.config.dbPath);
    let table: RagTable | null;
    try {
      // No table: created on the first insert in admin mode; in readonly mode
      // the operations that require one fail gracefully.
      const tableNames = await connection.tableNames();
      table = tableNames.includes(TABLE_NAME) ? await this.openChunkTable(connection) : null;
    } catch (error) {
      await Promise.allSettled([connection.close()]);
      throw error;
    }

    // Together, and only once the table is open: `connected()` takes a connection
    // as ready, so an overlapping delete that saw one without its table deleted nothing.
    this.connection = connection;
    this.table = table;
    // The memoized documents handle belongs to the connection just replaced.
    // Keeping it would hand later writes a table bound to a dead connection —
    // the same buffer-lifecycle hazard this reconnect exists to avoid.
    this.documentsTable = null;
    return connection;
  }

  /**
   * Open the chunk table the listing says is there. A table LanceDB lists and
   * cannot open is the caller's store being unreadable, coded so, and
   * `removeRagDatabase` can still remove it without opening it.
   *
   * @param connection - The connection whose listing holds the table
   * @returns The opened table
   * @throws {VatError} `RAG_DATABASE_UNREADABLE` when LanceDB cannot open it
   */
  private openChunkTable(connection: RagStore): Promise<RagTable> {
    return this.readingChunkTable(() => connection.openTable(TABLE_NAME));
  }

  /**
   * Run a LanceDB read of the chunk table. A table opens from its manifest
   * alone, so damaged DATA files, refused permissions and a foreign schema
   * surface only here, on the first read — the store's failure either way, and
   * {@link chunkTableReadFailure} names which, so the remedy it gives is right.
   *
   * @param read - The open, count, scan or search
   * @param table - The open table the read is of; absent for the open itself
   * @returns What it returned
   * @throws {VatError} `RAG_DATABASE_UNREADABLE` when LanceDB fails the read
   */
  private async readingChunkTable<T>(read: () => Promise<T>, table?: RagTable): Promise<T> {
    try {
      return await read();
    } catch (error) {
      throw await chunkTableReadFailure(this.chunkTableShape(), error, table);
    }
  }

  private chunkTableShape(): ChunkTableShape {
    return { dbPath: this.config.dbPath, metadataSchema: this.metadataSchema, dimensions: this.config.embeddingProvider.dimensions };
  }

  /**
   * Refuse a chunk table this build does not write before reading or writing
   * it: LanceDB accepts rows of another vector size, truncating them.
   */
  private async requireChunkTableShape(table: RagTable): Promise<void> {
    const fields = await this.readingChunkTable(() => table.fields(), table);
    const refusal = foreignTableRefusal(this.chunkTableShape(), fields);
    if (refusal) throw refusal;
  }

  /**
   * The live connection, reopened if `close()` released it.
   *
   * `close()` is a resource release, not the end of the provider: `query()` and
   * `getStats()` reconnect on entry, `clear()` closes and callers carry on with
   * the same instance, and the default embedder reloads its model after
   * `dispose()`. The write paths used to answer a released connection by doing
   * NOTHING — `indexResources()` ran its loop, took neither insert branch, and
   * still counted every resource as indexed; `deleteResource()` returned with
   * both rows in place; `getDocument()` said "not found". A counter with no
   * write behind it is worse than a throw, and a throw would contradict the
   * siblings, so a released connection is reopened here the way they reopen it.
   *
   * @returns A connection every write path can rely on
   */
  private connected(): Promise<RagStore> {
    return this.connection ? Promise.resolve(this.connection) : this.reconnectAndOpenTable();
  }

  /**
   * Query the RAG database
   */
  query(query: RAGQuery<TMetadata>): Promise<RAGResult<TMetadata>> {
    return this.gate.shared('query', () => this.runQuery(query));
  }

  private async runQuery(query: RAGQuery<TMetadata>): Promise<RAGResult<TMetadata>> {
    // Refuse a malformed query BEFORE doing any work. The schema is strict, so an unknown
    // filter key or a removed field (`hybridSearch`, `filters.tags`) is an error here, and the
    // check needs neither a connection nor an embedding.
    RAGQuerySchema.parse(query);

    // Workaround for the @lancedb/lancedb + Bun Arrow buffer lifecycle bug:
    // after table modifications we recreate the connection entirely before reading.
    await this.reconnectAndOpenTable();

    if (!this.table) {
      // Coded: the caller's index holds nothing to search — its input, not a
      // defect. `vat rag query` maps the code to its INPUT_UNREADABLE refusal.
      throw new VatError(
        RAG_INDEX_EMPTY_CODE,
        `No data indexed yet: no '${TABLE_NAME}' table at ${this.config.dbPath}. ` +
          'If indexResources() was called, check its returned `errors` for resources that failed to chunk or embed, ' +
          'and `resourcesEmpty` for resources that had no prose to index (frontmatter-only or blank).',
      );
    }
    const table = this.table;
    await this.requireChunkTableShape(table);

    const startTime = Date.now();

    // Embed query text
    const queryEmbedding = await this.config.embeddingProvider.embed(query.text);

    // Apply filters if provided
    const whereClause = query.filters ? buildWhereClause(query.filters, this.metadataSchema) : null;
    const where = whereClause === '' ? undefined : (whereClause ?? undefined);

    // Perform vector search
    const results = (await this.readingChunkTable(() => table.search(queryEmbedding, { where, limit: query.limit ?? 10 }), table)) as LanceDBRow<TMetadata>[];

    // Convert results to RAGChunks using the metadata schema
    const chunks = results.map((row) => lanceRowToChunk<TMetadata>(row, this.metadataSchema));

    const searchDurationMs = Date.now() - startTime;

    return {
      chunks,
      stats: {
        totalMatches: chunks.length,
        searchDurationMs,
        embedding: {
          model: this.config.embeddingProvider.model,
        },
      },
    };
  }


  /**
   * Get database statistics
   */
  getStats(): Promise<RAGStats> {
    return this.gate.shared('getStats', () => this.readStats());
  }

  private async readStats(): Promise<RAGStats> {
    // Workaround for vectordb@0.4.20 + Bun Arrow buffer lifecycle bug
    // After table modifications, we need to recreate the connection entirely
    await this.reconnectAndOpenTable();

    if (!this.table) {
      return {
        totalChunks: 0,
        totalResources: 0,
        dbSizeBytes: 0,
        embeddingModel: this.config.embeddingProvider.model,
        lastIndexed: new Date(0),
      };
    }

    const table = this.table;
    await this.requireChunkTableShape(table);
    const count = await this.readingChunkTable(() => table.countRows(), table);

    // Distinct resources, from the one column that names them — never the text and vectors.
    const idRows = await this.readingChunkTable(() => table.rows({ columns: ['resourceid'] }), table);
    const uniqueResources = new Set(idRows.map((row) => String(row['resourceid']))).size;

    // Calculate database size by traversing the directory
    const dbSizeBytes = getDirectorySize(this.config.dbPath);

    return {
      totalChunks: count,
      totalResources: uniqueResources,
      dbSizeBytes,
      embeddingModel: this.config.embeddingProvider.model,
      lastIndexed: new Date(), // Would need to track this separately
    };
  }

  /**
   * Retrieve the full source document by resource ID.
   *
   * Only returns data when `storeDocuments: true` was configured and the
   * rag_documents table exists. Returns `null` if the document is not found.
   *
   * @param resourceId - ID of the resource to retrieve
   * @returns Full document record or null
   */
  getDocument(resourceId: string): Promise<DocumentResult | null> {
    return this.gate.shared('getDocument', () => this.readDocument(resourceId));
  }

  private async readDocument(resourceId: string): Promise<DocumentResult | null> {
    // "No such table" is null; a failure to connect or open is left to surface.
    // A released connection is reopened (see `connected`) rather than read as
    // "not found", and a swallowed open failure used to read the same way.
    const docsTable = await this.openDocumentsTable();
    if (!docsTable) {
      return null;
    }
    const refusal = documentsTableRefusal(this.config.dbPath, await docsTable.fields(), this.metadataSchema);
    if (refusal) throw refusal;

    const [row] = (await docsTable.rows({ where: `resourceid = '${escapeSQLString(resourceId)}'`, limit: 1 })) as DocumentRecord[];
    if (row === undefined) {
      return null;
    }

    return {
      resourceId: row.resourceid,
      filePath: row.filepath,
      content: row.content,
      contentHash: row.contenthash,
      tokenCount: row.tokencount,
      totalChunks: row.totalchunks,
      indexedAt: new Date(row.indexedat),
      // The inverse of what `createDocumentRecord` wrote: every metadata column
      // is present on every row, so a null has to read back as "absent".
      metadata: deserializeMetadata(row as SerializedMetadata<Record<string, unknown>>, this.metadataSchema),
    };
  }

  /**
   * Index resources into the RAG database
   *
   * Parses nothing: every resource arrives with the facts the registry derived
   * on the one bounded parse route (a worker, under its limits, with the parser
   * its type names), and only its text is read here.
   *
   * @throws {VatError} `RAG_DATABASE_UNREADABLE` when the chunk table cannot be
   *   read or is not one this build writes — files the OS refuses, a foreign
   *   schema or vector size, or damage, the message says which — the store's
   *   failure, so the whole batch, for the same reason; mid-batch, as an
   *   `IndexBatchRefusedError` carrying what the batch recorded before it
   */
  indexResources(
    resources: ResourceMetadata[],
    content: RunContentCache,
    onProgress?: (progress: IndexProgress) => void
  ): Promise<IndexResult> {
    return this.gate.shared('indexResources', () => this.runIndex(resources, content, onProgress));
  }

  private async runIndex(
    resources: ResourceMetadata[],
    content: RunContentCache,
    onProgress: ((progress: IndexProgress) => void) | undefined
  ): Promise<IndexResult> {
    if (this.config.readonly) {
      throw new Error('Cannot index in readonly mode');
    }

    // Reopened here if `close()` released it, so change detection sees the
    // chunk table and the insert below has a connection to create it on. Without
    // this the loop ran to completion against nothing and counted every
    // resource as indexed. A foreign chunk table is refused before any write.
    await this.connected();
    if (this.table) await this.requireChunkTableShape(this.table);

    // Which resources already have a document record, read ONCE for the whole
    // batch. `detectResourceChangeStatus` needs it to refuse a `skip` for a
    // resource whose chunks are present and whose document row is not — the
    // state an interrupted run under an older build left behind, which is
    // otherwise unreachable forever because the surviving chunks carry a
    // matching content hash. `recordEmptyResource` needs the hash and chunk
    // count behind each id, to leave a zero-chunk resource's row alone when it
    // already says what this run would write. `null` when document storage is
    // off: there is no documents table then, and an empty map would re-index
    // the whole corpus on every run.
    //
    // The table is checked against this build's shape FIRST — before this batch
    // deletes anything. A record refused for a column the table lacks used to
    // land after the `update` path had already removed the changed resource's
    // chunks and document row, so the resource vanished from the index and
    // failed the same way on every later run. A column typed differently is
    // refused outright, for the same reason: the refusal must precede the delete.
    let documented: DocumentedResources = null;
    if (this.config.storeDocuments) {
      await this.reconcileDocumentsTable();
      documented = await this.readDocumentedResources();
    }

    const startTime = Date.now();
    const totalResources = resources.length;
    const result: IndexResult = {
      resourcesIndexed: 0,
      resourcesSkipped: 0,
      resourcesUpdated: 0,
      resourcesEmpty: 0,
      resourcesWithheld: 0,
      chunksCreated: 0,
      chunksDeleted: 0,
      durationMs: 0,
      errors: [],
    };

    let processedCount = 0;
    // In order: each resource writes the same LanceDB tables, and progress counts them one at a time.
    await forEachInOrder(resources, async (resource) => {
      processedCount++;

      try {
        await this.indexResource(resource, result, documented, content);
      } catch (error) {
        // A damaged STORE, not a damaged resource: every later resource would fail
        // the same read, so the batch is refused once, carrying what it recorded so far.
        if (isVatError(error, RAG_DATABASE_UNREADABLE_CODE)) {
          throw new IndexBatchRefusedError(error, this.finishBatch(result, startTime));
        }

        // Reported in `result.errors` only: rendering it is the caller's job (`vat rag index` does).
        result.errors?.push({
          resourceId: resource.id,
          error: describeError(error),
        });
      }

      // After each resource, never before: a caller reading this is told what has
      // actually happened, and the rethrow above leaves the loop without
      // reporting a resource the batch never finished.
      const progress = progressAfter(result, {
        current: processedCount,
        total: totalResources,
        elapsedMs: Date.now() - startTime,
        resourceId: resource.id,
      });
      this.gate.detached(() => onProgress?.(progress));
    });

    return this.finishBatch(result, startTime);
  }

  /** Stamp a batch's duration and its chunking warnings, on return and on refusal alike. */
  private finishBatch(result: IndexResult, startTime: number): IndexResult {
    result.durationMs = Date.now() - startTime;
    const warnings: IndexWarning[] = this.chunkingWarnings.map((message) => ({ code: 'RAG_CHUNKING_CONFIG_ADJUSTED', message }));
    appendAll(warnings, result.warnings ?? []);
    if (warnings.length > 0) result.warnings = warnings;
    else delete result.warnings;
    return result;
  }

  /**
   * What the documents table currently records, keyed by resource id.
   *
   * Projected to three columns: the documents table stores every document's
   * full text, and neither question asked of this map needs any of it.
   *
   * @returns Every `resourceid` in the documents table with its hash and chunk
   *   count, empty if there is no table
   */
  private async readDocumentedResources(): Promise<ReadonlyMap<string, DocumentedResource>> {
    const table = await this.openDocumentsTable();
    if (!table) {
      return new Map();
    }

    const rows = (await table.rows({ columns: ['resourceid', 'contenthash', 'totalchunks'], where: '1 = 1' })) as unknown as ({ resourceid: string } & DocumentedResource)[];

    return new Map(
      rows.map((row) => [
        row.resourceid,
        { contenthash: row.contenthash, totalchunks: row.totalchunks },
      ]),
    );
  }

  /**
   * Bring the documents table's shape into agreement with the record this
   * build writes, or refuse the batch if it cannot be.
   *
   * Both answered from the table's own schema, no stored version number:
   *
   * 1. **A metadata column that holds something else** than this schema stores
   *    in it, or that an earlier build filled with stand-in values. LanceDB does
   *    not refuse the write: it CASTS, silently and permanently. Refused before
   *    anything is deleted ({@link documentsTableRefusal}).
   * 2. **A column the table lacks.** Added, null in every existing row, which
   *    reads back as missing. LanceDB refuses a record with a column the table
   *    does not have, and that refusal used to land after the `update` path
   *    had deleted the changed resource. A table that already has every column
   *    is left untouched: an empty `addColumns` would still commit a version.
   *
   * Columns the table has and the record lacks need nothing: LanceDB stores
   * `null` for a field a record omits.
   *
   * @throws {VatError} `RAG_DATABASE_UNREADABLE` naming every such column and
   *   `vat rag clear`, before this batch has deleted anything
   */
  private async reconcileDocumentsTable(): Promise<void> {
    const table = await this.openDocumentsTable();
    if (!table) {
      return;
    }

    const fields = await table.fields();
    const refusal = documentsTableRefusal(this.config.dbPath, fields, this.metadataSchema);
    if (refusal) throw refusal;

    const missing = missingDocumentColumns(fields.map((field) => field.name), this.metadataSchema);
    if (missing) await table.addColumns(missing);
  }

  /**
   * Open the documents table, or report that it does not exist yet.
   *
   * Memoized on the instance: document records are written one per resource, so
   * an un-memoized open would re-read the table manifest once per document.
   *
   * @returns The documents table, or null when nothing has created it
   */
  private async openDocumentsTable(): Promise<RagTable | null> {
    if (this.documentsTable) {
      return this.documentsTable;
    }

    // Null means "no such table" and nothing else: a released connection is
    // reopened, not read as an absent table.
    const connection = await this.connected();
    const tableNames = await connection.tableNames();
    if (!tableNames.includes(DOCUMENTS_TABLE_NAME)) {
      return null;
    }

    this.documentsTable = await connection.openTable(DOCUMENTS_TABLE_NAME);
    return this.documentsTable;
  }

  /**
   * Write one resource's document record, replacing any record it already has.
   *
   * Per resource rather than batched at the end of the run, and BEFORE that
   * resource's chunks rather than after. Both halves matter:
   *
   * - Batched, every record was held in memory until the loop finished, so any
   *   throw out of the loop discarded all of them while leaving every chunk
   *   already written. That state is permanent: change detection reads the
   *   chunk table, the surviving chunks carry a matching content hash, and the
   *   resource is skipped on every subsequent run.
   * - Ordered document-then-chunks, an interruption between the two leaves a
   *   document row with no chunks behind it. Change detection counts chunk
   *   rows, so it reads that resource as new and redoes it. The marker the
   *   detector trusts is written LAST, which is what makes a partial write
   *   self-repairing rather than terminal.
   *
   * @param record - The document record to store
   */
  private async upsertDocumentRecord(record: DocumentRecord): Promise<void> {
    const table = await this.openDocumentsTable();
    if (!table) {
      const connection = await this.connected();
      this.documentsTable = await connection.createTable(DOCUMENTS_TABLE_NAME, [record], tableColumnsFor(record, this.metadataSchema));
      return;
    }

    await table.delete(`resourceid = '${escapeSQLString(record.resourceid)}'`);
    await table.add([record]);
  }

  /**
   * Detect whether a resource needs indexing, updating, or can be skipped.
   *
   * Queries existing rows for the resource and compares content hashes.
   *
   * @param resourceId - Resource to inspect
   * @param contentHash - Hash of the content this run would index
   * @param documented - Resources that already have a document record, or
   *   null when document storage is off and there is nothing to be missing
   * @returns Object with `action` ('skip' | 'update' | 'new') and `existing` (its chunk rows, removed on update)
   */
  private async detectResourceChangeStatus(
    resourceId: string,
    contentHash: string,
    documented: DocumentedResources,
  ): Promise<{ action: 'skip' | 'update' | 'new'; existing: LanceDBRow[] }> {
    if (!this.table) {
      return { action: 'new', existing: [] };
    }

    const table = this.table;
    const existing = (await this.readingChunkTable(() => table.rows({ where: `resourceid = '${escapeSQLString(resourceId)}'` }), table)) as LanceDBRow[];

    if (existing.length === 0) {
      return { action: 'new', existing };
    }

    const existingHash = existing[0]?.resourcecontenthash;

    // An unchanged hash is NOT sufficient on its own. A run interrupted under a
    // build that batched document records to the end of the loop left chunks
    // whose hash still matches and no document row behind them — and skipping
    // on the hash alone is exactly what made that state permanent. A resource
    // that is half in the index is not up to date; redo it.
    if (existingHash === contentHash && (documented === null || documented.has(resourceId))) {
      return { action: 'skip', existing };
    }

    return { action: 'update', existing };
  }

  /**
   * Account for a resource that chunked to nothing.
   *
   * A frontmatter-only or blank document has no prose to retrieve, so nothing
   * is embedded and no chunk row is written. Two things that used to happen
   * here are deliberately absent:
   *
   * - **No chunk table is created for it.** The table used to be created from
   *   the first resource's rows, and LanceDB refuses to create a table from an
   *   empty list — so a zero-chunk resource that happened to be enumerated
   *   first failed the run, and succeeded on the next run once a neighbour had
   *   created the table. Creation is deferred to the first resource that has
   *   rows, rather than done up front from a hand-written Arrow schema: the
   *   table's shape (vector width from the embedder, one column per metadata
   *   field) is already declared once, by `chunkToLanceRow`, and a second
   *   declaration would have to be kept in step with it by hand. A table that
   *   holds no rows answers no query, and `query()` already reports a missing
   *   table as "nothing indexed yet".
   * - **It is not counted as indexed.** Change detection reads chunk rows, and
   *   a zero-chunk resource leaves none, so it can never be recognised as
   *   "already done" the way a chunked resource is. Rather than invent a
   *   marker row, the outcome is its own counter, `resourcesEmpty`, reported on
   *   every run: the answer is the same on every run, and giving it costs
   *   nothing.
   *
   * With document storage on, the resource still gets its `rag_documents` row
   * (with `totalchunks: 0`), so `getDocument` can return it — but the row is
   * rewritten only when it does not already say exactly this, which is what
   * keeps a steady-state run from churning the documents table.
   *
   * @param record - The document record this run would store
   * @param result - The batch counters to move
   * @param documented - What the documents table already holds, or null when
   *   document storage is off
   */
  private async recordEmptyResource(
    record: DocumentRecord,
    result: IndexResult,
    documented: DocumentedResources,
  ): Promise<void> {
    if (this.config.storeDocuments) {
      const existing = documented?.get(record.resourceid);
      const alreadyRecorded =
        existing?.contenthash === record.contenthash && existing.totalchunks === 0;
      if (!alreadyRecorded) {
        await this.upsertDocumentRecord(record);
      }
    }

    result.resourcesEmpty++;
  }

  /**
   * Leave out a file on the credentials list, and remove what an index built before it was listed holds
   * of it. Rows go only when there are some: a delete commits a table version whatever it matches.
   */
  private async leaveOutWithheld(resource: ResourceMetadata, result: IndexResult, documented: DocumentedResources): Promise<void> {
    const { existing } = await this.detectResourceChangeStatus(resource.id, '', documented);
    if (existing.length > 0 || documented?.has(resource.id) === true) await this.removeResource(resource.id);
    result.chunksDeleted += existing.length;
    result.resourcesWithheld++;
    result.warnings ??= [];
    result.warnings.push({
      code: 'RAG_DOCUMENT_WITHHELD',
      resourceId: resource.id,
      message: `Not indexed: this document is on the list of files that hold credentials, so its content is not searchable. ${wayOffCredentialsList(resource.filePath)} to have it indexed.`,
    });
  }

  /**
   * Index a single resource
   */
  private async indexResource(
    resource: ResourceMetadata,
    result: IndexResult,
    documented: DocumentedResources,
    reader: RunContentCache,
  ): Promise<void> {
    const file = decideKeyed(resource.filePath, resource.contentKey);
    if (isWithheld(file)) return this.leaveOutWithheld(resource, result, documented);

    // The text only, never a parse. The registry already parsed this resource
    // on the one bounded route — in a worker, under its limits, with the parser
    // its type names — and `resource` carries those facts (links, headings).
    // A parse here would run on this thread, unbounded (ADR I8), and as
    // markdown whatever the type: an HTML resource re-read as markdown, and a
    // deep enough document overflowing the stack of the process running the
    // index.
    //
    // ONE read, through the run's content reader, under the parser kind the
    // resource's key names: the run's read of the file, so a resource the run
    // parsed is indexed from the very bytes it was parsed from, read once. The
    // text indexed is the decode of the bytes whose key is compared below; they
    // are under the run's input cap, which the registry already admitted them by.
    const keyed = await withFsFault(
      { side: 'source', origin: 'content', action: `read ${resource.filePath}`, path: resource.filePath },
      () => reader.read(file),
    );
    const text = keyed.content;

    // The facts above describe the bytes the registry ADMITTED; a resource the
    // run did not read (one its store served) is read now, from disk. A file changed in between would be indexed as new text
    // under old links, headings and frontmatter — so the bytes are re-keyed at
    // use and a mismatch refuses this resource before anything is written for it
    // (ADR I2a). Thrown, it becomes this resource's entry in `result.errors`.
    if (keyed.key !== resource.contentKey) {
      throw new Error(
        `${resource.filePath} changed since it was crawled: its content no longer matches the content key the registry recorded, so it was not indexed. Re-run to index the current content.`,
      );
    }

    // Apply content transform if configured (e.g., rewrite links before chunking)
    const content = this.config.contentTransform
      ? transformContent(text, resource.links, this.config.contentTransform)
      : text;

    // Generate content hash for change detection (based on transformed content)
    const resourceContentHash = generateContentHash(content);

    // Detect whether this resource is new, unchanged (skip), or updated
    const { action, existing } = await this.detectResourceChangeStatus(
      resource.id,
      resourceContentHash,
      documented,
    );

    // Said on every run, for what the index still lacks: a skipped document lacks it too.
    const reportMetadata = (rows: ReadonlyArray<Readonly<Record<string, unknown>>>): void => {
      result.warnings ??= [];
      appendAll(result.warnings, metadataWarnings(resource, rows, this.metadataSchema));
    };

    if (action === 'skip') {
      reportMetadata(existing);
      result.resourcesSkipped++;
      return;
    }

    // Called only once everything that replaces the old rows is in hand: a document that will not
    // chunk or embed (no package, no key, no network) keeps the rows and the record it had.
    const removeOldRows = async (): Promise<void> => {
      if (action !== 'update') return;
      await this.removeResource(resource.id);
      result.chunksDeleted += existing.length;
      result.resourcesUpdated++;
    };

    // Chunk the resource
    const chunkingResult = chunkResource(
      {
        ...resource,
        content,
        frontmatter: {},
      },
      this.getChunkingConfig()
    );

    // Nothing to embed and nothing to write — see `recordEmptyResource`.
    if (chunkingResult.chunks.length === 0) {
      const record = createDocumentRecord(resource, content, resourceContentHash, 0, this.tokenCounter, this.metadataSchema);
      await removeOldRows();
      await this.recordEmptyResource(record, result, documented);
      if (this.config.storeDocuments) reportMetadata([record]);
      return;
    }

    // Embed chunks
    const embeddings = await this.config.embeddingProvider.embedBatch(
      chunkingResult.chunks.map((c) => c.content)
    );

    // Enrich chunks with full metadata
    const ragChunks = enrichChunks(
      chunkingResult.chunks,
      { ...resource, content, frontmatter: {} },
      embeddings,
      this.config.embeddingProvider.model,
      this.tokenCounter,
    );

    // Add custom metadata from resource.frontmatter to each chunk
    const chunksWithMetadata = overlayChunkMetadata<TMetadata>(ragChunks, resource.frontmatter, this.metadataSchema);

    // Convert to LanceDB rows using the metadata schema
    const rows = chunksWithMetadata.map((chunk) =>
      chunkToLanceRow<TMetadata>(chunk, resourceContentHash, this.metadataSchema)
    );

    await removeOldRows();

    // The document record goes in FIRST — see `upsertDocumentRecord`. Change
    // detection reads the chunk table, so the chunks are the marker that says
    // "this resource is done", and the marker must be the last thing written.
    if (this.config.storeDocuments) {
      await this.upsertDocumentRecord(
        createDocumentRecord(resource, content, resourceContentHash, rows.length, this.tokenCounter, this.metadataSchema)
      );
    }

    // INSERT into LanceDB. `rows` is non-empty here — the zero-chunk return
    // above guarantees it — which is what lets the table be created from the
    // rows themselves: LanceDB infers the schema from them and refuses an
    // empty list. One branch or the other ALWAYS runs: a guard that skipped
    // both on a missing connection let the counters below move with nothing
    // written behind them.
    if (this.table) {
      await this.table.add(rows);
    } else {
      const connection = await this.connected();
      this.table = await connection.createTable(TABLE_NAME, rows, tableColumnsFor(rows[0] ?? {}, this.metadataSchema));
    }

    reportMetadata(rows);
    result.resourcesIndexed++;
    result.chunksCreated += rows.length;
  }

  /**
   * Update a specific resource
   */
  updateResource(_resourceId: string): Promise<void> {
    return Promise.reject(new Error('Not implemented - use indexResources() instead'));
  }

  /**
   * Delete a specific resource and all its chunks.
   *
   * Also removes the document record from rag_documents if it exists.
   *
   * @param resourceId - ID of resource to delete
   */
  deleteResource(resourceId: string): Promise<void> {
    return this.gate.shared('deleteResource', () => this.removeResource(resourceId));
  }

  private async removeResource(resourceId: string): Promise<void> {
    if (this.config.readonly) {
      throw new Error('Cannot delete in readonly mode');
    }

    const byResourceId = `resourceid = '${escapeSQLString(resourceId)}'`;

    // A released connection is reopened, which also reopens the chunk table if
    // there is one. Without this a `close()`d provider returned here with both
    // rows in place and nothing to say about it.
    await this.connected();

    // Chunk rows first, when there is a chunk table. There is not always one:
    // a corpus whose resources have all chunked to nothing has a documents
    // table and no chunk table, and returning here on that account left the
    // document row this method promises to remove in place, silently.
    await this.table?.delete(byResourceId);

    // `openDocumentsTable` answers "no such table" with null and nothing else
    // (the connection is guaranteed above), so a failure here is a real one and
    // is left to surface.
    const docsTable = await this.openDocumentsTable();
    await docsTable?.delete(byResourceId);
  }

  /**
   * Clear the entire database
   *
   * Deletes all data and removes the database directory.
   * This is a destructive operation that cannot be undone.
   * Waits and refuses as `close()` does.
   *
   * @throws {VatError} `TREE_DEST_NOT_OWNED` when the path is a link or holds anything a RAG database does not
   *   (see `removeRagDatabase`); nothing is removed then
   */
  clear(): Promise<void> {
    return this.gate.exclusive('clear', () => this.removeDatabase());
  }

  private async removeDatabase(): Promise<void> {
    if (this.config.readonly) {
      throw new Error('Cannot clear in readonly mode');
    }

    // Close connection first
    await this.release();

    // Delete the database directory — refused if it holds anything a database does not. Once it is off
    // its path the clear is done; a deletion the OS then stops is still this call's failure, naming where it is.
    const { leftover } = await removeRagDatabase(this.config.dbPath);
    if (leftover !== undefined) throw leftover;
  }

  /**
   * Close database connection
   *
   * Waits for every operation called before it, a whole index run included; any called after it waits for it.
   *
   * @throws {Error} when the embedding provider calls it from inside an operation, which would wait for it in turn
   */
  close(): Promise<void> {
    return this.gate.exclusive('close', () => this.release());
  }

  private async release(): Promise<void> {
    // Release the embedding provider first (frees the WASM inference session's
    // heap for the default OnnxEmbeddingProvider; a no-op for providers that
    // don't implement dispose(), like OpenAIEmbeddingProvider), then the
    // LanceDB table and connection — both expose `close()` for exactly this;
    // the docs note they are otherwise only freed on GC. The default embedding
    // backend is onnxruntime-web (WASM), which has no native static
    // destructors, so there is no process-teardown abort when co-loaded with
    // LanceDB's native runtime.
    await this.config.embeddingProvider.dispose?.();
    try {
      await this.table?.close();
    } catch (error) {
      // close() is expected to be idempotent (safe to call from a `finally`
      // block even if already closed), so we don't rethrow — but a genuine
      // close failure (e.g. a flush error) should still be visible, not silent.
      console.error('LanceDBRAGProvider.close(): failed to close table:', error);
    }
    try {
      await this.connection?.close();
    } catch (error) {
      console.error('LanceDBRAGProvider.close(): failed to close connection:', error);
    }
    this.connection = null;
    this.table = null;
    // Not close()d in its own right: it is a second handle onto the same
    // connection, which the line above has already released.
    this.documentsTable = null;
  }
}
