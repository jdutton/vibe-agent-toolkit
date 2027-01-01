/**
 * @vibe-agent-toolkit/resources
 *
 * Markdown resource parsing, validation, and link integrity checking.
 *
 * This package provides comprehensive tools for managing collections of markdown resources,
 * extracting links and headings, validating link integrity, and tracking resource relationships.
 *
 * @packageDocumentation
 *
 * @example Basic usage with ResourceRegistry
 * ```typescript
 * import { ResourceRegistry } from '@vibe-agent-toolkit/resources';
 *
 * const registry = new ResourceRegistry();
 *
 * // Add resources
 * await registry.addResource('./README.md');
 * await registry.crawl({
 *   outputs: [],
 *   baseDir: './docs',
 *   unreadable: 'refuse',
 *   populationSource: run.population.source, // the run's population (ResourcePopulationSource)
 *   ignoredRefusals: 'record',
 *   dataClaims: 'project', // or 'none' — see CrawlDataClaims
 * });
 *
 * // Validate all links
 * const result = await registry.validate();
 * if (!result.passed) {
 *   console.error(`Found ${result.errorCount} broken links`);
 * }
 * ```
 */

// Export main ResourceRegistry class and ID generation utility
export {
  ResourceRegistry,
  // Exported so a caller can catch it BY TYPE. `addResource` (singular) signals
  // a first-added-wins collision only by throwing, and the one consumer that
  // handles it was sniffing `error.message.startsWith('Duplicate resource ID')`
  // — a check that silently stops matching the day the message is reworded.
  DuplicateResourceIdError,
  // The registry's one admission order, for a caller that admits a batch one
  // file at a time (the packager's bundled assets) and must not invent its own.
  admissionOrder,
  generateIdFromPath,
  type CrawlDataClaims,
  type CrawlOptions,
  type DuplicateIdCollision,
  type UnreadableResource,
  type ParseRefusedResource,
  type RegistryCrawl,
  type ResourceRegistryOptions,
  type RegistryStats,
  type CollectionStats,
  type CollectionStat,
} from './resource-registry.js';

export { DEFAULT_RESOURCE_EXCLUDE, DEFAULT_RESOURCE_INCLUDE } from './resource-defaults.js';

// The one contract for a file a crawl enumerated and did not admit: its log
// entry, its findings, and its place in `examined` — see `not-admitted.ts`.
export {
  notAdmittedCount,
  notAdmittedFindings,
  notAdmittedInScope,
  parseRefusal,
  parseRefusedEntryFor,
  notAdmittedIssues,
  parseRefusedEntry,
  parseRefusedMessage,
  partitionNotAdmitted,
  resolveNotAdmittedAmong,
  type NotAdmittedLog,
  type NotAdmittedRoots,
  type NotAdmittedWording,
} from './not-admitted.js';

// Export ResourceQuery for lazy evaluation and filtering
export { ResourceQuery } from './resource-query.js';

// Export ResourceCollection for immutable collections with lazy duplicate detection
export { ResourceCollection } from './resource-collection.js';

// Export ResourceCollectionInterface for collection behavior
export type { ResourceCollectionInterface } from './resource-collection-interface.js';

// Export DeferredArtifacts model for `files:` deferred build-artifact detection
export { DeferredArtifacts, type DeferredSkillFiles } from './deferred-artifacts.js';

// Export all type definitions (from schemas)
export type {
  LinkNodeType,
  LinkType,
  HeadingNode,
  ResourceLink,
  ResourceMetadata,
  ValidationIssue,
  ValidationResult,
  ProjectConfig,
  ResourcesConfig,
  ResourceCheck,
  CollectionConfig,
  CollectionValidation,
  ValidationMode,
  SkillFileEntry,
  SkillPackagingConfig,
  SkillsConfig,
  ClaudeConfig,
  ClaudeMarketplaceConfig,
  ClaudeMarketplacePluginEntry,
  ExternalPluginSource,
} from './types.js';

// Export schemas for external use (e.g., JSON Schema generation, runtime validation)
export {
  LinkNodeTypeSchema,
  LinkTypeSchema,
  HeadingNodeSchema,
  ResourceLinkSchema,
  ResourceMetadataSchema,
} from './schemas/resource-metadata.js';

export {
  ValidationIssueSchema,
  ValidationResultSchema,
} from './schemas/validation-result.js';

// Projection schema v3 — zones (docs/architecture/zones.md) plus demand-driven
// content keying (`contentState`).
// The blob-keyed and path-dependent tables that make up VAT's queryable
// resource projection contract. Population is still proposed.
export {
  JsonValueSchema,
  type JsonValue,
} from './schemas/projection-shared.js';

export {
  BlobConditionRowSchema,
  BlobEncodingSchema,
  BlobEncodingSourceSchema,
  BlobReferenceRowSchema,
  BlobRowSchema,
  BlobSectionRowSchema,
  ReferenceSyntacticFormSchema,
  VariableExpansionSyntaxSchema,
  type BlobConditionRow,
  type BlobReferenceRow,
  type BlobRow,
  type BlobSectionRow,
  type ReferenceSyntacticForm,
  type VariableExpansionSyntax,
} from './schemas/projection-blobs.js';

export type { HarnessBlobFactsRow, HarnessBlobImportRow } from './schemas/projection-harness.js';
export type { SkillTextFactsRow, SkillTextMatchRow } from './schemas/projection-skill-text.js';

// A reached blob with no harness facts — a producer bug. Exported so a command
// can name it by code (never by message) on its "could not do its job" exit.
export { HarnessFactsAbsentError } from './projection/harness/facts-index.js';

export {
  ClaudeRulePatternRowSchema,
  ClaudeRulePatternStatusSchema,
  type ClaudeRulePatternRow,
} from './schemas/projection-claude-rules.js';

// The two DERIVED relations that put the always-loaded chain in SQL's reach.
// Exported as row shapes for the same reason the edge row schemas are: a caller
// evaluating the lens hands `writeDerived` rows a backend validates against
// these, so the shapes are part of the published surface even though nothing
// materialises them.
export {
  ClaudeContextChainRowSchema,
  ClaudeContextFindingSchema,
  ClaudeContextLaunchChargeSchema,
  ClaudeContextLoadRowSchema,
  type ClaudeContextChainRow,
  type ClaudeContextFinding,
  type ClaudeContextLoadRow,
} from './schemas/projection-claude-context.js';

// The derived relation of what changed since a run's `--base`, exported as a row
// shape for the reason the two above are.
export {
  ChangedFileRowSchema,
  type ChangedFileRow,
} from './schemas/projection-changed-files.js';

export {
  LensEntryPointRowSchema,
  ResolutionContextRowSchema,
  TreeRoleSchema,
  ZoneKindSchema,
  ZoneProvenanceRowSchema,
  ZoneSpeciesSchema,
  type LensEntryPointRow,
  type ResolutionContextRow,
  type TreeRole,
  type ZoneProvenanceRow,
  type ZoneSpecies,
} from './schemas/projection-zones.js';

export {
  CONDITION_WITHOUT_REFERENCE,
  ContentStateSchema,
  RealizationConditionRowSchema,
  ResourceExtentRowSchema,
  ResourceKindSchema,
  ResourceRealizationRowSchema,
  ResourceRowSchema,
  ResourceTagRowSchema,
  ResourceTagSourceSchema,
  RootRowSchema,
  type ContentState,
  type RealizationConditionRow,
  type ResourceExtentRow,
  type ResourceRealizationRow,
  type ResourceRow,
  type ResourceTagRow,
  type RootRow,
} from './schemas/projection-resources.js';

export {
  EdgeDestinationKindSchema,
  EdgeKindSchema,
  EdgeOriginSchema,
  EdgeResolutionRowSchema,
  EdgeRowSchema,
  type EdgeDestinationKind,
  type EdgeOrigin,
  type EdgeResolutionRow,
  type EdgeRow,
} from './schemas/projection-edges.js';

// The three destination classes as builders. `EdgeResolutionRowSchema` enforces
// the dstKind/dstResource/dstKey invariants at the boundary; these make them
// unconstructible, which is what a producer should be reaching for.
export {
  externalDestination,
  outOfCorpusDestination,
  resourceDestination,
  type EdgeDestination,
} from './projection/edge-destination.js';

// The edge relation, COMPUTED per lens and never stored — `projection.ts` places
// `edges`/`edge_resolutions` in the derived-per-lens column, so this returns rows
// rather than adding a table. Same shape `claude-context-query.ts` already ships.
export {
  AUTHORED_EDGE_FORMS,
  buildReferenceIndex,
  resolveEdges,
  type EdgeEvaluationOptions,
  type EdgeLens,
  type EdgeLensProjection,
  type EdgeRelation,
} from './projection/edge-lens.js';

// The query lane's in-memory projection: every table, and of `blob_references` the AST forms
// only, under their own field, so code reading a lexical reference from it does not compile. The
// run database takes every form from the population's source instead.
// A run that reads no per-file relation holds a `PathProjection`; `wholeQueryProjection` refuses it to a
// reader of those rows.
export {
  isStoredRowsEvicted,
  StoredRowsEvictedError,
  type StoredRowsEviction,
  wholeQueryProjection,
  type PathProjection,
  type QueryBlobRows,
  type QueryPopulateResult,
  type QueryProjection,
  type QueryReferenceSource,
} from './projection/query-projection.js';

// Where one reference points, as a path. Shared with the closure walk so the
// corpus has ONE answer to that question.
export {
  resolveReferencePath,
  type ReferencePathResolution,
} from './projection/reference-resolution.js';

// Projection substrate — population, not schema. `resource_realizations` rows
// for one path in one extent, plus the two path primitives every population
// pass and every enumeration instrument shares.
// Also the run's parse routing (`projection/router.ts`), for a caller assembling a
// population by hand; `populate()` builds the one resolver every ordinary run uses.
// `COLLECTION_MIME_CONFLICT` and its row builder let a consumer FAIL on a config error.
export {
  createCollectionMimeResolver,
  NO_DECLARED_MIME_TYPES,
  type CollectionMimeConflict,
  type CollectionMimeResolver,
} from './projection/router.js';
export {
  collectionMimeConflictCondition,
  collectRealization,
  resolveRealPath,
  COLLECTION_MIME_CONFLICT,
  type ContentDemand,
  type ObservedShape,
  type PathShape,
  type RealizationContext,
  type RealPathResolution,
  type StatedShape,
} from './projection/realizations.js';
export { relativize } from './projection/root-relative-path.js';

// The per-run content cache: one `readFile` + one SHA-256 per file per
// population, however many extents realize it and whether or not the blob stage
// then parses it. Threaded through the run and never a module global — its
// lifetime is one `ProjectionBuilder`, because two populations of a changed tree
// sharing bytes would describe the wrong corpus confidently.
export {
  isPlainUtf8Decoding,
  NO_GIT_MEMBERS,
  RunContentCache,
  readKeyedContent,
  type ContentCacheStats,
  type RunMembersOf,
} from './projection/content-cache.js';

// Blob-keyed section rows, and the heading-tree flattener they share with the
// parse-fact oracle — exported so exactly one walk defines document order.
export { blobSectionsFor, flattenHeadings } from './projection/blob-sections.js';

// The projection container: thirteen row tables, the builder that accumulates
// them, and the read-only base view a contributor is handed. The builder's
// `ensureContentKey` is the demand half of demand-driven keying — the only way
// a `deferred` realization's null `contentKey` ever becomes a real one.
// A read it makes that THROWS is `REALIZATION_PROMOTION_UNREADABLE`: the blob
// layer's `BLOB_UNREADABLE` one tier down, and the row that stops a failed
// promotion looking like a promotion nobody asked for.
export {
  ProjectionBuilder,
  REALIZATION_PATH_COLLISION,
  REALIZATION_PROMOTION_UNREADABLE,
  type Projection,
  type ProjectionBase,
} from './projection/projection.js';

// The table registry: the single authority on table name → row schema → primary
// key → column order. `exportProjection`'s sort keys and the committed JSON
// Schemas are both derived from it, and any storage backend that writes the
// projection out reads it rather than restating a fourth list.
export {
  PROJECTION_TABLES,
  type ProjectionRow,
  type ProjectionTableName,
  type ProjectionTableScope,
  type ProjectionTableSpec,
} from './projection/table-registry.js';

// The relations a lens PRODUCES, shaped for a store without being registered as
// tables — a derived relation has no scope, and never adds a row to a
// materialised table. See the module header for why both are load-bearing.
export {
  allDerivedSpecs,
  DERIVED_TABLES,
  isProjectionTable,
  isRowSetTable,
  queryableRelationNames,
  queryableRelationSpecs,
  rootlessPathRelations,
  storedRelationSpecs,
  type DerivedProducer,
  type DerivedTableName,
  type DerivedTableSpec,
  type ProjectionTableEntry,
  type QueryableRelationSpec,
  type RowSetTableEntry,
  type StoredRelationSpec,
} from './projection/derived-table-registry.js';

// The row-set tables: a stored tier of its own (ledger, budget, eviction), one row set per
// whole identity (`RowSetId`), the instance's head table holding one row per row set.
export {
  ROW_SET_TABLES,
  type RowSetHeadTableName,
  type RowSetInstance,
  type RowSetRows,
  type RowSetRowTypes,
  type RowSetTableName,
  type RowSetTableSpec,
} from './projection/row-set-table-registry.js';
export {
  BUILT_IN_DIGESTS,
  compareRowSetIds,
  ROW_SET_ID_FIELDS,
  ROW_SET_INSTANCE_FIELDS,
  rowSetIdOf,
  rowSetIdText,
  type RowSetDigests,
  type RowSetId,
  type RowSetIdOf,
  type RowSetIdText,
  type RowSetInstanceField,
  type RowSetInstanceFields,
  type RowSetVariants,
} from './projection/row-set-id.js';
export type {
  DataConditionRow,
  DataDocumentRow,
  DataFileRow,
  DataInstance,
  DataNodeRow,
  DataNodeType,
  DataRouteRow,
  DataValueRow,
  DataVariant,
} from './schemas/projection-data.js';
export type {
  TsExportRow,
  TsFileRow,
  TsImportNameRow,
  TsImportRow,
  TsImportsRow,
  TsInstance,
  TsRouteRow,
  TsVariant,
} from './schemas/projection-ts.js';

// Which relations a statement names: the one scan the hydration planner and the SQL gate share.
export { definesCteNamed, identifierSpellings, relationsNamedBy } from './projection/statement-relations.js';
// Where a statement's comments, literals and quoted identifiers are, as SQLite's tokenizer reads them.
export {
  SQL_IDENTIFIER_CHAR,
  SQL_WHITESPACE,
  SQL_WORD_START_CHAR,
  type SqlSpan,
  sqlSpanAt,
  type SqlSpanKind,
  type SqlToken,
  type SqlTokenKind,
  sqlTokens,
} from './projection/sql-lexer.js';

// What each column holds, read out of the row schema. Every storage backend
// needs it — Arrow needs a type per vector, SQL needs one per column — so the
// classification lives beside the registry rather than once per backend.
export {
  type ProjectionColumnKind,
  type ProjectionColumnSource,
  type ProjectionColumnType,
  type ProjectionColumnTypeSource,
  type ColumnRole,
  type ColumnRoles,
  type ScalarCompanions,
  projectionColumnType,
  projectionColumnTypes,
  projectionRowShape,
} from './projection/column-kinds.js';

// The pluggable storage seam. Stated in the projection's own vocabulary — facts
// about blobs, the extent of a tree — so each backend owns its physical
// strategy instead of inheriting another's.
export {
  ALL_BLOB_REQUEST,
  ALL_EXTENT_REQUEST,
  type BlobRequest,
  type BlobScopedRows,
  type BlobScopedTableName,
  type ExtentKey,
  type ExtentRequest,
  type ExtentScopedRows,
  type ExtentScopedTableName,
  type BlobFactsRead,
  type BlobFactsWrite,
  type FactStore,
  type StoreFault,
  type StoreAttachTarget,
  type HarnessPair,
  type ProjectionTableNamesOfScope,
  type RowSetRead,
  type MapRowSetsRead,
  type RowSetGroup,
  type RowSetRequest,
  type RowSetTables,
  type RowSetWrite,
  type WholeRowSet,
  type ReduceCandidate,
  type ReduceName,
  type ReduceSubjectId,
  type ReduceWrite,
  type StoredReduceName,
  type StoredReduceSpec,
  assertWholeRowSet,
  isProjectionStoreDirectoryName,
  projectionShapeDigest,
  projectionStoreDirectoryName,
  reduceSubjectText,
  splitProjectionByScope,
  storedReduceSpecs,
} from './projection/store.js';
export type { RootlessRow, RootlessRows } from './schemas/stored-reduce.js';
export { installReduceOutcomesDump } from './projection/reduce-outcomes-dump.js';

// The store's bookkeeping tables as data (a backend builds their DDL from it;
// the shape digest hashes it), the layout of each tier's stored
// rows, and the measure the tiers' byte budgets are kept in.
export {
  type BookkeepingColumn,
  type BookkeepingColumnType,
  type BookkeepingTable,
  type EncodedStoreValue,
  type StoreBookkeepingTables,
  EXTENT_KEY_COLUMNS,
  STORE_BOOKKEEPING_TABLES,
  STORED_ROW_LAYOUTS,
  type StoredRowLayout,
  rowSetKeyRowBytes,
  storedRowBytes,
} from './projection/store-bookkeeping.js';

// The reuse rule over that seam: whether a stored extent answers THIS run's
// question, and how a projection is put back together from the rows that do.
// Exported because it is the half a second backend must not be free to
// reinterpret — a store holds rows, this decides what they are worth.
export {
  assembleProjection,
  EMPTY_STORED_TIER,
  emptyBlobRows,
  keyedContentKeys,
  selectRequestedContexts,
  selectRequestedRows,
  StoreRequestUnmetError,
  type RequestedContributor,
  type StoredBlobTier,
  uncoveredContentKeys,
} from './projection/store-hydration.js';

// How the registry's names are spelled inside SQL — one rule, beside the
// registry that mints them.
export { quoteIdentifier } from './projection/sql-identifiers.js';

// Lexical reference extraction: reference candidates the markdown AST cannot
// see (@-prefixed tokens, variable-anchored paths, bounded bare tokens).
export {
  codeContextRangesFrom,
  detectVariableExpansion,
  findLexicalReferences,
  type CodeContextRanges,
  type OffsetRange,
} from './reference-lexer.js';
// The three capabilities VAT wants from a parser. Types plus one error class —
// no implementation is reachable from here, so the barrel stays parser-free.
export {
  MissingCapabilityError,
  type FlatHeading,
  type MarkdownParser,
  type ParseCapability,
  type ParseSession,
  type SourceSpan,
  type SpanFacts,
  type SpanKind,
  type StructureFacts,
} from './parse-capabilities.js';
// `LexicalReference` and `ContentMeasures` are Zod-sourced (single source of
// truth) — see schemas/parse-facts.ts, which is also what the parse cache
// validates an entry against.
export type { ContentMeasures, LexicalReference } from './schemas/parse-facts.js';

// Export parser interface for advanced use cases
export type { ParseResult } from './link-parser.js';
export { classifyLink, isLocalFileLink } from './link-classify.js';
// ⛔ No parser module is reachable from this barrel or any published subpath
// but `./parse-conformance` (private dev tooling's in-process harness). Every
// parse runs in the worker; `parser-import-boundary.test.ts` (dev-tools) holds it.

// The content-decoding seam is NOT re-exported here. It is a `utils` primitive
// (`@vibe-agent-toolkit/utils/text` for `decodeTextContent`,
// `@vibe-agent-toolkit/utils/io` for `readTextContent`), and an adopter who
// wants "read a file, decode it" should not have to depend on the projection
// layer to get it. `readContentWithKey` below is what this package adds: the
// decode COMPOSED with a raw-bytes content key.

// Parse identity: which parser a path routes to, and the key a parse result is
// filed under. Path-independent by construction — see content-key.ts.
//
// `ParserKind` has three members: `markdown`, `html`, and `none` for "no
// document parser runs on this". `DocumentParserKind` (from mime-type.ts) is the
// first two — the kinds a parser actually exists for — and it is what
// `parseFileCached` and a `ParseDispatcher` accept. `isParsableContent`
// is the narrowing between them, and is exported because there is no other way
// for a caller holding a path-routed blob to reach the parse path.
// A key is a branded `ContentKey`, `<parserKind>.<keyKind>.<hex>`: `parseContentKey` is the one
// parser, `contentKeyParts` reads its fields back (the parser kind a blob was routed to), two keys
// are equal exactly when their text is (`===`), and keys sort through `orderContentKeys`.
export {
  computeContentKey,
  contentKeyParts,
  ContentKeySchema,
  formatContentKey,
  isParsableContent,
  keyContent,
  orderContentKeys,
  parseContentKey,
  readContentWithKey,
  type ContentKey,
  type ContentKeyParts,
  type FileDecision,
  type KeyKind,
  type KeyedContent,
  type MeasuredContent,
  type ParsableContent,
  type ParserDecision,
  type ParserKind,
} from './content-key.js';
export type { DocumentParserKind } from './mime-type.js';
export { quotableFrontmatterError, quotableParserError } from './parser-error.js';
// The run's one parse routing (projection/router.ts): `parserKindForPath` by the built-in table
// alone, `parserKindForResolvedPath` through the run's collection MIME resolver, so a declared
// `mimeType` overrides the extension table. Every read, key and parse takes a
// `FileDecision`, which only this module makes: `decidePath` by the path alone, `decideMarkdown` for a
// document a contract makes markdown (a `SKILL.md`), `decisionOfText` for a block cut from a read one.
export {
  decideCopy,
  decideDocument,
  decideKeyed,
  decideMarkdown,
  decideUnrecorded,
  decidePath,
  decisionOfText,
  isWithheld,
  wayOffCredentialsList,
  parseRoutingFor,
  parserKindForPath,
  parserKindForResolvedPath,
  type ParseRouting,
} from './projection/router.js';

// The row-set stage (projection/data-stage.ts) over the `data` and `ts` instances: which of their
// relations a run's statements demand, the stage that routes, serves or extracts their row sets for
// one attempt of a query, and the defects it lists as findings. Each instance's routing
// (`dataRoutingFor`, `tsRoutingFor`) is read from the same config the run's.
export {
  dataStageContentOf,
  gitContentPathsOf,
  instanceDemanded,
  NO_DATA_STAGE_SEAMS,
  NO_INSTANCE_DEMANDED,
  rowSetDefectIssues,
  rowSetDemandOf,
  runDataStage,
  type DataStageResult,
  type DataStageSeams,
  type DataValuesSource,
  type RowSetDefect,
  type RowSetSource,
} from './projection/data-stage.js';
export type { RowSetDemand } from './projection/row-set-instances.js';
// The maps an adopter wrote (`resources.maps`): which of them a statement reaches, loading those, and
// running them over the files each one gets. Their relations' specs are made in the run.
export { ownerCtesOf, ownersNamedBy } from './projection/statement-relations.js';
export { type Reach, reachOf } from './projection/adopter-reach.js';
export { absentModule, filesOfModules, type LoadingOne, loadMaps, type MapRefusal, reduceLoader } from './projection/map-loading.js';
export type { MapStore } from './projection/map-declarations.js';
export { mapsRoutingFor, mapUnusedFindings } from './projection/map-routing.js';
export type { MapRelations, SqlTable } from './projection/map-relations.js';
export { type ReachedReduce, runReachedReduce } from './projection/reduce-in-a-run.js';
export { MAP_ROW_SET_TABLES, type MapFailureRow, type MapRowRow, storedRowSetSpecs, type StoredRowSetSpec } from './projection/map-row-sets.js';
export type { Printed, RunResult, SqlRow, SqlRows } from './projection/named-in-config.js';
export { runMapOnText } from './projection/run-map-on-text.js';
export { runReduceOnRows } from './projection/run-reduce-on-rows.js';
export { MapStage, routeMaps, type RoutedMaps, type StagedMap } from './projection/map-stage.js';
// The workspace resolve step's answer (`DataStageResult.workspace`).
export type { WorkspaceAnswer } from './projection/workspace-packages.js';
// The tsconfig resolve step's answer (`DataStageResult.tsconfig`) and the compiler set a project's
// config names (`resources.typescript.compilers`, else the default).
export type { TsconfigAnswer } from './projection/tsconfig-step.js';
// The TypeScript resolve step's answer (`DataStageResult.tsResolve`): `ts_import_targets`, `ts_program_files`, `ts_import_conditions`.
export type { TsResolveAnswer } from './projection/ts-resolve-step.js';
export { compilersFromConfig } from './projection/tsconfig-invocations.js';
// The project's declared configs (`resources.typescript.configs`) placed under a run's roots: the data stage's `declaredConfigs`.
export { declaredTsconfigsOf } from './projection/tsconfig-declared.js';
// The run's git content (`git_content`), from the snapshot the git crawl is built on, and whether the
// statements demand it.
export { gitContentDemanded, gitContentListing } from './projection/git-content.js';
// The run's root, settled: what judges a credentials file, and what a run finds, keys and reads its files under.
export { asTyped, type RunRoot, runRootOf, toldTyped } from './projection/identity.js';
export { fileTextColumns } from './projection/withheld-rows.js';
export { dataCredentialFileFindings, dataIncludeGlobInertFindings, dataRoutingFor, documentWithheldIssue, tsCredentialFileFindings, tsRoutingFor, withheldDocumentFindings, type DataRouting, type TsRouting } from './projection/router.js';

// Parse cache: the disk-backed store `ResourceRegistry` files parse facts in,
// and where it puts them. Exported for two callers only — an operator surface
// that reclaims the space (`vat cache clear` needs `clear()` and a path to name
// in its output), and a test or embedder that wants the registry pointed at a
// private directory via `ResourceRegistryOptions.parseCache`.
//
// `dehydrate` / `rehydrate` / `ParseFacts` are
// deliberately NOT re-exported here: they are the on-disk serialization, the
// same category as the link-parser internals this file already withholds (see
// the note further down). Nothing outside the cache should be able to mint or
// read an entry payload — a well-formed entry filed under the wrong key is the
// one failure mode fail-soft IO handling cannot catch.
//
// The parse route — the ONE way any caller outside a crawl parses a document
// (ADR I11). `parseFileCached` (a file) and `parseContentCached` (a string) serve
// a cache hit on this thread and parse a miss in the bounded worker pool, under
// its limits (ADR I8); nothing parses on the calling thread. A caller that parses
// many documents holds one dispatcher for the run (`withParseDispatcher`) and
// passes it as `{ dispatcher }`, so the run pays one worker start, not one per
// file; a call without one builds a one-thread pool on a miss and shuts it down.
// A pool's shutdown parks its healthy idle threads (unref'd) for the next pool of
// the same shape, so a process pays one worker start per concurrent thread, not
// one per pool; a parked thread closes itself after a few idle seconds.
//
// A caller that wraps a parse in a per-document `try` classifies what it caught
// with `classifyParseFailure` — an ALLOWLIST (a per-run refusal, the parser's own
// throw over the bytes, a read the OS refused) that rethrows everything else
// untouched, so a broken INSTALL or any other VAT defect is never reported as a
// broken DOCUMENT. The parser is loaded lazily, past the parse cache's hit-path
// return (a fully warm run must load no parser at all), so the load happens INSIDE
// those trys by design and position cannot be the guard. `isParserUnavailable`
// names one of those defects for a test or a report; it is never a catch's guard.
export {
  ParseDispatcher,
  parseContentCached,
  parseFileCached,
  parseInputRefusal,
  readContentForParse,
  withParseDispatcher,
  type ParsePoolPolicy,
  type ParseRoute,
} from './parse-dispatcher.js';
export {
  ParseCache,
  ParserUnavailableError,
  defaultParseCache,
  isParserUnavailable,
  isVatCacheRootEntryName,
  keepsNothing,
  parseCacheDirectory,
  vatCacheNamespace,
  vatCacheNamespaceRoot,
  withoutDiskCaches,
  type ParseCacheOptions,
  type ParseCacheStats,
} from './parse-cache.js';

// Parse limits: what `ResourceRegistry.addResource` throws when one document's
// parse is refused for this run — a `ParseLimitError` at a limit, a
// `ParseWorkerDiedError` when the worker holding it died — and the shape a
// caller names tighter limits in (`ParsePoolPolicy.limits`). The batch path
// (`addResources`) records both as findings instead; a caller of the
// single-file path classifies them with the predicates, which read `code`.
export { classifyParseFailure, type ParseFailureKind } from './parse-failure.js';
export {
  DEFAULT_PARSE_LIMITS,
  SKILL_TEXT_HELD_LIMITS,
  ParseLimitError,
  ParseWorkerDiedError,
  isParseLimitError,
  isParseWorkerDiedError,
  isPerRunParseRefusal,
  type PerRunParseRefusal,
  type ParseLimitName,
  type ParseLimits,
} from './parse-limits.js';

// HtmlParseError is Zod-sourced (single source of truth) — see schemas/resource-metadata.ts.
export type { HtmlParseError } from './schemas/resource-metadata.js';
export { rewriteHtmlLinks, type UnappliedRewrite } from './html-transform.js';

// Export frontmatter validation: `validateCompiledFrontmatter` against a schema
// compiled once (the form for many documents); `validateFrontmatter` compiles per call.
export { validateCompiledFrontmatter, validateFrontmatter } from './frontmatter-validator.js';

// The one loader and compiler for config-supplied JSON Schemas and their
// cross-file `$ref`s. Every schema path an adopter names (collection
// `frontmatterSchema`, the CLI's `--frontmatter-schema`, the packager's
// rewriter, `vat doctor`) loads through `loadSchema`; a collection's compile
// options come from `collectionCompileOptions`. A closure lists every file it
// read (`SchemaFile`: its absolute `path`, how messages show it, and its
// schema). A load failure is recognised by `isSchemaLoadError`, never by its class.
export {
  collectionCompileOptions,
  compileSchema,
  isSchemaLoadError,
  loadSchema,
  type CompiledSchema,
  type SchemaClosure,
  type SchemaCompileOptions,
  type SchemaFile,
  type SchemaLoadError,
  type SchemaLoadFailure,
} from './schema-loader.js';

// Public Ajv factory for adopters consuming VAT-generated schemas. Registers
// URI-family formats (uri, uri-reference, iri, iri-reference) so schemas
// compile cleanly under Ajv strict mode without throwing on "unknown format".
export { createAjvWithUriFormats } from './ajv-factory.js';

// Export content transform engine for link rewriting
export {
  transformContent,
  type ContentTransformOptions,
  type LinkRewriteMatch,
  type LinkRewriteRule,
  type ResourceLookup,
} from './content-transform.js';

// Note: link-parser and link-validator internals are NOT exported
// They are implementation details. Users should use ResourceRegistry API.

// Export href resolution utility (shared by audit and validate code paths)
export { resolveLocalHref, type ResolveLocalHrefResult } from './utils.js';

// The one statement of what a frontmatter ROOT may be — a plain mapping. The
// skill lane's `parseFrontmatter` reads it, so a `!!set` / `!!omap` /
// `!!timestamp` / `!!binary` root is "not a mapping" on every lane.
export { isPlainMapping } from './frontmatter-codec.js';

// Export frontmatter editor primitive (comment-preserving round-trip)
export {
  openFrontmatter,
  FrontmatterParseError,
  type FrontmatterEditor,
} from './frontmatter-editor.js';

// Export rewriter helpers (built on FrontmatterEditor + shared callback shape)
export {
  rewriteFrontmatterUriReferencesFromSchema,
  rewriteFrontmatterFieldsAtPaths,
  rewriteBodyLinks,
  type RewriteHref,
} from './rewriter-helpers.js';

// Export project config parsing
export {
  parseConfigFile,
  loadConfig,
  readConfigText,
  readConfigTextSync,
} from './config-parser.js';

export {
  CONFIG_LOAD_CODE,
  formatConfigValidationError,
  parseConfigAllowingUnknownKeys,
} from './config-issues.js';

export {
  EXAMINED_ALLOWED,
  ExternalPluginSourceSchema,
  ProjectConfigSchema,
  SkillExecutableEntrySchema,
  SkillFileEntrySchema,
  SkillsConfigSchema,
  SkillPackagingConfigSchema,
  SkillSourceDescriptorSchema,
  TestConfigSchema,
  type SkillExecutableEntry,
  type SkillSourceDescriptor,
  type TestConfig,
} from './schemas/project-config.js';

// linkAuth content-fetch primitive. Ships standalone;
// callers wire it into asset-reference / bundling consumers as they need.
export {
  fetchAuthenticated,
  type ContentFetchResult,
  type ContentMetadata,
  type FetchAuthenticatedOptions,
} from './link-auth-content-fetch.js';

// Token-resolution memo wrapper. High-volume callers iterating many URLs
// from the same provider wrap their deps once and reuse the result, so
// expensive token sources (`gh auth token` etc.) run at most once.
export {
  wrapLinkAuthDepsWithMemo,
  type LinkAuthDeps,
} from './link-auth-deps-memo.js';

// Bridge from adopter `resources.linkAuth` (Zod-validated) to the engine's
// `LinkAuthConfig` (fully-expanded providers). Adopters carrying a parsed
// config can hand it directly to `fetchAuthenticated` via this bridge.
export { buildLinkAuthEngineConfig } from './link-auth-config-build.js';
// The refusal `buildLinkAuthEngineConfig` throws for a provider that cannot
// compile — named, so a caller can tell a config error from an engine bug.
export { LINK_AUTH_CONFIG_CODE, LinkAuthConfigError } from './link-auth/compile-check.js';
export { compileCollectionMatcher, type CollectionMatcher } from './collection-matcher.js';

// linkAuth pure engine — public API only.
// Internal helpers (rewrite, build-headers, etc.) stay module-private.
export {
  type LinkAuthConfig,
  type Provider,
  type ProviderAuth,
  type ProviderCheck,
  resolveAuthenticatedUrl,
  type ResolveOutcome,
} from './link-auth/resolve.js';
export type { ProviderMatch } from './link-auth/select-provider.js';
export type { RewriteRule } from './link-auth/rewrite.js';
export { defaultRunCommand, type TokenSource } from './link-auth/resolve-token.js';
export { expandMacro, UnknownMacroError } from './link-auth/expand-macro.js';

// The extent-contributor seam (zones §7.1/§7.4/§7.5): the interface every
// extent contributor implements, the registry the merge driver partitions by
// stratum, and the required extent digest that makes two populations
// comparable. `ProjectionBase` is deliberately NOT re-exported on this line —
// it belongs to the projection container's declaration.
export {
  ContributorRegistry,
  extentDigest,
  type ContributorStratum,
  type ExtentContribution,
  type ExtentContributor,
} from './projection/contributor.js';

// Blob-keyed reference rows — a parser AST's links (mdast or parse5) and the
// raw-source lexer's tokens unified into one position-ordered ordinal space.
//
// `AST_SYNTACTIC_FORMS` is exported because it is the producer's own answer to
// "which rows came from a parser?". A consumer that reconstructs it by hand is a
// second opinion that goes stale the next time a parser is added.
export {
  AST_SYNTACTIC_FORMS,
  blobReferencesFor,
} from './projection/blob-references.js';

// THE route every read takes before a parse, in every lane: not text, no parser,
// or a parse. Exported for the CLI's parse-fact snapshot, which must route
// exactly as the registry does rather than restate the rule.
export { contentRoute } from './projection/document-facts.js';

// The filesystem extent (zones §2): everything on disk under the root, files
// AND directories, excluding NEVER_CRAWL_GLOBS but deliberately NOT build
// output — this is the extent that sees what the git extent cannot.
// Its demand is a required constructor argument; every resources lane passes
// DEFAULT_CONTENT_DEMAND so they share one store key. Its five condition codes
// are exported so a census of absence causes reads the extent where new causes
// are likeliest to appear.
export {
  DEFAULT_CONTENT_DEMAND,
  EXTENT_DIRECTORY_UNLISTABLE,
  EXTENT_SYMLINK_NOT_REALIZED,
  EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT,
  EXTENT_SYMLINK_TARGET_UNREADABLE,
  EXTENT_SYMLINK_TARGET_UNRESOLVED,
  FilesystemExtentContributor,
} from './projection/contributors/filesystem-extent.js';

// The agentic-convention classifier and its producer — the first contributor
// that answers "what IS this file" rather than "does it exist".
//
// ⚠️ No longer the ONLY producer of `resource_tags`: `ClaudeRulesScopeContributor`
// files `rule-scope` rows from the `closure` stratum, because the fact it
// classifies on lives in frontmatter and `blobs` does not exist until after
// `base` has run. It is still the only producer of `loading`, deliberately — see
// that module for why a second one would end the one-loading-row-per-identity
// invariant `strongestLoading` exists to hold.
export { AgenticConventionContributor } from './projection/contributors/agentic-convention.js';
export {
  CLAUDE_MD_TAG,
  classifyPath,
  LOADING_TAG,
  pluginRootsFrom,
  RULE_SCOPE_TAG,
  RULES_FILE_TAG,
  strongestLoading,
} from './projection/agentic-tags.js';
export type { AgenticTag, PluginRoots, RuleScope, TagLoading } from './projection/agentic-tags.js';

// The Claude `@`-import closure: one extent per `CLAUDE.md` / `.claude/rules`
// root, the roots discovered through `classifyPath` rather than a second glob.
export {
  CLAUDE_IMPORT_CONTRIBUTOR_ID_PREFIX,
  CLAUDE_IMPORT_KIND,
  ClaudeImportExtentContributor,
  claudeImportContributorId,
  claudeImportExtentDeclaration,
  claudeImportRootsFrom,
} from './projection/contributors/claude-import-extent.js';

// The `rule-scope` producer: the frontmatter fact `classifyPath` structurally
// cannot see, since it runs in `base` and `blobs` does not exist until after.
export {
  CLAUDE_RULES_SCOPE_KIND,
  ClaudeRulesScopeContributor,
  ruleScopeFor,
} from './projection/contributors/claude-rules-scope.js';

// The lane that assembles the three above, plus one `@`-import extent per root.
// It asks the resources lanes' question, so it shares their store key.
export {
  buildClaudeContextPopulation,
  type ClaudeContextPopulation,
} from './projection/claude-context-population.js';

// The §6 query over that lane's projection — "what loads at this path, and why".
// `claudeAncestry` and `selectRules` are deliberately NOT exported: they are this
// function's internals, nothing outside the package calls them, and pre-1.0 an
// unexported symbol costs nothing while a published one is a contract.
export {
  whatLoadsAt,
  type Admission,
  type GradedCondition,
  type LoadClass,
  type LoadedContext,
  type LoadedContextAnswer,
  type LoadedRow,
  type RefusedContextFile,
} from './projection/claude-context-query.js';

// What the harness actually CHARGES for what the query says is loaded — the
// 4 MiB `CLAUDE.md` cliff, the subtree it prunes behind it, and the counters that
// stop a sum being read as the whole story.
// `CLAUDE_OVERSIZE_BYTES` is deliberately NOT among them: it is the harness
// profile's own quantity (`harness/claude-code.ts`), `account` is merely a
// consumer of it, and the one test that needs the boundary imports it from
// there directly. Pre-1.0, an unexported symbol costs nothing while a
// published one is a contract.
export {
  account,
  type AccountedContext,
  type AccountedRow,
  type SizeCliffState,
  type ContextTotals,
} from './projection/claude-context-accounting.js';

// The instruction chain as RELATIONS, flattened for SQL. A lens evaluator
// (`packages/cli/src/utils/claude-context-lens.ts`) is the only caller. There is
// no threshold or verdict over these rows anywhere in VAT: an adopter who wants
// one writes it in `resources.checks`.
export {
  claudeContextRelations,
  contextChainId,
  type ClaudeContextRelations,
} from './projection/claude-context-relations.js';

// The same collapse as a REPORT: what it costs to work in each part of a
// tree. `vat claude context --all` used to answer every realized path — 10,438
// answers and 205,918 lines on one adopter tree, which is a report nobody can
// read and an agent cannot afford. This reports the always-loaded floor once per
// distinct instruction chain, and the on-demand burden per DIRECTORY, because
// only the first of those two collapses.
//
// `contextRegions` is exported because the region model has TWO callers inside
// this package (the cost map and the relations), so it is a real seam rather than
// one lane's private helper. Its soundness is guarded by the chains oracle suite.
export {
  buildContextCostMap,
  type ContextCostMap,
  type DirectoryCost,
  type RegionCost,
  type UnmeasuredRowCounts,
} from './projection/claude-context-cost-map.js';
export {
  contextRegions,
  type ContextRegion,
} from './projection/claude-context-regions.js';

// The COMPLEMENT of the query: what the loaded set POINTS AT in one hop and the
// harness does not load. Its own row shape on purpose — a voluntary markdown link
// has no honest `loadClass`, and folding it into `LoadedRow` would make the
// on-demand total un-addable. The two answers partition: a target already in the
// loaded set is excluded here.
// The internals (`hasUriScheme`, `resolveTarget`) stay unexported for the same
// reason `selectRules` does — pre-1.0, a published symbol is a contract.
export {
  discoverableFrom,
  type DiscoverableContext,
  type DiscoverableRow,
  type DiscoveryCitation,
  type DiscoveryReach,
  type DiscoveryTotals,
} from './projection/claude-context-discovery.js';

// What the answer deliberately does not settle, as DATA rather than prose in a
// doc: the command prints these beside every number, because a limit a reader has
// to go and find is a limit that never reaches the person acting on the number.
// The bounds statement ships WITH the list, so a consumer that renders the limits
// cannot reach them without also reaching the sentence that frames them.
//
// `CLAUDE_CONTEXT_RELATION_LIMITS` is the same discipline on the SQL route: the
// subset (composed by id) plus the two limits that exist only because the answer
// is flattened into per-chain rows. `vat resources query` and `vat resources
// check` publish it whenever the claude-context lens was evaluated.
export {
  CLAUDE_CONTEXT_BOUNDS_STATEMENT,
  CLAUDE_CONTEXT_LIMITS,
  CLAUDE_CONTEXT_MODELLED_BEHAVIOURS,
  CLAUDE_CONTEXT_RELATION_LIMITS,
  LIMIT_DIRECTIONS,
  type ModelledBehaviour,
  type StatedLimit,
} from './projection/claude-context-limits.js';


// One crawl API, two implementations (scanning-and-caching §3.3): the walk, and
// git plus a bounded walk of only what git cannot see. Same population, two cost
// models — which is exactly what makes them differentially testable.
export {
  crawlSourceFor,
  EXTENT_SOURCE_FILESYSTEM,
  EXTENT_SOURCE_GIT,
  FilesystemCrawlSource,
  gitExtentSelected,
  GitCrawlSource,
  listingRefusalRemedy,
  CRAWL_SOURCE_KINDS,
  type CrawlSource,
  type CrawlSourceKind,
  type EnumeratedPath,
  type FilePlace,
} from './projection/crawl-source.js';

// The resources lane's population, sourced from that extent instead of from
// `git ls-files` — which is what lets `vat resources validate` see a markdown
// file the author has written but not yet committed.
// A project's own SQL assertions over its projection: what a returned row MEANS.
// The statement itself is the CLI's business — only it knows a storage backend
// exists — so the rule engine here never opens a database.
export {
  CHECK_EVIDENCE_VALUE_SCHEMA,
  CHECK_FINDING_COLUMNS,
  CHECK_REFUSAL_REASON_SCHEMA,
  checkStatements,
  describeUninterpretableExamined,
  describeUninterpretableRows,
  examinedCount,
  issuesFromCheckRows,
  LENS_REFUSAL_CODES,
  nearMissesOf,
  PROJECTION_ROWS_UNREADABLE_CODE,
  PROJECTION_STATEMENT_REFUSED_CODE,
  uninterpretableRowsReason,
} from './projection/sql-checks.js';
export type {
  CheckIssue,
  CheckRowConversion,
  ExaminedShapeReason,
  LensRefusalCode,
  NearMiss,
} from './projection/sql-checks.js';

// VAT's OWN default assertions over the same projection — TypeScript predicates,
// never SQL, because a default-on rule written as a statement would make the
// engine mandatory for everyone who inherits it. The CLI binds them to the
// projection it just built and runs them beside the project's declared checks.
export {
  bindBuiltinChecks,
  BUILTIN_CHECKS,
  CLAUDE_RULE_FRONTMATTER_INVALID_CHECK,
  CLAUDE_RULE_GLOB_INERT_CHECK,
  CLAUDE_RULE_LINK_UNCHECKED_CHECK,
  type BoundBuiltinCheck,
  type BuiltinCheck,
  type BuiltinCheckInput,
} from './projection/builtin-checks.js';
export { BUILTIN_CHECK_NAMES } from './projection/builtin-check-names.js';

export {
  buildResourcePopulation,
  buildResourceProjection,
  type ResourceEnumeration,
  type CrawlPopulation,
  type ResourcePopulationSource,
  type StoredDocumentFacts,
} from './projection/resource-population.js';
// The one data-claim decider, for an instrument that restates what a crawl admits by claim.
export { dataClaimsFor, type DataClaims } from './projection/data-claims.js';
// A crawl's members: what it admits, and what it claims (`NO_POPULATION_CLAIMS` for a crawl that claims nothing).
export { type IgnoredRefusals, NO_POPULATION_CLAIMS, type PopulationClaims, type PopulationMembers } from './projection/population-members.js';

// What the lanes of one VAT process run share (content-keying-and-git.md, rule 4).
export {
  IGNORE_HOME_SETTLEMENT,
  runContentSource,
  RunPopulation,
  StoreQuestionUnavailableError,
  withPopulationRun,
  withRunPopulation,
  type HomeSettlement,
  type PopulationMembersOf,
  type PopulationRun,
  type RunContentSource,
  type RunPopulationOptions,
} from './projection/run-population.js';
export type { PopulationUnreadablePolicy } from './projection/crawl-source.js';

// The git extent (zones §2): tracked ∪ (untracked ∧ ¬ignored) — what a clone
// sees. Its disagreement with the filesystem extent over a gitignored path is
// the visible-to-you/invisible-to-CI fact, not an inconsistency.
export {
  GIT_EXTENT_CONTRIBUTOR_ID,
  GIT_EXTENT_KIND,
  GIT_EXTENT_ORIGIN,
  GitExtentContributor,
} from './projection/contributors/git-extent.js';

// The one spelling of an extent's `resolution_contexts.contextId`. Every extent
// id carries its root, so two federated roots' same-kind (and same-package)
// extents cannot collide in a table keyed on `contextId` alone.
export { extentContextId } from './projection/contributors/context-id.js';

// The stratified merge driver (zones §7.2): base contributors run once, closure
// contributors iterate to a fixed point under a declared cap, and a cap that is
// reached while digests are still moving THROWS rather than returning the
// truncated extent it had reached.
//
// It also owns the post-fixpoint re-run of the blob stage: demand-driven keying
// means a `deferred` realization can become `keyed` during the closure stratum.
export {
  CONTENT_PARSING_DERIVE,
  CONTENT_PARSING_SKIP,
  ClosureNonConvergenceError,
  describeStoreMiss,
  MEMBERSHIP_EXTENT_REQUEST,
  POPULATION_ORIGINS,
  populate,
  populationOracles,
  readStoredMembership,
  storeMissOf,
  type ContentParsing,
  type ContributorTiming,
  type PopulateOptions,
  type PopulateResult,
  type PopulationCache,
  type PopulationOutcome,
  type RealizedContent,
  type RealizedContentKeys,
  type StoredMembership,
  type StoreMiss,
  type TreePopulationOptions,
} from './projection/merge.js';

// The one line a user sees when a population holds content it declined to
// derive or mis-decoded. A function of the projection's stored rows, so a store
// hit reports exactly what the derive that wrote it would have — nobody queries
// a projection they were never told to look at.
export {
  BLOB_REFUSAL_CONDITION_CODES,
  describeBlobRefusals,
  notAdmittedRealizations,
  type BlobRefusalRows,
} from './projection/blob-refusals.js';
// The other kind of `blob_conditions` code: a finding about a blob that was
// derived. With `BLOB_REFUSAL_CONDITION_CODES` it is every code a row carries,
// so a census of refusals classifies each row from these two lists alone.
export { BLOB_FINDING_CONDITION_CODES } from './projection/blob-facts.js';
// The ONE reader that rebuilds a resource's blob facts from the stored rows, and
// which resource and link fields it rebuilds: what the store-fidelity round trip
// in projection-sqlite holds against the cold registry.
export {
  BLOB_FACT_FIELDS,
  type BlobCoverageRows,
  blobFactsReader,
  RESOURCE_LINK_FACT_SOURCES,
  type BlobFactsOutcome,
  type BlobFactsReader,
} from './projection/blob-resource-facts.js';

// The declarative closure primitive (zones §7.3): a closure-defined extent is a
// GENERIC contributor handed an `ExtentDeclaration`, never new privileged code —
// which is what makes "a built-in must be expressible the way a config-declared
// one would be" satisfiable alongside the declarative-only rule. Identity (`id`,
// `kind`) comes from the constructor because the registry partitions on it before
// `contribute` runs; extent SHAPE arrives through `parameters`, so
// `zone_provenance.parameterSet` records what actually shaped the extent.
export {
  CLOSURE_CONTRIBUTOR_ID_PREFIX,
  CLOSURE_DEPTH_EXCEEDED,
  CLOSURE_REFERENCE_OUTSIDE_ROOT,
  CLOSURE_REFERENCE_UNRESOLVED,
  CLOSURE_ROOT_ABSENT,
  ClosureExtentContributor,
} from './projection/contributors/closure-extent.js';
export {
  ExtentDeclarationSchema,
  ExtentRefusalRuleSchema,
  ExtentsConfigSchema,
  ReferenceDialectSchema,
  type ExtentDeclaration,
  type ExtentRefusalRule,
  type ExtentsConfig,
  type ReferenceDialect,
} from './schemas/project-config.js';
// How a declaration's `referenceDialect` is actually applied. Exported beside
// the schema because a consumer that declares `claude-import` and then resolves
// a token itself must reach the same reading the closure uses — a second
// interpretation of the same field is the drift the declared dialect exists to
// prevent.
export { resolveDialectRef } from './projection/contributors/reference-dialect.js';

// The blob-derivation stage the merge driver runs between the base and closure
// strata: the step that turns the base's `contentKey` columns into the four
// blob-keyed tables. Not a contributor — it declares no extent — but without it
// `blob_references` is empty, every closure extent is its declared root and
// nothing else, and the run reports success. Every keyed blob is derived,
// including the non-markdown ones, because the raw-source reference lexer is
// what lets a skill's `.mjs` scripts be closure members at all.
export { populateBlobs, type BlobPopulationOptions, type BlobPopulationResult } from './projection/blob-population.js';
export { BLOB_CONTENT_CHANGED, BLOB_NOT_TEXT, BLOB_PARSE_FAILED, BLOB_PARSE_LIMIT_EXCEEDED, BLOB_PARSE_WORKER_DIED, BLOB_TEXT_WITHHELD, BLOB_UNREADABLE } from './projection/blob-condition-codes.js';

// A warm run's blob tier read failing is the store's refusal, by this code (the CLI's refusal table);
// and what the stored admission reads of the tier, which the CLI's in-process cost arms damage table by table.
// `hydratesUnder` and `storedComputeBy` are warm admission's own predicates, exported so `vat
// validate`'s checks overlap gate judges "admitted from the store" by them, never by a copy.
export { PROJECTION_STORE_READ_FAILED_CODE } from './projection/stored-reads.js';
export {
  ADMISSION_BLOB_REQUEST,
  hydratesUnder,
  storedComputeBy,
  type StoredComputeBy,
  type StoredContent,
} from './projection/stored-admission.js';

// Emitting the projection as a document — "no engine" (zones §15 step 6). Rows
// out; no index, no join, no filter, no query. Two properties are load-bearing:
// `roots.path` is the only absolute path in the model and is replaced with
// ROOT_PATH_PLACEHOLDER (VAT has already shipped evidence leaking $HOME), and
// every table is sorted by its primary key — one of `crawlDirectory`'s two
// routes enumerates in FILESYSTEM order, so an export carrying insertion order
// would make any golden differ between ext4, APFS and NTFS. Key order within a
// row is imposed here too, out of the table registry, so a projection a
// population derived and the same projection read back out of a store are the
// same bytes rather than the same values in whatever order each built them.
export {
  ROOT_PATH_PLACEHOLDER,
  UnregisteredProjectionColumnError,
  compareRows,
  exportProjection,
  serializeProjection,
  type ProjectionDocument,
  type RowComparator,
  type RowOrderSource,
} from './projection/export.js';


// ARD (Agentic Resource Discovery) entry emission — "emit, never depend".
// ARD is v0.91, status Proposal: VAT builds entries out of surfaces it already
// declares and never reads one back or derives behaviour from one. The Zod
// schema here is what the emitter is written against; the vendored
// `docs/external/ard/ard-entry.schema.json` stays the authority the test suite
// judges emitted instances by. Two of the four surfaces derive NO media type,
// because the specification names none for them — that refusal is the design,
// not a gap. See docs/concepts/knowledge-interop-formats.md.
export {
  ARD_CONTEXT_URI,
  ARD_DEFAULT_NAMESPACES,
  ARD_IDENTIFIER_PATTERN_SOURCE,
  ARD_NAME_SEGMENT_PATTERN,
  ARD_PUBLISHER_SEGMENT_PATTERN,
  ARD_SKILL_MEDIA_TYPE,
  ARD_WELL_KNOWN_PATH,
  ArdDerivationError,
  ArdEntrySchema,
  ArdManifestSchema,
  ArdMetadataValueSchema,
  ArdTrustManifestSchema,
  ardEntryOverrideKey,
  buildArdEntries,
  buildArdEntry,
  buildArdManifest,
  defaultArdNamespace,
  deriveArdMediaType,
  findArdEntryOverride,
  findShadowedArdOverrideKeys,
  isArdBaseUrl,
  isArdIdentifier,
  isArdNameSegment,
  isArdPublisherDomain,
  isArdUrlPath,
  writeArdManifest,
  type ArdEntry,
  type ArdManifest,
  type ArdSurface,
  type ArdSurfaceKind,
  type ArdTrustManifest,
  type ShadowedArdOverrideKey,
} from './ard/index.js';

// The `ard:` config block itself. Exported beside the emitter because a caller
// that assembles surfaces (the CLI does) needs the config type to hand to
// `buildArdEntry`, and re-declaring it would be a second source of truth for a
// shape `ProjectConfigSchema` already owns.
export {
  ArdConfigSchema,
  ArdEntryOverridesSchema,
  ArdTrustManifestConfigSchema,
  type ArdConfig,
  type ArdEntryOverrides,
  type ArdTrustManifestConfig,
} from './schemas/project-config.js';

// OKF (Open Knowledge Format) bundle conformance — producer-side only.
// A bundle is a DIRECTORY of markdown concepts (§3), so the population VAT
// judges is spec-defined and maximal: every non-reserved `.md` beneath the
// declared root. There is deliberately no include/exclude to narrow it — a glob
// that matched fewer files would let VAT certify a bundle while a file it never
// read broke conformance. §11's "a consumer MUST NOT reject ..." binds
// consumers; VAT is tooling for publishers, so findings default to `error`.
// The frontmatter schema is a `z.looseObject` for the mirror-image reason: an
// adopter's bundle is EXTERNAL data, and §4.1 forbids rejecting unknown keys.
// See docs/concepts/knowledge-interop-formats.md.
export {
  OKF_FINDING_CODES,
  OKF_UNKNOWN_BUNDLE_CODE,
  discoverOkfBundle,
  okfBundleRuns,
  validateOkfBundle,
  type OkfBundleFiles,
  type OkfBundleReport,
  type OkfBundleRunOptions,
  type OkfFinding,
  type OkfFindingCode,
  type ValidateOkfBundleOptions,
} from './okf/index.js';

// The OKF concept-document frontmatter schema, and the `okf:` config block.
// The schema also ships as a committed JSON Schema sibling
// (`schemas/okf-concept-frontmatter.json`) so an adopter can point a
// collection's `frontmatterSchema` at it through `resolveAssetReference` —
// which is why tracking a future OKF revision is a file swap, not a code change.
export {
  OkfConceptFrontmatterSchema,
  OkfSourceSchema,
  type OkfConceptFrontmatter,
  type OkfSource,
} from './schemas/okf-concept.js';
export {
  OkfBundleConfigSchema,
  OkfConfigSchema,
  type OkfBundleConfig,
  type OkfConfig,
} from './schemas/project-config.js';

// The skill-text core: the text half of every skills-phase detector, as a pure
// function of a document's text and the declaration of every pattern it applies.
// agent-skills rebuilds its issues and evidence from these records.
export {
  EXTERNAL_CLI_BINARIES,
  SKILL_TEXT_DECLARATION,
  SKILL_TEXT_FAMILY_PATTERNS,
  type PatternId,
  type SkillTextDeclaration,
  type SkillTextFamily,
  type SkillTextFamilyPatternId,
  type VariantId,
} from './skill-text/declaration.js';
export { skillTextFactsOf } from './skill-text-facts.js';
// The one frontmatter fence rule: agent-skills' `parseFrontmatter` and the core's body families both apply it.
export { frontmatterFencesOf, type FrontmatterFences } from './skill-text/frontmatter-fences.js';
export { type FrontmatterFence, type SkillTextFacts, SkillTextFactsSchema, type SkillTextMatch } from './schemas/skill-text-facts.js';
