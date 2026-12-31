/**
 * The `FactStore` port implemented on Node's built-in `node:sqlite`, in WAL
 * mode, and the shared row writers the run database's load uses too.
 *
 * ## Why SQLite, in one paragraph
 *
 * The projection cache's real workload is not a cold build — it is a warm one:
 * a couple of changed files re-parsed, over and over, hundreds of times. An
 * immutable-file store cannot update in place, so every one of those deltas is
 * another file, and a measured comparison put a parquet reader at 841 ms with
 * one delta file and 2,646 ms at 2,001, against **0 ms flat** for SQLite. The
 * ~840 ms floor was engine boot, paid per `vat` invocation before any
 * fragmentation was counted. SQLite also supplies natively the one thing a
 * content-addressed manifest was invented to provide — a cross-table snapshot —
 * and it ships with Node, so it costs no install footprint at all.
 *
 * ## 🪤 `busy_timeout` is set BEFORE `journal_mode = WAL`, and the order matters
 *
 * Switching a database into WAL takes a brief exclusive lock. With no busy
 * handler installed yet, that switch *fails under contention* — the open throws
 * `database is locked`, or worse, a writer proceeds on a connection that never
 * got WAL and rows go missing. Measured: with the pragmas in the wrong order,
 * two of four concurrent-writer trials lost rows; with them in this order, all
 * four trials recorded every row. A harness bug here reads exactly like a
 * storage-engine defect, which is why the ordering is stated in code and pinned
 * by a test rather than left to whoever edits `configure` next.
 *
 * ## Both writes replace, and both are one transaction
 *
 * `writeBlobFacts` deletes every blob-scoped table's rows for the content keys it
 * replaces — those its caller's read did not cover, and those evicted since —
 * and inserts those; a covered key still in the ledger is only re-stamped (see
 * {@link writeBlobRows}). Replace rather than insert-if-absent for a
 * specific reason — see `schema-sql.ts` on SQLite's treatment of NULL in a
 * primary key, which makes a conflict clause unable to dedup the tables whose key
 * holds a nullable column. 🪤 The keys it clears are the union of what **every** blob-scoped table names,
 * never `blobs` alone: a declined blob is a `blob_conditions` row with no
 * `blobs` row, which is what every binary file in a corpus produces — see
 * {@link uniqueContentKeys}.
 *
 * `writeExtent` replaces **only the resolution contexts its own rows name**, not
 * the whole tree: a held row stays when its context is not named, and in the
 * tables with no context column when no incoming row has its primary key. The
 * interface states why (a tree is not a question, and two commands ask different
 * ones of it). Rows are stored in groups that trees share, so the write files
 * the merged tree's groups and inserts the ones not already held: see
 * `extent-groups.ts`.
 *
 * Neither is a lost-update hazard, because both keys name their own contents: a
 * second writer replacing the same key writes the same rows. That is what lets
 * many processes share one store with no lock of VAT's own.
 *
 * ## Eviction: the most recently used few trees per root, pruned by the write that grew it
 *
 * The store used to keep everything, and named the OS tmpdir purge as its
 * eviction policy. That was not adequate and the numbers say so plainly: the
 * extent key is a **whole-repository** tree hash, so any edit anywhere mints a
 * new tree. Trees share the rows they have in common, but one far from the
 * others (another branch, a large merge) shares little, and a purge that runs on
 * a reboot, or on some systems never, bounds none of it.
 *
 * So {@link writeExtentRows} keeps the
 * {@link SqliteStoreOptions.retainedExtentsPerRoot} most recently used trees
 * of the root it is writing and drops the rest, **inside its own transaction**.
 * A write and a served read are both a use (`usedAt`): reverting to the clean
 * tree after a few edits finds it held, because the run before the edits read it.
 * Three properties make that the cheap and safe place for it:
 *
 * - **Amortized, not deferred.** The write that adds an extent is the write that
 *   removes one: it forgets the tree's list of groups, then deletes the groups no
 *   tree lists any more, found through an index. The steady-state cost is a delete
 *   of about what an edit inserted. There is no
 *   background thread, and no command that surprises an operator with a big
 *   bill. The one unbounded case — a store that already grew to hundreds of
 *   extents before this shipped — costs one pass, once, on its next write.
 * - **The write never evicts its own tree**, which it stamps most recent
 *   inside its transaction. Nothing pins it after commit: concurrent uses of
 *   enough other trees can evict it before `vat build`'s second phase reads.
 * - **It cannot tear a concurrent read.** Reads run under `BEGIN DEFERRED` (see
 *   `inReadTransaction` on why autocommit reads go stale), and in WAL
 *   a reader stays on the snapshot it opened with. A delete committed by another
 *   process becomes visible to that reader only after it ends its transaction.
 *
 * Retention is **per root**, never global: two projects share one cache
 * namespace, and an age ordering across the whole manifest would let a busy
 * repository evict a quiet one's only extent.
 *
 * ## The blob tier is evicted too — by its own manifest, not by the extent's
 *
 * A blob fact belongs to bytes, not to a tree, so extent eviction can attribute
 * none of it, and its only bound used to be the release namespace rotating.
 * That is not a bound, and the tier is 153,245 of a 12,602-file adopter store's
 * 193,605 rows. So {@link BLOB_KEYS_TABLE} records when a write last held each key
 * and the logical bytes of its stored rows (`storedRowBytes`), and
 * {@link writeBlobRows} evicts the oldest keys once they pass
 * {@link SqliteStoreOptions.blobTierBudgetBytes}: amortized into the write that
 * grew it and unable to select the keys that write just recorded, on `writeExtent`'s
 * terms, but in short transactions of its own once the write has committed
 * ({@link evictPastBudget}). Bytes rather than a key
 * count, because keys differ in size by orders of magnitude: a count bounds
 * nothing an operator can check with `du`.
 *
 * 🔑 Evicting a key a surviving extent still references is SAFE — that is what
 * makes a global window admissible here and not for extents. `uncoveredContentKeys`
 * turns a missing key into a MISS, so the cost is one cold re-derivation rather
 * than a partial projection.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  type BlobFactsRead,
  type BlobFactsWrite,
  type BlobReferenceRow,
  type BlobRequest,
  type BlobScopedRows,
  type BlobScopedTableName,
  type BookkeepingTable,
  type ContentKey,
  type ExtentKey,
  type ExtentRequest,
  type ExtentScopedRows,
  type ExtentScopedTableName,
  type FactStore,
  type MapFailureRow,
  type MapRowSetsRead,
  type RowSetGroup,
  type RowSetId,
  type RowSetIdText,
  type RowSetInstanceFields,
  type RowSetRead,
  type RowSetRequest,
  type ReduceCandidate,
  type ReduceSubjectId,
  type ReduceWrite,
  type RootlessRows,
  type RowSetWrite,
  type WholeRowSet,
  type StoredReduceSpec,
  type StoredRowSetSpec,
  type StoreAttachTarget,
  type StoredRowsEviction,
  MAP_ROW_SET_TABLES,
  STORE_BOOKKEEPING_TABLES,
  StoredRowsEvictedError,
  assertWholeRowSet,
  compareRowSetIds,
  reduceSubjectText,
  rowSetIdText,
  storedReduceSpecs,
  ROW_SET_INSTANCE_FIELDS,
  rowSetKeyRowBytes,
  storedRowBytes,
  storedRowSetSpecs,
  projectionColumnTypes,
  projectionStoreDirectoryName,
  quoteIdentifier,
  vatCacheNamespaceRoot,
} from '@vibe-agent-toolkit/resources';
import { VatError, compareCodeUnits, countWork, promised, safePath, appendAll, workCountsObserved } from '@vibe-agent-toolkit/utils';
import { markVatCacheRoot, mkdirSyncRealAs } from '@vibe-agent-toolkit/utils/io';
import { isSqliteContended, openDatabase, sqlitePrimaryResultCode } from '@vibe-agent-toolkit/utils/sqlite';

import { dropUnlistedGroups, encodeExtentRows, prepareExtentGroupTables, readTree, treeIsWhole, writeTree, type ExtentGroupTables, type ExtentTablePlan, type StoredTree } from './extent-groups.js';
import {
  BLOB_ID_COLUMN,
  BLOB_KEYS_TABLE,
  BLOB_KEY_COLUMN,
  EXTENTS_TABLE,
  FORGET_UNNAMED_INSTANCE_SQL,
  INSTANCE_ID_COLUMN,
  REDUCE_DOCUMENTS_TABLE,
  REDUCE_KEYS_TABLE,
  REDUCE_LEDGER_KEY_COLUMN,
  REDUCE_LOOKUP_COLUMNS,
  ROW_SET_ID_COLUMN,
  ROW_SET_KEYS_TABLE,
  ROW_SET_INSTANCES_TABLE,
  TIER_BYTES_COLUMN,
  USED_AT_COLUMN,
  WRITTEN_AT_COLUMN,
  type StoredTableSpec,
  allSpecs,
  blobKeyColumn,
  createBookkeepingIndexSql,
  createBookkeepingTableSql,
  createGroupRowTableSql,
  createNumberedTableSql,
  createStoredReduceTableSql,
  deleteBlobPartitionSql,
  deleteNumberedRowsSql,
  deleteStoredReduceSql,
  insertNumberedRowSql,
  insertStoredReduceSql,
  numberedRowTypes,
  selectBlobFactsSql,
  selectBlobFactsWhereSql,
  selectBlobKeysPresentSql,
  selectBlobPartitionSql,
  selectInstanceNumberSql,
  ROW_SET_MEMBER_COLUMNS,
  restampRowSetsSql,
  selectRowSetNumbersSql,
  selectMissingOrRowSql,
  selectStoredRowSetSql,
  STORED_ROW_SET_PARAMETERS,
  selectStoredReduceSql,
  recordNumberedSql,
  tierBytesSql,
  tierPastBudgetSql,
} from './schema-sql.js';
import { readOnlyDatabaseUri } from './sqlite-uri.js';
import { StoreMarkedError, notInWalError, storeFaultOf } from './store-faults.js';
import { NO_BUSY_WAIT_SQL, holdLockShared, markStoreAfter, settleMarkedStore, storeDatabasePath, storeFilePresent, storeMarkOf } from './store-file.js';
import { decodeStoredRows, encodeKeyValue, encodeRow, type RowColumns, type SqliteResultValue, type SqliteValue } from './values.js';

/**
 * How long a blocked connection waits for a lock before giving up.
 *
 * Generous rather than tuned: the cost of waiting is latency on a cache write,
 * and the cost of not waiting is a spurious failure on a path whose whole
 * purpose is to be invisible. Measured lock waits under four concurrent writers
 * were 0–112 ms, so this is roughly two orders of magnitude of headroom.
 */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * How many content keys go into one `IN (…)`.
 *
 * SQLite's compiled parameter limit is far higher on any build Node ships, but
 * a bounded batch also bounds the statement text that has to be compiled, and a
 * corpus can present tens of thousands of keys at once. 500 is small enough to
 * compile instantly and large enough that the per-statement overhead disappears.
 */
export const KEY_BATCH_SIZE = 500;

/**
 * Return the pages an eviction freed to the file: run after each transaction that evicted, outside it
 * (SQLite refuses it inside one).
 */
const INCREMENTAL_VACUUM_SQL = 'PRAGMA incremental_vacuum';

/**
 * How many of a root's trees survive a write, when the caller does not say.
 *
 * Three rather than one, and the difference is what a developer's actual
 * sequence looks like: edit, run, undo the edit, run again. One would make that
 * second run cold; three covers a short there-and-back without holding a
 * extent for every tree ever seen. It caps the extent tier at three times one
 * scan of one repository, reached only by trees that share no row; three trees an
 * edit apart take little more than one. Not raised because trees became cheap: a
 * kept tree is also how long an edit git cannot see stays stale
 * (`known-defects.md`, declared ignored files and submodules).
 *
 * Not tuned against a hit-rate curve, and stated here rather than implied: the
 * cost of being wrong low is one cold run, and the cost of being wrong high is
 * proportional disk. Both are cheap, which is why this is a constant and not a
 * knob every command has to plumb.
 */
const DEFAULT_RETAINED_EXTENTS_PER_ROOT = 3;

/**
 * How many roots keep their trees at all, when the caller does not say.
 *
 * ⛔ Per-root retention alone is not a bound. Every distinct root path — each
 * worktree, each CI job directory, each subdirectory a command ran from — kept
 * up to {@link DEFAULT_RETAINED_EXTENTS_PER_ROOT} trees forever, because nothing
 * ever reclaimed a root that was not written again. With the store on by default
 * that was unbounded growth. The least recently used root is dropped whole
 * once this many are held; a root is as recent as its most recently used tree, so a busy
 * repository is never aged out behind a quiet one.
 *
 * The ceiling for the extent tier is eight roots of three trees that share
 * nothing. Too low costs a cold run on the ninth
 * worktree; too high costs disk `vat cache clear` reclaims.
 */
const DEFAULT_RETAINED_ROOTS = 8;

/**
 * The blob tier's budget in logical bytes (`storedRowBytes`), as the CLI opens the
 * store: about 130 MB of database pages for the blob tier.
 *
 * The bytes are those of the stored rows, each key's number included (8 a row);
 * the content key sits once in the ledger row and is not counted.
 *
 * Measured on a store one cold `vat resources check` of this repository filled:
 * the ledger held 4,639 keys and 9,765,355 bytes (2,105 a key); `dbstat` put the
 * blob tier's pages (its eight tables and `blob_keys`, its index included) at
 * 6,582,272 bytes, 0.67 file bytes per ledger byte, below one for the reason
 * {@link DEFAULT_ROW_SET_TIER_BUDGET_BYTES} gives. At that ratio a full tier is
 * about 130 MB of pages and roughly 90,000 keys of this repository's size. A
 * measured ratio and not a bound: a ledger row and its index entry are not
 * counted, so a tier of many tiny files can exceed it. The extent tier is bounded
 * on its own ({@link DEFAULT_RETAINED_ROOTS}) and is not in this figure.
 *
 * The budget is **global**, because a blob fact has no root: every repository on
 * the machine shares it, so a machine scanning several corpora holds the newest
 * keys of all of them within it. Too low costs a cold parse of the keys evicted;
 * too high costs disk `vat cache clear` reclaims.
 */
export const DEFAULT_BLOB_TIER_BUDGET_BYTES = 190_000_000;

/**
 * The row-set tier's budget in logical bytes (`storedRowBytes`, recorded in
 * `row_set_keys.bytes`), as the CLI opens the store.
 *
 * The bytes are those of the stored rows, each row set's number included (8 a row), and of the row
 * set's own ledger row, about 110, so one with no rows is bounded too.
 *
 * **It has to hold more than one run's rows.** A write never evicts what its own run holds, so a run
 * over every file keeps all it stored however large; but a later run that reaches few files and writes
 * holds little, and evicts the rest down to {@link LOW_WATER} of the budget. One run over a large repository was
 * measured to store 279,661 row sets of 212,353,091 bytes. This is over twice that: room for other branches,
 * older versions and other repositories beside it.
 *
 * **What stops it being larger is disk, and the time of the run that evicts.** A row set of a small data file is about
 * 740 ledger bytes, and one of a file its map found nothing in is 127, its ledger row alone, so a full tier holds
 * from 0.7 to 3.9 million of them, and a tenth of them go at once. No other run waits for all of that: each
 * transaction does a bounded part ({@link writesInTurn}). Measured at this budget on a shared laptop, a write of
 * 16 row sets (the lock is the longest a second connection waited for it):
 *
 * | full tier | the run holds | evicted | the evicting write | its lock | each write after it, none evicting |
 * |---|---|---|---|---|---|
 * | 279,661 ordinary and 2.31 million empty | few | 68,227 | 4.9 s | 0.3 s | 0.1 s |
 * | the same | 279,661 | 393,795 | 11.2 s | 0.5 s | 1.5 s |
 * | the same | 779,661 | 393,795 | 17.4 s | 0.5 s | 6.3 to 7.0 s |
 * | 3.94 million empty | few | 393,794 | 12.0 s | 0.6 s | 0.1 s |
 * | the same | 500,000 | 393,794 | 16.5 s | 0.5 s | 4.9 s |
 *
 * The writes after it take their time re-stamping what the run holds, which a run asks of its first write alone.
 *
 * On disk a full tier is about 410 MB when its row sets have rows (0.82 file bytes per ledger byte), 691 MB in the first
 * store of the table and 889 MB in the last, where every row set is empty: a ledger row's index entry is on disk and not
 * counted, while a small integer in a row is counted as 8 bytes and takes one or two. One cold `vat resources check` of
 * this repository gave 0.71 (3,947 row sets, 7,866,776 ledger bytes). Measured ratios and not a bound. The rows of
 * `row_set_instances`, one an instance, are in no budget and come on top.
 *
 * ⚠️ A SECOND budget on top of the blob tier's, not a share of it.
 *
 * **Global** and independent of the blob tier's: a large data corpus evicts
 * row sets, never blob facts, and the reverse.
 */
export const DEFAULT_ROW_SET_TIER_BUDGET_BYTES = 500_000_000;

/**
 * The reduce tier's budget in logical bytes (`storedRowBytes` over a stored answer's rows, calls
 * and document, recorded in `reduce_keys.bytes`), as the CLI opens the store. The figure is sized
 * from the replay in the "Evidence: stored resolution on an adopter monorepo" section of
 * `docs/architecture/fact-extractors.md`: it holds the 50 commits measured there with headroom
 * for more history and for the adopter's growth, and needs only the live set (a small fraction of
 * it) to serve a run. A THIRD budget on top of the other two tiers', global and independent: a
 * large reduce corpus evicts stored answers, never blob facts or row sets, and the reverse
 * (`store.test.ts`, "the three tiers are bounded independently", each way).
 */
export const DEFAULT_REDUCE_TIER_BUDGET_BYTES = 256_000_000;

/*
 * What ends one transaction of the work that grows with what a store or a run holds of row sets, and of an eviction:
 * another run waits for the lock BUSY_TIMEOUT_MS and then does without the store. Each is under a second on a laptop. Of
 * filing, the rows cost the most: 10,000 row sets of 400 nodes each held the lock 8.2 s in one transaction and 0.29 s at
 * most in these. A full transaction of the smallest rows, a map's, took up to 0.66 s, and one of row sets with no rows,
 * in a full store, 0.65 to 0.8 s.
 */

/** Row sets one transaction files: what bounds those with no rows. */
const ROW_SETS_PER_TRANSACTION = 10_000;

/** Ledger bytes that end one transaction of filing: what bounds those with rows, which cost the most. */
const FILED_BYTES_PER_TRANSACTION = 20_000_000;

/** Row sets one transaction re-stamps. */
const RESTAMPS_PER_TRANSACTION = 50_000;

/** Ledger bytes that end one transaction of an eviction: some 40,000 row sets with no rows, or 7,000 of a small file's. */
const EVICTED_BYTES_PER_TRANSACTION = 5_000_000;

/** The pause between them: the longest SQLite sleeps between two tries at a lock, so a waiting run gets it. */
const LOCK_GAP_MS = 100;

/**
 * The share of its budget an eviction leaves a tier at. Below one, so that a full tier does not evict on every
 * write: finding the oldest members reads the whole ledger twice, whatever the number that then go.
 */
const LOW_WATER = 0.9;

/** The code of the error {@link openSqliteFactStore} throws for a budget that is not a positive finite number. */
export const PROJECTION_STORE_BUDGET_INVALID_CODE = 'PROJECTION_STORE_BUDGET_INVALID';

/** Pause between two tries of the WAL switch, see {@link enableWal}. */
const WAL_SWITCH_BACKOFF_MS = 20;

/** A tier with a byte budget of its own, by the name an eviction from it carries. */
export type BudgetedTier = StoredRowsEviction['tier'];

/** Where a store lives and how it behaves. */
export interface SqliteStoreOptions {
  /**
   * Directory to hold the database. Defaults to {@link defaultStoreDirectory}.
   *
   * Created if absent, along with any missing parents.
   */
  readonly directory?: string;
  /**
   * Milliseconds a blocked connection waits for a lock.
   *
   * Defaults to {@link BUSY_TIMEOUT_MS}. Exposed so a test can drive contention
   * without waiting seconds for it, not because a caller should tune it.
   */
  readonly busyTimeoutMs?: number;
  /** Told why, when the open deleted a damaged store and started an empty one in its place. */
  readonly onDiscard?: (reason: string) => void;
  /** Told why a run marked the store, when the open checked it, found it sound and kept it. */
  readonly onSound?: (reason: string) => void;
  /**
   * Told the tier after each write whose run holds more of it than its budget by itself: the store then keeps
   * nothing else there, and a later run that writes and holds less evicts some of it. Not told of a run that holds
   * between {@link LOW_WATER} of the budget and all of it, though it too leaves room for nothing else: its own rows
   * fit, so the store is not too small for it. Required, as the budgets
   * are: a caller that did not ask would have a run's work computed again with nothing said.
   */
  readonly onTierPastBudget: (tier: BudgetedTier) => void;
  /**
   * How many of a root's most recently used (written or served) trees survive a write.
   *
   * Defaults to {@link DEFAULT_RETAINED_EXTENTS_PER_ROOT}. Clamped to at least
   * one: a retention of zero would delete the extent the caller is writing the
   * moment it committed, which is a cache that cannot hit rather than a cache
   * that holds nothing.
   */
  readonly retainedExtentsPerRoot?: number;
  /**
   * How many roots keep their trees at all. Defaults to
   * {@link DEFAULT_RETAINED_ROOTS}; clamped to at least one, for the same reason
   * as {@link SqliteStoreOptions.retainedExtentsPerRoot}.
   */
  readonly retainedRoots?: number;
  /**
   * The blob tier's budget, in the logical bytes `storedRowBytes` measures: a
   * write that leaves more keeps the newest content keys whose recorded bytes fit
   * nine tenths of it ({@link LOW_WATER}) and evicts the rest, except that the keys the write itself holds are never evicted,
   * whatever their size (a write larger than the budget holds its own keys until
   * a later, smaller write reclaims the surplus).
   *
   * Required, with no default here: the caller states the bound it is opening
   * the store under, and the CLI passes {@link DEFAULT_BLOB_TIER_BUDGET_BYTES}.
   * A budget that is not a positive finite number is refused with
   * {@link PROJECTION_STORE_BUDGET_INVALID_CODE}.
   *
   * ⚠️ Global, not per root — a blob fact belongs to bytes, so there is no root
   * to scope it to. See {@link DEFAULT_BLOB_TIER_BUDGET_BYTES} on what that
   * means for a machine holding several corpora.
   */
  readonly blobTierBudgetBytes: number;
  /**
   * The row-set tier's budget, in the same logical bytes, over its own ledger
   * (`row_set_keys`), whose own rows it counts too: a write that leaves more keeps the newest row sets
   * that fit nine tenths of it and evicts the rest, never a row set the write holds.
   *
   * Required, with no default here: the CLI passes
   * {@link DEFAULT_ROW_SET_TIER_BUDGET_BYTES}. A budget that is not a positive
   * finite number is refused with {@link PROJECTION_STORE_BUDGET_INVALID_CODE}.
   * Global, and independent of {@link SqliteStoreOptions.blobTierBudgetBytes}.
   */
  readonly rowSetTierBudgetBytes: number;
  /**
   * The reduce tier's budget, in the same logical bytes, over its own ledger (`reduce_keys`): a
   * write that leaves more keeps the newest stored answers that fit nine tenths of it and evicts the rest, never one the write holds.
   * Required, with no default here: the CLI passes {@link DEFAULT_REDUCE_TIER_BUDGET_BYTES}. A
   * budget that is not a positive finite number is refused with
   * {@link PROJECTION_STORE_BUDGET_INVALID_CODE}. Global, and independent of the other two tiers'.
   */
  readonly reduceTierBudgetBytes: number;
}

/**
 * Where a projection store lives when the caller does not say.
 *
 * Under the VAT cache namespace — which already separates one release's cache
 * from another's — and then under the projection's own **shape digest**, so a
 * change to the row schemas lands in a different file rather than being read
 * back as rows this build would misinterpret. No version, no migration: the old
 * directory simply goes cold, and `vat cache prune` (or the tmpdir purge) reclaims it.
 *
 * @returns Absolute path, forward-slashed
 */
export function defaultStoreDirectory(): string {
  return safePath.join(vatCacheNamespaceRoot(), projectionStoreDirectoryName());
}

/**
 * One blob-scoped table's prepared statements and the column metadata to drive
 * them. The extent-scoped ones are `ExtentTablePlan` in `extent-groups.ts`.
 *
 * 🪤 **Statements are prepared once and reused, and that is a correctness
 * requirement rather than a performance one.** A `StatementSync` that is
 * created inside a loop and then dropped is not finalized when it goes out of
 * scope, and in WAL mode an unfinalized read statement holds its **read
 * transaction open** — which pins the connection to the snapshot it first saw.
 * Measured: a reader preparing a fresh statement per iteration read an
 * *empty* store 50,000 times in a row while another process committed 500
 * transactions to it, with no error anywhere. Reusing the statement lets
 * SQLite reset it when the read completes, and the next read sees the newest
 * commit.
 */
interface TablePlan {
  readonly spec: StoredTableSpec;
  /** Each declared column paired with what it holds, in registry order: a row as it is read. */
  readonly columns: RowColumns;
  /** Those of them a stored row holds, in the order `insert` binds them after the number. */
  readonly storedColumns: RowColumns;
  readonly insert: StatementSync;
}


/**
 * Open the file-backed fact store: the {@link FactStore} port, and nothing
 * else.
 *
 * The directory is created if absent, the schema is created if absent, and the
 * connection is configured before either — see this module's note on pragma
 * ordering.
 *
 * @param options - Where to put it, how patient to be, and each tier's budget
 * @returns An open store; close it when done
 * @throws VatError {@link PROJECTION_STORE_BUDGET_INVALID_CODE} when either
 *   budget is not a positive finite number — checked here as well as by the
 *   type, because JavaScript callers (the test children) are not typechecked
 *
 * @example
 * const store = openSqliteFactStore({
 *   blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
 *   rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
 *   reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
 *   onTierPastBudget: (tier) => console.warn(`one run holds more than the ${tier} budget`),
 * });
 * const { blobs, extent } = splitProjectionByScope(projection);
 * await store.writeBlobFacts({ rows: blobs, coveredAtRead: [], narrowAtRead: [], settledAtRead: [] });
 * await store.writeExtent({ rootId, treeHash }, extent);
 * await store.close();
 */
export function openSqliteFactStore(options: SqliteStoreOptions): FactStore {
  const databasePath = prepareStoreFile(options);
  const first = openUnlessMarked(databasePath, options);
  if ('store' in first) return first.store;
  const settled = settleMarkedStore(databasePath, Math.min(busyTimeoutOf(options), REPLACE_WAIT_MS), () => isSound(databasePath, options));
  const second = openUnlessMarked(databasePath, options);
  if (!('store' in second)) throw second.failure;
  if (settled !== undefined) (settled.sound ? options.onSound : options.onDiscard)?.(settled.reason);
  return second.store;
}

/**
 * How long an open waits to have a marked store to itself: enough for another open to look at the
 * marker and go, and no more, since a run that is using the store holds it to its end.
 */
const REPLACE_WAIT_MS = 250;

/**
 * Open the store, holding its lock from before the open until the store has closed. A store whose
 * open fails in a way that speaks against its file is marked, for {@link settleMarkedStore}, before
 * the lock is let go.
 *
 * @param databasePath - The database file
 * @param options - The caller's options
 * @returns The open store, or why it is marked
 * @throws Any failure that does not speak against the file
 */
function openUnlessMarked(databasePath: string, options: SqliteStoreOptions): { readonly store: FactStore } | { readonly failure: unknown } {
  const lock = holdLockShared(databasePath, busyTimeoutOf(options));
  let store: FactStore | undefined;
  try {
    const mark = storeMarkOf(databasePath);
    if (mark !== undefined) return { failure: new StoreMarkedError(mark) };
    // Asked before the open, which creates the file: only one that was already there can be damaged.
    const existed = storeFilePresent(databasePath);
    try {
      store = openStoreAt(databasePath, options, lock);
      return { store };
    } catch (error) {
      if (!existed || !markStoreAfter(databasePath, error)) throw error;
      return { failure: error };
    }
  } finally {
    if (store === undefined) lock.close();
  }
}

/**
 * Whether nothing is wrong with a store's file: it opens as every run opens it, SQLite finds every
 * page and index whole, and it takes a write, which is rolled back.
 *
 * `integrity_check` reads the whole file, and `quick_check` does not see a damaged index.
 *
 * @param databasePath - The database file, which the caller has to itself
 * @param options - The caller's options
 * @returns False when something in the file is at fault
 * @throws Any failure that says nothing of the file
 */
function isSound(databasePath: string, options: SqliteStoreOptions): boolean {
  const database = openDatabase('vatState', databasePath);
  try {
    tablesOf(database, options);
    if (database.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check'] !== 'ok') return false;
    database.exec('BEGIN IMMEDIATE; CREATE TABLE trial_write (n INTEGER); ROLLBACK');
    return true;
  } catch (error) {
    const fault = storeFaultOf(error, databasePath);
    if (fault === 'damaged' || fault === 'suspect') return false;
    throw error;
  } finally {
    database.close();
  }
}

/**
 * Mark a store a run lost to a failure, when the failure speaks against its file, so that the next
 * open that can have it to itself settles it. Nothing is deleted here.
 *
 * @param store - The open store the failure came from
 * @param failure - What it threw
 * @throws TypeError When `store` is not a SQLite fact store
 */
export function markLostStore(store: FactStore, failure: unknown): void {
  if (!(store instanceof SqliteFactStore)) throw new TypeError('markLostStore marks a SQLite fact store only');
  store.markAfter(failure);
}

/** How long this open's connection waits for a contended lock. */
function busyTimeoutOf(options: SqliteStoreOptions): number {
  return options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
}

/**
 * Check the budgets, and make the store's directory.
 *
 * @param options - The caller's options
 * @returns The path of the database file, which may not be there yet
 */
function prepareStoreFile(options: SqliteStoreOptions): string {
  requireBudget('blob tier', options.blobTierBudgetBytes);
  requireBudget('row-set tier', options.rowSetTierBudgetBytes);
  requireBudget('reduce tier', options.reduceTierBudgetBytes);
  // The default directory is under the persistable cache root: tag that root
  // (once per process) so `vat cache clear`/`prune` can recognise it as VAT's.
  if (options.directory === undefined) markVatCacheRoot();
  const directory = options.directory ?? defaultStoreDirectory();
  // 0o700: this cache holds link text, heading text and frontmatter source from
  // a corpus that may be private. The mode is a POSIX mechanism — on Windows it
  // only toggles the read-only bit — so it narrows exposure rather than
  // eliminating it.
  mkdirSyncRealAs('vatState', directory, { recursive: true, mode: 0o700 });
  return storeDatabasePath(directory);
}

/**
 * Refuse a tier budget that is not a positive finite number of bytes.
 *
 * @param tier - The tier, as the refusal names it
 * @param budget - The budget the caller passed, typed or not
 * @throws VatError {@link PROJECTION_STORE_BUDGET_INVALID_CODE}
 */
function requireBudget(tier: string, budget: unknown): void {
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
    throw new VatError(
      PROJECTION_STORE_BUDGET_INVALID_CODE,
      `The projection store's ${tier} budget must be a positive finite number of bytes, not ${String(budget)}.`,
    );
  }
}

/**
 * Open, configure and prepare the store's database file.
 *
 * @param databasePath - The database file
 * @param options - The caller's retention and patience settings
 * @param lock - The store's lock, held: the store lets it go once it has closed
 * @returns The open store
 */
function openStoreAt(databasePath: string, options: SqliteStoreOptions, lock: DatabaseSync): FactStore {
  const database = openDatabase('vatState', databasePath);
  // A file that is not a database opens without complaint and fails at the
  // first statement, so everything after the open releases the connection on
  // the way out; an unclosed handle keeps the file locked on Windows.
  try {
    const tables = tablesOf(database, options);
    return new SqliteFactStore(tables, acquireDecodeLedger(databasePath), { path: databasePath, busyTimeoutMs: busyTimeoutOf(options), lock });
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Configure a new connection to the store, create what the file lacks, and prepare its statements. */
function tablesOf(database: DatabaseSync, options: SqliteStoreOptions): StoreTables {
  configure(database, busyTimeoutOf(options));
  createSchema(database);
  return prepareStoreTables(database, {
    extentsPerRoot: Math.max(1, Math.trunc(options.retainedExtentsPerRoot ?? DEFAULT_RETAINED_EXTENTS_PER_ROOT)),
    roots: Math.max(1, Math.trunc(options.retainedRoots ?? DEFAULT_RETAINED_ROOTS)),
    blobTierBudgetBytes: options.blobTierBudgetBytes,
    rowSetTierBudgetBytes: options.rowSetTierBudgetBytes,
    reduceTierBudgetBytes: options.reduceTierBudgetBytes,
    onTierPastBudget: options.onTierPastBudget,
  });
}

/**
 * What this process has decoded from one store file: per content key (`blob\0<key>`) or tree
 * (`extent\0<rootId>\0<treeHash>`), the tables it decoded, and for `blobReferences` each form.
 * A row decoded under an entry already here is decoded twice, counted
 * `store.rows.decoded.repeated`, which the system arms assert is zero.
 */
interface DecodeLedger {
  /** The store's database file, which keys {@link DECODE_LEDGERS}. */
  readonly path: string;
  /** How many open stores share this ledger. */
  open: number;
  readonly decoded: Map<string, Set<string>>;
}

/**
 * One ledger per database file while any store on it is open: two connections to one file in one
 * process (a question's connection beside the run's) share it, so a second read through either
 * counts. It is dropped when the last of them closes, so a later run in the same process (an
 * in-process test, an embedding tool) starts its own.
 */
const DECODE_LEDGERS = new Map<string, DecodeLedger>();

/**
 * Open the ledger of a store file, or join the one an open store on it holds.
 *
 * @param path - The store's database file
 * @returns The ledger, with this store counted open on it
 */
function acquireDecodeLedger(path: string): DecodeLedger {
  const ledger = DECODE_LEDGERS.get(path) ?? { path, open: 0, decoded: new Map<string, Set<string>>() };
  ledger.open += 1;
  DECODE_LEDGERS.set(path, ledger);
  return ledger;
}

/**
 * Leave a ledger; the last store to leave drops it.
 *
 * @param ledger - What {@link acquireDecodeLedger} returned
 */
function releaseDecodeLedger(ledger: DecodeLedger): void {
  ledger.open -= 1;
  if (ledger.open === 0 && DECODE_LEDGERS.get(ledger.path) === ledger) DECODE_LEDGERS.delete(ledger.path);
}

/**
 * The ledger entry of one content key.
 *
 * @param contentKey - The key
 * @returns Its entry name in {@link DecodeLedger.decoded}
 */
function blobLedgerEntry(contentKey: string): string {
  return `blob\0${contentKey}`;
}

/**
 * The ledger entry of one tree.
 *
 * @param key - Which root, which tree
 * @returns Its entry name in {@link DecodeLedger.decoded}
 */
function extentLedgerEntry(key: ExtentKey): string {
  return `extent\0${key.rootId}\0${key.treeHash}`;
}

/**
 * Count the rows one read decodes again, and record what it decoded. Every slot is judged against
 * the ledger as it stood before this read, so the many rows one read decodes under one slot (a
 * key's references of one form) count once each, never as repeats of each other.
 *
 * @param ledger - The store file's ledger
 * @param slots - Each decoded row's `[entry, slot]`, one per row
 * @returns How many of those rows an earlier read had decoded
 */
function recordDecoded(ledger: DecodeLedger, slots: readonly (readonly [entry: string, slot: string])[]): number {
  let repeated = 0;
  const fresh: (readonly [string, string])[] = [];
  for (const pair of slots) {
    if (ledger.decoded.get(pair[0])?.has(pair[1]) === true) repeated += 1;
    else fresh.push(pair);
  }
  for (const [entry, slot] of fresh) {
    let held = ledger.decoded.get(entry);
    if (held === undefined) {
      held = new Set<string>();
      ledger.decoded.set(entry, held);
    }
    held.add(slot);
  }
  return repeated;
}

/**
 * Fold the WAL back into the database file before a close, so the store
 * directory holds one complete `projection.db` — what a CI cache save of
 * `VAT_CACHE_DIR` needs, since it may not carry `-wal` beside it.
 *
 * SQLite does this itself when the LAST connection closes; this covers a close
 * while another process still has the store open. `TRUNCATE` also empties the
 * `-wal` file.
 *
 * Best-effort, and that is safe rather than hopeful: a checkpoint never loses a
 * committed transaction — what it cannot copy (a reader pinned to an older
 * snapshot) stays in the WAL, where every connection still reads it, and the
 * last close folds it in. The busy timeout is dropped to zero first, so a
 * contended checkpoint returns at once instead of holding the close for the
 * full timeout; a `busy` result and a thrown `SQLITE_BUSY`/`SQLITE_LOCKED` are
 * both that case. Any other failure (`SQLITE_IOERR`, `SQLITE_FULL`,
 * `SQLITE_CORRUPT`) is the store or the machine failing, and surfaces — after
 * the connection is closed, see {@link SqliteFactStore.close}.
 * Pinned by `store-damage.integration.test.ts` (a reader mid-snapshot during close).
 *
 * @param database - The connection about to close
 */
function checkpointBestEffort(database: DatabaseSync): void {
  // Only contention is benign: see above — the WAL keeps what it could not copy.
  unlessContended(() => {
    database.exec(NO_BUSY_WAIT_SQL);
    database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  });
}

/**
 * Run `work`, treating a contended database (`SQLITE_BUSY`/`SQLITE_LOCKED`) as
 * work not done. Every other failure surfaces.
 *
 * @param work - Best-effort work whose loss under contention, all of it or what is left, is harmless
 */
function unlessContended(work: () => void): void {
  try {
    work();
  } catch (error) {
    if (!isSqliteContended(error)) throw error;
  }
}

/**
 * Record that a read just served one extent, so retention evicts the least
 * recently USED tree rather than the least recently written: the revert after a
 * few edits finds its clean tree still held.
 *
 * A write on a read path, and the read it records has already succeeded: it
 * runs after the read's snapshot has committed, in its own autocommit
 * transaction, with the busy timeout dropped to zero. So ANY SQLite failure of
 * the stamp costs the stamp and never the read: contention
 * (`SQLITE_BUSY`/`SQLITE_LOCKED`), and also `SQLITE_READONLY`, `SQLITE_FULL` or
 * `SQLITE_IOERR`, which on an optional question connection would otherwise mark
 * the whole question unavailable over rows already in hand. Stricter than
 * {@link checkpointBestEffort}, which has no committed result to protect. A
 * lost stamp leaves the tree aged by its previous use, the order the store kept
 * before, and is counted (`store.reads.useStampLost`) so it is never silent. A
 * failure that is not SQLite's is a defect, and surfaces.
 *
 * @param tables - The connection's statements
 * @param key - The extent the read served
 * @param busyTimeoutMs - The connection's own busy timeout, restored afterwards
 */
function recordExtentUseBestEffort(tables: StoreTables, key: ExtentKey, busyTimeoutMs: number): void {
  tables.database.exec(NO_BUSY_WAIT_SQL);
  try {
    tables.recordExtentUse.run(new Date().toISOString(), key.rootId, key.treeHash);
  } catch (error) {
    if (sqlitePrimaryResultCode(error) === undefined) throw error;
    countWork('store.reads.useStampLost', 1);
  } finally {
    tables.database.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  }
}

/**
 * Put a fresh connection into the mode this store needs.
 *
 * @param database - A newly opened connection
 * @param busyTimeoutMs - How long to wait for a contended lock
 */
function configure(database: DatabaseSync, busyTimeoutMs: number): void {
  // FIRST. See this module's header — the WAL switch itself needs a busy
  // handler already installed, or it fails under contention.
  database.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  // Before the schema exists, because that is the only moment it takes. SQLite
  // writes the auto-vacuum flag into the file header when the first table is
  // created and refuses to change it afterwards except through a full `VACUUM`,
  // so a store created before this line stays at `NONE` for its whole life —
  // which is correct rather than a gap: its freed pages go to the freelist and
  // are reused, so it stops GROWING even though it never shrinks, and the
  // namespace rotates on the next release anyway.
  //
  // Without it, `PRAGMA incremental_vacuum` is silently a no-op and every page a
  // prune frees stays in the file. An operator measuring the fix with `du` would
  // then see a 58 MB cache that "was fixed", which is the worst of both.
  //
  // Only when it is not already set: the statement takes the write lock even to
  // set what the file already holds, so a warm open would wait on any writer.
  if (autoVacuumMode(database) !== AUTO_VACUUM_INCREMENTAL) database.exec('PRAGMA auto_vacuum = INCREMENTAL');
  enableWal(database, busyTimeoutMs);
  // NORMAL rather than FULL: a cache that loses its most recent commit to a
  // power cut is repopulated by the next run, and FULL costs an fsync per
  // transaction to protect data whose recovery procedure is "rescan".
  database.exec('PRAGMA synchronous = NORMAL');
}

/**
 * Put the database into WAL, tolerating another process doing the same thing at
 * the same moment.
 *
 * 🪤 **The busy handler covers only some of this statement's waits.** It waits out a writer, up to
 * the whole timeout, but where two connections would wait for each other SQLite answers
 * `database is locked` at once: four processes opening a fresh store together did, with a 5,000 ms
 * timeout installed. So a caller that takes one refusal as final fails on a cold cache exactly when
 * several `vat` invocations start together, and one that retries with the full timeout each time
 * waits a multiple of it. The tries share one timeout here.
 *
 * What makes retrying correct rather than hopeful is that **WAL is a persistent
 * property of the file**, not of the connection: whichever process wins writes
 * it into the header and every other process then reads it back and has nothing
 * to do. So this checks first, attempts only if needed, and re-checks — a
 * losing racer usually finds the mode already switched.
 *
 * @param database - A connection with its busy timeout already set
 * @param busyTimeoutMs - How long all the tries may take together
 * @throws Error When another connection held the database all that time
 * @throws The error of {@link notInWalError} when SQLite leaves the mode as it was without a
 *   refusal, which is its answer where WAL cannot be used at all
 */
function enableWal(database: DatabaseSync, busyTimeoutMs: number): void {
  const deadline = performance.now() + busyTimeoutMs;
  const remaining = (): number => Math.max(0, Math.trunc(deadline - performance.now()));
  try {
    while (journalMode(database) !== 'wal') {
      const left = remaining();
      try {
        database.exec(`PRAGMA busy_timeout = ${String(left)}`);
        database.exec('PRAGMA journal_mode = WAL');
        if (journalMode(database) !== 'wal') throw notInWalError();
      } catch (error) {
        if (left === 0 || !isSqliteContended(error)) throw error;
        sleepBriefly(Math.min(WAL_SWITCH_BACKOFF_MS, remaining()));
      }
    }
  } finally {
    database.exec(`PRAGMA busy_timeout = ${String(Math.trunc(busyTimeoutMs))}`);
  }
}

/** What `PRAGMA auto_vacuum` answers for a file that is already incremental. */
const AUTO_VACUUM_INCREMENTAL = 2;

/**
 * The auto-vacuum mode in the file's header, read without a lock any writer blocks.
 *
 * @param database - An open connection
 * @returns SQLite's number for it
 */
function autoVacuumMode(database: DatabaseSync): unknown {
  return database.prepare('PRAGMA auto_vacuum').get()?.['auto_vacuum'];
}

/**
 * The journal mode the connection is currently in.
 *
 * @param database - An open connection
 * @returns The mode, lowercased, or the empty string if it cannot be read
 */
function journalMode(database: DatabaseSync): string {
  const row = database.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
  return typeof row?.journal_mode === 'string' ? row.journal_mode.toLowerCase() : '';
}

/**
 * Block this thread briefly.
 *
 * `Atomics.wait` rather than a timer: everything on this path is synchronous,
 * and an `await` here would let a caller's next statement run against a
 * connection that is not configured yet.
 *
 * @param milliseconds - How long to wait
 */
function sleepBriefly(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Create every table this store uses, if it is not there already.
 *
 * @param database - An open, configured connection
 */
function createSchema(database: DatabaseSync): void {
  // Built from the declaration the shape digest hashes: a store written before a
  // bookkeeping column existed lives under another digest, so `IF NOT EXISTS`
  // never meets a bookkeeping table of another shape. The same digest covers
  // the layout each tier's rows are stored in.
  for (const table of Object.values(STORE_BOOKKEEPING_TABLES)) {
    database.exec(createBookkeepingTableSql(table));
    for (const statement of createBookkeepingIndexSql(table)) database.exec(statement);
  }
  for (const spec of allSpecs()) {
    database.exec(spec.scope === 'extent' ? createGroupRowTableSql(spec) : createNumberedTableSql(spec));
  }
  for (const spec of storedRowSetSpecs()) {
    database.exec(createNumberedTableSql(spec));
  }
  for (const spec of storedReduceSpecs()) {
    database.exec(createStoredReduceTableSql(spec));
  }
}

/**
 * How much of each tier a write keeps, and who is told of a run that holds more: see {@link SqliteStoreOptions}. The two
 * extent counts are already clamped to at least one; the budgets are validated at open.
 */
interface Retention {
  readonly extentsPerRoot: number;
  readonly roots: number;
  readonly blobTierBudgetBytes: number;
  readonly rowSetTierBudgetBytes: number;
  readonly reduceTierBudgetBytes: number;
  readonly onTierPastBudget: SqliteStoreOptions['onTierPastBudget'];
}

/**
 * One byte-budgeted tier: its name, what its ledger holds in all ({@link tierBytesSql}), its past-budget
 * statement ({@link tierPastBudgetSql}), the
 * ledger column naming a member, and its budget. The blob,
 * row-set and reduce tiers are these, evicted by the one {@link evictPastBudget}.
 */
interface StoreTier {
  readonly name: BudgetedTier;
  readonly bytes: StatementSync;
  readonly pastBudget: StatementSync;
  /** Answers a row for a member whose stamp is still the one given with it. */
  readonly stillStamped: StatementSync;
  readonly member: string;
  readonly budgetBytes: number;
}

/**
 * One row-set table's prepared statements. Prepared once, for {@link TablePlan}'s reason; every
 * statement binds one row set by the number its ledger row carries.
 */
interface RowSetPlan {
  readonly spec: StoredRowSetSpec;
  /** Each declared column paired with what it holds, in registry order: a row as it is read. */
  readonly columns: RowColumns;
  /** Those of them a stored row holds, in the order `insert` binds them after the number. */
  readonly storedColumns: RowColumns;
  readonly insert: StatementSync;
  readonly select: StatementSync;
  readonly remove: StatementSync;
}

/**
 * One stored reduce relation's prepared statements, each binding one stored answer by its
 * `reduceKey`.
 */
interface ReducePlan {
  readonly spec: StoredReduceSpec;
  /** `reduceKey` and `rowOrdinal` are not here: the columns of the relation's own rows, in order. */
  readonly columns: RowColumns;
  readonly insert: StatementSync;
  readonly select: StatementSync;
  readonly remove: StatementSync;
}

/**
 * One connection's prepared storage statements and the retention its writes
 * apply — what the row writers ({@link writeBlobRows}, {@link writeExtentRows})
 * and the fact store's reads run against. The fact store's alone: the run
 * database is filled by hydration, which neither clears, evicts nor vacuums.
 */
interface StoreTables {
  readonly database: DatabaseSync;
  /** The blob-scoped tables' statements, in registry order. */
  readonly plans: readonly TablePlan[];
  /** The extent-scoped tables' statements and their groups'. */
  readonly extentGroups: ExtentGroupTables;
  readonly recordExtent: StatementSync;
  /** Re-stamp one extent's `usedAt` on a served read — see {@link recordExtentUseBestEffort}. */
  readonly recordExtentUse: StatementSync;
  readonly extentPresent: StatementSync;
  /** Eviction's two statements: which trees are past the window, and how to forget one. */
  readonly extentsPastRetention: StatementSync;
  readonly forgetExtent: StatementSync;
  /** Which roots are past the machine-wide root window — see {@link DEFAULT_RETAINED_ROOTS}. */
  readonly rootsPastRetention: StatementSync;
  /**
   * The blob tier's ledger statements: see {@link BLOB_KEYS_TABLE}. `recordBlobKey`
   * answers the key's number, which the rows it is recorded ahead of carry; the bytes
   * are not known until they are in, so it is recorded with none. `restampBlobKey`
   * then stamps every held key, by number, and adds a delta to its bytes: what the
   * write inserted for it less what it deleted of its pairs. Both update a row in
   * place, never by `REPLACE`, which would give the key another number and orphan its
   * rows. `blobNumber` is the writer's "evicted since the read?" lookup.
   */
  readonly recordBlobKey: StatementSync;
  readonly restampBlobKey: StatementSync;
  readonly blobNumber: StatementSync;
  readonly blobTier: StoreTier;
  readonly forgetBlobKey: StatementSync;
  /** The row-set tables' statements, in registry order. */
  readonly rowSetPlans: readonly RowSetPlan[];
  /**
   * The row-set tier's ledger statements: see {@link ROW_SET_KEYS_TABLE}. `recordInstance` answers an
   * instance's number, which its ledger rows carry; `recordRowSet` answers the row set's, which the
   * rows it is recorded ahead of carry; it and `restampRowSets` update rows in place, never by
   * `REPLACE`, which would give the row set another number and orphan its rows. `rowSetLookup` is the
   * presence lookup ({@link rowSetNumbersOf}); `restampRowSets` binds what it does, the others a number it answered.
   */
  readonly recordInstance: StatementSync;
  readonly recordRowSet: StatementSync;
  readonly restampRowSets: StatementSync;
  readonly rowSetLookup: RowSetLookup;
  /** What the ledger lacks of a map's row sets, and each failure those it holds are ({@link selectMissingOrRowSql}). */
  readonly mapFailures: { readonly plan: { readonly spec: StoredRowSetSpec; readonly columns: RowColumns }; readonly select: StatementSync };
  readonly instanceOfRowSet: StatementSync;
  readonly forgetRowSet: StatementSync;
  readonly forgetUnnamedInstance: StatementSync;
  readonly rowSetTier: StoreTier;
  /** The stored reduce relations' statements, in {@link STORED_REDUCE_RELATIONS} order. */
  readonly reducePlans: readonly ReducePlan[];
  /**
   * The reduce tier's statements: the ledger row by key, its re-stamp (every column kept, a new
   * stamp, a new `rowid`), the document insert, the candidates of one subject and the forgets.
   */
  readonly recordReduceKey: StatementSync;
  readonly restampReduceKey: StatementSync;
  readonly reduceKeyPresent: StatementSync;
  readonly insertReduceDocument: StatementSync;
  readonly reduceCandidates: StatementSync;
  readonly forgetReduceKey: StatementSync;
  readonly forgetReduceDocument: StatementSync;
  readonly reduceTier: StoreTier;
  /** Blob-fact statements memoized by table and placeholder count — see {@link TablePlan}. */
  readonly blobStatements: Map<string, StatementSync>;
  readonly retention: Retention;
}

/**
 * Prepare every storage statement on one connection whose schema exists.
 *
 * @param database - An open connection holding the projection tables
 * @param retention - How many of each tier a write keeps
 * @returns The prepared statements
 */
function prepareStoreTables(database: DatabaseSync, retention: Retention): StoreTables {
  return {
    database,
    retention,
    plans: allSpecs().filter((spec) => spec.scope === 'blob').map((spec) => ({
      spec,
      columns: projectionColumnTypes(spec),
      storedColumns: numberedRowTypes(spec),
      insert: database.prepare(insertNumberedRowSql(spec)),
    })),
    extentGroups: prepareExtentGroupTables(database),
    recordExtent: database.prepare(
      `INSERT OR REPLACE INTO "${EXTENTS_TABLE}" ("storeRootId", "storeTreeHash", "${WRITTEN_AT_COLUMN}", "${USED_AT_COLUMN}", "groupCount") VALUES (?, ?, ?, ?, ?)`,
    ),
    // A `REPLACE` rather than an `UPDATE`, so a use moves the row's `rowid` as a
    // write does and the tie-break below orders by use too. It carries `writtenAt`
    // over unchanged, and inserts nothing for a key with no manifest row.
    recordExtentUse: database.prepare(
      `INSERT OR REPLACE INTO "${EXTENTS_TABLE}" ("storeRootId", "storeTreeHash", "${WRITTEN_AT_COLUMN}", "${USED_AT_COLUMN}", "groupCount")`
      + ` SELECT "storeRootId", "storeTreeHash", "${WRITTEN_AT_COLUMN}", ?, "groupCount" FROM "${EXTENTS_TABLE}"`
      + ' WHERE "storeRootId" = ? AND "storeTreeHash" = ?',
    ),
    extentPresent: database.prepare(
      `SELECT "groupCount" FROM "${EXTENTS_TABLE}" WHERE "storeRootId" = ? AND "storeTreeHash" = ?`,
    ),
    // `LIMIT -1 OFFSET ?` is SQLite's spelling of "everything past the first N".
    // Least recently used first: `usedAt` is stamped by a write and by a served
    // read. The `rowid` tie-break is load-bearing: `usedAt` is an ISO-8601 string
    // with millisecond resolution, and two uses inside one millisecond are
    // ordinary, so ordering by it alone leaves the victim unspecified.
    extentsPastRetention: database.prepare(
      `SELECT "storeTreeHash" FROM "${EXTENTS_TABLE}" WHERE "storeRootId" = ?`
      + ` ORDER BY "${USED_AT_COLUMN}" DESC, "rowid" DESC LIMIT -1 OFFSET ?`,
    ),
    // A root is as recent as its most recently used tree. `MAX(rowid)` breaks the
    // tie for the same reason the per-root statement above uses `rowid`.
    rootsPastRetention: database.prepare(
      `SELECT "storeRootId" FROM "${EXTENTS_TABLE}" GROUP BY "storeRootId"`
      + ` ORDER BY MAX("${USED_AT_COLUMN}") DESC, MAX("rowid") DESC LIMIT -1 OFFSET ?`,
    ),
    forgetExtent: database.prepare(
      `DELETE FROM "${EXTENTS_TABLE}" WHERE "storeRootId" = ? AND "storeTreeHash" = ?`,
    ),
    recordBlobKey: database.prepare(recordNumberedSql(STORE_BOOKKEEPING_TABLES.blobKeys, BLOB_ID_COLUMN, LEDGER_STAMP)),
    restampBlobKey: database.prepare(
      `UPDATE ${quoteIdentifier(BLOB_KEYS_TABLE)} SET ${quoteIdentifier(WRITTEN_AT_COLUMN)} = ?,`
      + ` ${quoteIdentifier(TIER_BYTES_COLUMN)} = ${quoteIdentifier(TIER_BYTES_COLUMN)} + ? WHERE ${quoteIdentifier(BLOB_ID_COLUMN)} = ?`,
    ),
    blobNumber: database.prepare(
      `SELECT ${quoteIdentifier(BLOB_ID_COLUMN)} FROM ${quoteIdentifier(BLOB_KEYS_TABLE)} WHERE ${quoteIdentifier(BLOB_KEY_COLUMN)} = ?`,
    ),
    blobTier: prepareTier('blob', database, STORE_BOOKKEEPING_TABLES.blobKeys, BLOB_KEY_COLUMN, retention.blobTierBudgetBytes),
    forgetBlobKey: database.prepare(
      `DELETE FROM ${quoteIdentifier(BLOB_KEYS_TABLE)} WHERE ${quoteIdentifier(BLOB_KEY_COLUMN)} = ?`,
    ),
    rowSetPlans: storedRowSetSpecs().map((spec) => ({
      spec,
      columns: projectionColumnTypes(spec),
      storedColumns: numberedRowTypes(spec),
      insert: database.prepare(insertNumberedRowSql(spec)),
      select: database.prepare(selectStoredRowSetSql(spec)),
      remove: database.prepare(deleteNumberedRowsSql(spec, 1)),
    })),
    // The update changes nothing: it is there for the number an instance already recorded answers.
    recordInstance: database.prepare(recordNumberedSql(STORE_BOOKKEEPING_TABLES.rowSetInstances, INSTANCE_ID_COLUMN, ['instance'])),
    recordRowSet: database.prepare(recordNumberedSql(STORE_BOOKKEEPING_TABLES.rowSetKeys, ROW_SET_ID_COLUMN, LEDGER_STAMP)),
    restampRowSets: database.prepare(restampRowSetsSql()),
    rowSetLookup: prepareRowSetLookup(database, 'main'),
    mapFailures: {
      plan: { spec: MAP_ROW_SET_TABLES.mapFailures, columns: projectionColumnTypes(MAP_ROW_SET_TABLES.mapFailures) },
      select: database.prepare(selectMissingOrRowSql(MAP_ROW_SET_TABLES.mapFailures)),
    },
    instanceOfRowSet: database.prepare(
      `SELECT ${quoteIdentifier(INSTANCE_ID_COLUMN)}, "instance" FROM ${quoteIdentifier(ROW_SET_KEYS_TABLE)} LEFT JOIN ${quoteIdentifier(ROW_SET_INSTANCES_TABLE)}`
      + ` USING (${quoteIdentifier(INSTANCE_ID_COLUMN)}) WHERE ${ROW_SET_NUMBER_PREDICATE}`,
    ),
    forgetRowSet: database.prepare(`DELETE FROM ${quoteIdentifier(ROW_SET_KEYS_TABLE)} WHERE ${ROW_SET_NUMBER_PREDICATE}`),
    forgetUnnamedInstance: database.prepare(FORGET_UNNAMED_INSTANCE_SQL),
    rowSetTier: prepareTier('rowSet', database, STORE_BOOKKEEPING_TABLES.rowSetKeys, ROW_SET_ID_COLUMN, retention.rowSetTierBudgetBytes),
    reducePlans: storedReduceSpecs().map((spec) => ({
      spec,
      columns: projectionColumnTypes(spec),
      insert: database.prepare(insertStoredReduceSql(spec)),
      select: database.prepare(selectStoredReduceSql(spec)),
      remove: database.prepare(deleteStoredReduceSql(spec)),
    })),
    recordReduceKey: database.prepare(`${RECORD_REDUCE_KEY_SQL} VALUES (?, ?, ?, ?, ?, ?)`),
    // The select reads the row the `REPLACE` is about to delete: SQLite evaluates the values before it
    // resolves the conflict.
    restampReduceKey: database.prepare(
      `${RECORD_REDUCE_KEY_SQL} SELECT ${REDUCE_KEY_LIST}, ${REDUCE_LOOKUP_LIST}, ?, ${quoteIdentifier(TIER_BYTES_COLUMN)}`
      + ` FROM ${quoteIdentifier(REDUCE_KEYS_TABLE)} WHERE ${REDUCE_KEY_PREDICATE}`,
    ),
    reduceKeyPresent: database.prepare(`SELECT 1 FROM ${quoteIdentifier(REDUCE_KEYS_TABLE)} WHERE ${REDUCE_KEY_PREDICATE}`),
    insertReduceDocument: database.prepare(
      `INSERT INTO ${quoteIdentifier(REDUCE_DOCUMENTS_TABLE)} (${REDUCE_KEY_LIST}, "calls", "document") VALUES (?, ?, ?)`,
    ),
    // Newest first by `writtenAt`, then `rowid` (the stamp has millisecond resolution, so two writes
    // inside one millisecond are ordinary), as the other ledgers order.
    reduceCandidates: database.prepare(
      `SELECT k.${REDUCE_KEY_LIST} AS "key", d."calls" AS "calls", d."document" AS "document"`
      + ` FROM ${quoteIdentifier(REDUCE_KEYS_TABLE)} AS k JOIN ${quoteIdentifier(REDUCE_DOCUMENTS_TABLE)} AS d ON d.${REDUCE_KEY_LIST} = k.${REDUCE_KEY_LIST}`
      + ` WHERE ${REDUCE_LOOKUP_PREDICATE}`
      + ` ORDER BY k.${quoteIdentifier(WRITTEN_AT_COLUMN)} DESC, k."rowid" DESC LIMIT ?`,
    ),
    forgetReduceKey: database.prepare(`DELETE FROM ${quoteIdentifier(REDUCE_KEYS_TABLE)} WHERE ${REDUCE_KEY_PREDICATE}`),
    forgetReduceDocument: database.prepare(`DELETE FROM ${quoteIdentifier(REDUCE_DOCUMENTS_TABLE)} WHERE ${REDUCE_KEY_PREDICATE}`),
    reduceTier: prepareTier('reduce', database, STORE_BOOKKEEPING_TABLES.reduceKeys, REDUCE_LEDGER_KEY_COLUMN, retention.reduceTierBudgetBytes),
    blobStatements: new Map<string, StatementSync>(),
  };
}

/** The reduce ledger's key column, quoted. */
const REDUCE_KEY_LIST = quoteIdentifier(REDUCE_LEDGER_KEY_COLUMN);

/** The candidate lookup's predicate: each lookup column of the ledger row `k` equals a parameter. */
const REDUCE_LOOKUP_PREDICATE = REDUCE_LOOKUP_COLUMNS.map((column) => 'k.' + quoteIdentifier(column) + ' = ?').join(' AND ');

/** The reduce ledger's three lookup columns, quoted, in ledger order. */
const REDUCE_LOOKUP_LIST = REDUCE_LOOKUP_COLUMNS.map((column) => quoteIdentifier(column)).join(', ');

/** One stored answer's ledger or document row by key. */
const REDUCE_KEY_PREDICATE = `${REDUCE_KEY_LIST} = ?`;

/** The ledger insert both reduce statements share: every column, in declaration order. */
const RECORD_REDUCE_KEY_SQL = `INSERT OR REPLACE INTO ${quoteIdentifier(REDUCE_KEYS_TABLE)}`
  + ` (${[REDUCE_LEDGER_KEY_COLUMN, ...REDUCE_LOOKUP_COLUMNS, WRITTEN_AT_COLUMN, TIER_BYTES_COLUMN].map((column) => quoteIdentifier(column)).join(', ')})`;

/** What a write stamps on a member's ledger row, a new one or one it has. */
const LEDGER_STAMP = [WRITTEN_AT_COLUMN, TIER_BYTES_COLUMN];

/** One row set's ledger row by its number. */
const ROW_SET_NUMBER_PREDICATE = `${quoteIdentifier(ROW_SET_ID_COLUMN)} = ?`;

/** Prepare one {@link StoreTier} over its ledger. */
function prepareTier(name: BudgetedTier, database: DatabaseSync, ledger: BookkeepingTable, member: string, budgetBytes: number): StoreTier {
  const stillStamped = `SELECT 1 FROM ${quoteIdentifier(ledger.name)} WHERE ${quoteIdentifier(member)} = ? AND ${quoteIdentifier(WRITTEN_AT_COLUMN)} = ?`;
  return { name, bytes: database.prepare(tierBytesSql(ledger)), pastBudget: database.prepare(tierPastBudgetSql(ledger, member)), stillStamped: database.prepare(stillStamped), member, budgetBytes };
}

/** The statements that get from a row set's identity to its number, over one connection's ledger. */
interface RowSetLookup {
  readonly instance: StatementSync;
  readonly rowSets: StatementSync;
}

/**
 * Prepare {@link RowSetLookup}.
 *
 * @param database - A connection the store is open on or attached to
 * @param schema - The schema it has there
 * @returns The statements
 */
export function prepareRowSetLookup(database: DatabaseSync, schema: string): RowSetLookup {
  return { instance: database.prepare(selectInstanceNumberSql(schema)), rowSets: database.prepare(selectRowSetNumbersSql(schema)) };
}

/**
 * The number of each of some row sets, matched on the whole identity: two statements for each instance they are of,
 * however many they are. Good only in the transaction that read them, as {@link memberNumberOf}'s.
 *
 * @param lookup - The statements
 * @param ids - The row sets
 * @returns Each one's number, in the order of `ids`; `undefined` for one the ledger does not hold
 */
export function rowSetNumbersOf(lookup: RowSetLookup, ids: readonly RowSetId[]): readonly (number | undefined)[] {
  const numbers = Array.from<number | undefined>({ length: ids.length });
  for (const { indexes, bound } of membersOf(lookup, ids)) {
    for (const row of lookup.rowSets.all(bound)) numbers[indexes[Number(row['at'])] as number] = memberNumberOf(row, ROW_SET_ID_COLUMN);
  }
  return numbers;
}

/** Some row sets of one instance the ledger has: their places among those asked for, and what a statement over them binds. */
interface InstanceMembers {
  readonly indexes: readonly number[];
  readonly bound: Readonly<Record<string, string | number>>;
}

/** Some row sets by instance, each instance looked up once. Those of an instance the ledger has never seen are left out. */
function membersOf(lookup: RowSetLookup, ids: readonly RowSetId[]): readonly InstanceMembers[] {
  const instances = new Map<string, number | undefined>();
  const asked = new Map<number, number[]>();
  for (const [index, id] of ids.entries()) {
    const instance = instanceNumberOf(instances, id, (fields) => memberNumberOf(lookup.instance.get(fields), INSTANCE_ID_COLUMN));
    if (instance === undefined) continue;
    const own = asked.get(instance);
    if (own === undefined) asked.set(instance, [index]);
    else own.push(index);
  }
  return [...asked].map(([instance, indexes]) => ({
    indexes,
    bound: { [INSTANCE_ID_COLUMN]: instance, members: JSON.stringify(indexes.map((index) => ROW_SET_MEMBER_COLUMNS.map((column) => rowSetKeyValue(ids[index] as RowSetId, column)))) },
  }));
}

/**
 * The number of a row set's instance, asked of the store once for each instance.
 *
 * @param known - The answers so far, which this adds to
 * @param id - The row set
 * @param ask - Asks the store, given the instance's fields by name
 * @returns What `ask` answered for the instance
 */
function instanceNumberOf<Answer extends number | undefined>(known: Map<string, Answer>, id: RowSetId, ask: (fields: Readonly<Record<string, string>>) => Answer): Answer {
  const text = ROW_SET_INSTANCE_FIELDS.map((field) => id[field]).join('\0');
  const held = known.get(text);
  if (held !== undefined || known.has(text)) return held as Answer;
  const answer = ask(instanceFieldsOf(id));
  known.set(text, answer);
  return answer;
}

/** An instance's fields alone, as the ledger's statements bind them. */
export function instanceFieldsOf(instance: RowSetInstanceFields): Readonly<Record<string, string>> {
  return Object.fromEntries(ROW_SET_INSTANCE_FIELDS.map((field) => [field, instance[field]]));
}

/** Those of some numbers a ledger lookup found. */
function heldNumbers(numbers: readonly (number | undefined)[]): readonly number[] {
  return numbers.filter((number) => number !== undefined);
}

/**
 * One field of a row set's identity, by the name of the ledger column holding it.
 *
 * @throws TypeError When a row-set id carries no such field
 */
function rowSetKeyValue(id: RowSetId, column: string): string {
  const value = (id as unknown as Readonly<Record<string, string | undefined>>)[column];
  if (value === undefined) throw new TypeError(`${ROW_SET_KEYS_TABLE} keys on '${column}', which a row-set id does not carry`);
  return value;
}

/** A table bundle seen structurally: table key to rows. */
type RowBundle = Record<string, readonly Record<string, unknown>[]>;

/**
 * Write blob facts: the row writer behind `FactStore.writeBlobFacts`.
 *
 * The held keys are the union of the content keys **every** blob-scoped table
 * names, not the keys `blobs` alone names — see
 * {@link uniqueContentKeys} for why the difference is the whole feature.
 *
 * ⛔ Except in a PARTITIONED table (`partitionColumn` — the harness tables),
 * where it clears only the `(blob, partition)` pairs this write carries rows
 * for: those rows are derived lazily, for what one tree reaches, so a run
 * over another root that holds the same bytes without reaching them must not
 * delete the facts this one derived.
 *
 * ## Replace what the read did not cover; re-stamp everything held
 *
 * The held keys are the content keys `write.rows` names. Inside one
 * `BEGIN IMMEDIATE` transaction, but for the last step:
 *
 * 1. each held key the caller's read covered is looked up in the ledger by
 *    primary key. That answers "was it evicted since the read", not "is it
 *    present": rows leave only with their ledger row, and are immutable per
 *    key, so a key still in the ledger is unchanged since the read;
 * 2. the held keys not covered at read, and the covered ones gone from the
 *    ledger, are replaced: the key's ledger row is recorded, which gives its
 *    number, every row it had is deleted, in every table, partitioned ones
 *    included, then the write's rows are inserted under that number. Every
 *    carried harness pair not settled at read of a key NOT replaced is replaced
 *    pair by pair. A covered key still in the ledger keeps its other rows. A key
 *    read narrowly (`narrowAtRead`) that left the ledger is left out of the write
 *    altogether: its rows here are not all of them;
 * 3. every held key's bytes are settled, after the inserts, when they are known:
 *    a replaced key, recorded with none, gains what this write inserted for it,
 *    any other what this write inserted for it less what it deleted of it;
 * 4. once the transaction has committed, past the budget, the newest keys whose bytes fit {@link LOW_WATER} of it are kept, the held ones always
 *    (by key: their bytes count first, and none of them is ever selected).
 *
 * ## The ledger is exact
 *
 * `blob_keys.bytes` equals `storedRowBytes` summed over the key's stored rows,
 * by step 3: a replaced key holds exactly the rows this write inserted (which is
 * why its clear takes its partitioned rows too — another root's lazily derived
 * pairs for those bytes are re-derived once, the cost of a key that was
 * uncovered or evicted), and a key not replaced loses exactly the stored rows
 * of the pairs it deletes, measured by an indexed read of each pair just before
 * its delete. Nothing sums the stored rows of the store under the lock.
 *
 * A write naming no content key writes nothing and counts nothing.
 *
 * @param tables - The connection's statements
 * @param write - The held rows and what the caller's read covered
 * @returns The keys whose stored rows the write changed: every key it replaced, and every key it
 *   added a partitioned row to; never a covered key it only re-stamped
 */
function writeBlobRows(tables: StoreTables, write: BlobFactsWrite): readonly string[] {
  const bundle = write.rows as unknown as RowBundle;
  const named = uniqueContentKeys(bundle);
  if (named.length === 0) return [];

  let written = 0;
  let changed: readonly string[] = [];
  let held: readonly string[] = [];
  const inTurn = writesInTurn(tables.database);
  inTurn(1, () => {
    const writtenAt = new Date().toISOString();
    const keys = holdBlobKeys(tables, named, write, writtenAt);
    const replacing = rowsToReplace(bundle, keys, write.settledAtRead);
    changed = uniqueContentKeys(replacing);
    const deleted = clearSpaceForBlobs(tables, replacing, keys);
    const inserted = insertBlobBundle(tables, replacing, keys);
    written = inserted.rows;
    // EVERY held key, AFTER the rows: a key left at its old place in the order
    // would be the next run's victim though this one used it.
    for (const [key, number] of keys.held) {
      tables.restampBlobKey.run(writtenAt, (inserted.bytes.get(key) ?? 0) - (deleted.get(key) ?? 0), number);
    }
    held = [...keys.held.keys()];
  });
  countWrite(written);
  evictPastBudget(tables, tables.blobTier, inTurn, () => held, (victims) => {
    forgetBlobKeys(tables, victims.map(String));
  });
  return changed;
}

/** What one blob write does with the keys its rows name; a named key it does not hold is not written. */
interface HeldBlobWrite {
  /** The keys the write files or re-stamps, each to its number: good in the write's transaction and no longer. */
  readonly held: ReadonlyMap<string, number>;
  /** The held keys whose rows it deletes and inserts. */
  readonly replaced: ReadonlySet<string>;
}

/**
 * The keys a blob write holds, and which of them it replaces: those its read did
 * not cover, and the covered ones evicted since — a ledger lookup per covered
 * key, under the write lock, so an eviction cannot land between the lookup and
 * the insert. An evicted key that was read narrowly is not held. A replaced key
 * is recorded here, with no bytes yet: its rows carry the number its ledger row
 * answers, so that row must exist before they do.
 *
 * @param tables - The connection's statements
 * @param named - The keys the write names rows for
 * @param write - What the caller's read covered, and what of it was read narrowly
 * @param writtenAt - The write's stamp
 * @returns The keys to re-stamp, and those to delete and insert
 * @throws Error When recording a key answered no number
 */
function holdBlobKeys(tables: StoreTables, named: readonly string[], write: BlobFactsWrite, writtenAt: string): HeldBlobWrite {
  const covered = new Set<string>(write.coveredAtRead);
  const narrow = new Set<string>(write.narrowAtRead);
  const held = new Map<string, number>();
  const replaced = new Set<string>();
  for (const key of named) {
    const kept = covered.has(key) ? memberNumberOf(tables.blobNumber.get(key), BLOB_ID_COLUMN) : undefined;
    if (kept !== undefined) {
      held.set(key, kept);
    } else if (!narrow.has(key)) {
      held.set(key, recordedNumberOf(tables.recordBlobKey.get({ [BLOB_KEY_COLUMN]: key, [WRITTEN_AT_COLUMN]: writtenAt, [TIER_BYTES_COLUMN]: 0 }), BLOB_ID_COLUMN));
      replaced.add(key);
    }
  }
  return { held, replaced };
}

/**
 * The rows of one blob write that replace what the store holds: every row of a
 * replaced key, and each partitioned row of a held key whose pair was not
 * settled at read.
 *
 * @param bundle - The write's rows
 * @param keys - {@link holdBlobKeys}
 * @param settledAtRead - The pairs the caller's read settled
 * @returns The rows to insert, every blob-scoped table present
 */
function rowsToReplace(bundle: RowBundle, keys: HeldBlobWrite, settledAtRead: BlobFactsWrite['settledAtRead']): RowBundle {
  const settled = new Set(settledAtRead.map((pair) => pairId(pair.contentKey, pair.harness)));
  const replacing: RowBundle = {};
  for (const spec of allSpecs().filter((candidate) => candidate.scope === 'blob')) {
    const column = blobKeyColumn(spec);
    const partition = spec.partitionColumn;
    replacing[spec.key] = (bundle[spec.key] ?? []).filter((row) => {
      const key = String(row[column]);
      if (keys.replaced.has(key)) return true;
      return partition !== undefined && keys.held.has(key) && !settled.has(pairId(key, String(row[partition])));
    });
  }
  return replacing;
}

/**
 * Write row sets: the row writer behind `FactStore.writeRowSets`, whose steps the port states, each in short
 * transactions ({@link writesInTurn}), and encoded outside them. A replaced row set's rows go in under the number its ledger row
 * carries; a re-stamped one keeps its number. A write naming no row set writes and counts nothing.
 *
 * @param tables - The connection's statements
 * @param write - The row sets to file and the ids covered at read
 * @returns The row sets it replaced, whose decoded rows the caller forgets, and how many it evicted
 * @throws TypeError When a row set is not whole ({@link assertWholeRowSet}), before anything is written
 */
function writeRowSetRows(tables: StoreTables, { sets, coveredAtRead, restampsCovered }: RowSetWrite): { readonly replaced: readonly RowSetIdText[]; readonly evicted: number } {
  for (const set of sets) assertWholeRowSet(set, rowSetPlansOf(tables, set.id.instance).map(({ spec }) => spec));
  if (sets.length + coveredAtRead.length === 0) return { replaced: [], evicted: 0 };
  let written = 0;
  const writtenAt = new Date().toISOString();
  const inTurn = writesInTurn(tables.database);
  for (const { items, share } of batchedByCost(encodedRowSets(tables, sets, writtenAt), [[() => 1, ROW_SETS_PER_TRANSACTION], [({ bytes }) => bytes, FILED_BYTES_PER_TRANSACTION]])) {
    inTurn(share, () => {
      // Asked again in each transaction: a number is good in no other.
      const instances = new Map<string, number>();
      const record = (fields: Readonly<Record<string, string>>): number => recordedNumberOf(tables.recordInstance.get(fields), INSTANCE_ID_COLUMN);
      for (const set of items) written += replaceRowSet(tables, set, instanceNumberOf(instances, set.id, record), writtenAt);
    });
  }
  // One left at its old place would be the next run's victim though this one used it. The eviction below spares every
  // covered one, stamped or not.
  for (const { items, share } of batchedByCost(restampsCovered ? coveredAtRead : [], [[() => 1, RESTAMPS_PER_TRANSACTION]])) {
    inTurn(share, () => {
      for (const { bound } of membersOf(tables.rowSetLookup, items)) tables.restampRowSets.run({ ...bound, [WRITTEN_AT_COLUMN]: writtenAt });
    });
  }
  countWrite(written);
  const held = (): readonly number[] => heldNumbers(rowSetNumbersOf(tables.rowSetLookup, [...sets.map(({ id }) => id), ...coveredAtRead]));
  const evicted = evictPastBudget(tables, tables.rowSetTier, inTurn, held, (victims) => {
    forgetRowSets(tables, victims.map(Number));
  });
  return { replaced: sets.map(({ id }) => rowSetIdText(id)), evicted };
}

/** A row set ready to file: its rows as each table of its instance binds them, and the bytes the ledger records for it. */
interface EncodedRowSet {
  readonly id: RowSetId;
  readonly tables: readonly { readonly plan: RowSetPlan; readonly rows: readonly (readonly SqliteValue[])[] }[];
  readonly bytes: number;
}

/**
 * Encode row sets and measure each, one at a time as they are asked for: the ledger row must exist, bytes and all,
 * before a row can carry its number.
 *
 * @param tables - The connection's statements
 * @param sets - The row sets, whole
 * @param writtenAt - The write's stamp
 * @yields Each, with the bytes of its ledger row and of its rows
 */
function* encodedRowSets(tables: StoreTables, sets: readonly WholeRowSet[], writtenAt: string): Generator<EncodedRowSet> {
  for (const { id, rows: source } of sets) {
    const encoded = rowSetPlansOf(tables, id.instance).map((plan) => ({
      plan,
      rows: ((source as RowBundle)[plan.spec.key] ?? []).map((row) => encodeRow(plan.storedColumns, row)),
    }));
    let bytes = rowSetKeyRowBytes(id, writtenAt);
    // The 0 stands for the row set's number, which is not known yet: every number measures alike.
    for (const { rows } of encoded) for (const values of rows) bytes += storedRowBytes([0, ...values]);
    yield { id, tables: encoded, bytes };
  }
}

/**
 * Replace one row set: record it, delete the rows it had from every table of its instance, and insert the write's under
 * its number.
 *
 * @param tables - The connection's statements
 * @param set - The row set, encoded
 * @param instanceId - Its instance's number
 * @param writtenAt - The write's stamp
 * @returns How many rows it inserted
 * @throws Error When recording it answered no number
 */
function replaceRowSet(tables: StoreTables, { id: { contentKey, variant }, tables: encoded, bytes }: EncodedRowSet, instanceId: number, writtenAt: string): number {
  const number = recordedNumberOf(tables.recordRowSet.get({ [INSTANCE_ID_COLUMN]: instanceId, contentKey, variant, [WRITTEN_AT_COLUMN]: writtenAt, [TIER_BYTES_COLUMN]: bytes }), ROW_SET_ID_COLUMN);
  for (const { plan, rows } of encoded) {
    plan.remove.run(number);
    for (const values of rows) plan.insert.run(number, ...values);
  }
  return sumOf(encoded.map(({ rows }) => rows.length));
}

/**
 * The number a tier's ledger statement answered for a member. Good only in the transaction that read
 * it, and for naming rows in this file: never return it, throw it, log it or order by it.
 *
 * @param row - The statement's row
 * @param column - The ledger's number column
 * @returns The number, or `undefined` when the ledger holds no such member
 */
function memberNumberOf(row: Record<string, SqliteResultValue> | undefined, column: string): number | undefined {
  return row === undefined ? undefined : Number(row[column]);
}

/**
 * {@link memberNumberOf} for a statement that recorded the member, or reads one just found, which always answers one.
 *
 * @throws Error When it answered none
 */
function recordedNumberOf(row: Record<string, SqliteResultValue> | undefined, column: string): number {
  const number = memberNumberOf(row, column);
  if (number === undefined) throw new Error(`A ledger holds a member and answered no "${column}"`);
  return number;
}

/**
 * Delete some row sets' rows from every table of their instance, their ledger rows, and each instance
 * left with none: what an eviction reclaims and {@link evictRowSetForTest} removes. Where the store
 * lost the instance's row, nothing says whose tables hold the rows, so every table is cleared.
 *
 * @param tables - The connection's statements
 * @param numbers - The row sets' numbers
 */
function forgetRowSets(tables: StoreTables, numbers: readonly number[]): void {
  const instances = new Set<number>();
  for (const number of numbers) {
    const row = tables.instanceOfRowSet.get(number);
    instances.add(recordedNumberOf(row, INSTANCE_ID_COLUMN));
    const instance = row?.['instance'];
    for (const plan of typeof instance === 'string' ? rowSetPlansOf(tables, instance) : tables.rowSetPlans) plan.remove.run(number);
    tables.forgetRowSet.run(number);
  }
  for (const instance of instances) tables.forgetUnnamedInstance.run({ [INSTANCE_ID_COLUMN]: instance });
}

/** @returns The plans of one instance's row-set tables, in registry order */
function rowSetPlansOf(tables: StoreTables, instance: string): readonly RowSetPlan[] {
  return tables.rowSetPlans.filter((plan) => plan.spec.instance === instance);
}

/** @returns One row set's entry name in {@link DecodeLedger.decoded} */
function rowSetLedgerEntry(text: RowSetIdText): string {
  return `rowSet\0${text}`;
}

/** What one {@link readRowSetRows} read: the answer, how many rows it decoded, and their decode-ledger slots. */
interface RowSetRowsRead<Table extends string> {
  readonly read: RowSetRead<Table>;
  readonly decoded: number;
  readonly slots: readonly (readonly [entry: string, slot: string])[];
}

/**
 * Read some row sets' requested tables, of those the ledger holds: the row reader behind
 * `FactStore.readRowSets`. Each id's presence is its ledger row, looked up in the rows' snapshot, and
 * a present id's rows are read by the number that row carries, in primary-key order.
 *
 * @param tables - The connection's statements
 * @param ids - The row sets
 * @param request - Which tables to read
 * @param observed - Whether to record each decoded row's ledger slot
 * @returns The rows, by row set
 * @throws TypeError When a requested table is none the store holds: its rows would be answered empty
 */
function readRowSetRows<Table extends string>(
  tables: StoreTables,
  ids: readonly RowSetId[],
  request: RowSetRequest<Table>,
  observed: boolean,
): RowSetRowsRead<Table> {
  const unique = new Map(ids.map((id) => [rowSetIdText(id), id] as const));
  const plans = request.tables.map((table) => {
    const plan = tables.rowSetPlans.find(({ spec }) => spec.key === table);
    if (plan === undefined) throw new TypeError(`The store holds no "${table}" row-set table`);
    return plan;
  });
  const read = new Map<RowSetIdText, Record<string, readonly object[]>>();
  const slots: (readonly [entry: string, slot: string])[] = [];
  let decoded = 0;
  inReadTransaction(tables.database, () => {
    const sorted = [...unique.values()].sort(compareRowSetIds);
    const numbers = rowSetNumbersOf(tables.rowSetLookup, sorted);
    for (const [index, id] of sorted.entries()) {
      const number = numbers[index];
      if (number === undefined) continue;
      const text = rowSetIdText(id);
      const bound: Record<string, string | number> = { [ROW_SET_ID_COLUMN]: number };
      for (const column of STORED_ROW_SET_PARAMETERS) bound[column] = rowSetKeyValue(id, column);
      const rows: Record<string, readonly object[]> = {};
      for (const plan of plans) {
        const raw = plan.spec.instance === id.instance ? plan.select.all(bound) : [];
        decoded += raw.length;
        rows[plan.spec.key] = decodeRows(plan, raw);
        if (observed) appendAll(slots, raw.map(() => [rowSetLedgerEntry(text), plan.spec.key] as const));
      }
      read.set(text, rows);
    }
  });
  return { read: read as unknown as RowSetRead<Table>, decoded, slots };
}

/** What one {@link readMapGroups} read: the answers, and the decode-ledger slot of each failure it decoded. */
interface MapGroupsRead {
  readonly reads: readonly MapRowSetsRead[];
  readonly slots: readonly (readonly [entry: string, slot: string])[];
}

/** The content keys these rows answer for, as they were asked. */
const askedIn = (rows: readonly Readonly<Record<string, unknown>>[]): ReadonlySet<unknown> => new Set(rows.map((row) => row['asked']));

/** The reader behind `FactStore.readMapRowSets`: two statements a group, in one snapshot. */
function readMapGroups(tables: StoreTables, groups: readonly RowSetGroup[]): MapGroupsRead {
  const slots: (readonly [entry: string, slot: string])[] = [];
  const { plan, select } = tables.mapFailures;
  const reads = inReadTransaction(tables.database, () => groups.map(({ instance, variant, contentKeys }): MapRowSetsRead => {
    const number = memberNumberOf(tables.rowSetLookup.instance.get(instanceFieldsOf(instance)), INSTANCE_ID_COLUMN);
    if (number === undefined) return { missing: contentKeys, failures: [] };
    const answered = select.all({ [INSTANCE_ID_COLUMN]: number, variant, contentKeys: JSON.stringify(contentKeys) });
    const failed = answered.filter((row) => row['missing'] !== 1);
    const [missingTexts, failedTexts] = [askedIn(answered.filter((row) => row['missing'] === 1)), askedIn(failed)];
    for (const contentKey of contentKeys) {
      if (failedTexts.has(contentKey)) slots.push([rowSetLedgerEntry(rowSetIdText({ ...instance, variant, contentKey })), plan.spec.key]);
    }
    return { missing: contentKeys.filter((key) => missingTexts.has(key)), failures: decodeRows(plan, failed) as unknown as MapFailureRow[] };
  }));
  return { reads, slots };
}

/**
 * What a test may hang on {@link writeReducesIn}: `afterRows` runs inside the write transaction,
 * after one answer's `stored_*` inserts and before its ledger row. Only `testing.ts` passes any.
 */
interface ReduceWriteHooks {
  readonly afterRows?: () => void;
}

/**
 * The reduce plans of one reduce, by relation name.
 *
 * @param tables - The connection's statements
 * @param reduce - The reduce
 * @returns Its relations' plans
 */
function reducePlansOf(tables: StoreTables, reduce: ReduceSubjectId['reduce']): ReadonlyMap<string, ReducePlan> {
  return new Map(tables.reducePlans.filter((plan) => plan.spec.reduce === reduce).map((plan) => [plan.spec.relation, plan] as const));
}

/**
 * File one answer's rows, measuring each as it is bound.
 *
 * @param tables - The connection's statements
 * @param write - The answer
 * @returns How many rows it inserted, and their `storedRowBytes`
 * @throws TypeError When the write names a relation its reduce does not store
 */
function insertReduceRows(tables: StoreTables, write: ReduceWrite): { rows: number; bytes: number } {
  const plans = reducePlansOf(tables, write.reduce);
  for (const relation of Object.keys(write.rows)) {
    if (!plans.has(relation)) throw new TypeError(`the ${write.reduce} reduce stores no relation named "${relation}"`);
  }
  let rows = 0;
  let bytes = 0;
  for (const [relation, plan] of plans) {
    for (const [ordinal, row] of (write.rows[relation] ?? []).entries()) {
      const values = encodeRow(plan.columns, row);
      plan.insert.run(write.key, ordinal, ...values);
      bytes += storedRowBytes(values);
      rows += 1;
    }
  }
  return { rows, bytes };
}

/**
 * Delete some stored answers: their rows in every relation, their documents and their ledger rows.
 * What an eviction reclaims and {@link evictReduceForTest} removes.
 *
 * @param tables - The connection's statements
 * @param keys - The answers' keys
 */
function forgetReduces(tables: StoreTables, keys: readonly string[]): void {
  for (const key of keys) {
    for (const plan of tables.reducePlans) plan.remove.run(key);
    tables.forgetReduceDocument.run(key);
    tables.forgetReduceKey.run(key);
  }
}

/**
 * Write reduce answers: the writer behind `FactStore.writeReduces`. In write order, the first three steps inside
 * one `BEGIN IMMEDIATE` transaction:
 *
 * 1. an answer whose key the ledger holds is the same answer: it inserts nothing and is re-stamped,
 *    unless it `replace`s that answer, which is then forgotten and the write filed as in 2;
 * 2. any other has its rows inserted into every relation it carries (`rowOrdinal` the row's index),
 *    then, in the same transaction, its document and its ledger row, with the `storedRowBytes` of
 *    its rows, calls and document;
 * 3. every key in `held` still in the ledger is re-stamped, after the inserts;
 * 4. once that has committed, the tier is evicted past its budget ({@link evictPastBudget}), never a key the write carries or holds.
 *
 * Rows, document and ledger row commit together or not at all, so a killed writer leaves no
 * partial answer for a reader to find.
 *
 * @param tables - The connection's statements
 * @param writes - The answers
 * @param held - Keys the run holds
 * @param hooks - Test hooks; the port passes none
 * @returns How many rows it inserted
 */
function writeReducesIn(tables: StoreTables, writes: readonly ReduceWrite[], held: readonly string[], hooks: ReduceWriteHooks = {}): number {
  if (writes.length === 0 && held.length === 0) return 0;
  let written = 0;
  const inTurn = writesInTurn(tables.database);
  inTurn(1, () => {
    const writtenAt = new Date().toISOString();
    for (const write of writes) {
      if (tables.reduceKeyPresent.get(write.key) !== undefined) {
        if (!write.replace) {
          tables.restampReduceKey.run(writtenAt, write.key);
          continue;
        }
        forgetReduces(tables, [write.key]);
      }
      const inserted = insertReduceRows(tables, write);
      hooks.afterRows?.();
      tables.insertReduceDocument.run(write.key, write.calls, write.document);
      const bytes = inserted.bytes + storedRowBytes([write.calls, write.document]);
      tables.recordReduceKey.run(write.key, write.reduce, write.subject, write.anchor, writtenAt, bytes);
      written += inserted.rows;
    }
    for (const key of held) {
      if (tables.reduceKeyPresent.get(key) !== undefined) tables.restampReduceKey.run(writtenAt, key);
    }
  });
  if (written > 0) countWrite(written);
  evictPastBudget(tables, tables.reduceTier, inTurn, () => [...writes.map((write) => write.key), ...held], (victims) => {
    forgetReduces(tables, victims.map(String));
  });
  return written;
}

/**
 * Re-stamp the keys a run served, filing nothing: the write behind `FactStore.writeReduces` when it
 * is handed no answer. A courtesy to the ledger, as {@link recordExtentUseBestEffort} is to an
 * extent: it runs with the busy timeout dropped to zero, and ANY SQLite failure (contention,
 * `SQLITE_READONLY` on a read-only store, `SQLITE_FULL`, `SQLITE_IOERR`) costs the stamp and is
 * reported back, never thrown, since the run already holds a complete answer. A failure that is
 * not SQLite's is a defect, and surfaces.
 *
 * @param tables - The connection's statements
 * @param held - Keys the run served
 * @param busyTimeoutMs - The connection's own busy timeout, restored afterwards
 * @returns False when the re-stamp did not land
 */
function restampReducesBestEffort(tables: StoreTables, held: readonly string[], busyTimeoutMs: number): boolean {
  if (held.length === 0) return true;
  tables.database.exec(NO_BUSY_WAIT_SQL);
  try {
    writeReducesIn(tables, [], held);
    return true;
  } catch (error) {
    if (sqlitePrimaryResultCode(error) === undefined) throw error;
    return false;
  } finally {
    tables.database.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  }
}

/**
 * The candidates of some subjects: the reader behind `FactStore.readReduces`. One read transaction,
 * so a candidate's calls and document are of the ledger row beside them.
 *
 * @param tables - The connection's statements
 * @param subjects - The subjects
 * @param limit - The most candidates per subject
 * @returns The candidates, by {@link reduceSubjectText}; a subject with none is absent
 */
function readReduceCandidates(tables: StoreTables, subjects: readonly ReduceSubjectId[], limit: number): Map<string, readonly ReduceCandidate[]> {
  const answer = new Map<string, readonly ReduceCandidate[]>();
  inReadTransaction(tables.database, () => {
    for (const subject of subjects) {
      const text = reduceSubjectText(subject);
      if (answer.has(text)) continue;
      const raw = tables.reduceCandidates.all(subject.reduce, subject.subject, subject.anchor, limit);
      if (raw.length === 0) continue;
      answer.set(text, raw.map((row): ReduceCandidate => ({ key: String(row['key']), calls: String(row['calls']), document: String(row['document']) })));
    }
  });
  return answer;
}

/**
 * One relation's stored rows of some answers: the reader behind `FactStore.readReducedRows`. One
 * read transaction, each key's presence its ledger row, so no key is read once evicted.
 *
 * @param tables - The connection's statements
 * @param keys - The answers' keys
 * @param relation - The derived relation
 * @returns Each key's rows of the relation, in stored order
 * @throws TypeError When no reduce stores `relation`
 * @throws StoredRowsEvictedError Of the reduce tier, naming every key the ledger does not hold
 */
function readReduceRows(tables: StoreTables, keys: readonly string[], relation: string): Map<string, RootlessRows<string>> {
  const plan = tables.reducePlans.find((candidate) => candidate.spec.relation === relation);
  if (plan === undefined) throw new TypeError(`no reduce stores a relation named "${relation}"`);
  const answer = new Map<string, RootlessRows<string>>();
  const missing: string[] = [];
  inReadTransaction(tables.database, () => {
    for (const key of new Set(keys)) {
      if (tables.reduceKeyPresent.get(key) === undefined) {
        missing.push(key);
        continue;
      }
      const raw = plan.select.all(key);
      // One at a time, never spread: a spread of a large read overflows the stack.
      const rows: Record<string, unknown>[] = [];
      for (const row of decodeRows(plan, raw)) rows.push(row);
      answer.set(key, { [relation]: rows });
    }
  });
  if (missing.length > 0) throw new StoredRowsEvictedError({ tier: 'reduce', relation, keys: missing });
  return answer;
}

/**
 * Write the extent of one tree: the row writer behind `FactStore.writeExtent`.
 * Additive at context granularity — see the port.
 *
 * @param tables - The connection's statements
 * @param key - Which root, which tree
 * @param rows - The extent-scoped tables; any of them may be empty
 * @returns The rows the tree already held that the write read back, to file them again with its own
 */
function writeExtentRows(tables: StoreTables, key: ExtentKey, rows: ExtentScopedRows): StoredTree {
  const bundle = rows as unknown as Record<string, readonly Record<string, unknown>[]>;
  const groups = tables.extentGroups;
  const contexts = contextsNamedBy(bundle, groups.plans);
  const incoming = new Map(groups.plans.map((plan) => [plan, encodeExtentRows(plan, bundle[plan.spec.key] ?? [])]));
  let reread: StoredTree = new Map();
  let evicted = 0;
  let written = 0;
  inTransaction(tables.database, () => {
    // Under the write lock, so no other command's contexts can land between this read and the write.
    const manifest = tables.extentPresent.get(key.rootId, key.treeHash);
    const whole = manifest !== undefined && treeIsWhole(groups, key, Number(manifest['groupCount']));
    const filed = writeTree(groups, key, incoming, contexts, whole);
    written = filed.inserted;
    reread = filed.reread;
    // Recorded on every write, including one that names no context at all:
    // the manifest row is the only thing separating "written and empty" from
    // "never written", and an additive write is still a write.
    const now = new Date().toISOString();
    tables.recordExtent.run(key.rootId, key.treeHash, now, now, filed.groupCount);
    // AFTER the manifest row, inside the same transaction. Before it, this
    // write's own tree would not yet be in the ordering and a retention of one
    // would evict the newest tree the store had — the one it is replacing.
    evicted = evictPastRetention(tables, key.rootId) + evictRootsPastRetention(tables);
    if (manifest !== undefined || evicted > 0) dropUnlistedGroups(groups);
  });
  countWrite(written);
  // Outside the transaction, because SQLite refuses `incremental_vacuum`
  // inside one, and only when something was actually freed — an ordinary
  // steady-state write evicts nothing and must pay nothing.
  if (evicted > 0) tables.database.exec(INCREMENTAL_VACUUM_SQL);
  return reread;
}

/**
 * Count one committed fact-store write and the rows it inserted — the store's
 * writes, which ADR I10 bounds.
 *
 * After the transaction, so a write that rolled back is not counted as work
 * the store holds.
 *
 * @param rows - How many rows the write inserted
 */
function countWrite(rows: number): void {
  countWork('store.writes.persistent', 1);
  countWork('store.rows.written.persistent', rows);
}

/**
 * Run a unit of work with every statement in it committed together, or none.
 *
 * @param database - The connection
 * @param work - The statements to run
 * @throws Whatever `work` throws, after rolling back
 */
export function inTransaction(database: DatabaseSync, work: () => void): void {
  // IMMEDIATE, not deferred: a deferred transaction takes its write lock at
  // the first write, so two writers can both start, both read, and one then
  // fail to upgrade. Taking the lock up front turns that into an ordinary
  // wait the busy handler absorbs.
  database.exec('BEGIN IMMEDIATE');
  try {
    work();
    database.exec('COMMIT');
  } catch (error) {
    failAfter(error, () => database.exec('ROLLBACK'));
  }
}

/** Some items for one transaction, and how much of what one may do they are: 1 or more is a full one. */
interface Batch<T> {
  readonly items: readonly T[];
  readonly share: number;
}

/** What one item costs a transaction, and the cost that ends one. */
type BatchEnd<T> = readonly [costOf: (item: T) => number, limit: number];

/**
 * Items in batches, each ended by the item that brings any one of its costs to its limit, so an item larger than a limit
 * still goes whole. Lazy: an item is asked for only once the batch before it is done with.
 *
 * @param items - The items
 * @param ends - What ends a batch
 * @yields The batches, in order; nothing at all when empty
 */
function* batchedByCost<T>(items: Iterable<T>, ends: readonly BatchEnd<T>[]): Generator<Batch<T>> {
  let batch: T[] = [];
  let costs = ends.map(() => 0);
  const share = (): number => Math.max(...costs.map((cost, at) => cost / (ends[at]?.[1] ?? 1)));
  for (const item of items) {
    batch.push(item);
    costs = costs.map((cost, at) => cost + (ends[at]?.[0](item) ?? 0));
    if (share() < 1) continue;
    yield { items: batch, share: share() };
    batch = [];
    costs = ends.map(() => 0);
  }
  if (batch.length > 0) yield { items: batch, share: share() };
}

/** Runs one of a write's transactions, `share` being how much of what one may do it is ({@link Batch}). */
type WriteInTurn = (share: number, work: () => void) => void;

/**
 * The transactions of one write, one after another: before one that would bring those since the last pause past what one
 * may do, it pauses, so that another run's write waits for about one of them and not for all. Small ones run on, or
 * every write of a small run would wait for nobody. Each must leave the store sound, for a run can be killed after any.
 *
 * @param database - The connection
 * @returns Runs one; what its work throws is thrown after rolling it back
 */
function writesInTurn(database: DatabaseSync): WriteInTurn {
  let sincePause = 0;
  return (share, work) => {
    if (sincePause > 0 && sincePause + share > 1) {
      sleepBriefly(LOCK_GAP_MS);
      sincePause = 0;
    }
    inTransaction(database, work);
    sincePause += share;
  };
}

/**
 * Run a unit of reads against one snapshot.
 *
 * @param database - The connection
 * @param work - The statements to run
 * @returns What `work` returns
 * @throws Whatever `work` throws, after rolling back
 */
function inReadTransaction<T>(database: DatabaseSync, work: () => T): T {
  // Explicit, not autocommit. Reading nine tables in autocommit is **nine
  // read transactions**, so a writer committing between two of them yields
  // exactly the torn read this store promises cannot happen — half of one
  // tree and half of another, with no error. One `BEGIN DEFERRED` gives every
  // statement inside it the same snapshot.
  //
  // 🪤 It also settles a staleness question. A connection that only ever runs
  // autocommit reads was measured returning an *empty* store 200,000 times
  // while another process committed 500 transactions to it — no error, exit 0
  // on both sides. Beginning and ending the read transaction explicitly makes
  // each read pick up the newest committed snapshot.
  database.exec('BEGIN DEFERRED');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    failAfter(error, () => database.exec('ROLLBACK'));
  }
}

/**
 * Clear what one blob write replaces: every row of a replaced key, in every
 * table, partitioned ones included; and, of a key not replaced, only the pairs
 * the write carries rows for in a partitioned table, each measured before its
 * delete.
 *
 * @param tables - The connection's statements
 * @param replacing - {@link rowsToReplace}: the rows the write inserts
 * @param keys - {@link holdBlobKeys}
 * @returns Per key not replaced, the bytes of the stored rows it deleted
 */
function clearSpaceForBlobs(
  tables: StoreTables,
  replacing: RowBundle,
  keys: HeldBlobWrite,
): ReadonlyMap<string, number> {
  clearBlobRows(tables, [...keys.replaced].map((key) => heldNumber(keys, key)));
  const pairs = partitionPairs(replacing).filter(([blob]) => !keys.replaced.has(blob));
  const deleted = new Map<string, number>();
  for (const { spec } of tables.plans) {
    if (spec.partitionColumn === undefined) continue;
    const { select, remove } = partitionStatements(tables, spec);
    for (const [blob, partition] of pairs) {
      const number = heldNumber(keys, blob);
      const stored = select.all(number, partition) as Record<string, SqliteResultValue>[];
      deleted.set(blob, (deleted.get(blob) ?? 0) + sumOf(stored.map((row) => storedRowBytes(Object.values(row)))));
      remove.run(number, partition);
    }
  }
  return deleted;
}

/**
 * The number of a key a blob write holds.
 *
 * @param keys - {@link holdBlobKeys}
 * @param key - The key
 * @returns Its number
 * @throws Error When the write does not hold the key
 */
function heldNumber(keys: HeldBlobWrite, key: string): number {
  const number = keys.held.get(key);
  if (number === undefined) throw new Error(`A blob write filed a row of a key it does not hold: ${key}`);
  return number;
}

/**
 * Insert every row of a blob bundle under its key's number, measuring each as it is bound.
 *
 * @param tables - The connection's statements
 * @param bundle - Table key to rows, blob-scoped tables only
 * @param keys - {@link holdBlobKeys}
 * @returns How many rows it inserted, and per content key their `storedRowBytes`
 */
function insertBlobBundle(tables: StoreTables, bundle: RowBundle, keys: HeldBlobWrite): { rows: number; bytes: ReadonlyMap<string, number> } {
  let rows = 0;
  const bytes = new Map<string, number>();
  for (const plan of tables.plans) {
    const keyColumn = blobKeyColumn(plan.spec);
    for (const row of bundle[plan.spec.key] ?? []) {
      const key = String(row[keyColumn]);
      const values = [heldNumber(keys, key), ...encodeRow(plan.storedColumns, row)];
      plan.insert.run(...values);
      bytes.set(key, (bytes.get(key) ?? 0) + storedRowBytes(values));
      rows += 1;
    }
  }
  return { rows, bytes };
}

/**
 * The sum of some numbers.
 *
 * @param values - The numbers
 * @returns Their sum; 0 for none
 */
function sumOf(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * Delete every blob-scoped row carrying one of a set of numbers, in every blob-scoped table.
 *
 * The range a write clears before filling it, and the range an eviction
 * reclaims: they are the same operation over different keys, which is why
 * there is one of it. 🪤 The keys are the union every blob-scoped table names, never
 * `blobs` alone — see {@link uniqueContentKeys}.
 *
 * @param tables - The connection's statements
 * @param numbers - The numbers of the keys to clear
 */
function clearBlobRows(tables: StoreTables, numbers: readonly number[]): void {
  for (const batch of batched(numbers)) {
    for (const { spec } of tables.plans) {
      blobStatement(tables, 'delete', spec, batch.length).run(...batch);
    }
  }
}

/**
 * Delete some content keys' rows and their ledger rows: what an eviction reclaims and
 * {@link evictBlobForTest} removes.
 *
 * @param tables - The connection's statements
 * @param contentKeys - The keys
 */
function forgetBlobKeys(tables: StoreTables, contentKeys: readonly string[]): void {
  clearBlobRows(tables, contentKeys.flatMap((key) => memberNumberOf(tables.blobNumber.get(key), BLOB_ID_COLUMN) ?? []));
  for (const key of contentKeys) tables.forgetBlobKey.run(key);
}

/** One member a tier's past-budget statement chose to evict. */
interface Victim {
  readonly member: string | number;
  /** Its stamp when it was chosen: another by the time it is to go says a run has used it since. */
  readonly writtenAt: string;
  readonly bytes: number;
}

/**
 * Bring one tier past its budget down to {@link LOW_WATER} of it: the one eviction routine of every
 * byte-budgeted tier, run once the write that grew the tier has committed.
 *
 * What it reads of the whole ledger (the sum and, past the budget, {@link tierPastBudgetSql}) it reads in a read
 * transaction, which no writer waits for. The victims then go in short transactions of about
 * {@link EVICTED_BYTES_PER_TRANSACTION}, each member's rows with its ledger row, so stopping after any of them leaves
 * a store that is sound and only over its budget, for the next write to go on with. A victim that another run wrote or
 * re-stamped since it was chosen stays. After each transaction its pages go back to the file, which SQLite refuses
 * inside one.
 *
 * A lock another connection holds past the busy timeout ends the eviction and not the write, which has committed: the
 * caller would otherwise take the store for lost over rows it holds. What is left is the next write's to evict. Any
 * other failure is the store's or the machine's, and surfaces.
 *
 * ⛔ The members the write holds are never chosen, by name and not by their place in the order. A cut by bytes alone
 * would take the write's OWN members whenever one write held more than the budget, and a tree that size would then
 * miss on every run while paying for every write. The caller is told of such a run; a later, smaller write reclaims
 * the surplus.
 *
 * @param tables - The connection's statements
 * @param tier - The tier
 * @param inTurn - Runs the calling write's transactions
 * @param held - The members the calling write holds, each by the tier's `member` column: asked only past the budget
 * @param forget - Deletes some members' rows and ledger rows
 * @returns How many members were evicted
 */
function evictPastBudget(
  tables: StoreTables,
  tier: StoreTier,
  inTurn: WriteInTurn,
  held: () => readonly (string | number)[],
  forget: (members: readonly (string | number)[]) => void,
): number {
  let evicted = 0;
  let holdsPastBudget = false;
  unlessContended(() => {
    const chosen = membersPastBudget(tables, tier, held);
    holdsPastBudget = chosen.holdsPastBudget;
    for (const { items, share } of batchedByCost(chosen.victims, [[({ bytes }) => bytes, EVICTED_BYTES_PER_TRANSACTION]])) {
      let gone = 0;
      inTurn(share, () => {
        const unused = items.filter(({ member, writtenAt }) => tier.stillStamped.get(member, writtenAt) !== undefined);
        forget(unused.map(({ member }) => member));
        gone = unused.length;
      });
      evicted += gone;
      tables.database.exec(INCREMENTAL_VACUUM_SQL);
    }
  });
  if (holdsPastBudget) tables.retention.onTierPastBudget(tier.name);
  return evicted;
}

/**
 * What {@link evictPastBudget} reads of the whole ledger, in one read transaction.
 *
 * @param tables - The connection's statements
 * @param tier - The tier
 * @param held - The members the calling write holds
 * @returns The members to evict, and whether the held ones pass the budget by themselves
 */
function membersPastBudget(tables: StoreTables, tier: StoreTier, held: () => readonly (string | number)[]): { readonly victims: readonly Victim[]; readonly holdsPastBudget: boolean } {
  return inReadTransaction(tables.database, () => {
    const bytes = Number(tier.bytes.get()?.['bytes'] ?? 0);
    if (bytes <= tier.budgetBytes) return { victims: [], holdsPastBudget: false };
    const rows = tier.pastBudget.all({ $held: JSON.stringify(held()), $bytes: tier.budgetBytes * LOW_WATER });
    const chosen = rows.map((row): Victim => ({ member: row[tier.member] as string | number, writtenAt: String(row[WRITTEN_AT_COLUMN]), bytes: Number(row[TIER_BYTES_COLUMN]) }));
    // Every other member past the low-water mark is chosen, so what is still past the budget is held.
    return { victims: chosen, holdsPastBudget: bytes - sumOf(chosen.map((victim) => victim.bytes)) > tier.budgetBytes };
  });
}

/**
 * Drop every tree of one root past the retention window, rows and all.
 *
 * Called from inside {@link writeExtentRows}'s transaction, so an eviction and
 * the write that caused it commit together or not at all — a store can never be
 * observed holding the manifest row of a tree whose rows are already gone,
 * which would read as a hit and return an empty extent.
 *
 * The manifest row is deleted **last** for each victim. It is what
 * {@link readExtentRows} consults to tell a written-and-empty extent from an
 * unwritten one, so removing it first would open a window — inside this
 * transaction only, but a window all the same for anything later added to it —
 * where the key reads as present with nothing under it.
 *
 * @param tables - The connection's statements
 * @param rootId - The root whose trees are being aged out
 * @returns How many trees were evicted
 */
function evictPastRetention(tables: StoreTables, rootId: string): number {
  return forgetTrees(tables, rootId, tables.extentsPastRetention.all(rootId, tables.retention.extentsPerRoot));
}

/**
 * Drop every tree of every root past the machine-wide root window.
 *
 * Same transaction and same manifest-last ordering as
 * {@link evictPastRetention}. The writing root cannot be selected: its manifest
 * row was just recorded, so it is the newest root.
 *
 * @param tables - The connection's statements
 * @returns How many trees were evicted
 */
function evictRootsPastRetention(tables: StoreTables): number {
  const roots = tables.rootsPastRetention.all(tables.retention.roots) as { storeRootId: string }[];
  let evicted = 0;
  for (const { storeRootId } of roots) {
    evicted += forgetTrees(tables, storeRootId, tables.extentsPastRetention.all(storeRootId, 0));
  }
  return evicted;
}

/**
 * Forget some of one root's trees, their group lists first and manifest row
 * last. The rows go with {@link dropUnlistedGroups}, once the write that evicts
 * has forgotten every tree: a group another tree lists stays.
 *
 * @param tables - The connection's statements
 * @param rootId - The root
 * @param victims - The trees to forget
 * @returns How many were forgotten
 */
function forgetTrees(tables: StoreTables, rootId: string, victims: readonly Record<string, unknown>[]): number {
  for (const victim of victims) {
    const treeHash = String(victim['storeTreeHash']);
    tables.extentGroups.unlinkTree.run(rootId, treeHash);
    tables.forgetExtent.run(rootId, treeHash);
  }
  return victims.length;
}

/**
 * A blob-fact statement, prepared once per `(table, placeholder count)`.
 *
 * These cannot be prepared up front because their arity is the batch size, but
 * they must still be reused — see {@link TablePlan} for the snapshot-pinning
 * this closes. The key space is tiny in practice: a full batch and at most one
 * remainder per table.
 *
 * @param tables - The connection's statements
 * @param verb - Which statement
 * @param spec - A blob-scoped table's registry entry
 * @param keyCount - How many keys it binds: content keys to select by, their numbers to delete by
 * @returns The prepared statement
 */
function blobStatement(tables: StoreTables, verb: 'select' | 'delete', spec: StoredTableSpec, keyCount: number): StatementSync {
  return cachedStatement(
    tables,
    `${verb}:${spec.name}:${keyCount}`,
    () => (verb === 'select' ? selectBlobFactsSql(spec, keyCount) : deleteNumberedRowsSql(spec, keyCount)),
  );
}

/**
 * The cached pair-scoped `SELECT` and `DELETE` for one partitioned blob table.
 *
 * @param tables - The connection's statements
 * @param spec - A blob-scoped table declaring `partitionColumn`
 * @returns The prepared statements: the pair's stored rows, and their delete
 */
function partitionStatements(tables: StoreTables, spec: StoredTableSpec): { select: StatementSync; remove: StatementSync } {
  return {
    select: cachedStatement(tables, `select-partition:${spec.name}`, () => selectBlobPartitionSql(spec)),
    remove: cachedStatement(tables, `delete-partition:${spec.name}`, () => deleteBlobPartitionSql(spec)),
  };
}

/**
 * A statement prepared once per connection under a cache key.
 *
 * @param tables - The connection's statements
 * @param cacheKey - What names the statement
 * @param sql - Its text, built only on the first ask
 * @returns The prepared statement
 */
function cachedStatement(tables: StoreTables, cacheKey: string, sql: () => string): StatementSync {
  const cached = tables.blobStatements.get(cacheKey);
  if (cached !== undefined) return cached;
  const statement = tables.database.prepare(sql());
  tables.blobStatements.set(cacheKey, statement);
  return statement;
}

/**
 * The table whose rows a {@link BlobRequest}'s `referenceForms` filters, and the
 * column it filters on. Typed against the row, so a renamed column stops this
 * compiling rather than silently reading every form.
 */
const REFERENCE_TABLE = 'blobReferences' satisfies BlobScopedTableName;
const REFERENCE_FORM_COLUMN = 'syntacticForm' satisfies keyof BlobReferenceRow;

/**
 * The `SELECT` for one table of one batch under a request, with the values it
 * binds after the keys: the request's forms on {@link REFERENCE_TABLE} when it
 * names a set, each encoded as its column's kind is ({@link encodeValue}, as a
 * write binds it), nothing otherwise.
 *
 * @param tables - The connection's statements
 * @param plan - A blob-scoped table's plan
 * @param keyCount - The batch's size
 * @param forms - The request's forms, sorted, or `'all'`
 * @returns The statement and its trailing values
 * @throws Error when {@link REFERENCE_TABLE}'s plan declares no {@link REFERENCE_FORM_COLUMN}
 */
function blobSelect(
  tables: StoreTables,
  plan: TablePlan,
  keyCount: number,
  forms: readonly string[] | 'all',
): { statement: StatementSync; values: readonly SqliteValue[] } {
  const { spec } = plan;
  if (spec.key !== REFERENCE_TABLE || forms === 'all') return { statement: blobStatement(tables, 'select', spec, keyCount), values: [] };
  const formColumn = plan.columns.find(([column]) => column === REFERENCE_FORM_COLUMN);
  if (formColumn === undefined) throw new Error(`${spec.name} declares no ${REFERENCE_FORM_COLUMN} column to filter reference forms on`);
  const statement = cachedStatement(
    tables,
    `select-forms:${spec.name}:${keyCount}:${forms.join(',')}`,
    () => selectBlobFactsWhereSql(spec, keyCount, REFERENCE_FORM_COLUMN, forms.length),
  );
  const [, { kind }] = formColumn;
  return { statement, values: forms.map((form) => encodeKeyValue(kind, form)) };
}

/**
 * Which keys the blob ledger ({@link BLOB_KEYS_TABLE}) tracks: a read's
 * presence, which decodes no row and so counts as none. Run inside the read's
 * transaction, so it answers for the same snapshot as the rows.
 *
 * @param tables - The connection's statements
 * @param contentKeys - Distinct keys
 * @returns The keys the ledger holds: the requested keys themselves, never parsed back from the stored text
 */
function ledgerTracked(tables: StoreTables, contentKeys: readonly ContentKey[]): Set<ContentKey> {
  const present = new Set<ContentKey>();
  for (const batch of batched(contentKeys)) {
    const tracked = new Set(cachedStatement(tables, `present:${batch.length}`, () => selectBlobKeysPresentSql(batch.length))
      .all(...batch)
      .map((row) => String((row as Record<string, SqliteResultValue>)[BLOB_KEY_COLUMN])));
    for (const key of batch) if (tracked.has(key)) present.add(key);
  }
  return present;
}

/**
 * Read back the facts held for a set of content keys — see
 * `FactStore.readBlobFacts`. Reads only the requested tables, and of
 * `blobReferences` only the requested forms: a row not asked for is never
 * decoded, so it is not counted in `decoded`. Which keys are present is read
 * from the ledger ({@link BLOB_KEYS_TABLE}) in the same transaction, and is not
 * a decoded row.
 *
 * @param tables - The connection's statements
 * @param contentKeys - The keys to look up
 * @param request - Which tables and reference forms to read
 * @returns The rows, the keys the ledger holds, and how many stored rows were decoded
 */
function readBlobRows<Table extends BlobScopedTableName>(
  tables: StoreTables,
  contentKeys: readonly ContentKey[],
  request: BlobRequest<Table>,
  observed: boolean,
): BlobFactsRead<Table> & { decoded: number; slots: (readonly [entry: string, slot: string])[] } {
  const requested = new Set<string>(request.tables);
  const plans = tables.plans.filter((plan) => requested.has(plan.spec.key));
  const forms = request.referenceForms === 'all' ? 'all' : [...request.referenceForms].sort(compareCodeUnits);
  let decoded = 0;
  const slots: (readonly [entry: string, slot: string])[] = [];
  let present: ReadonlySet<ContentKey> = new Set();
  const rows = inReadTransaction(tables.database, () => {
    present = ledgerTracked(tables, contentKeys);
    const result: Record<string, unknown[]> = {};
    for (const { spec } of plans) {
      result[spec.key] = [];
    }
    for (const batch of batched(contentKeys)) {
      for (const plan of plans) {
        // No form asked for: an `IN ()` cannot parse, and the answer is no rows.
        if (plan.spec.key === REFERENCE_TABLE && forms !== 'all' && forms.length === 0) continue;
        const { statement, values } = blobSelect(tables, plan, batch.length, forms);
        const raw = statement.all(...batch, ...values);
        decoded += raw.length;
        if (observed) appendAll(slots, blobSlots(plan, raw));
        const into = result[plan.spec.key];
        if (into !== undefined) appendAll(into, decodeRows(plan, raw));
      }
    }
    return result as unknown as Pick<BlobScopedRows, Table>;
  });
  return { rows, present, decoded, slots };
}

/**
 * Each decoded blob row's ledger slot: its key's entry, and its table (with its form for a
 * reference row).
 *
 * @param plan - The table the rows came from
 * @param raw - What SQLite returned
 * @returns One `[entry, slot]` per row
 */
function blobSlots(plan: TablePlan, raw: readonly unknown[]): (readonly [entry: string, slot: string])[] {
  const keyColumn = blobKeyColumn(plan.spec);
  const byForm = plan.spec.key === REFERENCE_TABLE;
  return raw.map((stored) => {
    const source = stored as Record<string, SqliteResultValue>;
    const slot = byForm ? `${plan.spec.key}\0${String(source[REFERENCE_FORM_COLUMN])}` : plan.spec.key;
    return [blobLedgerEntry(String(source[keyColumn])), slot] as const;
  });
}

/**
 * Read back the requested tables stored under one tree — see
 * `FactStore.readExtent`. A table not requested is never selected, so its rows
 * are not counted in `decoded`.
 *
 * @param tables - The connection's statements
 * @param key - Which root, which tree
 * @param request - Which tables to read
 * @returns The rows or `undefined` for a tree never written, and how many stored rows were decoded
 */
function readExtentRows<Table extends ExtentScopedTableName>(
  tables: StoreTables,
  key: ExtentKey,
  request: ExtentRequest<Table>,
  observed: boolean,
): { rows: Pick<ExtentScopedRows, Table> | undefined; decoded: number; slots: (readonly [entry: string, slot: string])[] } {
  const requested = new Set<string>(request.tables);
  const plans = tables.extentGroups.plans.filter((plan) => requested.has(plan.spec.key));
  const stored = inReadTransaction(tables.database, () => {
    // An extent that was written but holds nothing is a hit with empty tables;
    // one that was never written is a miss. The manifest row is what tells
    // them apart, since both produce zero rows from every table — and it is
    // read inside the same snapshot as the tables, so a hit cannot be
    // followed by rows from a different write.
    const manifest = tables.extentPresent.get(key.rootId, key.treeHash);
    return manifest === undefined ? undefined : readTree(tables.extentGroups, key, Number(manifest['groupCount']), plans);
  });
  if (stored === undefined) return { rows: undefined, decoded: 0, slots: [] };
  const rows = Object.fromEntries([...stored].map(([plan, raw]) => [plan.spec.key, decodeRows(plan, raw)]));
  return { rows: rows as unknown as Pick<ExtentScopedRows, Table>, ...decodedOf(key, stored, observed) };
}

/**
 * What reading one stored tree decoded, for the counters.
 *
 * @param key - The tree
 * @param stored - Its rows as read
 * @param observed - Whether anything reads the counters: the slots are one per row
 * @returns How many rows, and each one's ledger slot
 */
function decodedOf(key: ExtentKey, stored: StoredTree, observed: boolean): { decoded: number; slots: (readonly [entry: string, slot: string])[] } {
  const entry = extentLedgerEntry(key);
  const slots: (readonly [entry: string, slot: string])[] = [];
  let decoded = 0;
  for (const [plan, raw] of stored) {
    decoded += raw.length;
    if (observed) appendAll(slots, Array.from(raw, () => [entry, plan.spec.key] as const));
  }
  return { decoded, slots };
}

/** A {@link SqliteFactStore}'s statements, for the test seams below; set by the class's static block. */
let tablesOfStore: (store: SqliteFactStore) => StoreTables;

/**
 * Evict one content key from a SQLite fact store, as the blob budget would: its rows in every
 * blob-scoped table and its ledger row, in one transaction. A test seam, deliberately not a
 * {@link FactStore} member: no run evicts by hand, and a port member would oblige every backend.
 *
 * @param store - A store {@link openSqliteFactStore} opened
 * @param contentKey - The key
 * @throws TypeError When `store` is not a SQLite fact store
 * @throws Error When the store has been closed
 */
export function evictBlobForTest(store: FactStore, contentKey: ContentKey): void {
  if (!(store instanceof SqliteFactStore)) throw new TypeError('evictBlobForTest evicts from a SQLite fact store only');
  const tables = tablesOfStore(store);
  inTransaction(tables.database, () => {
    forgetBlobKeys(tables, [contentKey]);
  });
}

/**
 * Evict one row set from a SQLite fact store, as the row-set budget would: its rows in every table
 * of its instance and its ledger row, in one transaction. A test seam, deliberately not a
 * {@link FactStore} member, for {@link evictBlobForTest}'s reason.
 *
 * @param store - A store {@link openSqliteFactStore} opened
 * @param id - The row set
 * @throws TypeError When `store` is not a SQLite fact store
 * @throws Error When the store has been closed
 */
export function evictRowSetForTest(store: FactStore, id: RowSetId): void {
  if (!(store instanceof SqliteFactStore)) throw new TypeError('evictRowSetForTest evicts from a SQLite fact store only');
  const tables = tablesOfStore(store);
  inTransaction(tables.database, () => {
    forgetRowSets(tables, heldNumbers(rowSetNumbersOf(tables.rowSetLookup, [id])));
  });
}

/**
 * Evict one stored reduce answer from a SQLite fact store, as the reduce budget would: its rows in
 * every relation, its document and its ledger row, in one transaction. A test seam, deliberately
 * not a {@link FactStore} member.
 *
 * @param store - A store {@link openSqliteFactStore} opened
 * @param key - The answer's key
 * @throws TypeError When `store` is not a SQLite fact store
 * @throws Error When the store has been closed
 */
export function evictReduceForTest(store: FactStore, key: string): void {
  if (!(store instanceof SqliteFactStore)) throw new TypeError('evictReduceForTest evicts from a SQLite fact store only');
  const tables = tablesOfStore(store);
  inTransaction(tables.database, () => {
    forgetReduces(tables, [key]);
  });
}

/**
 * {@link FactStore.writeReduces} with a hook inside the write transaction, holding no key: how a
 * test lands a kill after one answer's rows and before its ledger row. A test seam.
 *
 * @param store - A store {@link openSqliteFactStore} opened
 * @param writes - The answers
 * @param hooks - What to run inside the transaction
 * @throws TypeError When `store` is not a SQLite fact store
 * @throws Error When the store has been closed
 */
export function writeReducesForTest(store: FactStore, writes: readonly ReduceWrite[], hooks: ReduceWriteHooks): void {
  if (!(store instanceof SqliteFactStore)) throw new TypeError('writeReducesForTest writes to a SQLite fact store only');
  writeReducesIn(tablesOfStore(store), writes, [], hooks);
}

/** Close a store's connection, then let its lock go, even when the close fails. */
function closeInOrder(database: DatabaseSync, lock: DatabaseSync): void {
  try {
    database.close();
  } finally {
    lock.close();
  }
}

/** The files behind one open store. */
interface StoreFile {
  readonly path: string;
  /** How long the connection waits on another writer. */
  readonly busyTimeoutMs: number;
  /** The lock that says this run has the store open: closed last. */
  readonly lock: DatabaseSync;
}

/**
 * The {@link FactStore} port over one file-backed SQLite connection.
 *
 * It holds the port's operations and nothing else: no SQL and no derived
 * relation. SQL runs on the run database, a separate handle filled from a
 * projection (see `run-database.ts`), so a lens's rows can never reach this
 * database — one per VAT release, shared by every root on the machine.
 */
export class SqliteFactStore implements FactStore {
  readonly #tables: StoreTables;
  readonly #ledger: DecodeLedger;
  readonly #file: StoreFile;
  #closed = false;

  /**
   * @param tables - The prepared statements of an open, configured connection
   * @param ledger - What this process has decoded from the connection's file
   * @param file - The connection's database file, and its lock
   */
  constructor(tables: StoreTables, ledger: DecodeLedger, file: StoreFile) {
    this.#tables = tables;
    this.#ledger = ledger;
    this.#file = file;
  }

  /** @inheritdoc */
  writeBlobFacts(write: BlobFactsWrite): Promise<void> {
    return promised(() => {
      this.#assertOpen();
      // Only a key whose stored rows changed leaves the ledger; a re-stamped key keeps its rows.
      for (const key of writeBlobRows(this.#tables, write)) this.#ledger.decoded.delete(blobLedgerEntry(key));
    });
  }

  /** @inheritdoc */
  readBlobFacts<Table extends BlobScopedTableName>(
    contentKeys: readonly ContentKey[],
    request: BlobRequest<Table>,
  ): Promise<BlobFactsRead<Table>> {
    return promised(() => {
      this.#assertOpen();
      const keys = [...new Set(contentKeys)];
      const observed = workCountsObserved();
      const { rows, present, decoded, slots } = readBlobRows(this.#tables, keys, request, observed);
      // Asking for no keys reads nothing.
      if (keys.length > 0) countRead('store.reads.blob', decoded, observed ? recordDecoded(this.#ledger, slots) : 0);
      return { rows, present };
    });
  }

  /** @inheritdoc */
  writeRowSets(write: RowSetWrite): Promise<number> {
    return promised(() => {
      this.#assertOpen();
      // Only a replaced row set's stored rows changed; a re-stamped one keeps its rows.
      const { replaced, evicted } = writeRowSetRows(this.#tables, write);
      for (const text of replaced) this.#ledger.decoded.delete(rowSetLedgerEntry(text));
      return evicted;
    });
  }

  /** @inheritdoc */
  readRowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>> {
    return promised(() => {
      this.#assertOpen();
      const observed = workCountsObserved();
      const { read, decoded, slots } = readRowSetRows(this.#tables, ids, request, observed);
      countRowSetRead(decoded, observed ? recordDecoded(this.#ledger, slots) : 0);
      return read;
    });
  }

  /** @inheritdoc */
  readMapRowSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]> {
    return promised(() => {
      this.#assertOpen();
      const { reads, slots } = readMapGroups(this.#tables, groups);
      countRowSetRead(slots.length, workCountsObserved() ? recordDecoded(this.#ledger, slots) : 0);
      return reads;
    });
  }

  /** @inheritdoc */
  readReduces(subjects: readonly ReduceSubjectId[], limit: number): Promise<ReadonlyMap<string, readonly ReduceCandidate[]>> {
    return promised(() => {
      this.#assertOpen();
      return readReduceCandidates(this.#tables, subjects, limit);
    });
  }

  /** @inheritdoc */
  writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    return promised(() => {
      this.#assertOpen();
      if (writes.length > 0) {
        writeReducesIn(this.#tables, writes, held);
        return true;
      }
      return restampReducesBestEffort(this.#tables, held, this.#file.busyTimeoutMs);
    });
  }

  /** @inheritdoc */
  readReducedRows(keys: readonly string[], relation: string): Promise<ReadonlyMap<string, RootlessRows<string>>> {
    return promised(() => {
      this.#assertOpen();
      return readReduceRows(this.#tables, keys, relation);
    });
  }

  static {
    tablesOfStore = (store) => {
      store.#assertOpen();
      return store.#tables;
    };
  }

  /** @inheritdoc */
  writeExtent(key: ExtentKey, rows: ExtentScopedRows): Promise<void> {
    return promised(() => {
      this.#assertOpen();
      const observed = workCountsObserved();
      const { decoded, slots } = decodedOf(key, writeExtentRows(this.#tables, key, rows), observed);
      countDecoded(decoded, observed ? recordDecoded(this.#ledger, slots) : 0);
      // Every write replaces the rows of each context it names, in every extent table.
      this.#ledger.decoded.delete(extentLedgerEntry(key));
    });
  }

  /** @inheritdoc */
  readExtent<Table extends ExtentScopedTableName>(
    key: ExtentKey,
    request: ExtentRequest<Table>,
  ): Promise<Pick<ExtentScopedRows, Table> | undefined> {
    return promised(() => {
      this.#assertOpen();
      const observed = workCountsObserved();
      const { rows, decoded, slots } = readExtentRows(this.#tables, key, request, observed);
      // A miss included: the manifest was read.
      countRead('store.reads.extent', decoded, observed ? recordDecoded(this.#ledger, slots) : 0);
      // A served read is a use; a miss has no row to stamp.
      if (rows !== undefined) recordExtentUseBestEffort(this.#tables, key, this.#file.busyTimeoutMs);
      return rows;
    });
  }

  /** @inheritdoc */
  close(): Promise<void> {
    return promised(() => {
      if (this.#closed) return;
      this.#closed = true;
      releaseDecodeLedger(this.#ledger);
      try {
        checkpointBestEffort(this.#tables.database);
      } catch (error) {
        markStoreAfter(this.#file.path, error);
        throw error;
      } finally {
        closeInOrder(this.#tables.database, this.#file.lock);
      }
    });
  }

  /** {@link markLostStore}, while this connection still holds the lock. */
  markAfter(failure: unknown): void {
    if (!this.#closed) markStoreAfter(this.#file.path, failure);
  }

  /**
   * Attach this store's file to `target` READ-ONLY under `schema`, run `work`, and detach it before
   * returning, success or not: the one way another connection reads the store's rows inside SQLite.
   * It waits on another writer as this store's own connection does.
   *
   * A detach failing after `work` failed never masks `work`'s error; after a success it is thrown.
   *
   * @param target - Another connection, outside any transaction (`ATTACH` cannot run inside one)
   * @param schema - The name the store is attached under while `work` runs
   * @param work - What reads the attached store
   * @returns What `work` returns
   * @throws Error When the store has been closed
   */
  attachedTo<T>(target: StoreAttachTarget, schema: string, work: () => T): T {
    this.#assertOpen();
    target.exec(`PRAGMA busy_timeout = ${String(this.#file.busyTimeoutMs)}`);
    target.prepare(`ATTACH DATABASE ? AS ${quoteIdentifier(schema)}`).run(readOnlyDatabaseUri(this.#file.path));
    const detach = (): void => {
      target.exec(`DETACH DATABASE ${quoteIdentifier(schema)}`);
    };
    let result: T;
    try {
      result = work();
    } catch (error) {
      failAfter(error, detach);
    }
    detach();
    return result;
  }

  /**
   * @throws Error When the store has been closed
   */
  #assertOpen(): void {
    if (this.#closed) {
      throw new Error('This projection store is closed');
    }
  }
}

/**
 * Run `cleanup` after `error`, then throw `error`, even when `cleanup` fails too.
 *
 * @param error - What failed
 * @param cleanup - What must still run
 * @throws `error`, always
 */
export function failAfter(error: unknown, cleanup: () => void): never {
  try {
    cleanup();
  } catch {
    throw error;
  }
  throw error;
}

/**
 * Count one completed read, against the port read it was (`store.reads.blob`
 * for `readBlobFacts`, `store.reads.extent` for `readExtent`), every row it
 * decoded, and of those the rows an earlier read on the same file had decoded
 * (`store.rows.decoded.repeated`, {@link DecodeLedger}).
 *
 * After the transaction, so a read that failed counts nothing, not even the
 * rows it decoded from the tables it reached first. Hydration is a counted
 * cost (ADR I10), and a row decoded outside the answer is exactly what the
 * decoded counter exposes.
 *
 * @param read - Which port read completed
 * @param decoded - How many stored rows the read decoded
 * @param repeated - How many of them this process had decoded before
 */
function countRead(read: 'store.reads.blob' | 'store.reads.extent', decoded: number, repeated: number): void {
  countWork(read, 1);
  countDecoded(decoded, repeated);
}

/** Count the rows one read of row sets decoded, and those of them this process had decoded before. */
function countRowSetRead(decoded: number, repeated: number): void {
  countWork('rowSet.rows.decoded', decoded);
  countWork('store.rows.decoded.repeated', repeated);
}

/** Count stored rows decoded: by a port read, or by an extent write reading back the tree it adds to. */
function countDecoded(decoded: number, repeated: number): void {
  countWork('store.rows.decoded.persistent', decoded);
  countWork('store.rows.decoded.repeated', repeated);
}

/**
 * Every resolution context a write declares, read off the rows themselves.
 *
 * The union across all five context-carrying tables, not a set per table: the
 * five are five views of one context, and `extentId` and `contextId` are two
 * spellings of the same relation. A context named by any of them is a context
 * this write is answering for, so it is replaced in all of them — see
 * `writeTree` on the stale row a per-table set would strand.
 *
 * Nothing else names the contexts. There is no parameter for them and no
 * manifest of them, deliberately: a caller stating a context list that its rows
 * disagreed with could delete a context it never wrote, which is the failure
 * this design removes rather than relocates.
 *
 * @param bundle - Table key to rows, as the caller handed them over
 * @param plans - The extent-scoped tables' plans
 * @returns The context ids, deduplicated
 */
function contextsNamedBy(
  bundle: Record<string, readonly Record<string, unknown>[]>,
  plans: readonly ExtentTablePlan[],
): ReadonlySet<string> {
  const contexts = new Set<string>();
  for (const { spec } of plans) {
    const column = spec.contextColumn;
    if (column === undefined) continue;
    for (const row of bundle[spec.key] ?? []) {
      // As SQLite stores it, so a held row of the context is found.
      contexts.add(String(row[column]).toWellFormed());
    }
  }
  return contexts;
}

/**
 * Turn stored rows back into projection rows. The read that called it counts
 * them, once it completes.
 *
 * @param plan - The table the rows came from, with its column kinds
 * @param raw - What SQLite returned
 * @returns The decoded rows
 */
function decodeRows(plan: { readonly columns: RowColumns }, raw: readonly unknown[]): readonly Record<string, unknown>[] {
  return decodeStoredRows(plan.columns, raw);
}

/**
 * Every content key a bundle names **anywhere**, across every blob-scoped
 * table, deduplicated.
 *
 * ## 🪤 Why the union, and not the `blobs` table alone
 *
 * A key can legitimately appear in a child table with **no `blobs` row of its
 * own**, and this is not an edge case: `blob-population.ts` records a
 * `BLOB_NOT_TEXT`, `BLOB_UNREADABLE` or `BLOB_CONTENT_CHANGED` condition
 * *instead of* a `blobs` row whenever it declines to parse a blob, and two of
 * those three could not carry a `blobs` row at any price — there are no
 * trustworthy bytes to measure. {@link FactStore.readBlobFacts} states the
 * rule directly: *a key is held when it has a `blobs` row **or** a
 * `blobConditions` row, and neither table alone answers the question.*
 *
 * This function used to read `blobs` alone, and a guard beside it (
 * `assertNoOrphanFacts`) then **rejected the whole bundle** whenever a child row
 * named a key `blobs` did not — so a single `.so`, `.pyc`, image or archive
 * anywhere under a root made every `writeBlobFacts` throw. Measured on a real
 * adopter plugin inside a large monorepo: 31 declined blobs against 8,076
 * parsed ones, enough to leave the store at its empty schema with **zero rows
 * in every table** where it now holds 193,021 — while the command
 * exited 0 throughout and a warm run stayed a full cold re-derivation.
 *
 * The concern that guard was defending is real and is what the union answers:
 * the write replaces the facts for exactly the keys it clears, so a row landing
 * outside that range would accumulate one copy per write, silently — and
 * `blob_conditions` keys on a nullable `line`, which SQLite's unique index
 * treats as distinct, so no conflict clause would catch it. Taking the range
 * from every table makes "every row written lands in a cleared range" true by
 * construction rather than by assertion, which is why the assertion is gone
 * rather than loosened.
 *
 * @param bundle - A blob-scoped row bundle
 * @returns The content keys, in first-seen order, `blobs` first
 */
function uniqueContentKeys(bundle: Record<string, readonly Record<string, unknown>[]>): readonly string[] {
  const keys = new Set<string>();
  for (const spec of allSpecs().filter((candidate) => candidate.scope === 'blob')) {
    const column = blobKeyColumn(spec);
    for (const row of bundle[spec.key] ?? []) keys.add(String(row[column]));
  }
  return [...keys];
}

/**
 * Every `(blob, partition)` pair a write's partitioned tables carry rows for —
 * the union across them, so a pair whose facts row arrived without import rows
 * still clears the stale import rows of that pair.
 *
 * @param bundle - Table key to rows, as the caller handed them over
 * @returns The pairs, deduplicated
 */
function partitionPairs(bundle: Record<string, readonly Record<string, unknown>[]>): readonly (readonly [string, string])[] {
  const pairs = new Map<string, readonly [string, string]>();
  for (const spec of allSpecs()) {
    const partition = spec.partitionColumn;
    if (spec.scope !== 'blob' || partition === undefined) continue;
    const column = blobKeyColumn(spec);
    for (const row of bundle[spec.key] ?? []) {
      const pair = [String(row[column]), String(row[partition])] as const;
      pairs.set(pairId(...pair), pair);
    }
  }
  return [...pairs.values()];
}

/**
 * One comparable string per `(blob, partition)` pair.
 *
 * @param blob - The content key
 * @param partition - The partition value (the harness)
 * @returns A string equal exactly when the pairs are
 */
function pairId(blob: string, partition: string): string {
  return `${blob}\0${partition}`;
}

/**
 * Split a key list into batches small enough for one `IN (…)`.
 *
 * @param keys - The keys
 * @yields Batches of at most {@link KEY_BATCH_SIZE}; nothing at all when empty
 */
function* batched<T>(items: readonly T[]): Generator<readonly T[]> {
  for (let start = 0; start < items.length; start += KEY_BATCH_SIZE) {
    yield items.slice(start, start + KEY_BATCH_SIZE);
  }
}