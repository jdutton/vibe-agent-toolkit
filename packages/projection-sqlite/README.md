# @vibe-agent-toolkit/projection-sqlite

A SQLite-backed `FactStore` for VAT's resource projection, on Node's
built-in `node:sqlite` in WAL mode, and the in-memory run database a run's SQL
runs on.

## Install

```bash
npm install @vibe-agent-toolkit/projection-sqlite
```

Separate from `@vibe-agent-toolkit/resources` because a storage backend is a
choice the consumer makes, not something the projection layer assumes. Choosing
this one costs almost nothing: `node:sqlite` ships with Node, so there is no
binary, no WASM module, no extension to seed and nothing to download — which is
why the VAT CLI now selects it **by default**, with `VAT_PROJECTION_STORE=off`
(or `VAT_CACHE=0` for every VAT cache) as the way back to re-deriving each run.

**Requires Node >= 22.16.0** — `node:sqlite` was added in 22.5.0 behind
`--experimental-sqlite`, and 22.13.0 is the first 22.x where it loads without that
flag; 22.16.0 is the first 22.x with `StatementSync.columns()`, which
`RunDatabase.columns()` needs to name a query's result columns even
when it selects no row (absent on 22.15.1, present on 22.16.0 — measured). That is now
the whole toolkit's floor, and this package is the reason: the CLI depends on it
outright and `vat resources query|check` build their run database from it on
every run, so Node 22.0–22.12 could not run those commands while the manifests
still claimed to support them. This package keeps its own declaration because
the requirement is intrinsic here — this is the code that imports `node:sqlite`
— not because it differs any more. The module needs no flag from the Node 24 line
onward, but **unflagged is not silent** — it still emits one
`ExperimentalWarning` per process there, as it does on Node 22 (verified on
24.13.1). This package deliberately does not suppress it. A caller that enables
this backend *by default* must filter that one warning by name at its own
boundary, or every invocation prints it.

> 🪤 Bun's runtime has no `node:sqlite` (it ships `bun:sqlite`, a different API).
> Nothing in VAT executes under Bun, but importing this package into a Bun
> *application* will not work.

## Usage

```typescript
import { ALL_EXTENT_REQUEST, type Projection, splitProjectionByScope } from '@vibe-agent-toolkit/resources';
import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  openSqliteFactStore,
} from '@vibe-agent-toolkit/projection-sqlite';

// Every budget is required: one per byte-budgeted tier.
const store = openSqliteFactStore({
  blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
  rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  onTierPastBudget: (tier) => console.warn(`one run holds more than the ${tier} budget`),
});

// What your scan made, the id of its root, and the git tree it read.
declare const projection: Projection;
declare const rootId: string;
declare const treeHash: string;

const { blobs, extent } = splitProjectionByScope(projection);
// Nothing was read first, so nothing is covered: every held key is written.
await store.writeBlobFacts({ rows: blobs, coveredAtRead: [], narrowAtRead: [], settledAtRead: [] });
await store.writeExtent({ rootId, treeHash }, extent);

// Every table; a caller that reads fewer names them, and the rest are never decoded.
const cached = await store.readExtent({ rootId, treeHash }, ALL_EXTENT_REQUEST);
if (cached === undefined) {
  // never scanned — populate it
}

await store.close();
```

SQL never runs on the fact store: it is one database shared by every root on
the machine, and a statement carries no key predicate. It runs on a run
database, hydrated with exactly the relations a run names — each with the run's
own rows, inserted in canonical order (`compareRows`) — and gone when closed:

```typescript
import { hydrateRunDatabase } from '@vibe-agent-toolkit/projection-sqlite';

const [root] = projection.roots;
if (root === undefined) throw new Error('A projection with no root row has no id to file rows under.');
const database = hydrateRunDatabase({
  rootId: root.id,
  relations: new Map([['blobs', { rows: projection.blobs }]]),
});
const rows = database.query('SELECT COUNT(*) AS n FROM blobs');
await database.close();
```

The relations are a `Map`, so a whole `Projection` is not assignable: a relation
absent from it is absent from the database, and a statement reaching one is
refused. The database holds no `extents`, `blob_keys`, `row_set_instances` or `row_set_keys`. Every statement passes
the gate in `sql-gate.ts` first: one statement, a query, every placeholder
bound, nothing attached, and — read off its `EXPLAIN` program — no schema
table, no virtual table but the four JSON walkers, and no connection-state
function. Each `EXPLAIN` is counted as `statement.explained`: four when a handle
opens (the JSON walkers' pointers on that connection), one per gated call.

## What it stores, and where

The store holds four tiers. The projection tables split in two, by the `scope`
each declares in `PROJECTION_TABLES`; the row-set tables (`ROW_SET_TABLES`) are
the third, and the stored reduce answers (`storedReduceSpecs()`) the fourth:

| scope | tables | keyed by | lifetime |
|---|---|---|---|
| `blob` | `blobs`, `blob_references`, `blob_sections`, `blob_conditions`, `harness_blob_facts`, `harness_blob_imports`, `skill_text_facts`, `skill_text_matches` | content key, held once in the `blob_keys` ledger: a stored row leads with that ledger row's number in place of the content key, and the number never leaves the store file. The two harness tables are additionally partitioned by `harness`: a write clears exactly the `(blob, harness)` pairs it carries, but a read selects by content key alone and returns every harness's rows for it, since these rows are derived only for what one tree's harness reaches; narrowing to one harness happens in memory (`harnessFactsIndex`), not in the SQL | bounded by the `blob_keys` ledger, a pure function of the bytes, shared by every tree containing them, and retained while its key is among the newest whose recorded bytes fit `blobTierBudgetBytes` |
| `extent` | the other nine, `claude_rule_patterns` among them | `(storeRootId, storeTreeHash)`, through groups of rows that trees share (below) | while the tree is among the most recently used of its root |
| row set | `data__files` (the `data` instance's head table: one row per stored row set), `data__documents`, `data__nodes`, `data__conditions`, and the `ts` instance's `ts__files` (its head), `ts__imports`, `ts__import_names`, `ts__exports` | a row set, `(contentKey, instance, variant, parametersDigest, codeDigest, tablesDigest, runtimeDigest, mapsBelowDigest)` (the digests are empty for `data` and `ts`), its content key and variant held once in the `row_set_keys` ledger and the rest once for each instance in `row_set_instances`: a stored row leads with that ledger row's number in place of `blob` and `variant`, and the instance is the table's own. The number never leaves the store file | bounded by the `row_set_keys` ledger — like a blob fact, a pure function of the bytes (read as that variant) and shared by every tree containing them, retained while its row set is among the newest whose recorded bytes fit `rowSetTierBudgetBytes` |
| reduce | `stored_ts_import_targets`, `stored_ts_program_files`, `stored_ts_import_conditions`, and `reduce_documents` for the calls and document of every stored answer | an answer's `reduceKey`, then a row's place in the answer | bounded by the `reduce_keys` ledger: retained while its answer is among the newest whose recorded bytes (rows, calls and document) fit `reduceTierBudgetBytes` |

A tree does not own its extent-scoped rows. Each table's rows are dealt into 256
groups by their primary key; `extent_groups` files a group once, under a digest
of every value in it, with its row count; `extent_tree_groups` lists the groups a
tree is made of, and `extents` records how many there were. A write derives and encodes every row of its tree and inserts
only the groups no tree holds yet, so two trees one edit apart share nearly
everything. A write to a tree already held adds or replaces the contexts it
names, and reads back only the groups its own rows fall in and those holding a row
of a context it names. Rows are read back in
primary-key order. A tree that lists fewer groups than it was made of, lists one
`extent_groups` does not hold, or, in a table the read asks for, has more or fewer rows than those
groups record reads as a miss, and the write that follows files it whole. A value altered in
place, the counts unchanged, is not detected. The tables serve one access pattern, a whole tree by its key: a
consumer that filters on any other column (a path, a directory, a content key, a
resource kind) gets a full table scan, and would have to bring its own indexes.

The database lives at
`<vatCacheNamespaceRoot()>/projection-<shape digest>/projection.db`. The
namespace is the VAT version and moves on every release, and on nothing else:
within one version a change to VAT's code or its resolved dependencies is not
seen, and a developer clears the cache (`vat cache clear`) when they want a
cold one. The shape digest is derived from
the row schemas themselves, so a schema edit lands in a different file rather
than being read back as rows this build would misinterpret. There is no version
number and no migration — the old directory goes cold, and only the OS temporary
directory purge reclaims a directory this build no longer opens.

## Eviction: the most recently used few trees per root

A write keeps the three most recently used trees of the root it is writing
and drops the rest, rows and all, **inside its own transaction**. A write and a
served read are both a use, so reverting to a tree after a few edits serves it
rather than re-deriving it. The read's stamp is best-effort: under contention it
is skipped, never waited for. That is not
tidiness: the extent key is a whole-repository tree hash, so any edit anywhere
mints a new tree, and one far from the others (another branch, a large merge)
shares little with them.

- The cost is amortized and bounded: the write that adds an extent removes one,
  deleting the groups no kept tree lists, found through an index. No background
  process, no command that surprises an operator with a big bill.
- The tree being written can never be the victim — it is by construction the most
  recently used one — so `vat build`'s second phase still reads what its first
  phase wrote.
- A concurrent read cannot be torn. Reads run under `BEGIN DEFERRED`, and in WAL
  a reader stays on the snapshot it opened with.
- Retention is **per root**. Two projects share one namespace, and a global age
  ordering would let a busy repository evict a quiet one's only extent.

The store is created with `auto_vacuum = INCREMENTAL` and runs
`PRAGMA incremental_vacuum` after a prune that freed anything, so the file
shrinks rather than merely stopping its growth. The vacuum runs after the write has
committed, so when another connection's lock refuses it the write throws although
its rows are filed. The mode is set only on a file that does not have it: setting
it takes the write lock, and an open must not wait for another run's write. A
store created before that
pragma shipped keeps `auto_vacuum = NONE` — its freed pages go to the freelist
and are reused, so it stops growing but never shrinks.

**Blob-scoped rows are evicted on their own clock, never with an extent.** They
are a pure function of bytes and are shared by every tree and root containing
those bytes, so they cannot be attributed to one extent without a scan that could
race another process between its `writeBlobFacts` and its `writeExtent`. Instead
a `blob_keys` ledger records, for each content key, when a write last held it
and how many bytes its rows store (`storedRowBytes` over the encoded values, the
key's number included and the content key not, kept exact as pairs are replaced
and added). A write keeps the newest keys whose
bytes fit `blobTierBudgetBytes` and evicts the rest once it has committed;
the keys the write itself holds are never evicted, whatever their size or
timestamps (they are excluded by key). Keys sharing one `writtenAt` go by content key, so
among those the order they were filed in decides nothing. The
option is required: the CLI passes `DEFAULT_BLOB_TIER_BUDGET_BYTES`,
about 130 MB of database pages for the blob tier by a measured
ratio that is not a bound (it is on the constant). The budget is **global**, because a blob fact has no root:
every repository on the machine shares it.

**Row sets are evicted the same way, against a budget of their own.** The
`row_set_keys` ledger records, for each row set (its content key,
its variant and the number of its instance's row in `row_set_instances`), when a write last held it and
the `storedRowBytes` of its stored rows and of the ledger row itself, so a row set with no rows is
bounded too. A
`writeRowSets` that leaves more than `rowSetTierBudgetBytes` keeps the newest row sets whose
bytes fit nine tenths of it and evicts the rest, never one the write holds, and
answers how many it evicted; an
evicted row set leaves every table of its instance together with its ledger row,
and an instance's row leaves with its last one.
Each tier sums its own ledger on every write and runs the one eviction statement
(`tierPastBudgetSql`), which reads the ledger twice and sorts the part that goes, only when the sum is over its budget. It evicts down to
nine tenths of the budget, so that a full tier does not evict on every write; a run that holds more than the budget by itself
does choose again on each of its writes, and finds nothing to evict.
**No eviction of blob facts, row sets or reduce answers, and no write of row sets, is one long transaction.** The ledger is read outside the write lock, and the victims go
in transactions of a few megabytes each, as a write's row sets are filed and re-stamped by a bounded number and size at a time.
Another run that wants to write waits for one of them and not for all, and a run killed between two leaves a sound store that is
only over its budget. An eviction that meets another run's lock leaves the rest to the next write. Two runs that
write at once can each evict what only the other holds; a run whose rows are gone derives them again. A write of blob facts, of an
extent or of reduce answers is still one transaction, however much it holds. Row sets sharing one `writtenAt` go by identity, so
among those the order they were filed in decides nothing. The option is required:
the CLI passes `DEFAULT_ROW_SET_TIER_BUDGET_BYTES`, over twice what one run over a
large repository was measured to hold; the constant's comment has what an eviction costs at it, in time and under the write lock.

**Stored reduce answers have a third budget.** The `reduce_keys` ledger records
when a write last held each answer and the bytes of its rows, calls and document;
`writeReduces` evicts past `reduceTierBudgetBytes` the same way. The option is
required: the CLI passes `DEFAULT_REDUCE_TIER_BUDGET_BYTES`.

Every budget is global, and filling one tier evicts nothing from another. A write whose run holds more
of a tier than its budget by itself keeps it all and tells `onTierPastBudget` the tier (`'blob'`, `'rowSet'`
or `'reduce'`), which is required as the budgets are: a later write that holds less then evicts some of it.

The file is therefore bounded by **three** byte budgets plus the extent tier's
retention, not by one. The 130 MB figure is the blob tier's alone; a full
row-set tier adds from 350 to about 900 MB of pages beyond it, the most when most rows are of maps that found nothing in a
file, by measured ratios that are not a bound either. The reduce tier's budget is in logical bytes
too, and their size on disk is not measured.

## When the store fails

`storeFaultOf(error, databasePath)` reads what a store call threw: `moment` (a
lock, or the machine), `readOnly` (a file or directory this user may not write),
`full` (no room on the disk), `defect` (a call only VAT can get wrong), `damaged`
(the file's bytes), `suspect` (a lost table or a broken constraint, which a wrong
statement raises too), `lock` (the lock file beside the store), or nothing for an
error that is not the store's. This package throws; going on without the store is the caller's decision,
and `vat` always takes it. For the rows it cannot do without a file, it opens a second store in a
`directory` of its own, with every budget at `Number.MAX_SAFE_INTEGER`, and deletes the directory.

`projection.db.lock` says who has the store open: every connection holds it shared
from before its open until after its close. `markLostStore` leaves
`projection.db.damaged` beside a store that failed as `damaged` or `suspect`, and
deletes nothing. `openSqliteFactStore` settles a store that is marked, or that it
finds damaged itself, once it holds the lock alone. It replaces a damaged one and
tells `onDiscard` why. It checks a `suspect` one first (`integrity_check` and a
trial write), and keeps it, telling `onSound` why it was marked, when nothing is
wrong with it. While the store is open anywhere it throws instead.

## Traps this package exists to have already solved

- **`busy_timeout` is set before `journal_mode = WAL`** — the WAL switch takes a
  brief exclusive lock and a connection with no busy handler installed fails it.
- **…and the busy handler does not cover all of that statement.** Measured: four
  processes opening a fresh store at once produced `database is locked` from the
  WAL switch with a 5,000 ms timeout already set. WAL is a persistent property of
  the *file*, so the switch is check-then-retry and a losing racer usually finds
  the mode already changed. All the tries together wait no longer than the one
  busy timeout.
- **Reads run in an explicit `BEGIN DEFERRED`.** Reading nine tables in
  autocommit is nine read transactions, which is exactly the torn read this
  store promises cannot happen. It also fixes a staleness failure that is
  entirely silent: a connection doing only autocommit reads was measured
  returning an *empty* store 200,000 times while another process committed 500
  transactions to it, no error, exit 0 on both sides.
- **Statements are prepared once and reused**, for the same reason.
- **Writes replace their key range rather than relying on a conflict clause.**
  Three tables key on a legitimately nullable column, and SQLite's unique index
  treats two NULLs as distinct — so `ON CONFLICT DO NOTHING` would silently
  accumulate duplicates of exactly those rows.

## License

MIT
