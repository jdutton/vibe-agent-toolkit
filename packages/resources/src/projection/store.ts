/**
 * The storage port, {@link FactStore}: the one seam a projection **store**
 * implements — the named interface that lets a storage backend be swapped
 * without changing anything above it. A backend is chosen and injected by the
 * CLI; nothing in this package names one.
 *
 * A store is a cache, not an export. Nothing here promises durability, a stable
 * on-disk format, or a migration path: recovery is always "populate it again".
 * What it promises is that a second run over an unchanged tree does not have to
 * re-derive what the first one already knew.
 *
 * ## The seam is semantic, and that is the whole design
 *
 * The obvious shape — *publish an immutable batch of files, resolve the set of
 * files to read* — is a **columnar file store's** physical model, and writing it
 * down as the interface would force every other backend to imitate a file set it
 * has no reason to have. A SQLite backend implementing "publish a batch" would
 * be emulating immutable extents on top of a store whose entire advantage is
 * that it can update a row in place.
 *
 * So the operations are stated in the vocabulary of the projection itself —
 * **facts about blobs**, and **the extent of a tree** — and each backend owns
 * its physical strategy underneath. The test this interface had to pass was that
 * the same two writes land naturally in either physical model:
 *
 * | | `projection-sqlite` | a file-per-table backend |
 * |---|---|---|
 * | {@link FactStore.writeBlobFacts} | one `BEGIN IMMEDIATE` transaction: look up each key covered at read in the ledger, replace the keys uncovered at read or evicted since, re-stamp every held key; then, in short transactions of their own, evict the oldest keys past `blobTierBudgetBytes`, never the write's own (excluded by key) | a staged file per table, renamed into a content-addressed directory |
 * | {@link FactStore.writeExtent} | delete-then-insert under the key, one transaction | a file per table under `root=…/tree=…/`, published through a manifest |
 * | {@link FactStore.readExtent} | `SELECT … WHERE rootId = ? AND treeHash = ?` | read the manifest, then scan exactly the files it lists |
 *
 * Neither column is awkward, which is what the seam had to demonstrate. Only the
 * first column ships: a columnar backend was built and then **removed**, because
 * the access pattern a cache actually needs is a keyed point lookup — read one
 * extent, read the facts for a set of content keys — which is the one shape a
 * scan-oriented format is worst at.
 *
 * ## Why the two scopes are separate operations
 *
 * {@link ProjectionTableScope} splits the tables in two, and the split is
 * a difference in *lifetime*, not a tidy grouping:
 *
 * - Blob-scoped rows are a pure function of bytes, so they are **global**. Two
 *   unrelated corpora containing the same file share the row, and a row stays
 *   correct forever. Writing them per-tree would re-derive, per tree, facts the
 *   store already holds.
 * - Extent-scoped rows only mean anything in company with the tree they were
 *   observed in, so they are keyed by {@link ExtentKey}. Keyed that way they are
 *   *also* immutable — the extent of a given tree is a pure function of that
 *   tree — which is what removes any need for locking, generation swapping or
 *   last-writer-wins between concurrent writers.
 *
 * One combined `write(projection)` would have to guess a lifetime for each
 * table, and that guess is exactly what the registry's `scope` already states.
 *
 * ## What is deliberately absent
 *
 * - **No query.** Querying the projection is a lens's job over the rows, and
 *   putting a SQL string in this interface would make every backend owe an
 *   engine. A store reads rows back; a lens decides what they mean.
 * - **No eviction operation.** A backend prunes internally on its own schedule —
 *   `projection-sqlite` keeps the most recently used few trees per root and drops the rest as
 *   it writes — and no caller is offered a lever it would have to know when to
 *   pull. Beyond that, the cache lives under `vatCacheNamespaceRoot()` and
 *   inherits that tenant's policy: the namespace moves on every release, and OS
 *   tmpdir purge is what reclaims a directory this build no longer opens.
 *   (Provisional: this section is rewritten when eviction moves behind the port.)
 * - **No version or format discriminator in the data.** What separates one
 *   build's rows from another's is {@link projectionShapeDigest}, in the path —
 *   derived from the schemas, never declared.
 */

import { createHash } from 'node:crypto';

import { deepFreeze } from '@vibe-agent-toolkit/utils';
import type { ZodType } from 'zod';

import type { ContentKey } from '../content-key.js';
import { MapDeclarationSchema } from '../modules/declaration.js';
import { schemaShapeSource } from '../schemas/parse-facts.js';
import type { ReferenceSyntacticForm } from '../schemas/projection-blobs.js';
import { DATA_INSTANCE, type DataConditionRow, type DataNodeRow } from '../schemas/projection-data.js';
import { StoredDataVerdictSchema } from '../schemas/stored-data-verdict.js';
import { ResolveDocumentSchema, TsconfigDocumentSchema, type RootlessRows } from '../schemas/stored-reduce.js';

import { type ColumnRoles, projectionColumnTypes, type ProjectionColumnTypeSource } from './column-kinds.js';
import { KEPT_KEYS } from './data-kept-keys.js';
import { allDerivedSpecs, isProjectionTable, storedRelationSpecs, type DerivedTableSpec, type StoredRelationSpec } from './derived-table-registry.js';
import type { HarnessId } from './harness/profile.js';
import { MAP_ROW_SET_TABLES, type MapFailureRow, type MapRowSetTableEntry, storedRowSetSpecs } from './map-row-sets.js';
import type { Projection } from './projection.js';
import type { RowSetId, RowSetIdText, RowSetInstanceFields } from './row-set-id.js';
import { ROW_SET_TABLES, type RowSetRowTypes, type RowSetTableName } from './row-set-table-registry.js';
import {
  BLOB_BYTE_MEASURE,
  STORE_BOOKKEEPING_TABLES,
  STORED_ROW_LAYOUTS,
  type BlobByteMeasure,
  type StoreBookkeepingTables,
  type StoredRowLayouts,
} from './store-bookkeeping.js';
import { type PROJECTION_TABLES, type ProjectionRow, type ProjectionTableName } from './table-registry.js';
import { fileTextColumns, isOfWithheldFile, refuseFileText, refuseUnkeptConditions, refuseUnkeptNodes } from './withheld-rows.js';

/** Hex digits kept from the shape digest. Short on purpose — it is a path component. */
const SHAPE_DIGEST_LENGTH = 12;

/** Pure and mildly expensive: every table's schema through the JSON Schema converter. */
let memoizedShapeDigest: string | undefined;

/**
 * The table names of one scope, split in the type system rather than by hand.
 *
 * Reads each entry's declared `scope` back out of {@link PROJECTION_TABLES},
 * so a new table joins the right bundle by declaring its scope in the
 * registry and nowhere else. A hand-written union here would be a second list
 * to keep in sync, which is the drift the registry exists to prevent.
 */
export type ProjectionTableNamesOfScope<Scope extends string> = {
  [Name in ProjectionTableName]: (typeof PROJECTION_TABLES)[Name]['scope'] extends Scope ? Name : never;
}[ProjectionTableName];

/** The tables whose rows are a pure function of a blob's bytes. */
export type BlobScopedTableName = ProjectionTableNamesOfScope<'blob'>;

/** The tables whose rows describe what is present in one tree. */
export type ExtentScopedTableName = ProjectionTableNamesOfScope<'extent'>;

/** Some of the projection's tables, each as a flat row array. */
type ProjectionTablesOf<Names extends ProjectionTableName> = {
  readonly [Name in Names]: readonly ProjectionRow<Name>[];
};

/**
 * The blob-keyed half of a projection: `blobs` and the tables that hang off
 * it.
 */
export type BlobScopedRows = ProjectionTablesOf<BlobScopedTableName>;

/** One (blob, harness) pair of the partitioned harness tables: the unit a harness row is written in. */
export interface HarnessPair {
  readonly contentKey: ContentKey;
  readonly harness: HarnessId;
}

/**
 * One {@link FactStore.writeBlobFacts}: the rows the run holds and what its read
 * already covered. Every field is required: an omitted coverage would read as
 * "nothing was covered", which replaces every held key, and a caller that
 * forgot it would still compile.
 */
export interface BlobFactsWrite {
  /** Every blob-scoped row the run holds for the extent's keys, derived and reused alike. */
  readonly rows: BlobScopedRows;
  /** The keys the one coverage predicate called covered in the run's read; a key `rows` does not hold is not written. */
  readonly coveredAtRead: readonly ContentKey[];
  /**
   * The covered keys whose read left rows out (a request naming only some reference forms), so
   * `rows` does not hold everything the store does for them. Such a key is only ever re-stamped: one
   * that left the ledger since the read is not written at all, because filing what is here would
   * file it short for good. The next run misses it and derives it whole.
   */
  readonly narrowAtRead: readonly ContentKey[];
  /** The reached (blob, harness) pairs the run served from that read. */
  readonly settledAtRead: readonly HarnessPair[];
}

/**
 * What one {@link FactStore.readBlobFacts} reads: which blob-scoped tables,
 * and which `blobReferences` rows by syntactic form.
 *
 * Required on every read, never defaulted: each caller states what it
 * consumes, so a caller that reads the lexical forms or the harness tables
 * (the projection a hit assembles) asks for them, and one that does not (the
 * stored admission) never decodes them. The answer's type is the requested
 * tables only, so a caller holding a restricted answer cannot hand it to code
 * that reads every table (`assembleProjection` does not compile against it).
 */
export interface BlobRequest<Table extends BlobScopedTableName> {
  /** The tables to read; a table not named is not read and is absent from the answer. */
  readonly tables: readonly Table[];
  /**
   * The `blobReferences` rows to read, by `syntacticForm`: `'all'`, or only
   * those whose form is in the set. Ignored when `tables` omits `blobReferences`.
   */
  readonly referenceForms: ReadonlySet<ReferenceSyntacticForm> | 'all';
}

/**
 * What one {@link FactStore.readBlobFacts} answers: the requested rows, and which
 * of the requested keys the store holds. Both are read in one transaction, so a
 * key evicted between them cannot be called present beside rows it no longer has.
 * Required, both: an answer without `present` would leave the caller to infer
 * presence from rows, which no table can answer (a key may hold no row in the
 * tables a request names).
 */
export interface BlobFactsRead<Table extends BlobScopedTableName> {
  /** The rows held for the requested keys, in exactly the requested tables. */
  readonly rows: Pick<BlobScopedRows, Table>;
  /**
   * The requested keys the store's ledger tracks: read from the ledger, never
   * from `rows`. A key with a ledger entry but no row in the requested tables is
   * present; a key never written, or evicted, is absent.
   */
  readonly present: ReadonlySet<ContentKey>;
}

/** One row of a row-set table: a built-in table's own row type, a map's failure, any other table's as an object. */
export type RowSetRowOf<Table extends string> = Table extends RowSetTableName ? RowSetRowTypes[Table] : Table extends 'mapFailures' ? MapFailureRow : object;

/** One row set's rows of some tables, each table present, empty when it holds no row of the row set. */
export type RowSetTables<Table extends string> = { readonly [Name in Table]: readonly RowSetRowOf<Name>[] };

/**
 * What one {@link FactStore.readRowSets} reads: exactly these row-set tables. Required, never
 * defaulted: the port reads what it is asked and adds nothing.
 */
export interface RowSetRequest<Table extends string> {
  /** The tables to read, by key; a table not named is not read and is absent from the answer. */
  readonly tables: readonly Table[];
}

/**
 * What one {@link FactStore.readRowSets} answers: each requested row set the row-set ledger
 * (`row_set_keys`) holds, with its rows of every requested table. A row set the ledger does not hold
 * has no entry, so presence is the ledger's answer and never read off the rows. Both are read in
 * one transaction, so a row set evicted between them is never called present beside rows it no longer
 * has. Rows are filed under the id they were read by: a row alone cannot name its row set.
 */
export type RowSetRead<Table extends string> = ReadonlyMap<RowSetIdText, RowSetTables<Table>>;

/** Row sets of one instance, read as one variant: a map's, whose files differ in nothing else. */
export interface RowSetGroup {
  readonly instance: RowSetInstanceFields;
  readonly variant: string;
  /** Each file's content key, once. */
  readonly contentKeys: readonly ContentKey[];
}

/** What {@link FactStore.readMapRowSets} answers for one group: all it says of any other row set is that the ledger holds it. */
export interface MapRowSetsRead {
  /** The content keys whose row set the ledger does not hold. */
  readonly missing: readonly ContentKey[];
  /** The failures of those it holds. */
  readonly failures: readonly MapFailureRow[];
}

/** One whole row set: its id, and its rows by table key, every table of its instance present. */
export interface WholeRowSet {
  readonly id: RowSetId;
  readonly rows: Readonly<Record<string, readonly object[]>>;
  /** Whether a value of its rows may be text a file holds: of a map, what `keepsText` says of the tables it declares. */
  readonly keepsText: boolean;
}

/** What a write asks of a row-set table. */
type RowSetTableFacts = Readonly<{ key: string; name: string; head: boolean; columnRoles: ColumnRoles }> & ProjectionColumnTypeSource;

/**
 * Refuse a row set a store must not file ({@link FactStore.writeRowSets}): one that would be stored
 * partially, or answer under an id its rows are not of.
 *
 * A row set of a file on the credentials list keeps no text of it, but for what the `data` instance kept
 * through an allowlist, which is held to that list here again ({@link KEPT_KEYS}). The rows of a map that declares no free text pass: their values are numbers, flags and
 * words the map itself lists.
 *
 * @param set - The row set a write names
 * @param tables - The tables the store holds of its instance
 * @throws TypeError When the store holds none, the row set's tables are not exactly those, it has other
 *   than one head row, or a row is of other bytes or another variant than its id's
 * @throws Error When a row holds text of a file whose text is withheld
 */
export function assertWholeRowSet({ id, rows, keepsText }: WholeRowSet, tables: readonly RowSetTableFacts[]): void {
  const refuse = (fault: string): never => { throw new TypeError(`A row-set write names a "${id.instance}" row set ${fault}.`); };
  if (tables.length === 0) refuse('of an instance the store has no tables of');
  const foreign = Object.keys(rows).find((key) => !tables.some((table) => table.key === key));
  if (foreign !== undefined) refuse(`with a "${foreign}" table, which its instance does not declare`);
  const isWithheld = isOfWithheldFile(id.contentKey);
  for (const table of tables) {
    const { key, head } = table;
    const own = rows[key];
    if (own === undefined) refuse(`with no "${key}" table`);
    if (head && own?.length !== 1) refuse(`with ${String(own?.length)} "${key}" rows, not its one head row`);
    if (own?.some((row) => !isRowOf(id, row)) === true) refuse(`with a "${key}" row of another row set`);
    if (isWithheld) refuseTextRows({ id, rows, keepsText }, table, own ?? []);
  }
}

/** Refuse the rows of one table of a withheld file's row set that hold text of it. */
function refuseTextRows({ id: { instance, variant, contentKey }, rows, keepsText }: WholeRowSet, table: RowSetTableFacts, own: readonly object[]): void {
  if (table.key === MAP_ROW_SET_TABLES.mapRows.key && !keepsText) return;
  const columns = fileTextColumns(table);
  const kept = instance === DATA_INSTANCE && Object.hasOwn(KEPT_KEYS, variant) ? KEPT_KEYS[variant as keyof typeof KEPT_KEYS] : undefined;
  const nodes = kept === undefined ? [] : rows[ROW_SET_TABLES.dataNodes.key] as readonly DataNodeRow[];
  if (kept !== undefined && table.key === ROW_SET_TABLES.dataNodes.key) refuseUnkeptNodes(table.name, columns, nodes, kept, contentKey);
  else if (kept !== undefined && table.key === ROW_SET_TABLES.dataConditions.key) refuseUnkeptConditions(table.name, columns, own as readonly DataConditionRow[], nodes, contentKey);
  else for (const row of own) refuseFileText(table.name, columns, row as Readonly<Record<string, unknown>>, contentKey);
}

/** @returns Whether a row carries an id's own bytes and variant: all of an identity a row says */
function isRowOf(id: RowSetId, row: Readonly<{ blob?: unknown; variant?: unknown }>): boolean {
  return row.blob === id.contentKey && row.variant === id.variant;
}

/**
 * One {@link FactStore.writeRowSets}: the row sets the run extracted and the ones its read covered,
 * which together are the row sets it holds. Every field required: an omitted coverage would leave
 * what the run was served open to this write's own eviction.
 */
export interface RowSetWrite {
  /** The row sets to file, each whole and replacing whatever the store holds under its id. */
  readonly sets: readonly WholeRowSet[];
  /** The other row sets the run holds: read from the store or written to it earlier in the run. */
  readonly coveredAtRead: readonly RowSetId[];
  /** Whether to re-stamp the covered ones: once a run, on its first write, since each costs a ledger write. */
  readonly restampsCovered: boolean;
}

/** The reduces of the data stage, which report each subject and count it. */
export type StepReduceName = 'tsconfig' | 'tsResolve';

/**
 * The reduces whose answers the tier keeps with the calls that made them: the data stage's, and what the module of
 * each adopter's map declares (`map-declarations.ts`: one document, no rows, a call for each file of its code).
 */
export type ReduceName = StepReduceName | 'mapDeclaration';

/**
 * Every answer the reduce tier keeps: the reduces, and the validate lane's data-schema verdicts
 * (one document per row set and schema set, no rows and no recorded calls).
 */
export type StoredReduceName = ReduceName | 'dataSchemaVerdict';

/**
 * The derived relations each reduce stores, by SQL name. The tier keeps one `stored_<relation>`
 * table for each, holding the relation's rows without `root`, so no stored answer depends on the
 * root it was computed under. The tsconfig reduce stores none: it keeps its document, and a served
 * config's rows are rebuilt from that document, which is cheaper than decoding the same rows.
 */
export const STORED_REDUCE_RELATIONS = {
  tsconfig: [],
  tsResolve: ['ts_import_targets', 'ts_program_files', 'ts_import_conditions'],
  mapDeclaration: [],
  dataSchemaVerdict: [],
} as const satisfies Readonly<Record<StoredReduceName, readonly string[]>>;

/**
 * The schema each stored answer's document is read back through, strict: part of the store's shape
 * ({@link shapeDigestOf}), so a document schema that changes cools the store.
 */
export const STORED_REDUCE_DOCUMENTS: Readonly<Record<StoredReduceName, ZodType>> = {
  tsconfig: TsconfigDocumentSchema,
  tsResolve: ResolveDocumentSchema,
  mapDeclaration: MapDeclarationSchema,
  dataSchemaVerdict: StoredDataVerdictSchema,
};

/** The columns every stored reduce row leads with, which are its key: its answer, then its place in it. */
const REDUCE_LEADING_COLUMNS = STORED_ROW_LAYOUTS.reduce.leading.map((column) => column.name);

/** The derived relation column a stored row never carries. */
const REDUCE_ROOT_COLUMN = 'root';

/** One stored reduce relation: the derived relation it holds and the table that holds it. */
export interface StoredReduceSpec extends ProjectionColumnTypeSource {
  readonly reduce: StoredReduceName;
  /** The derived relation's SQL name, as {@link STORED_REDUCE_RELATIONS} lists it. */
  readonly relation: string;
  /** The stored table: `stored_<relation>`. */
  readonly name: string;
  /** `reduceKey`, then `rowOrdinal`. */
  readonly primaryKey: readonly string[];
  /** The derived relation's columns except `root`, in its own order. */
  readonly columns: readonly string[];
}

/**
 * Every stored reduce relation, in {@link STORED_REDUCE_RELATIONS} order: the three tables the tier
 * adds beside the projection and row-set tables. The shape digest, the backend's DDL and its
 * statements read this and the tier's row layout ({@link STORED_ROW_LAYOUTS}), and nothing else.
 *
 * @throws TypeError When a listed relation is not a derived relation or has no `root` column
 */
export function storedReduceSpecs(): readonly StoredReduceSpec[] {
  const derivedByName = new Map<string, DerivedTableSpec>(allDerivedSpecs().map((spec) => [spec.name, spec]));
  return (Object.entries(STORED_REDUCE_RELATIONS) as [StoredReduceName, readonly string[]][]).flatMap(([reduce, relations]) => relations.map((relation): StoredReduceSpec => {
    const derived = derivedByName.get(relation);
    if (derived === undefined) throw new TypeError(`${relation} is not a derived relation`);
    if (!derived.columns.includes(REDUCE_ROOT_COLUMN)) throw new TypeError(`${relation} has no root column to leave out`);
    for (const reserved of REDUCE_LEADING_COLUMNS) {
      if (derived.columns.includes(reserved)) throw new TypeError(`${relation} has a column named ${reserved}, which the tier keys its rows by`);
    }
    return {
      reduce,
      relation,
      name: `stored_${relation}`,
      schema: derived.schema,
      primaryKey: REDUCE_LEADING_COLUMNS,
      columns: derived.columns.filter((column) => column !== REDUCE_ROOT_COLUMN),
    };
  }));
}

/** One subject of one reduce: what a stored answer is looked up under, and no root. */
export interface ReduceSubjectId {
  readonly reduce: StoredReduceName;
  /** The subject, as its reduce names it (a config path; a data verdict's row set). */
  readonly subject: string;
  /** The subject's own config identity, so another repository's subject at the same path is never read. */
  readonly anchor: string;
}

/** One stored answer a lookup returns: validation replays its calls, and decides. */
export interface ReduceCandidate {
  readonly key: string;
  readonly calls: string;
  readonly document: string;
}

/** One stored answer a write files. */
export interface ReduceWrite extends ReduceSubjectId {
  readonly key: string;
  readonly calls: string;
  readonly document: string;
  /** Already in `compareRows` order; the index becomes `rowOrdinal`. */
  readonly rows: RootlessRows<string>;
  /**
   * Whether the writer read the answer the ledger holds under this key and refused it (its document
   * did not read back): `true` forgets that answer and files this one in its place; `false` reads a
   * held key as the same answer, re-stamped and not inserted.
   */
  readonly replace: boolean;
}

/** The text a subject is keyed by in a {@link FactStore.readReduces} answer: its three fields. */
export function reduceSubjectText(id: ReduceSubjectId): string {
  return `${id.reduce}\0${id.subject}\0${id.anchor}`;
}

/** Every blob-scoped table, every reference form: what a projection hit assembles from. Frozen: every caller shares it. */
export const ALL_BLOB_REQUEST: BlobRequest<BlobScopedTableName> = deepFreeze({
  tables: storedRelationSpecs()
    .filter(isProjectionTable)
    .filter((spec) => spec.scope === 'blob')
    .map((spec) => spec.key as BlobScopedTableName),
  referenceForms: 'all',
});

/** The tree-scoped half of a projection: everything that is not blob-keyed. */
export type ExtentScopedRows = ProjectionTablesOf<ExtentScopedTableName>;

/**
 * The two reconstruction steps `selectRequestedRows` can run over a stored
 * extent, and the tables each one reads: the context-less tables are not
 * partitioned by context, so a run's share of them is recovered from the
 * context-scoped rows it kept.
 *
 * - `identity` keeps the identity-keyed tables (`resources`, `resourceTags`,
 *   `claudeRulePatterns`) whose `resourceId` a kept realization or membership
 *   names: it reads `resourceRealizations` and `resourceExtents`, and the three
 *   tables it narrows.
 * - `roots` keeps the `roots` rows of the run's own root and of every kept
 *   resolution context: it reads `resolutionContexts`, and `roots`.
 *
 * Every context-less extent table is exactly one step's output, so a request
 * can name one only with its step (a unit test holds this to the registry, both
 * ways).
 */
export const EXTENT_STEP_TABLES = {
  identity: ['resourceRealizations', 'resourceExtents', 'resources', 'resourceTags', 'claudeRulePatterns'],
  roots: ['resolutionContexts', 'roots'],
} as const satisfies Record<string, readonly ExtentScopedTableName[]>;

/** A reconstruction step of {@link EXTENT_STEP_TABLES}. */
export type ExtentStep = keyof typeof EXTENT_STEP_TABLES;

/**
 * The steps a request naming `Table` can run: a step is available only when
 * every table it reads is requested, so a request asking for a step without its
 * inputs does not compile.
 */
export type ExtentStepsFor<Table extends ExtentScopedTableName> = {
  [Step in ExtentStep]: [(typeof EXTENT_STEP_TABLES)[Step][number]] extends [Table] ? Step : never;
}[ExtentStep];

/**
 * What one {@link FactStore.readExtent} reads, and what `selectRequestedRows`
 * reconstructs from it: which extent-scoped tables, and which reconstruction
 * steps.
 *
 * Required on every read, never defaulted, like {@link BlobRequest}: membership
 * reads three tables and runs no step, a projection hit reads every table and
 * runs both. The answer's type is the requested tables only, so a restricted
 * answer cannot be assembled into a projection.
 */
export interface ExtentRequest<Table extends ExtentScopedTableName> {
  /** The tables to read; a table not named is not read and is absent from the answer. */
  readonly tables: readonly Table[];
  /**
   * The reconstruction steps to run; each needs every table it reads in `tables`. Stores ignore
   * steps: the caller runs them (`selectRequestedRows`), and the run's reader (`holdsExtent` in
   * stored-reads.ts) relies on that when it compares tables only.
   */
  readonly steps: readonly ExtentStepsFor<Table>[];
}

/** Every extent-scoped table and both steps: what a projection hit assembles from. Frozen: every caller shares it. */
export const ALL_EXTENT_REQUEST: ExtentRequest<ExtentScopedTableName> = deepFreeze({
  tables: storedRelationSpecs()
    .filter(isProjectionTable)
    .filter((spec) => spec.scope === 'extent')
    .map((spec) => spec.key as ExtentScopedTableName),
  steps: ['identity', 'roots'],
});

/**
 * Names one immutable snapshot of one corpus.
 *
 * Both halves are required, and neither is sufficient alone. `treeHash` without
 * a root would let two projects sharing a cache namespace serve each other's
 * rows; a root without a tree hash names a directory whose contents change
 * under it, which is the mutable-snapshot problem this key exists to dissolve.
 */
export interface ExtentKey {
  /**
   * The corpus root, as `runRootOf()` mints it — a hash of the resolved real
   * path, not the path itself.
   */
  readonly rootId: string;
  /**
   * A hash naming this tree's exact contents.
   *
   * In a repository this is a git tree hash, which `@vibe-validate/git`'s
   * `getGitTreeHash()` produces for a **dirty** working tree as well as a clean
   * one (it writes a tree against a temporary index). 🪤 It is specifically not
   * `git stash create`, whose commit object bakes in a timestamp — two calls on
   * byte-identical content would give different hashes moments apart, and every
   * read would miss.
   *
   * Outside a repository there is no such hash by construction, and the caller
   * supplies a digest of the extent itself in this slot. The store neither
   * produces nor interprets the value: any two runs that agree on the contents
   * must agree on this string, and that is the store's whole requirement.
   */
  readonly treeHash: string;
}

/**
 * The connection {@link FactStore.attachedTo} attaches a store to: what an attach uses of
 * `node:sqlite`'s `DatabaseSync`, so the port names no SQLite module.
 */
export interface StoreAttachTarget {
  exec(sql: string): void;
  prepare(sql: string): { run(...parameters: string[]): unknown };
}

/**
 * How a store failed. Over a file nothing is known against: `moment`, a lock or the machine;
 * `readOnly`, a file or directory this user may not write; `full`, no room on the disk; `defect`, a
 * call only VAT can get wrong. `damaged`, the file's own bytes. `suspect`, what a damaged file and a
 * wrong statement of VAT's both raise (a lost table, a broken constraint), so only the file can say
 * which. `lock`, the file that says who has the store open.
 */
export type StoreFault = 'moment' | 'readOnly' | 'full' | 'defect' | 'damaged' | 'suspect' | 'lock';

/**
 * The storage port: what a backend for the resource projection implements,
 * and all that a caller holding one may do — read and write blob facts, read an
 * extent, write one additively, and close. It carries no SQL: see "No query"
 * in this module's header.
 *
 * Every method is asynchronous because a backend may be — one running its engine
 * out of process, or over a network, has no synchronous option. A synchronous
 * backend — `projection-sqlite` is entirely synchronous — simply returns
 * already-resolved promises, which costs it nothing and keeps one interface.
 */
export interface FactStore {
  /**
   * Record facts about blobs, keyed by content.
   *
   * **Replaces what the run's read did not cover; re-stamps the rest.** The
   * write carries every blob-scoped row the run holds for the extent's keys,
   * derived and reused, with the keys the one coverage predicate called
   * covered in the run's read and the pairs the harness predicate called
   * settled in it. In one transaction it (1) looks up each covered key in the
   * ledger, which answers whether the key was evicted since the read, not
   * whether it is present; (2) replaces the keys uncovered at read or evicted
   * since, and the pairs not settled at read, but skips an evicted key read
   * narrowly ({@link BlobFactsWrite.narrowAtRead}); (3) re-stamps every held key,
   * after the inserts; and then, once that has committed, (4) when the tier is
   * past the backend's byte budget, keeps the newest keys whose recorded bytes fit
   * nine tenths of it, so a full tier does not evict on every write, and evicts the rest, never a
   * key the write holds: those are excluded by key, not by timestamp, so neither
   * a tree larger than the budget nor a store stamped by a faster clock can
   * evict the write's own keys. A lock another run holds when (4) wants it leaves the rest to the next write.
   * Blob and harness rows are immutable per key (per pair for harness rows):
   * identical bytes yield identical rows, so a key still in the ledger is
   * unchanged since the read, and two writers that both replace a key leave
   * one copy. Concurrent writers are safe without coordination; the worst
   * case is duplicated work, never disagreeing data.
   *
   * ⛔ **A partitioned table is written per `(blob, partition)` pair**
   * (`ProjectionTableSpec.partitionColumn` — the harness tables). Their rows
   * are derived lazily, only for what one tree reaches, so one write can carry
   * a key's `blobs` row and none of its harness facts. A write must never
   * remove a pair it carries no rows for; a pair it carries and did not settle
   * at read, or whose key it replaces, replaces what the store held for that
   * pair.
   */
  writeBlobFacts(write: BlobFactsWrite): Promise<void>;

  /**
   * Read back the facts held for a set of content keys.
   *
   * Returns only what the store holds — a key it has never seen contributes no
   * rows, and that is a miss rather than an error.
   *
   * 🪤 **A key is "held" when it has a `blobs` row OR a `blobConditions` row,
   * and neither table alone answers the question.** A blob with no references
   * legitimately has zero `blobReferences` rows, so inferring "not cached" from
   * an empty child table would re-parse every reference-free file forever — but
   * `blobs` alone is not the oracle either, because the derivation stage
   * declines to parse a blob that is unreadable, changed under it, or **binary**
   * (see `blob-population.ts`'s NUL sniff), and records a `blobConditions` row
   * *instead of* a `blobs` row. Any corpus shipping one image or archive has
   * such keys, so a caller checking `blobs` alone would call every real corpus a
   * miss forever.
   *
   * 🔑 **Presence is the ledger's answer, not the rows'.** `present` names the
   * requested keys the store's ledger tracks, read in the same transaction as
   * `rows`: a key with a ledger entry and no row in the requested tables is
   * present (a narrow request over a reference-free blob), and a key never
   * written or evicted is absent. A caller joining two reads checks each key's
   * presence in the later one, so a key evicted between them is never served
   * from the earlier read's rows.
   */
  readBlobFacts<Table extends BlobScopedTableName>(
    contentKeys: readonly ContentKey[],
    request: BlobRequest<Table>,
  ): Promise<BlobFactsRead<Table>>;

  /**
   * Record row sets: the row-set tier's twin of {@link FactStore.writeBlobFacts}, against its own
   * ledger (`row_set_keys`) and its own byte budget.
   *
   * It (1) replaces every row set of `sets` whole (delete, then insert, across
   * every table of its instance), recorded with the `storedRowBytes` of its rows and the
   * `rowSetKeyRowBytes` of its own ledger row; (2) with `restampsCovered`, re-stamps each
   * `coveredAtRead` id still in the ledger, its rows and its recorded bytes kept; one evicted since
   * the read is left absent, since the write carries no row of it; (3) past the row-set
   * budget evicts down to nine tenths of it, newest kept, never an id the write names. No step grows a
   * transaction with the write: each ends at a bounded number of row sets and a bounded size of their rows, for another
   * run waits for the lock, though a row set goes whole however large. Each leaves the store sound: every row
   * set whole, with its ledger row, or absent. A lock another run holds when step 3 wants it leaves the rest of that step
   * to the next write, and this one answers what it did. An id in both lists is replaced. A row set is
   * matched by its whole identity at every step: two that differ in any one field are two. Only
   * successes are stored.
   *
   * @throws TypeError When a row set lacks a table of its instance, holds other than one head row, or
   *   holds a row of other bytes or another variant than its id's: each would be stored partially or
   *   answered under an id it is not
   * @returns How many row sets step 3 evicted: more than none says the tier was too full for this write
   */
  writeRowSets(write: RowSetWrite): Promise<number>;

  /**
   * Read the requested tables of some row sets, of those the ledger holds.
   *
   * Reads exactly the requested tables: the port adds none. An id the ledger does not hold is absent
   * from the answer; presence is the ledger's, read in the rows' transaction.
   *
   * @throws TypeError When a requested table is none the store holds: its rows would be answered empty
   */
  readRowSets<Table extends string>(
    ids: readonly RowSetId[],
    request: RowSetRequest<Table>,
  ): Promise<RowSetRead<Table>>;

  /**
   * Which of the maps' row sets the ledger holds, and which of those are failures: by group, for a run asks for every file
   * times every map, and what it costs must grow with the maps. Read in one transaction.
   *
   * @returns An answer for each group, in their order
   */
  readMapRowSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]>;

  /**
   * Look up the stored answers of some reduce subjects: for each, up to `limit` candidates sharing
   * its reduce, subject and anchor, newest first (`writtenAt`, then `rowid`). Returns the
   * candidates' calls and documents and never their rows: the caller replays the calls, and only a
   * subject whose calls all still hold is copied. A subject with no candidate is absent from the
   * answer. Keyed by {@link reduceSubjectText}.
   */
  readReduces(subjects: readonly ReduceSubjectId[], limit: number): Promise<ReadonlyMap<string, readonly ReduceCandidate[]>>;

  /**
   * Record reduce answers, in one transaction: each write's rows, document and ledger row, or none
   * of them. A key already in the ledger is the same answer, so it inserts nothing and is
   * re-stamped, unless the write `replace`s it: then the held answer is forgotten and the write's
   * filed in its place. Every key in `held` is re-stamped too and never evicted by this write; once that has
   * committed the tier is, past its budget, evicted down to nine tenths of it, oldest first. Only an answer its key decides is stored.
   *
   * With no `writes` it files nothing and only re-stamps `held`: a courtesy to the ledger, so the
   * backend makes it best-effort and resolves `false` when the re-stamp did not land (a busy,
   * read-only or full store), never rejecting. A write that files answers resolves `true` and
   * rejects on any failure.
   */
  writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean>;

  /**
   * One relation's stored rows of the given keys, in stored row order per key. The only
   * per-key row read: the resolve step decodes its served subjects' rows through it. The tsconfig
   * reduce stores no rows: its served rows are rebuilt from the stored document.
   *
   * @throws StoredRowsEvictedError with tier `reduce` when a key is not in the ledger
   */
  readReducedRows(keys: readonly string[], relation: string): Promise<ReadonlyMap<string, RootlessRows<string>>>;

  /**
   * Record the extent of one tree — **additively, at context granularity**.
   *
   * **Atomic across every extent-scoped table.** A reader must never observe one table
   * updated and another not — a projection half from one tree and half from
   * another is not a projection of anything.
   *
   * ## 🔑 A write replaces the contexts it carries, and nothing else
   *
   * {@link ExtentKey} names a *tree*, not a *question*, and two commands over
   * one tree ask different questions of it: `vat inventory` declares the
   * filesystem extent plus one closure extent per skill, `vat resources scan`
   * declares the filesystem extent alone. A write that replaced the whole key
   * range would let the narrow run silently delete the broad run's closure
   * extents — the same key, a strictly smaller answer, and no error.
   *
   * So a write replaces exactly the resolution contexts its own rows name (see
   * {@link ProjectionTableSpec.contextColumn}) and leaves every other context
   * under that key alone. The filesystem extent is written once and read by
   * every command; each command adds its own closure extents; nobody clobbers
   * anybody.
   *
   * The alternative — folding a digest of the request into `treeHash` — was
   * rejected deliberately: it gives two commands disjoint keys, so they share
   * nothing but the blob tier, and enumeration is over half of what the cache
   * exists to save.
   *
   * The tables with no context column (`roots`, `resources`, `resourceTags`,
   * `claudeRulePatterns`) are facts about the tree or about an identity rather than
   * about one extent's view of it, so they are **merged by primary key**: two
   * commands that both realize a file contribute the same identity row, and
   * whichever writes last writes the same bytes.
   */
  writeExtent(key: ExtentKey, rows: ExtentScopedRows): Promise<void>;

  /**
   * Read back the requested tables stored under one tree.
   *
   * Returns **every** context written under the key, not only the ones the
   * caller is about to ask about — the store does not know which contexts a
   * caller wants, and narrowing by context here would need a parameter that
   * duplicates the `zone_provenance` rows the answer already carries. Selecting
   * the subset a run is owed is `store-hydration.ts`'s job, which is also where
   * the rule for the context-less tables lives. Tables, though, are the
   * caller's to name: a table not requested is never decoded.
   *
   * Each table comes back in **primary-key order**, whatever order it was
   * written in: no value first, numbers by value, strings by their UTF-8 bytes.
   * Several readers take the first realization of a resource, so the order is
   * part of the answer.
   *
   * A tree the store can tell has **lost rows is a miss**, exactly as one never
   * written, and the write that follows files it whole.
   *
   * `EXTENT_WRITER_CONTRACT` (`@vibe-agent-toolkit/resources/testing`) holds
   * every backend to these rules and to {@link FactStore.writeExtent}'s.
   */
  readExtent<Table extends ExtentScopedTableName>(
    key: ExtentKey,
    request: ExtentRequest<Table>,
  ): Promise<Pick<ExtentScopedRows, Table> | undefined>;

  /**
   * Release whatever the backend holds open.
   *
   * Idempotent: closing twice is not an error. A store that has been closed
   * rejects further calls rather than silently reopening — a reopen would hide
   * a lifetime bug in the caller.
   */
  close(): Promise<void>;

  /**
   * Attach this store read-only to `target` under `schema`, run `work`, and detach it, so a query
   * copies stored rows inside SQLite. Required, so every wrapper of the port forwards it: a wrapper
   * that drops it does not compile. A store with no database file to attach throws.
   */
  attachedTo<T>(target: StoreAttachTarget, schema: string, work: () => T): T;
}

/**
 * A digest of what a *stored* projection looks like — the thing a backend puts
 * in its path so two incompatible shapes cannot share a directory.
 *
 * `schemas/projection-shared.ts` records that `PROJECTION_SCHEMA_VERSION` was
 * removed, and that a stored projection takes a **derived** digest of the row
 * schemas' own shape in its place, never that constant reinstated. This is
 * that digest.
 *
 * It is not a version. Nobody bumps it, no reader branches on it, and there is
 * no migration path — a schema edit simply lands in a different directory, the
 * old one is cold, and the OS tmpdir purge that already owns this cache's
 * eviction reclaims it. That is the whole mechanism.
 *
 * Every input below changes what is stored, for every stored relation
 * (`storedRelationSpecs()`: the projection tables and the row-set tables):
 *
 * - each table's **row schema shape**, prose stripped, so rewording a
 *   `.describe()` cannot cool the cache while adding an optional field does;
 * - its **column kinds** (`projectionColumnTypes`), a `scalar` column's
 *   companions included: they decide how a value is encoded, and the JSON
 *   Schema of a scalar's union does not show them;
 * - for a row-set table, its **instance**, whether it is the **head**, and its
 *   **variants**: they decide which ledger row a row set's rows belong to;
 * - its **primary key**, which is the stored table's key and cannot be read
 *   back out of a Zod object;
 * - its **scope**, which decides which partition a row is filed under, so
 *   moving a table between them must invalidate both;
 * - its **context column**, which decides what a write replaces. Rows already
 *   filed under one partitioning would survive a write that partitions
 *   differently, so a store written before the change and read after it holds
 *   rows this build would never have kept;
 * - its **partition column** (the harness tables' `harness`), which decides
 *   what a lazy blob-tier write replaces, for the same reason;
 * - the store's **bookkeeping tables** (`STORE_BOOKKEEPING_TABLES`: `extents`,
 *   `extent_groups`, `extent_tree_groups`, `blob_keys`, `row_set_instances`, `row_set_keys`, `reduce_keys` and `reduce_documents`, each column's name and type, the primary key,
 *   whether SQLite assigns it, the unique columns and the indexes), which a
 *   backend builds its DDL from. A store written before a bookkeeping column
 *   existed cannot be written by a build that records it, so it must be cold
 *   rather than adopted;
 * - each tier's **row layout** (`STORED_ROW_LAYOUTS`): the columns its stored rows lead with or leave
 *   to the ledger, its key and whether it has a rowid, none of which a relation's own spec shows;
 * - the reduce tier's **stored relations** (`storedReduceSpecs()`): each derived relation's columns
 *   but `root`, their kinds and the row schema's shape, under the tier's own key;
 * - each stored answer's **document schema** (`STORED_REDUCE_DOCUMENTS`), which a served document is
 *   read back through;
 * - the **byte measure** (`BLOB_BYTE_MEASURE`), the unit `blob_keys.bytes` and
 *   `row_set_keys.bytes` are recorded in: a store recorded under one measure and budgeted under another
 *   would sum two units.
 *
 * What changes facts without changing their shape is not an input: the
 * extraction code, and the skill-text declaration whose matches
 * `skill_text_facts` and `skill_text_matches` hold. The cache namespace above
 * this directory (`cache-namespace.ts`) separates those by the VAT version
 * only; within one version a developer who changes them clears the cache.
 *
 *
 * @example
 * safePath.join(vatCacheNamespaceRoot(), projectionStoreDirectoryName())
 */
export function projectionShapeDigest(): string {
  memoizedShapeDigest ??= shapeDigestOf([...storedRelationSpecs().filter(isProjectionTable), ...storedRowSetSpecs()], STORE_BOOKKEEPING_TABLES, STORED_ROW_LAYOUTS, BLOB_BYTE_MEASURE, storedReduceSpecs(), STORED_REDUCE_DOCUMENTS);
  return memoizedShapeDigest;
}

/**
 * The shape digest of the stored relations, a bookkeeping declaration, the row layouts and a
 * byte measure — the pure function {@link projectionShapeDigest} memoizes over
 * the real ones. Exported so a test can ask what a perturbed declaration hashes to.
 */
export function shapeDigestOf(
  specs: readonly (StoredRelationSpec | MapRowSetTableEntry)[],
  bookkeeping: StoreBookkeepingTables,
  layouts: StoredRowLayouts,
  measure: BlobByteMeasure,
  reduceSpecs: readonly StoredReduceSpec[],
  documents: Readonly<Record<StoredReduceName, ZodType>>,
): string {
  const hash = createHash('sha256').update('vat-projection-shape');
  // Registry declaration order, which is `Projection`'s own field order — a
  // reordering is a different document (see `exportProjection`), so letting it
  // move the digest is correct rather than merely tolerable.
  for (const spec of specs) hash.update(storedSpecShape(spec));
  for (const table of Object.values(bookkeeping)) {
    const columns = table.columns.map((column) => `${column.name} ${column.type}`).join(',');
    const indexes = (table.indexes ?? []).map((index) => index.join(',')).join(';');
    hash.update(`\0bookkeeping\0${table.name}\0${columns}\0${table.primaryKey.join(',')}`
      + `\0${String(table.autoIncrement)}\0${table.unique.join(',')}\0${indexes}`);
  }
  // Every field, so one added to a layout is digested with no edit here.
  hash.update(`\0layouts\0${JSON.stringify(layouts)}`);
  // The reduce tier's tables, which a stored relation's own spec cannot describe: each holds a
  // derived relation's columns under its own key, so a column added to the relation moves this.
  for (const spec of reduceSpecs) {
    hash.update(`\0reduce\0${spec.name}\0${spec.reduce}\0${spec.primaryKey.join(',')}`
      + `\0${JSON.stringify(projectionColumnTypes(spec))}\0${schemaShapeSource(spec.schema)}`);
  }
  // Each stored answer's document schema: a document is read back through it, so a field it gains
  // or loses must cool the store rather than refuse every stored answer as corrupt.
  for (const [reduce, schema] of Object.entries(documents)) hash.update(`\0document\0${reduce}\0${schemaShapeSource(schema)}`);
  // Every field, so a constant added to the measure is digested with no edit here.
  hash.update(`\0measure\0${JSON.stringify(measure)}`);
  return hash.digest('hex').slice(0, SHAPE_DIGEST_LENGTH);
}

/**
 * What {@link shapeDigestOf} hashes of one stored relation: its name and kind, where its rows are
 * filed (a projection table's scope, context and partition columns; a row-set table's instance,
 * head and variants), its key, its column kinds (a scalar's companions included, which the JSON
 * Schema of its union cannot show) and its row schema's shape.
 */
function storedSpecShape(spec: StoredRelationSpec | MapRowSetTableEntry): string {
  const placement = spec.kind === 'projection'
    ? `${spec.scope}\0${spec.contextColumn ?? ''}\0${spec.partitionColumn ?? ''}`
    : `${spec.instance}\0${String(spec.head)}\0${spec.variants.join(',')}`;
  return `\0${spec.name}\0${spec.kind}\0${placement}\0${spec.primaryKey.join(',')}`
    + `\0${JSON.stringify(projectionColumnTypes(spec))}\0${schemaShapeSource(spec.schema)}`;
}

/** The prefix every projection store directory's name carries, whatever its shape. */
const PROJECTION_STORE_DIRECTORY_PREFIX = 'projection-';

/**
 * The directory name, inside a cache namespace, of THIS build's projection
 * store: `projection-<shape digest>`. The one owner of the name: the store
 * opens it, `vat cache prune` keeps it, and every other shape's goes.
 */
export function projectionStoreDirectoryName(): string {
  return `${PROJECTION_STORE_DIRECTORY_PREFIX}${projectionShapeDigest()}`;
}

/**
 * Whether `name`, an entry inside a cache namespace, is a projection store of
 * any shape (this build's or another's).
 */
export function isProjectionStoreDirectoryName(name: string): boolean {
  return name.startsWith(PROJECTION_STORE_DIRECTORY_PREFIX);
}

/**
 * Split a projection into the two halves a store writes separately.
 *
 * A caller holds one {@link Projection} and the store takes two bundles; doing
 * the split here rather than at each call site means the table-to-scope mapping
 * is read from the registry exactly once.
 *
 *
 * @example
 * const { blobs, extent } = splitProjectionByScope(projection);
 * await store.writeBlobFacts({ rows: blobs, coveredAtRead: [], narrowAtRead: [], settledAtRead: [] });
 * await store.writeExtent(key, extent);
 */
export function splitProjectionByScope(
  projection: Projection,
): { readonly blobs: BlobScopedRows; readonly extent: ExtentScopedRows } {
  const blobs: Record<string, readonly unknown[]> = {};
  const extent: Record<string, readonly unknown[]> = {};
  for (const spec of storedRelationSpecs().filter(isProjectionTable)) {
    const target = spec.scope === 'blob' ? blobs : extent;
    target[spec.key] = projection[spec.key];
  }
  // The registry is a mapped type over `keyof Projection` with each entry's
  // scope a literal, so the two records are exhaustive and disjoint by
  // construction; the compiler cannot follow that through the accessor.
  return {
    blobs: blobs as unknown as BlobScopedRows,
    extent: extent as unknown as ExtentScopedRows,
  };
}
