/**
 * The simplest thing that satisfies {@link FactStore} — and counts what it
 * was asked to do. Shared by every suite that drives `populate` through a
 * cache, so the double cannot drift between them.
 *
 * ## Why the double lives here and not in `projection-sqlite`
 *
 * `resources` must never import `@vibe-agent-toolkit/projection-sqlite`. That is
 * the architectural seam the whole storage design exists to preserve — the
 * driver is written against {@link FactStore} and against nothing else, so
 * a second backend cannot quietly change what a hit means. Importing the shipped
 * backend to test the driver would dissolve that seam in the one place it is
 * most load-bearing.
 *
 * So {@link FakeFactStore} is deliberately the dumbest store that can
 * answer: one bundle per `(rootId, treeHash)`, one bundle per content key, and a
 * counter on every method. It keeps the contracts of
 * `@vibe-agent-toolkit/resources/testing` that the shipped backend keeps, so what
 * is under test through it is the driver's *reuse rule*, which is
 * backend-independent by construction.
 */

import { countWork, promised } from '@vibe-agent-toolkit/utils';
import { GitTracker } from '@vibe-agent-toolkit/utils/git';

import { type ContentKey, parseContentKey } from '../src/content-key.js';
import { type ProjectionColumnKind, projectionColumnTypes } from '../src/projection/column-kinds.js';
import { ContributorRegistry } from '../src/projection/contributor.js';
import { DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor } from '../src/projection/contributors/filesystem-extent.js';
import { crawlSourceFor } from '../src/projection/crawl-source.js';
import { isProjectionTable, storedRelationSpecs } from '../src/projection/derived-table-registry.js';
import { type MapFailureRow, storedRowSetSpecs } from '../src/projection/map-row-sets.js';
import { populate } from '../src/projection/merge.js';
import type { Projection } from '../src/projection/projection.js';
import { StoredRowsEvictedError } from '../src/projection/query-projection.js';
import { compareRowSetIds, rowSetIdText, type RowSetId, type RowSetIdText } from '../src/projection/row-set-id.js';
import type { RowSetInstanceDescriptor } from '../src/projection/row-set-instances.js';
import { rowSetKeyRowBytes, storedRowBytes, type EncodedStoreValue } from '../src/projection/store-bookkeeping.js';
import type {
  BlobFactsRead,
  BlobFactsWrite,
  BlobRequest,
  BlobScopedRows,
  BlobScopedTableName,
  ExtentKey,
  ExtentRequest,
  ExtentScopedRows,
  ExtentScopedTableName,
  FactStore,
  MapRowSetsRead,
  ReduceCandidate,
  ReduceSubjectId,
  ReduceWrite,
  RowSetGroup,
  RowSetRead,
  RowSetRequest,
  RowSetWrite,
  WholeRowSet,
} from '../src/projection/store.js';
import { assertWholeRowSet, reduceSubjectText, storedReduceSpecs } from '../src/projection/store.js';
import type { ReferenceSyntacticForm } from '../src/schemas/projection-blobs.js';
import type { RootlessRows } from '../src/schemas/stored-reduce.js';
import { EVICTION_LEAVES } from '../src/testing/writer-contract-shared.js';

import { inOwnRun } from './helpers/population-run.js';


/** A table bundle seen structurally, which is how the double walks every table. */
type RowBundle = Record<string, readonly Record<string, unknown>[]>;

/** {@link ProjectionTableSpec.scope} for the content-keyed half. */
const BLOB_SCOPE = 'blob';

/** The column every blob-scoped table but `blobs` names its key in. */
const BLOB_COLUMN = 'blob';

/** The projection tables, through the registry's one accessor. */
const PROJECTION_SPECS = storedRelationSpecs().filter((spec) => isProjectionTable(spec));

/** The tables describing one tree. */
const EXTENT_SPECS = PROJECTION_SPECS.filter((spec) => spec.scope === 'extent');

type ExtentSpec = (typeof EXTENT_SPECS)[number];

/** A row's primary key, as one text. */
function identityOf(spec: ExtentSpec, row: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(spec.primaryKey.map((column) => row[column] ?? null));
}

/** Primary-key order as a backend stores it: no value first, numbers by value, strings by their UTF-8 bytes. */
function compareByKey(spec: ExtentSpec, left: Readonly<Record<string, unknown>>, right: Readonly<Record<string, unknown>>): number {
  for (const column of spec.primaryKey) {
    const [a, b] = [left[column] ?? null, right[column] ?? null];
    if (a === b) continue;
    if (a === null || b === null) return a === null ? -1 : 1;
    const order = typeof a === 'number' && typeof b === 'number' ? a - b : Buffer.compare(Buffer.from(a as string), Buffer.from(b as string));
    if (order !== 0) return order;
  }
  return 0;
}

/** How many rows a bundle holds. */
function rowCountOf(rows: RowBundle): number {
  return Object.values(rows).reduce((total, table) => total + table.length, 0);
}

/** The row-set tables, through the registry's one accessor. */
const ROW_SET_SPECS = storedRowSetSpecs();

/**
 * The blob-scoped tables, read off the registry rather than written out, so a
 * further one is stored rather than silently dropped on the floor.
 */
const BLOB_TABLES: readonly string[] = PROJECTION_SPECS
  .filter((spec) => spec.scope === BLOB_SCOPE)
  .map((spec) => spec.key);

/** Which column each blob-scoped table names its content key in. */
const BLOB_KEY_COLUMNS: Readonly<Record<string, string>> = {
  blobs: 'contentKey',
  blobReferences: BLOB_COLUMN,
  blobSections: BLOB_COLUMN,
  blobConditions: BLOB_COLUMN,
  harnessBlobFacts: BLOB_COLUMN,
  harnessBlobImports: BLOB_COLUMN,
  skillTextFacts: BLOB_COLUMN,
  skillTextMatches: BLOB_COLUMN,
};

/**
 * The key column of one blob-scoped table.
 *
 * Throws rather than defaulting: a further blob table whose rows this double
 * filed under `undefined` would make every coverage check pass by accident,
 * which is the shape of bug this whole file is written to catch.
 *
 * @param table - The {@link Projection} field name
 * @returns The column holding the content key
 */
function blobKeyColumn(table: string): string {
  const column = BLOB_KEY_COLUMNS[table];
  if (column === undefined) {
    throw new Error(
      `the store double does not know which column '${table}' keys its blob by.`
      + ' A blob-scoped table was added; teach BLOB_KEY_COLUMNS about it.',
    );
  }
  return column;
}

/**
 * The partitioned blob tables and the column each is partitioned by — read off
 * the registry, as {@link BLOB_TABLES} is.
 */
const PARTITION_COLUMNS: ReadonlyMap<string, string> = new Map(
  PROJECTION_SPECS.flatMap((spec) => {
    const column: string | undefined = 'partitionColumn' in spec ? spec.partitionColumn : undefined;
    return spec.scope === BLOB_SCOPE && column !== undefined ? [[spec.key, column] as const] : [];
  }),
);

/**
 * A row's partition value — the harness path every partitioned blob table is
 * keyed by. Settled pairs name it as a string, so any other value is a fixture
 * error, not a partition.
 *
 * @param row - A partitioned table's row
 * @param column - The table's partition column
 * @returns The partition value
 */
function partitionValue(row: Readonly<Record<string, unknown>>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new TypeError(`partition column ${column} holds a ${typeof value}, not a string`);
  }
  return value;
}

/**
 * A NOT-replaced key's bundle with a later write's rows applied, as the real
 * store's pair deletes leave it: its unpartitioned rows stay; in a partitioned
 * table each unsettled partition the write carries takes the write's rows, and
 * every other row stays. (A replaced key simply takes the write's rows, every
 * table, partitioned ones included.)
 *
 * @param held - What the double holds for the key
 * @param incoming - What the later write carries for it
 * @param settled - The partition values settled at read for this key
 * @returns The merged bundle, and the bytes the write added and deleted
 */
function applyPairWrite(
  held: RowBundle,
  incoming: RowBundle,
  settled: ReadonlySet<string>,
): { merged: RowBundle; added: number; deleted: number } {
  const merged: RowBundle = { ...held };
  let added = 0;
  let deleted = 0;
  for (const [table, column] of PARTITION_COLUMNS) {
    const written = (incoming[table] ?? []).filter((row) => !settled.has(partitionValue(row, column)));
    const carried = new Set(written.map((row) => JSON.stringify(row[column])));
    const [removed, kept] = partitioned(held[table] ?? [], (row) => carried.has(JSON.stringify(row[column])));
    merged[table] = [...kept, ...written];
    const columns = STORED_COLUMN_TYPES.get(table) ?? [];
    added += tableBytes(columns, written);
    deleted += tableBytes(columns, removed);
  }
  return { merged, added, deleted };
}

/**
 * Split rows by a predicate.
 *
 * @param rows - The rows
 * @param matches - The predicate
 * @returns The matching rows, then the rest
 */
function partitioned<Row>(rows: readonly Row[], matches: (row: Row) => boolean): readonly [Row[], Row[]] {
  return [rows.filter((row) => matches(row)), rows.filter((row) => !matches(row))];
}

/**
 * One value as the SQLite store binds it, by its column's kind — what
 * `storedRowBytes` measures. The double keeps rows unencoded, so it encodes to
 * measure: a boolean is 0 or 1, an instant its ISO-8601 text, a JSON value its
 * serialized text, anything else itself. A scalar's boolean is 1 or 0 too, and
 * its number measures 8 whether the store binds it INTEGER or REAL, so its
 * class needs no row here.
 *
 * @param kind - The column's kind
 * @param value - The row's value
 * @returns The encoded value
 */
function encodedForMeasure(kind: ProjectionColumnKind, value: unknown): EncodedStoreValue {
  if (value === null || value === undefined) return null;
  if (kind === 'boolean' || (kind === 'scalar' && typeof value === 'boolean')) return value === true ? 1 : 0;
  if (kind === 'timestamp') return timestampText(value);
  if (kind === 'json') return JSON.stringify(value);
  return value as EncodedStoreValue;
}

/**
 * A timestamp column's value as the ISO text SQLite stores.
 *
 * @param value - A `Date`, or the text or epoch milliseconds of one
 * @returns Its ISO text
 * @throws TypeError for any other value: a fixture carrying one is the defect
 */
function timestampText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).toISOString();
  throw new TypeError(`not a timestamp: ${typeof value}`);
}

/** Each blob-scoped and row-set table's columns and kinds, read off the registry, by table key. */
const STORED_COLUMN_TYPES: ReadonlyMap<string, ReturnType<typeof projectionColumnTypes>> = new Map(PROJECTION_SPECS
  .filter((spec) => spec.scope === BLOB_SCOPE)
  .map((spec) => [spec.key, projectionColumnTypes(spec)] as const));

/** Each row-set table's columns and kinds, read off its schema once: as the real store, which reads them when it prepares a table. */
const ROW_SET_COLUMN_TYPES = new WeakMap<object, ReturnType<typeof projectionColumnTypes>>();

/** @returns The columns and kinds of `table` */
function rowSetColumnTypes(table: Parameters<typeof projectionColumnTypes>[0]): ReturnType<typeof projectionColumnTypes> {
  const known = ROW_SET_COLUMN_TYPES.get(table) ?? projectionColumnTypes(table);
  ROW_SET_COLUMN_TYPES.set(table, known);
  return known;
}

/**
 * The `storedRowBytes` of some rows of one table.
 *
 * @param columns - The table's columns and their kinds
 * @param rows - Its rows
 * @returns Their bytes, summed
 */
function tableBytes(columns: ReturnType<typeof projectionColumnTypes>, rows: readonly Readonly<Record<string, unknown>>[]): number {
  return rows.reduce((total, row) => total + storedRowBytes(columns.map(([column, { kind }]) => encodedForMeasure(kind, row[column]))), 0);
}

/**
 * The `storedRowBytes` of every row of a bundle.
 *
 * @param bundle - One key's bundle
 * @returns Their bytes, summed
 */
function bundleBytes(bundle: RowBundle): number {
  return Object.entries(bundle).reduce((total, [table, rows]) => total + tableBytes(STORED_COLUMN_TYPES.get(table) ?? [], rows), 0);
}

/**
 * An empty blob bundle, one array per blob-scoped table.
 *
 * @returns One empty array per blob-scoped table
 */
function emptyBlobBundle(): RowBundle {
  const bundle: RowBundle = {};
  for (const table of BLOB_TABLES) bundle[table] = [];
  return bundle;
}

/** An instance beyond the registry's whose row sets a double holds too: its name and its tables. */
export type SuppliedInstance = Pick<RowSetInstanceDescriptor, 'instance' | 'tables'>;

/** The registry's row-set instances, as a double holds any instance. */
const BUILT_IN_INSTANCES: readonly SuppliedInstance[] = [...Map.groupBy(ROW_SET_SPECS, (spec) => spec.instance)].map(([instance, tables]) => ({ instance, tables }));

/**
 * The members a tier past its budget evicts, as the real store's past-budget statement: the held
 * members are never selected (by identity, not by their place in the order) and their bytes count
 * first; the rest follow newest first, and one goes once the running sum passes {@link EVICTION_LEAVES} of
 * the budget. None goes while the tier is within it.
 *
 * @param ledger - The tier's ledger, oldest stamp first
 * @param held - The members the write held
 * @param budget - The tier's budget
 * @returns The members to evict
 */
function pastBudget<Member>(ledger: ReadonlyMap<Member, number>, held: ReadonlySet<Member>, budget: number): readonly Member[] {
  const newestFirst = [...ledger].reverse();
  if (newestFirst.reduce((sum, [, bytes]) => sum + bytes, 0) <= budget) return [];
  let running = 0;
  for (const [member, bytes] of newestFirst) if (held.has(member)) running += bytes;
  return newestFirst.filter(([member, bytes]) => {
    if (held.has(member)) return false;
    running += bytes;
    return running > budget * EVICTION_LEAVES;
  }).map(([member]) => member);
}

/**
 * Move a ledger member to the newest place with `bytes`: what a re-stamp or a record does to the
 * real store's `(writtenAt, rowid)` order.
 *
 * @param ledger - The tier's ledger
 * @param member - The member
 * @param bytes - Its recorded bytes
 */
function stamp<Member>(ledger: Map<Member, number>, member: Member, bytes: number): void {
  ledger.delete(member);
  ledger.set(member, bytes);
}

/**
 * The decode-ledger entry of one row set, as the real store names it.
 *
 * @param text - The row set's text
 * @returns Its entry
 */
function rowSetEntry(text: RowSetIdText): string {
  return `rowSet\0${text}`;
}

/** The tiers' budgets, as the real store's options name them. */
export interface StoreBudgets {
  /** The blob tier's budget, in `storedRowBytes`. */
  readonly blobTierBudgetBytes: number;
  /** The row-set tier's budget, in `storedRowBytes`. */
  readonly rowSetTierBudgetBytes: number;
  /** The reduce tier's budget, in `storedRowBytes`; wide when a test names none, as the real store defaults it. */
  readonly reduceTierBudgetBytes?: number;
}

/** The reduce tier's budget when a test names none. */
const WIDE_REDUCE_BUDGET = 1_000_000_000;

/** One stored reduce answer the double holds. */
interface HeldReduce {
  readonly id: ReduceSubjectId;
  readonly calls: string;
  readonly document: string;
  readonly rows: RootlessRows<string>;
}

/** Each stored reduce relation's columns and kinds, by derived relation name. */
const REDUCE_COLUMN_TYPES: ReadonlyMap<string, ReturnType<typeof projectionColumnTypes>> = new Map(
  storedReduceSpecs().map((spec) => [spec.relation, projectionColumnTypes(spec)] as const),
);

/**
 * The bytes one stored reduce answer records: its rows by the encoded measure, then its calls and
 * its document.
 *
 * @param held - The answer
 * @returns Its `storedRowBytes`, summed
 */
function reduceBytes(held: HeldReduce): number {
  let bytes = storedRowBytes([held.calls, held.document]);
  for (const [relation, rows] of Object.entries(held.rows)) {
    const columns = REDUCE_COLUMN_TYPES.get(relation) ?? [];
    for (const row of rows) bytes += storedRowBytes(columns.map(([column, { kind }]) => encodedForMeasure(kind, row[column])));
  }
  return bytes;
}

/**
 * Budgets no test corpus reaches: for a test that is not about eviction, so
 * its keys and row sets stay whatever it writes.
 */
export const WIDE_STORE_BUDGETS: StoreBudgets = { blobTierBudgetBytes: 1_000_000_000, rowSetTierBudgetBytes: 1_000_000_000 };

/**
 * Refuse a budget that is not a positive finite number, as the real store does.
 *
 * @param tier - The tier, for the message
 * @param budget - The budget
 * @throws RangeError When it is not one
 */
function requireBudget(tier: string, budget: number): void {
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new RangeError(`the store double needs a positive finite ${tier} budget, not ${String(budget)}`);
  }
}

/**
 * The simplest thing that satisfies {@link FactStore} — and counts what it
 * was asked to do.
 *
 * The counters are the point. "The store answered" is only observable from the
 * outside as *work that did not happen*: a hit runs no contributor and writes
 * nothing, and without a count of the write calls a hit and a miss that happened
 * to produce identical rows are the same observation.
 */
export class FakeFactStore implements FactStore {
  /** How many times {@link readExtent} was asked. */
  readExtentCalls = 0;

  /** How many times {@link writeExtent} was asked. */
  writeExtentCalls = 0;

  /** How many times {@link readBlobFacts} was asked. */
  readBlobFactsCalls = 0;

  /** How many times {@link writeBlobFacts} was asked. */
  writeBlobFactsCalls = 0;

  /** Each tree's rows, and how many it was written with. */
  readonly #extents = new Map<string, { readonly rows: RowBundle; readonly total: number }>();

  /** One bundle per content key, which is the granularity the real read takes. */
  readonly #blobs = new Map<ContentKey, RowBundle>();

  /**
   * The ledger: every held content key and its recorded bytes, oldest stamp
   * first. A re-stamp deletes and re-adds the key, so `Map` order is the real
   * store's `(writtenAt, rowid)` order.
   */
  readonly #ledger = new Map<ContentKey, number>();

  /** How many times {@link readRowSets} was asked. */
  readRowSetsCalls = 0;

  /** How many times {@link writeRowSets} was asked. */
  writeRowSetsCalls = 0;

  /** One entry per held row set, by its text. */
  readonly #rowSets = new Map<RowSetIdText, WholeRowSet>();

  /** The row-set ledger: each held row set and its recorded bytes, oldest stamp first, as {@link #ledger}. */
  readonly #rowSetLedger = new Map<RowSetIdText, number>();

  /**
   * What this store has decoded of each row set (`rowSet\0<id text>`): the tables, as the real
   * store's decode ledger, so a second read counts `store.rows.decoded.repeated`.
   */
  readonly #decoded = new Map<string, Set<string>>();

  /** The tiers' budgets, in `storedRowBytes`. */
  readonly #budgets: StoreBudgets;

  /** Every instance whose row sets it holds. */
  readonly #instances: readonly SuppliedInstance[];

  /** How many times {@link readReduces} was asked. */
  readReducesCalls = 0;

  /** How many times {@link writeReduces} was asked. */
  writeReducesCalls = 0;

  /** One entry per stored reduce answer, by key. */
  readonly #reduces = new Map<string, HeldReduce>();

  /** The reduce ledger: each key and its recorded bytes, oldest stamp first, as {@link #ledger}. */
  readonly #reduceLedger = new Map<string, number>();

  /**
   * @param budgets - Both tiers' budgets, as the real store's options; each refused unless a
   *   positive finite number, as there
   * @param supplied - Instances beyond the registry's whose row sets it holds too
   */
  constructor(budgets: StoreBudgets, private readonly supplied: readonly SuppliedInstance[] = []) {
    this.#instances = [...BUILT_IN_INSTANCES, ...supplied];
    requireBudget('blob', budgets.blobTierBudgetBytes);
    requireBudget('row-set', budgets.rowSetTierBudgetBytes);
    if (budgets.reduceTierBudgetBytes !== undefined) requireBudget('reduce', budgets.reduceTierBudgetBytes);
    this.#budgets = { ...budgets };
  }

  /** The ledger as it stands: each tracked key and its recorded bytes. */
  ledgerBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#ledger);
  }

  /** `storedRowBytes` over each held key's rows, measured from the rows. */
  storedBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries([...this.#blobs].map(([key, bundle]) => [key, bundleBytes(bundle)]));
  }

  /**
   * A store holding what this one holds, with every counter at zero: one warm
   * store filed once, and a copy per case that writes or evicts in its own.
   *
   * The maps are copied and the bundles shared: nothing here changes a held
   * bundle in place (a write files a new one, an eviction deletes the entry), so
   * no change to the copy reaches this store.
   *
   * @returns The copy
   */
  copy(): FakeFactStore {
    const copy = new FakeFactStore(this.#budgets, this.supplied);
    for (const [key, held] of this.#extents) copy.#extents.set(key, held);
    for (const [key, bundle] of this.#blobs) copy.#blobs.set(key, bundle);
    for (const [key, bytes] of this.#ledger) copy.#ledger.set(key, bytes);
    for (const [text, set] of this.#rowSets) copy.#rowSets.set(text, set);
    for (const [text, bytes] of this.#rowSetLedger) copy.#rowSetLedger.set(text, bytes);
    for (const [key, held] of this.#reduces) copy.#reduces.set(key, held);
    for (const [key, bytes] of this.#reduceLedger) copy.#reduceLedger.set(key, bytes);
    return copy;
  }

  /** The row-set ledger as it stands: each tracked row set's text and its recorded bytes. */
  rowSetLedgerBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#rowSetLedger);
  }

  /** `storedRowBytes` over each held row set's key row and rows, measured from them. */
  rowSetStoredBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries([...this.#rowSets].map(([text, set]) => [text, this.#rowSetBytes(set)]));
  }

  /**
   * Record row sets by the port's rule: each filed one replaces what the double holds under its id
   * (its decoded entry forgotten); each covered id still in the ledger is re-stamped with its recorded
   * bytes; then the row-set tier is evicted past its budget, never an id the write names.
   *
   * @param write - The row sets to file and the ids covered at read
   * @returns How many row sets were evicted
   */
  writeRowSets(write: RowSetWrite): Promise<number> {
    this.writeRowSetsCalls++;
    return promised(() => this.#mergeRowSets(write));
  }

  /** The synchronous body of {@link writeRowSets}. */
  #mergeRowSets(write: RowSetWrite): number {
    for (const set of write.sets) assertWholeRowSet(set, this.#tablesOf(set.id.instance));
    for (const set of write.sets) {
      const text = rowSetIdText(set.id);
      this.#rowSets.set(text, set);
      this.#decoded.delete(rowSetEntry(text));
      stamp(this.#rowSetLedger, text, this.#rowSetBytes(set));
    }
    const covered = write.coveredAtRead.map((id) => rowSetIdText(id));
    for (const text of write.restampsCovered ? covered : []) {
      const bytes = this.#rowSetLedger.get(text);
      if (bytes !== undefined) stamp(this.#rowSetLedger, text, bytes);
    }
    const held = new Set([...write.sets.map(({ id }) => rowSetIdText(id)), ...covered]);
    const evicted = [...pastBudget(this.#rowSetLedger, held, this.#budgets.rowSetTierBudgetBytes)];
    for (const text of evicted) {
      this.#rowSets.delete(text);
      this.#rowSetLedger.delete(text);
    }
    return evicted.length;
  }

  /** @returns The tables of one instance; none when the double holds no such instance */
  #tablesOf(instance: string): SuppliedInstance['tables'] {
    return this.#instances.find((candidate) => candidate.instance === instance)?.tables ?? [];
  }

  /** The `storedRowBytes` of a row set's key row and rows. */
  #rowSetBytes({ id, rows }: WholeRowSet): number {
    return this.#tablesOf(id.instance).reduce((total, table) => total + tableBytes(rowSetColumnTypes(table), (rows as RowBundle)[table.key] ?? []), rowSetKeyRowBytes(id, new Date().toISOString()));
  }

  /**
   * One table's rows of some row sets as a run database's copy answers them: matched by the whole
   * identity, in primary-key order, and outside the port, so nothing is counted as decoded.
   *
   * @param ids - The run's row sets
   * @param table - The table's key
   * @returns The rows
   * @throws Error When a row set is not held, where the real copy raises its eviction
   */
  copyRowSets(ids: readonly RowSetId[], table: string): readonly object[] {
    return [...ids].sort(compareRowSetIds).flatMap((id) => {
      const set = this.#rowSets.get(rowSetIdText(id));
      if (set === undefined) throw new Error(`the store double holds no row set ${JSON.stringify(id)} to copy`);
      return set.rows[table] ?? [];
    });
  }

  /**
   * Read the requested tables of some row sets, of those the ledger holds: the ids in
   * {@link compareRowSetIds} order, each once; counts `rowSet.rows.decoded` and the rows an earlier
   * read decoded, as the real store does.
   *
   * @param ids - The row sets to read
   * @param request - Which tables to read
   * @returns The rows of exactly the requested tables, by row set
   * @throws TypeError When a requested table is no instance's, as the real store
   */
  readRowSets<Table extends string>(
    ids: readonly RowSetId[],
    request: RowSetRequest<Table>,
  ): Promise<RowSetRead<Table>> {
    this.readRowSetsCalls++;
    const texts = new Map(ids.map((id) => [rowSetIdText(id), id] as const));
    const ordered = [...texts.values()].sort(compareRowSetIds).map((id) => rowSetIdText(id));
    const unknown = request.tables.find((table) => !this.#instances.some(({ tables }) => tables.some(({ key }) => key === table)));
    if (unknown !== undefined) return Promise.reject(new TypeError(`the store double holds no '${unknown}' row-set table`));
    const read = new Map<RowSetIdText, Record<string, readonly object[]>>();
    const slots: (readonly [string, string])[] = [];
    for (const text of ordered.filter((candidate) => this.#rowSetLedger.has(candidate))) {
      const held = this.#rowSets.get(text)?.rows ?? {};
      const rows = Object.fromEntries(request.tables.map((table) => [table, held[table] ?? []] as const));
      read.set(text, rows);
      for (const [table, own] of Object.entries(rows)) slots.push(...own.map(() => [rowSetEntry(text), table] as const));
    }
    countWork('rowSet.rows.decoded', slots.length);
    countWork('store.rows.decoded.repeated', this.#recordDecoded(slots));
    return Promise.resolve(read as unknown as RowSetRead<Table>);
  }

  /**
   * By the port's rule: a content key the ledger lacks is missing, and of one it holds only its failures are answered. Counts
   * what it decoded, as {@link readRowSets}.
   *
   * @param groups - The groups to read
   * @returns An answer for each, in their order
   */
  readMapRowSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]> {
    this.readRowSetsCalls++;
    const slots: (readonly [string, string])[] = [];
    const reads = groups.map(({ instance, variant, contentKeys }): MapRowSetsRead => {
      const textOf = (contentKey: ContentKey): RowSetIdText => rowSetIdText({ ...instance, variant, contentKey });
      const failures = contentKeys.flatMap((key) => {
        const own = (this.#rowSets.get(textOf(key))?.rows['mapFailures'] ?? []) as readonly MapFailureRow[];
        slots.push(...own.map(() => [rowSetEntry(textOf(key)), 'mapFailures'] as const));
        return own;
      });
      return { missing: contentKeys.filter((key) => !this.#rowSetLedger.has(textOf(key))), failures };
    });
    countWork('rowSet.rows.decoded', slots.length);
    countWork('store.rows.decoded.repeated', this.#recordDecoded(slots));
    return Promise.resolve(reads);
  }

  /**
   * Count the decoded rows an earlier read decoded, judged against the ledger as it stood before
   * this read, then record them, as the real store's `recordDecoded`.
   *
   * @param slots - Each decoded row's `[entry, slot]`
   * @returns How many an earlier read had decoded
   */
  #recordDecoded(slots: readonly (readonly [string, string])[]): number {
    const repeated = slots.filter(([entry, slot]) => this.#decoded.get(entry)?.has(slot) === true).length;
    for (const [entry, slot] of slots) {
      const held = this.#decoded.get(entry) ?? new Set<string>();
      held.add(slot);
      this.#decoded.set(entry, held);
    }
    return repeated;
  }

  /** The reduce ledger as it stands: each tracked key and its recorded bytes. */
  reduceLedgerBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#reduceLedger);
  }

  /** The bytes of each held reduce answer, measured from what it holds. */
  reduceStoredBytes(): Readonly<Record<string, number>> {
    return Object.fromEntries([...this.#reduces].map(([key, held]) => [key, reduceBytes(held)]));
  }

  /**
   * Drop one stored reduce answer and its ledger entry: the double's `evictReduceForTest`.
   *
   * @param key - The answer's key
   */
  forgetReduce(key: string): void {
    this.#reduces.delete(key);
    this.#reduceLedger.delete(key);
  }

  /**
   * Candidates by the port's rule: those of the subject's own reduce, subject and anchor, newest
   * first, to the limit; a subject with none is absent.
   *
   * @param subjects - The subjects
   * @param limit - The most candidates per subject
   * @returns The candidates, by {@link reduceSubjectText}
   */
  readReduces(subjects: readonly ReduceSubjectId[], limit: number): Promise<ReadonlyMap<string, readonly ReduceCandidate[]>> {
    this.readReducesCalls++;
    const answer = new Map<string, readonly ReduceCandidate[]>();
    const newestFirst = [...this.#reduceLedger.keys()].reverse();
    for (const id of subjects) {
      const text = reduceSubjectText(id);
      const own = newestFirst
        .map((key) => [key, this.#reduces.get(key)] as const)
        .filter(([, held]) => held !== undefined && reduceSubjectText(held.id) === text)
        .slice(0, limit)
        .map(([key, held]): ReduceCandidate => ({ key, calls: held?.calls ?? '', document: held?.document ?? '' }));
      if (own.length > 0) answer.set(text, own);
    }
    return Promise.resolve(answer);
  }

  /**
   * Record stored reduce answers by the port's rule: a key not in the ledger is filed whole, one
   * already there inserts nothing; every key the write carries or holds still in the ledger is
   * re-stamped; then the tier is evicted past its budget, never one of those.
   *
   * @param writes - The answers
   * @param held - Keys the run copied from the store
   */
  writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    this.writeReducesCalls++;
    return promised(() => {
      // In write order: a key already in the ledger is re-stamped where it stands in the list, a new
      // one is filed there, so the stamp order is the one the real store's rowids give.
      for (const write of writes) {
        const recorded = this.#reduceLedger.get(write.key);
        if (recorded !== undefined && !write.replace) {
          stamp(this.#reduceLedger, write.key, recorded);
          continue;
        }
        // A replaced answer is forgotten first, so the new one is stamped newest, as a fresh rowid is.
        if (recorded !== undefined) this.forgetReduce(write.key);
        const { reduce, subject, anchor, calls, document, rows } = write;
        const entry: HeldReduce = { id: { reduce, subject, anchor }, calls, document, rows };
        this.#reduces.set(write.key, entry);
        this.#reduceLedger.set(write.key, reduceBytes(entry));
      }
      const holding = new Set([...writes.map((write) => write.key), ...held]);
      for (const key of held) {
        const bytes = this.#reduceLedger.get(key);
        if (bytes !== undefined) stamp(this.#reduceLedger, key, bytes);
      }
      for (const key of pastBudget(this.#reduceLedger, holding, this.#budgets.reduceTierBudgetBytes ?? WIDE_REDUCE_BUDGET)) this.forgetReduce(key);
      return true;
    });
  }

  /**
   * One relation's stored rows of some keys, in the order written.
   *
   * @param keys - The answers' keys
   * @param relation - The derived relation
   * @returns Each key's rows of the relation, by key
   * @throws StoredRowsEvictedError of the reduce tier naming the keys the ledger does not hold
   */
  readReducedRows(keys: readonly string[], relation: string): Promise<ReadonlyMap<string, RootlessRows<string>>> {
    const missing = keys.filter((key) => !this.#reduceLedger.has(key));
    if (missing.length > 0) return Promise.reject(new StoredRowsEvictedError({ tier: 'reduce', relation, keys: missing }));
    return Promise.resolve(new Map(keys.map((key) => [key, { [relation]: this.#reduces.get(key)?.rows[relation] ?? [] }] as const)));
  }

  /**
   * Drop one row set's rows and its ledger entry: the double's `evictRowSetForTest`.
   *
   * @param id - The row set to forget
   */
  forgetRowSet(id: RowSetId): void {
    const text = rowSetIdText(id);
    this.#rowSets.delete(text);
    this.#rowSetLedger.delete(text);
  }

  /**
   * Record blob facts by the port's replace-and-re-stamp rule: a held key the
   * read did not cover, or that left the ledger since, is replaced whole; a
   * covered key still in the ledger keeps its rows but for its unsettled
   * PARTITIONED pairs, written per `(blob, partition)` as the interface requires
   * (see {@link applyPairWrite}); every held key is re-stamped with its bytes;
   * then the newest keys whose bytes fit the budget are kept, the held ones always. A key read
   * narrowly that left the ledger is not written.
   *
   * @param write - The held rows and what the read covered
   */
  writeBlobFacts(write: BlobFactsWrite): Promise<void> {
    this.writeBlobFactsCalls++;
    return promised(() => this.#mergeBlobFacts(write));
  }

  /** The synchronous body of {@link writeBlobFacts}. */
  #mergeBlobFacts(write: BlobFactsWrite): void {
    const incoming = this.#bundlesByKey(write.rows);
    const covered = new Set(write.coveredAtRead);
    const narrow = new Set(write.narrowAtRead);
    const recorded = new Map<ContentKey, number>();
    for (const [key, bundle] of incoming) {
      const stored = this.#ledger.get(key);
      const held = this.#blobs.get(key);
      if (narrow.has(key) && stored === undefined) continue;
      if (!covered.has(key) || stored === undefined || held === undefined) {
        this.#blobs.set(key, bundle);
        recorded.set(key, bundleBytes(bundle));
        continue;
      }
      const settled = new Set(write.settledAtRead.filter((pair) => pair.contentKey === key).map((pair) => pair.harness));
      const { merged, added, deleted } = applyPairWrite(held, bundle, settled);
      this.#blobs.set(key, merged);
      recorded.set(key, stored + added - deleted);
    }
    for (const [key, bytes] of recorded) stamp(this.#ledger, key, bytes);
    for (const key of pastBudget(this.#ledger, new Set(incoming.keys()), this.#budgets.blobTierBudgetBytes)) this.forgetBlobFacts(key);
  }

  /** A write's rows, one bundle per content key. */
  #bundlesByKey(rows: BlobScopedRows): Map<ContentKey, RowBundle> {
    const source = rows as unknown as RowBundle;
    const incoming = new Map<ContentKey, RowBundle>();
    for (const table of BLOB_TABLES) {
      for (const row of source[table] ?? []) {
        const column = blobKeyColumn(table);
        const value = row[column];
        const key = typeof value === 'string' ? parseContentKey(value) : undefined;
        if (key === undefined) {
          throw new TypeError(`the store double expected '${table}.${column}' to hold a content key, got ${typeof value === 'string' ? value : typeof value}`);
        }
        const bundle = incoming.get(key) ?? emptyBlobBundle();
        incoming.set(key, bundle);
        bundle[table] = [...(bundle[table] ?? []), row];
      }
    }
    return incoming;
  }

  /**
   * Read back what is held for a set of keys.
   *
   * A key never seen contributes no rows, which is a miss and not an error —
   * deciding what an incomplete answer means is `blobFactsCover`'s job, not a
   * backend's.
   *
   * Honours the request as a real backend does: only the requested tables,
   * and of `blobReferences` only the requested forms; presence is the ledger's,
   * whatever rows the request returns.
   *
   * @param contentKeys - The keys to look up
   * @param request - Which tables and reference forms to read
   * @returns The rows held for them, in the requested tables, and which of them the ledger holds
   */
  readBlobFacts<Table extends BlobScopedTableName>(
    contentKeys: readonly ContentKey[],
    request: BlobRequest<Table>,
  ): Promise<BlobFactsRead<Table>> {
    this.readBlobFactsCalls++;
    const forms = request.referenceForms;
    const kept = (table: string, row: unknown): boolean =>
      table !== 'blobReferences' || forms === 'all' || forms.has((row as { syntacticForm: ReferenceSyntacticForm }).syntacticForm);
    const merged: Record<string, unknown[]> = {};
    for (const table of request.tables) merged[table] = [];
    for (const key of contentKeys) {
      const held = this.#blobs.get(key);
      if (held === undefined) continue;
      for (const table of request.tables) {
        merged[table] = [...(merged[table] ?? []), ...(held[table] ?? []).filter((row) => kept(table, row))];
      }
    }
    const present = new Set(contentKeys.filter((key) => this.#ledger.has(key)));
    return Promise.resolve({ rows: merged as unknown as Pick<BlobScopedRows, Table>, present });
  }

  /**
   * Drop every blob row held for one content key, and its ledger entry — a
   * byte-budget eviction of that key, which a real backend does in
   * `evictBlobKeysPastBudget`.
   *
   * @param contentKey - The key to forget
   */
  forgetBlobFacts(contentKey: ContentKey): void {
    this.#blobs.delete(contentKey);
    this.#ledger.delete(contentKey);
  }

  /**
   * Store one tree's extent under its key, replacing the contexts the rows name.
   *
   * @param key - Which root, which tree
   * @param rows - The extent-scoped tables
   */
  writeExtent(key: ExtentKey, rows: ExtentScopedRows): Promise<void> {
    this.writeExtentCalls++;
    const held = this.#wholeExtent(key);
    const incoming = rows as unknown as RowBundle;
    const contexts = new Set(EXTENT_SPECS.flatMap(({ key: table, contextColumn }) => (contextColumn === undefined ? [] : (incoming[table] ?? []).map((row) => row[contextColumn]))));
    const merged = Object.fromEntries(EXTENT_SPECS.map((spec) => {
      const written = incoming[spec.key] ?? [];
      const identities = new Set(written.map((row) => identityOf(spec, row)));
      const kept = (held?.[spec.key] ?? []).filter((row) => (spec.contextColumn === undefined ? !identities.has(identityOf(spec, row)) : !contexts.has(row[spec.contextColumn])));
      return [spec.key, [...kept, ...written].sort((left, right) => compareByKey(spec, left, right))];
    }));
    this.#extents.set(extentKeyOf(key), { rows: merged, total: rowCountOf(merged) });
    return Promise.resolve();
  }

  /** One tree's rows, or `undefined` when it was never written or has lost one since. */
  #wholeExtent(key: ExtentKey): RowBundle | undefined {
    const held = this.#extents.get(extentKeyOf(key));
    if (held === undefined) return undefined;
    return rowCountOf(held.rows) === held.total ? held.rows : undefined;
  }

  /**
   * Lose one realization of a tree, as a fault in a backend's file would.
   *
   * @param key - The tree
   */
  loseRealization(key: ExtentKey): void {
    const held = this.#extents.get(extentKeyOf(key));
    if (held === undefined) throw new Error('no such tree');
    this.#extents.set(extentKeyOf(key), { ...held, rows: { ...held.rows, resourceRealizations: (held.rows['resourceRealizations'] ?? []).slice(1) } });
  }

  /**
   * Read back the requested tables stored under one tree, honouring the
   * request as a real backend does: a table not requested is absent.
   *
   * @param key - Which root, which tree
   * @param request - Which tables to read
   * @returns The requested tables, or `undefined` when this tree was never written
   */
  readExtent<Table extends ExtentScopedTableName>(
    key: ExtentKey,
    request: ExtentRequest<Table>,
  ): Promise<Pick<ExtentScopedRows, Table> | undefined> {
    this.readExtentCalls++;
    const held = this.#wholeExtent(key);
    if (held === undefined) return Promise.resolve(undefined);
    const picked = Object.fromEntries(request.tables.map((table) => [table, held[table]]));
    return Promise.resolve(picked as unknown as Pick<ExtentScopedRows, Table>);
  }

  /** Release nothing. */
  async close(): Promise<void> {
    // Nothing is held open.
  }

  /** A store in memory has no database file to attach. */
  attachedTo(): never {
    return noDatabaseFile();
  }
}

/**
 * The `attachedTo` of a test double with no database file: it refuses.
 *
 * @throws Error Always
 */
export function noDatabaseFile(): never {
  throw new Error('This fact store double has no database file to attach.');
}


/** A store whose blob tier rejects, once told to, with an error carrying a filesystem errno. */
export class FailingBlobStore extends FakeFactStore {
  failBlobs = false;
  /** What the tier rejects with: a filesystem errno, which no lane may file as a file's. */
  readonly failure: Error = Object.assign(new Error('ENOENT: no such file or directory, open \'/store/blobs\''), { code: 'ENOENT', errno: -2, syscall: 'open', path: '/store/blobs' });

  override readBlobFacts<Table extends BlobScopedTableName>(
    contentKeys: readonly ContentKey[],
    request: BlobRequest<Table>,
  ): Promise<BlobFactsRead<Table>> {
    if (!this.failBlobs) return super.readBlobFacts(contentKeys, request);
    return Promise.reject(this.failure);
  }
}


/**
 * One comparable string per {@link ExtentKey}.
 *
 * Both halves, because that is the whole claim the key makes: a tree hash filed
 * under the wrong root is a cross-corpus hit, which is the one failure the key
 * exists to make impossible.
 *
 * @param key - The key to flatten
 * @returns A string equal exactly when the keys are
 */
export function extentKeyOf(key: ExtentKey): string {
  return `${key.rootId} ${key.treeHash}`;
}

/**
 * One filesystem-extent population of `root` through `store`, with the tree
 * reported unchanged under a CONSTANT `treeHash` — the shape every store-freshness
 * suite needs, since the hazard it pins is a fact the tree hash does not cover.
 * Reports whether the run derived, i.e. whether the store hit was refused —
 * read off `populate()`'s outcome.
 */
export async function populateExtentThrough(
  root: string,
  store: FakeFactStore,
  treeHash: string,
): Promise<{ projection: Projection; derived: boolean }> {
  const tracker = new GitTracker(root);
  await tracker.initialize();
  const registry = new ContributorRegistry();
  registry.register(new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND));
  const { projection, outcome } = await inOwnRun(populate, {
    root,
    registry,
    gitTracker: tracker,
    cache: { store, treeUnchanged: () => true, treeHash },
  });
  return { projection, derived: outcome.stored !== 'hit' };
}
