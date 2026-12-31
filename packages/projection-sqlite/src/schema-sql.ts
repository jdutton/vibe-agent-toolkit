/**
 * The DDL and the statements, built from the projection table registry.
 *
 * Nothing here opens a database. Every statement is a string, so the shape of
 * the schema — which columns exist, what they are declared as, what the key is,
 * and where the extent key is spliced in — is unit-testable without SQLite,
 * and without the `node:sqlite` version floor this package's runtime carries.
 *
 * ## An extent-scoped table has two shapes
 *
 * In the **run database** its rows lead with `storeRootId` and `storeTreeHash`,
 * in the columns *and* the primary key ({@link createTableSql}; see
 * {@link EXTENT_KEY_COLUMNS} for why they are prefixed): one tree, and a
 * statement may name them.
 *
 * In the **fact store** its rows belong to groups that trees share, and lead
 * with a group and a place in it ({@link createGroupRowTableSql}); a bookkeeping
 * table lists each tree's groups. Two trees one edit apart differ in a few rows
 * of tens of thousands, so a tree that owned its rows would store them all
 * again. `extent-groups.ts` owns that layout.
 *
 * ## A blob-scoped table and a row-set table have two shapes
 *
 * In the **run database** each is its relation as declared, every row naming its content key and, in
 * a row-set table, its variant ({@link createTableSql}, {@link createRowSetTableSql}). In the
 * **fact store** a row leads with the number its tier's ledger gave the content key or the row set,
 * and leaves those columns to that ledger row ({@link createNumberedTableSql}). The number never
 * leaves the store file.
 *
 * Blob-scoped tables get neither a tree key nor a group, because a blob fact is a pure function
 * of bytes and is shared by every tree that contains those bytes. Giving them a
 * tree key would store the same row once per tree that mentions it — the
 * re-derivation the split exists to avoid.
 *
 * ## 🪤 A nullable primary-key column does NOT make SQLite reject a duplicate
 *
 * Three tables key on a column that is legitimately nullable —
 * `resource_tags.value`, `blob_conditions.line`, and `realization_conditions`,
 * whose key carries four (`resourceId`, `sourcePath`, `sourceLine`, `sourceRef` — a
 * condition no reference provoked states none of them). SQLite permits NULL in
 * a `PRIMARY KEY` column of an ordinary rowid table, and its unique index
 * treats two NULLs as *distinct*, so two rows differing only by a NULL key
 * column both insert and neither conflicts.
 *
 * So this store never relies on a conflict clause to keep a write idempotent.
 * A blob write deletes the space it is about to fill and inserts into it (see
 * `store.ts`), which is correct whatever SQLite thinks two NULLs mean, and an
 * extent write compares keys itself, NULL equal to NULL
 * (`extent-groups.ts`). A `WITHOUT ROWID` table, by contrast, takes no NULL in
 * its key at all, so a table with a nullable key column is not one
 * ({@link createLaidOutTableSql}). The `PRIMARY KEY` is declared for
 * the index it builds and the contract it documents, not for the uniqueness it
 * cannot fully enforce here.
 */

import {
  EXTENT_KEY_COLUMNS,
  ROW_SET_ID_FIELDS,
  ROW_SET_INSTANCE_FIELDS,
  isProjectionTable,
  queryableRelationSpecs,
  STORE_BOOKKEEPING_TABLES,
  STORED_ROW_LAYOUTS,
  storedRelationSpecs,
  type BookkeepingTable,
  type DerivedTableSpec,
  type ProjectionColumnKind,
  type ProjectionColumnTypeSource,
  type ProjectionTableScope,
  type QueryableRelationSpec,
  type RowSetId,
  type StoredReduceSpec,
  type StoredRowLayout,
  type StoredRowSetSpec,
  projectionColumnTypes,
  quoteIdentifier,
} from '@vibe-agent-toolkit/resources';

/**
 * How each column kind is declared.
 *
 * SQLite's declared types are affinities rather than constraints, so these
 * choose how a value is *stored and compared* rather than what is allowed:
 *
 * - `boolean` → `INTEGER`, SQLite's only spelling for one (0 and 1).
 * - `timestamp` → `TEXT`, holding ISO-8601. Text sorts chronologically in that
 *   format and survives a round trip exactly; a numeric epoch would compare the
 *   same but read back as a number nobody can interpret without knowing the unit.
 * - `json` → `TEXT`, holding the serialized value. Never a decomposed structure:
 *   frontmatter is arbitrarily shaped, and a column per key is not a schema.
 * - `scalar` → no type at all (BLOB affinity), so SQLite keeps the class each
 *   value is bound with: `1` INTEGER, `1.0` REAL, `'1'` TEXT. Any affinity would
 *   convert one of them (`REAL` turns `1` into `1.0`, `TEXT` turns both into text).
 */
const SQLITE_TYPES: Readonly<Record<ProjectionColumnKind, string>> = {
  text: 'TEXT',
  integer: 'INTEGER',
  real: 'REAL',
  boolean: 'INTEGER',
  timestamp: 'TEXT',
  json: 'TEXT',
  scalar: '',
};

/**
 * A column a bookkeeping table must declare, by name, read from the
 * declaration and checked once at load: a renamed column fails here, naming
 * itself, rather than at the first statement on a user's store.
 *
 * @throws TypeError When the declaration has no such column
 */
function declaredColumn(table: BookkeepingTable, name: string): string {
  if (!table.columns.some((column) => column.name === name)) {
    throw new TypeError(`The bookkeeping table "${table.name}" declares no "${name}" column`);
  }
  return name;
}

/**
 * The table recording that an extent was written at all — see
 * `STORE_BOOKKEEPING_TABLES` in `resources`, which declares it.
 *
 * Without it, "this tree holds no resources" and "this tree was never scanned"
 * are the same empty result — and they are different answers, one a hit and one
 * a miss. A projection with zero rows is legal (an empty corpus, a tree whose
 * every file was excluded), so emptiness cannot stand in for absence.
 *
 * Ordering is by `usedAt` (last write or served read) and then by `rowid`, which
 * the table has because it is an ordinary rowid table, and which a use moves too
 * (the stamp is a `REPLACE`). The tie-break is not decoration: an ISO-8601
 * string has millisecond resolution and two uses inside one millisecond are
 * ordinary, so `usedAt` alone leaves the victim unspecified.
 */
export const EXTENTS_TABLE = STORE_BOOKKEEPING_TABLES.extents.name;

/** Column of every bookkeeping table holding when the row was last written. */
export const WRITTEN_AT_COLUMN = declaredColumn(
  STORE_BOOKKEEPING_TABLES.extents,
  declaredColumn(
    STORE_BOOKKEEPING_TABLES.blobKeys,
    declaredColumn(STORE_BOOKKEEPING_TABLES.rowSetKeys, declaredColumn(STORE_BOOKKEEPING_TABLES.reduceKeys, 'writtenAt')),
  ),
);

/** Column of {@link EXTENTS_TABLE} holding when the extent was last written or served: its eviction order. */
export const USED_AT_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.extents, 'usedAt');

/** Column of every tier ledger holding a member's stored rows' logical bytes (`storedRowBytes`). */
export const TIER_BYTES_COLUMN = declaredColumn(
  STORE_BOOKKEEPING_TABLES.blobKeys,
  declaredColumn(STORE_BOOKKEEPING_TABLES.rowSetKeys, declaredColumn(STORE_BOOKKEEPING_TABLES.reduceKeys, 'bytes')),
);

/**
 * The table recording, per content key, when a write last held its blob facts
 * and how many logical bytes those facts measure.
 *
 * What {@link EXTENTS_TABLE} is for the extent tier: the record of what may be
 * reclaimed and in what order. Blob rows carry no tree and no root, so an extent
 * eviction has no key to attribute them by; one row per content key gives them
 * one. `store.ts` evicts the oldest keys once the blob tier is past its budget,
 * ordered by `writtenAt` then by the key itself, never by its number; the keys
 * the writing call holds are excluded by key, never by that order.
 *
 * ⚠️ WRITE recency, not use recency: a write re-stamps every key it holds,
 * covered or not, but a run served whole from the store writes nothing, so its
 * keys age as if idle. The cheap side of the trade — evicting a key still in
 * use costs one re-derivation — against a write on every read path.
 */
export const BLOB_KEYS_TABLE = STORE_BOOKKEEPING_TABLES.blobKeys.name;

/** Column of {@link BLOB_KEYS_TABLE} holding the content key itself. */
export const BLOB_KEY_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.blobKeys, 'contentKey');

/**
 * The column numbering a content key, in {@link BLOB_KEYS_TABLE} and ahead of each of its stored rows.
 * A number is good only inside the transaction that read it: an eviction drops it, and the same key
 * comes back under another.
 */
export const BLOB_ID_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.blobKeys, 'blobId');

/**
 * The row-set tier's ledger: per row set, when a write last held it and the logical bytes of its rows
 * and of this row. What {@link BLOB_KEYS_TABLE} is for the blob tier, against its own budget; a row
 * set's presence is read from it, in the rows' transaction. It names the row set's instance by number.
 */
export const ROW_SET_KEYS_TABLE = STORE_BOOKKEEPING_TABLES.rowSetKeys.name;

/** The instances {@link ROW_SET_KEYS_TABLE} names: what of a row set's identity is alike for every file. */
export const ROW_SET_INSTANCES_TABLE = STORE_BOOKKEEPING_TABLES.rowSetInstances.name;

/** The column numbering an instance, in both tables. Good only inside the transaction that read it. */
export const INSTANCE_ID_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.rowSetKeys, declaredColumn(STORE_BOOKKEEPING_TABLES.rowSetInstances, 'instanceId'));

/**
 * The column numbering a row set, in {@link ROW_SET_KEYS_TABLE} and ahead of each of its stored rows.
 * Good only inside the transaction that read it, as {@link BLOB_ID_COLUMN} is.
 */
export const ROW_SET_ID_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.rowSetKeys, 'rowSetId');

/**
 * The reduce tier's ledger: per stored answer (`reduceKey`), the reduce, subject and anchor a
 * lookup narrows by, when a write last held it and its stored bytes (rows, calls and document).
 */
export const REDUCE_KEYS_TABLE = STORE_BOOKKEEPING_TABLES.reduceKeys.name;

/** The reduce ledger's columns a lookup narrows by, in the order its index lists them. */
export const REDUCE_LOOKUP_COLUMNS = ['reduce', 'subject', 'anchor'].map((column) => declaredColumn(STORE_BOOKKEEPING_TABLES.reduceKeys, column));

/** The reduce tier's documents, apart from the ledger so an eviction scan never reads them. */
export const REDUCE_DOCUMENTS_TABLE = STORE_BOOKKEEPING_TABLES.reduceDocuments.name;

/** The column the reduce ledger and its documents are keyed by. */
export const REDUCE_LEDGER_KEY_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.reduceKeys, declaredColumn(STORE_BOOKKEEPING_TABLES.reduceDocuments, 'reduceKey'));

/** The extent tier's group ledger: per group, its table, the digest of its rows and how many there are. */
export const EXTENT_GROUPS_TABLE = STORE_BOOKKEEPING_TABLES.extentGroups.name;

/** Which groups each stored tree is made of. */
export const EXTENT_TREE_GROUPS_TABLE = STORE_BOOKKEEPING_TABLES.extentTreeGroups.name;

/** The column naming a group, in both group tables and in every extent-scoped table's stored rows. */
export const GROUP_ID_COLUMN = declaredColumn(STORE_BOOKKEEPING_TABLES.extentGroups, declaredColumn(STORE_BOOKKEEPING_TABLES.extentTreeGroups, 'groupId'));

/** The two columns an extent-scoped table's STORED rows lead with, and their primary key. */
const GROUP_ROW_COLUMNS = leadingColumns(STORED_ROW_LAYOUTS.extent);

/** The column holding a stored row's place in its group. */
const GROUP_ORDINAL_COLUMN = placeColumn(STORED_ROW_LAYOUTS.extent, GROUP_ID_COLUMN);

/** The column holding a stored reduce row's place in its answer. */
const REDUCE_ORDINAL_COLUMN = placeColumn(STORED_ROW_LAYOUTS.reduce, REDUCE_LEDGER_KEY_COLUMN);

/** The columns a tier's stored rows lead with, in order. */
function leadingColumns(layout: StoredRowLayout): readonly string[] {
  return layout.leading.map((column) => column.name);
}

/**
 * The column holding a stored row's place among those sharing its `owner`, read from a layout that
 * leads with those two.
 *
 * @throws TypeError When the layout leads with anything else
 */
function placeColumn(layout: StoredRowLayout, owner: string): string {
  const [first, place, ...rest] = leadingColumns(layout);
  if (first !== owner || place === undefined || rest.length > 0) {
    throw new TypeError(`A stored row led by "${owner}" and a place was declared to lead with ${JSON.stringify(leadingColumns(layout))}`);
  }
  return place;
}

/**
 * The `CREATE TABLE` for one bookkeeping table, built from its declaration and
 * from nothing else: the declaration is what the shape digest hashes, so a
 * column edited there moves the store's directory and changes this DDL together.
 * Every column is `NOT NULL` but one SQLite numbers, which it never leaves null.
 *
 * @throws TypeError When a table SQLite numbers is not keyed by one INTEGER column
 */
export function createBookkeepingTableSql(table: BookkeepingTable): string {
  const numbered = table.autoIncrement ? autoIncrementColumn(table) : undefined;
  const definitions = table.columns.map((column) => (column.name === numbered
    ? `${quoteIdentifier(column.name)} INTEGER PRIMARY KEY AUTOINCREMENT`
    : `${quoteIdentifier(column.name)} ${column.type} NOT NULL`));
  if (numbered === undefined) definitions.push(`PRIMARY KEY (${quotedList(table.primaryKey)})`);
  if (table.unique.length > 0) definitions.push(`UNIQUE (${quotedList(table.unique)})`);
  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table.name)} (${definitions.join(', ')})`;
}

/**
 * The one key column of a table SQLite numbers: `AUTOINCREMENT` is legal on nothing else.
 *
 * @throws TypeError When the table is keyed otherwise
 */
function autoIncrementColumn(table: BookkeepingTable): string {
  const key = table.columns.filter((column) => table.primaryKey.includes(column.name));
  const [only] = key;
  if (key.length !== 1 || only?.type !== 'INTEGER') {
    throw new TypeError(`The bookkeeping table "${table.name}" is numbered by SQLite, so its key must be one INTEGER column`);
  }
  return only.name;
}

/** Column names, quoted, as one SQL list. */
function quotedList(columns: readonly string[]): string {
  return columns.map((column) => quoteIdentifier(column)).join(', ');
}

/** The `CREATE INDEX` statements of one bookkeeping table, from its declaration alone. */
export function createBookkeepingIndexSql(table: BookkeepingTable): readonly string[] {
  return (table.indexes ?? []).map((columns) => {
    const name = quoteIdentifier(`${table.name}_${columns.join('_')}`);
    const list = columns.map((column) => quoteIdentifier(declaredColumn(table, column))).join(', ');
    return `CREATE INDEX IF NOT EXISTS ${name} ON ${quoteIdentifier(table.name)} (${list})`;
  });
}

/**
 * A projection table, as this module needs to see it.
 *
 * Structural and row-type-free: every entry of `PROJECTION_TABLES` satisfies
 * it, and erasing `Row` is what lets one function serve all thirteen without the
 * caller reconciling thirteen different row types into a union.
 */
export interface StoredTableSpec extends ProjectionColumnTypeSource {
  /**
   * The `Projection` field these rows are carried under.
   *
   * Distinct from {@link StoredTableSpec.name}: a row bundle is keyed by this
   * (`blobReferences`) and SQL is keyed by that (`blob_references`). The
   * registry holds both, so nothing here converts one into the other.
   */
  readonly key: string;
  /** The table's snake_case name. */
  readonly name: string;
  /** Whether the table's rows are keyed by content or by tree. */
  readonly scope: ProjectionTableScope;
  /** The columns that identify a row, in comparison order. */
  readonly primaryKey: readonly string[];
  /**
   * The column naming the resolution context a row belongs to, when it has one.
   *
   * What a write partitions on — see `writeTree` in `extent-groups.ts`. Absent for
   * the three extent-scoped tables that describe the tree or an identity rather
   * than one extent's view of it, which are merged instead.
   */
  readonly contextColumn?: string | undefined;
  /**
   * For a blob-scoped table derived per `(blob, <this column>)`, the column a
   * write is scoped by with the blob — see {@link deleteBlobPartitionSql}.
   * Absent for every table one derivation produces in full.
   */
  readonly partitionColumn?: string | undefined;
}

/**
 * Every column of a stored table, in order — the extent key first when the
 * table has one.
 */
export function storedColumns(spec: StoredTableSpec): readonly string[] {
  const declared = spec.columns;
  return spec.scope === 'extent' ? [...EXTENT_KEY_COLUMNS, ...declared] : declared;
}

/** The primary key of a stored table — the extent key first when it has one. */
export function storedPrimaryKey(spec: StoredTableSpec): readonly string[] {
  const declared = spec.primaryKey;
  return spec.scope === 'extent' ? [...EXTENT_KEY_COLUMNS, ...declared] : declared;
}

/**
 * The `CREATE TABLE` for one projection table in the run database. The store's
 * are {@link createNumberedTableSql} and {@link createGroupRowTableSql}.
 *
 * `NOT NULL` is emitted for every column the row schema does not make nullable,
 * which turns an encoding bug into an immediate constraint failure rather than
 * a row that reads back with a null where the type promises a value.
 *
 * @throws TypeError When a column's Zod type has no storage representation
 *
 * @example
 * createTableSql(PROJECTION_TABLES.blobs);
 * // CREATE TABLE IF NOT EXISTS "blobs" ("contentKey" TEXT NOT NULL, … PRIMARY KEY ("contentKey"))
 */
export function createTableSql(spec: StoredTableSpec): string {
  const leading: string[] = [];
  if (spec.scope === 'extent') {
    assertNoKeyColumnClash(spec, EXTENT_KEY_COLUMNS);
    for (const column of EXTENT_KEY_COLUMNS) {
      leading.push(`${quoteIdentifier(column)} TEXT NOT NULL`);
    }
  }
  return createTable(spec.name, leading, spec, storedPrimaryKey(spec));
}

/**
 * One column's declaration, and the `CREATE TABLE` they compose into.
 *
 * Shared with {@link createDerivedTableSql} rather than copied, so a derived
 * relation's DDL cannot drift from a stored table's — the two differ only in
 * whether an extent key is prepended, and that difference is the caller's.
 *
 * @throws TypeError When a column's Zod type has no storage representation
 */
function createTable(
  name: string,
  leading: readonly string[],
  source: ProjectionColumnTypeSource,
  primaryKey: readonly string[],
): string {
  const definitions = [...leading];
  for (const [column, { kind, nullable }] of projectionColumnTypes(source)) {
    const type = SQLITE_TYPES[kind];
    // A scalar column declares no type (its values keep the class they were bound in): no word at all.
    definitions.push([quoteIdentifier(column), type, nullable ? '' : 'NOT NULL'].filter((part) => part !== '').join(' '));
  }
  const key = primaryKey.map((column) => quoteIdentifier(column)).join(', ');
  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(name)} (${definitions.join(', ')}, PRIMARY KEY (${key}))`;
}

/**
 * The `CREATE TABLE` for one relation a LENS produces.
 *
 * ## Why this is a second function and not a widened first one
 *
 * A derived relation carries **no extent key**, and that is the whole
 * difference. It could have been expressed by giving `ProjectionTableScope` a
 * third member, or by passing a stored spec with `scope: 'blob'` — and both are
 * wrong for the same reason: they would emit correct DDL while making a false
 * claim about what the rows ARE. `'blob'` says "a pure function of bytes", and
 * a lens's output is a function of bytes *and of the lens*; a third scope member
 * ripples into the store's scope-partitioned row bundles, which are what a
 * shared on-disk store persists and which derived rows must never enter.
 *
 * Taking a {@link DerivedTableSpec} — a type with no `scope` field at all —
 * makes that distinction unstatable rather than merely unstated, and the shared
 * {@link createTable} keeps the column emission single-sourced.
 *
 * @throws TypeError When a column's Zod type has no storage representation
 *
 * @example
 * createDerivedTableSql(DERIVED_TABLES.edges);
 * // CREATE TABLE IF NOT EXISTS "edges" ("src" TEXT NOT NULL, … PRIMARY KEY ("src", "refOrdinal", "contextId"))
 */
export function createDerivedTableSql(spec: DerivedTableSpec): string {
  return createTable(spec.name, [], spec, spec.primaryKey);
}

/**
 * The `CREATE TABLE` for one row-set table in the run database: its declared columns and primary key,
 * no extent key. The store's is {@link createNumberedTableSql}.
 * A row set is a pure function of its bytes and variant, shared by every tree holding the bytes,
 * as a blob fact is; its identity is its own leading key columns (`blob, variant`).
 */
export function createRowSetTableSql(spec: StoredRowSetSpec): string {
  return createTable(spec.name, [], spec, spec.primaryKey);
}

/**
 * The `CREATE TABLE` for one stored reduce relation: `reduceKey` and `rowOrdinal`, then the derived
 * relation's columns but `root`. Its key is `(reduceKey, rowOrdinal)`: a stored answer's rows in the
 * order the step wrote them.
 */
export function createStoredReduceTableSql(spec: StoredReduceSpec): string {
  return createLaidOutTableSql(spec, STORED_ROW_LAYOUTS.reduce);
}

/**
 * The `INSERT` for one stored reduce relation, one placeholder per column: `reduceKey`, `rowOrdinal`,
 * then the relation's own.
 */
export function insertStoredReduceSql(spec: StoredReduceSpec): string {
  return insertInto(spec.name, [...leadingColumns(STORED_ROW_LAYOUTS.reduce), ...spec.columns]);
}

/** The `SELECT` of one stored answer's rows of one relation, the relation's own columns, in stored order. */
export function selectStoredReduceSql(spec: StoredReduceSpec): string {
  const names = spec.columns.map((column) => quoteIdentifier(column)).join(', ');
  return `SELECT ${names} FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(REDUCE_LEDGER_KEY_COLUMN)} = ? ORDER BY ${quoteIdentifier(REDUCE_ORDINAL_COLUMN)}`;
}

/** The `DELETE` of one stored answer's rows of one relation. */
export function deleteStoredReduceSql(spec: StoredReduceSpec): string {
  return `DELETE FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(REDUCE_LEDGER_KEY_COLUMN)} = ?`;
}

/** The `INSERT` for one row-set table of the run database, one placeholder per declared column. */
export function insertRowSetSql(spec: StoredRowSetSpec): string {
  return insertInto(spec.name, spec.columns);
}

/** A table whose stored rows carry the number their tier's ledger gave their member: a content key, or a row set. */
type NumberedTable = StoredTableSpec | StoredRowSetSpec;

/** How one tier numbers its members. */
interface NumberedTier {
  readonly ledger: BookkeepingTable;
  /** The number's column, in the ledger and ahead of each stored row. */
  readonly number: string;
  readonly layout: StoredRowLayout;
}

/** The blob tier's numbering. */
const BLOB_TIER: NumberedTier = { ledger: STORE_BOOKKEEPING_TABLES.blobKeys, number: BLOB_ID_COLUMN, layout: STORED_ROW_LAYOUTS.blob };

/** The row-set tier's numbering. */
const ROW_SET_TIER: NumberedTier = { ledger: STORE_BOOKKEEPING_TABLES.rowSetKeys, number: ROW_SET_ID_COLUMN, layout: STORED_ROW_LAYOUTS.rowSet };

/**
 * The numbering of a table's tier.
 *
 * @throws TypeError When its tier numbers nothing
 */
function numberedTierOf(spec: NumberedTable): NumberedTier {
  if ('instance' in spec) return ROW_SET_TIER;
  if (spec.scope !== 'blob') throw new TypeError(`Table "${spec.name}" is ${spec.scope}-scoped, and no ledger numbers its rows`);
  return BLOB_TIER;
}

/** Those of a numbered table's columns its stored rows hold, in order: all but the ones its ledger row does. */
function heldInRows({ layout }: NumberedTier, columns: readonly string[]): readonly string[] {
  return columns.filter((column) => !Object.hasOwn(layout.inLedger, column));
}

/** A stored row's columns as the file holds them: the member's number, then the relation's own. */
function numberedRowColumns(spec: NumberedTable): readonly string[] {
  const tier = numberedTierOf(spec);
  return [tier.number, ...heldInRows(tier, spec.columns)];
}

/**
 * The `CREATE TABLE` for one numbered table as the fact store holds it: the member's number in place
 * of the columns its ledger row holds, keyed by that number and the rest of the relation's key, so a
 * member's rows lie together.
 *
 * @throws TypeError When a declared column takes the number's name, the table's tier numbers nothing,
 *   or a blob table does not name its content key by exactly one column ({@link blobKeyColumn})
 */
export function createNumberedTableSql(spec: NumberedTable): string {
  if (!('instance' in spec)) blobKeyColumn(spec);
  return createLaidOutTableSql(spec, numberedTierOf(spec).layout);
}

/** The `INSERT` of one stored row: the member's number, then {@link numberedRowTypes}' columns. */
export function insertNumberedRowSql(spec: NumberedTable): string {
  return insertInto(spec.name, numberedRowColumns(spec));
}

/** The columns {@link insertNumberedRowSql} binds after the number, with what each holds. */
export function numberedRowTypes(spec: NumberedTable): ReturnType<typeof projectionColumnTypes> {
  return projectionColumnTypes({ ...spec, columns: heldInRows(numberedTierOf(spec), spec.columns) });
}

/**
 * The `DELETE` of some members' rows of one table, by number: what a replace clears and an eviction reclaims.
 *
 * @throws RangeError When `memberCount` is not a positive integer
 */
export function deleteNumberedRowsSql(spec: NumberedTable, memberCount: number): string {
  return `DELETE FROM ${quoteIdentifier(spec.name)} WHERE ${memberInPredicate(quoteIdentifier(numberedTierOf(spec).number), memberCount)}`;
}

/**
 * The `SELECT` of one row set's rows of one table, every declared column, in primary-key order.
 * Bound by name ({@link STORED_ROW_SET_PARAMETERS}): each column the stored row leaves out is the
 * caller's own value for it, answered back, so a reader gets whole rows and never the number.
 */
export function selectStoredRowSetSql(spec: StoredRowSetSpec): string {
  const given = Object.entries(ROW_SET_TIER.layout.inLedger).map(([column, ledgerColumn]) => `$${ledgerColumn} AS ${quoteIdentifier(column)}`);
  const own = heldInRows(ROW_SET_TIER, spec.columns).map((column) => quoteIdentifier(column));
  const order = heldInRows(ROW_SET_TIER, spec.primaryKey);
  return `SELECT ${[...given, ...own].join(', ')} FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(ROW_SET_ID_COLUMN)} = $${ROW_SET_ID_COLUMN}`
    + (order.length === 0 ? '' : ` ORDER BY ${quotedList(order)}`);
}

/** The ledger columns {@link selectStoredRowSetSql} binds beside the number, each by its own name. */
export const STORED_ROW_SET_PARAMETERS: readonly string[] = Object.values(ROW_SET_TIER.layout.inLedger)
  .map((column) => declaredColumn(ROW_SET_TIER.ledger, column));

/** Where a row set's ledger row `k`, or its instance `i`, holds one field of its identity. */
function identityColumn(field: keyof RowSetId): string {
  const ofInstance = (ROW_SET_INSTANCE_FIELDS as readonly string[]).includes(field);
  const table = ofInstance ? STORE_BOOKKEEPING_TABLES.rowSetInstances : STORE_BOOKKEEPING_TABLES.rowSetKeys;
  return `${ofInstance ? 'i' : 'k'}.${quoteIdentifier(declaredColumn(table, field))}`;
}

/**
 * The lookup of an instance's number, bound as {@link ROW_SET_INSTANCE_FIELDS}.
 *
 * @param schema - The schema the store is open or attached under
 */
export function selectInstanceNumberSql(schema: string): string {
  return selectNumberSql(schema, STORE_BOOKKEEPING_TABLES.rowSetInstances, INSTANCE_ID_COLUMN, named);
}

/** The ledger's columns that tell the row sets of one instance apart, in the order {@link selectRowSetNumbersSql} is given them. */
export const ROW_SET_MEMBER_COLUMNS: readonly string[] = STORE_BOOKKEEPING_TABLES.rowSetKeys.unique.filter((column) => column !== INSTANCE_ID_COLUMN);

/**
 * The lookup of the numbers of one instance's row sets, however many: `instanceId` and `members` bound by name, the
 * members one JSON array holding, for each row set, an array of its {@link ROW_SET_MEMBER_COLUMNS}. It answers a row for
 * each one the ledger holds: its place in the array (`at`), and its number.
 *
 * @param schema - The schema the store is open or attached under
 */
export function selectRowSetNumbersSql(schema: string): string {
  return `SELECT json_each."key" AS "at", k.${quoteIdentifier(ROW_SET_ID_COLUMN)}${fromMembers(schema)}`;
}

/** Stamps every one of those row sets the ledger holds, `writtenAt` bound by name beside them. */
export function restampRowSetsSql(): string {
  const [table, number, stamp] = [ROW_SET_KEYS_TABLE, ROW_SET_ID_COLUMN, WRITTEN_AT_COLUMN].map((name) => quoteIdentifier(name));
  return `UPDATE ${String(table)} SET ${String(stamp)} = ${named(WRITTEN_AT_COLUMN)} WHERE ${String(number)} IN (SELECT k.${String(number)}${fromMembers('main')})`;
}

function fromMembers(schema: string): string {
  const members = ROW_SET_MEMBER_COLUMNS.map((column, at) => ` AND k.${quoteIdentifier(column)} = json_each."value" ->> ${String(at)}`);
  return ` FROM json_each(${named('members')}) CROSS JOIN ${quoteIdentifier(schema)}.${quoteIdentifier(ROW_SET_KEYS_TABLE)} AS k`
    + ` ON k.${quoteIdentifier(INSTANCE_ID_COLUMN)} = ${named(INSTANCE_ID_COLUMN)}${members.join('')}`;
}

/**
 * What the ledger lacks of the row sets one instance reads as one variant, and each row those it holds have in `spec`: one
 * statement, however many content keys. It answers nothing of a row set that is held and has no row.
 *
 * @param spec - A table of the instance that has a row for few of its row sets
 * @returns The `SELECT`: `asked`, the content key; `missing`, 1 for one the ledger lacks; and the row's columns.
 *   `instanceId`, `variant` and `contentKeys`, one JSON array, are bound by name
 */
export function selectMissingOrRowSql(spec: StoredRowSetSpec): string {
  const [key, number] = ['json_each."value"', quoteIdentifier(ROW_SET_ID_COLUMN)];
  const columns = spec.columns.map((column) => `${joinedColumn(spec, column)} AS ${quoteIdentifier(column)}`);
  return `SELECT ${key} AS "asked", k.${number} IS NULL AS "missing", ${columns.join(', ')} FROM json_each(${named('contentKeys')})`
    + ` LEFT JOIN ${quoteIdentifier(ROW_SET_KEYS_TABLE)} AS k ON k.${quoteIdentifier(INSTANCE_ID_COLUMN)} = ${named(INSTANCE_ID_COLUMN)} AND k."contentKey" = ${key} AND k."variant" = ${named('variant')}`
    + ` LEFT JOIN ${quoteIdentifier(spec.name)} AS n ON n.${number} = k.${number}`
    + ` WHERE k.${number} IS NULL OR n.${number} IS NOT NULL`;
}

/** The placeholder binding a column's value by the column's name. */
export function named(column: string): string {
  return `$${column}`;
}

/** The number of the one row of a table whose identity columns equal the bound values, each at its column's placeholder. */
export function selectNumberSql(schema: string, { name, unique }: BookkeepingTable, number: string, placeholderOf: (column: string) => string): string {
  return `SELECT ${quoteIdentifier(number)} FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)}`
    + ' WHERE ' + unique.map((column) => `${quoteIdentifier(column)} = ${placeholderOf(column)}`).join(' AND ');
}

/**
 * Record one row of a table that numbers its rows, each value bound by its column's name: a new row,
 * or the one it has updated in place, its number kept.
 *
 * @param table - The table
 * @param number - Its number column, which the statement answers
 * @param updated - The columns a row it has takes from the new one
 * @returns The statement
 */
export function recordNumberedSql(table: BookkeepingTable, number: string, updated: readonly string[]): string {
  const columns = [...new Set([...table.unique, ...updated])];
  return `INSERT INTO ${quoteIdentifier(table.name)} (${columns.map((column) => quoteIdentifier(column)).join(', ')}) VALUES (${columns.map((column) => named(column)).join(', ')})`
    + ` ON CONFLICT (${table.unique.map((column) => quoteIdentifier(column)).join(', ')}) DO UPDATE SET `
    + updated.map((column) => `${quoteIdentifier(column)} = excluded.${quoteIdentifier(column)}`).join(', ')
    + ` RETURNING ${quoteIdentifier(number)}`;
}

/** Forgets one instance, its number bound by {@link INSTANCE_ID_COLUMN}, once no ledger row names it: found by searching the ledger. */
export const FORGET_UNNAMED_INSTANCE_SQL = `DELETE FROM ${quoteIdentifier(ROW_SET_INSTANCES_TABLE)} WHERE ${quoteIdentifier(INSTANCE_ID_COLUMN)} = ${named(INSTANCE_ID_COLUMN)}`
  + ` AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(ROW_SET_KEYS_TABLE)} WHERE ${quoteIdentifier(INSTANCE_ID_COLUMN)} = ${named(INSTANCE_ID_COLUMN)})`;

/**
 * The ledger's rows `k` joined to one numbered table's stored rows `n` by number: the one way a
 * statement reaches stored rows and the columns the ledger holds for them. It joins every member of
 * the tier: a caller narrows `k` to its own. Both are searched, never
 * scanned (the plans case of `row-set-numbers.integration.test.ts`). SQLite plans a plain join alike
 * today; `CROSS JOIN`, which it never reorders, keeps the ledger first without resting on that.
 *
 * @param spec - The table
 * @param schema - The schema the store is open or attached under
 * @returns The `FROM` terms, ending in the join's `ON` condition
 */
export function numberedJoinSql(spec: NumberedTable, schema: string): string {
  const tier = numberedTierOf(spec);
  const store = quoteIdentifier(schema);
  const number = quoteIdentifier(tier.number);
  return `${store}.${quoteIdentifier(tier.ledger.name)} AS k CROSS JOIN ${store}.${quoteIdentifier(spec.name)} AS n`
    + ` ON n.${number} = k.${number}`;
}

/** Where {@link numberedJoinSql} holds a column of the relation: the ledger row for one the stored row leaves out, else the row. */
export function joinedColumn(spec: NumberedTable, column: string): string {
  const { inLedger } = numberedTierOf(spec).layout;
  const held = Object.hasOwn(inLedger, column) ? inLedger[column] : undefined;
  return held === undefined ? `n.${quoteIdentifier(column)}` : `k.${quoteIdentifier(held)}`;
}

/** The `INSERT` for one relation a lens produces. */
export function insertDerivedSql(spec: DerivedTableSpec): string {
  return insertInto(spec.name, spec.columns);
}

/**
 * The `INSERT` for one projection table, with one placeholder per stored column.
 *
 * Positional placeholders rather than named ones: the column order is the
 * registry's, and binding an array in that same order means the two orders
 * cannot drift the way a name-to-value map lets them.
 *
 *
 * @example
 * insertSql(PROJECTION_TABLES.roots);
 * // INSERT INTO "roots" ("rootId", "treeHash", "id", "path") VALUES (?, ?, ?, ?)
 */
export function insertSql(spec: StoredTableSpec): string {
  return insertInto(spec.name, storedColumns(spec));
}

/** The `INSERT` for a named table over a named column list. */
export function insertInto(name: string, columns: readonly string[]): string {
  const placeholders = columns.map(() => '?').join(', ');
  const names = columns.map((column) => quoteIdentifier(column)).join(', ');
  return `INSERT INTO ${quoteIdentifier(name)} (${names}) VALUES (${placeholders})`;
}

/**
 * The `CREATE TABLE` for one extent-scoped table as the fact store holds it: rows of groups, not of
 * trees (`extent-groups.ts`). Keyed by group and place in it, so a group's rows lie together; the
 * row's own primary key is held to by the writer, which orders and compares by it.
 *
 * @throws TypeError When a declared column takes a group column's name
 */
export function createGroupRowTableSql(spec: StoredTableSpec): string {
  return createLaidOutTableSql(spec, STORED_ROW_LAYOUTS.extent);
}

/**
 * The `CREATE TABLE` for one stored table: its relation, laid out as its tier declares. A table one
 * of whose stored key columns may be null keeps its rowid (`StoredRowLayout.withoutRowid`), read off
 * its row schema.
 *
 * @throws TypeError When a declared column takes a leading column's name
 */
function createLaidOutTableSql(spec: LaidOutTable, layout: StoredRowLayout): string {
  const leading = leadingColumns(layout);
  assertNoKeyColumnClash(spec, leading);
  const stored = (column: string): boolean => !Object.hasOwn(layout.inLedger, column);
  const definitions = layout.leading.map((column) => `${quoteIdentifier(column.name)} ${column.type} NOT NULL`);
  const key = layout.key === 'leading' ? leading : [...leading, ...spec.primaryKey.filter((column) => stored(column))];
  const source = { ...spec, columns: spec.columns.filter((column) => stored(column)) };
  const table = createTable(spec.name, definitions, source, key);
  const nullInKey = projectionColumnTypes(source).some(([column, { nullable }]) => nullable && key.includes(column));
  return layout.withoutRowid && !nullInKey ? `${table} WITHOUT ROWID` : table;
}

/** What a stored table's DDL needs of the relation it holds. */
type LaidOutTable = ProjectionColumnTypeSource & Pick<StoredTableSpec, 'name' | 'primaryKey'>;

/** The `INSERT` of one stored group row: group, place, then the declared columns. */
export function insertGroupRowSql(spec: StoredTableSpec): string {
  return insertInto(spec.name, [...GROUP_ROW_COLUMNS, ...spec.columns]);
}

/** How many rows one table holds for one tree, bound as {@link selectExtentSql} is. */
export function countTreeRowsSql(spec: StoredTableSpec): string {
  return `SELECT COUNT(*) AS "total" FROM ${treeRowsSql(spec)}`;
}

/** The groups of one tree holding a row of the contexts in a JSON array, bound as {@link selectExtentSql} is and then that array. */
export function groupsOfContextsSql(spec: StoredTableSpec, contextColumn: string): string {
  return `SELECT DISTINCT l.${quoteIdentifier(GROUP_ID_COLUMN)} AS "id" FROM ${treeRowsSql(spec)}`
    + ` AND r.${quoteIdentifier(contextColumn)} IN (SELECT value FROM json_each(?))`;
}

/** One table's rows of one group, in the order they were filed. */
export function selectGroupRowsSql(spec: StoredTableSpec): string {
  return `SELECT ${spec.columns.map((name) => quoteIdentifier(name)).join(', ')} FROM ${quoteIdentifier(spec.name)}`
    + ` WHERE ${quoteIdentifier(GROUP_ID_COLUMN)} = ? ORDER BY ${quoteIdentifier(GROUP_ORDINAL_COLUMN)}`;
}

/** How many rows one table holds under one group. */
export function countGroupRowsSql(spec: StoredTableSpec): string {
  return `SELECT COUNT(*) AS "total" FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(GROUP_ID_COLUMN)} = ?`;
}

/** The `DELETE` of one table's rows of one group. */
export function deleteGroupRowsSql(spec: StoredTableSpec): string {
  return `DELETE FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(GROUP_ID_COLUMN)} = ?`;
}

/**
 * The `SELECT` that reads one extent-scoped table back for one tree, in primary-key order, bound as
 * `(table name, rootId, treeHash)`.
 *
 * The order is stated because the groups a row can be in have none, and it is part of the answer:
 * several readers take the first realization of a resource. Rows of equal key (one holding a NULL)
 * share a group and keep their order in it.
 */
export function selectExtentSql(spec: StoredTableSpec): string {
  const column = (name: string): string => `r.${quoteIdentifier(name)}`;
  return `SELECT ${spec.columns.map((name) => column(name)).join(', ')} FROM ${treeRowsSql(spec)}`
    + ` ORDER BY ${[...spec.primaryKey, GROUP_ORDINAL_COLUMN].map((name) => column(name)).join(', ')}`;
}

/**
 * One table's rows `r` of one tree through its links `l`. The `CROSS JOIN` makes SQLite walk the
 * tree's groups and look each up, never scan the table for them.
 */
function treeRowsSql(spec: StoredTableSpec): string {
  const id = quoteIdentifier(GROUP_ID_COLUMN);
  return `${quoteIdentifier(EXTENT_TREE_GROUPS_TABLE)} AS l CROSS JOIN ${quoteIdentifier(spec.name)} AS r ON r.${id} = l.${id}`
    + ` WHERE l."relation" = ? AND ${extentKeyPredicate()}`;
}

/**
 * The `SELECT` that reads one blob-scoped table back for a set of content keys: whole rows, never the
 * number, by content key and then by the rest of the table's primary key.
 *
 * The order is stated because the stored rows lie in the order their keys were numbered, which is
 * the order the store was filled in.
 *
 * @throws RangeError When `keyCount` is not a positive integer — an `IN ()` with
 *   no members is a SQLite syntax error, so an empty batch must be skipped by
 *   the caller rather than compiled into a statement that cannot parse
 */
export function selectBlobFactsSql(spec: StoredTableSpec, keyCount: number): string {
  return blobFactsSql(spec, keyCount, '');
}

/**
 * {@link selectBlobFactsSql}, keeping only the rows whose `column` holds one of
 * `valueCount` bound values (bound after the keys).
 *
 * @throws RangeError When `keyCount` or `valueCount` is not a positive integer
 */
export function selectBlobFactsWhereSql(spec: StoredTableSpec, keyCount: number, column: string, valueCount: number): string {
  return blobFactsSql(spec, keyCount, ` AND ${memberInPredicate(joinedColumn(spec, column), valueCount)}`);
}

/** {@link selectBlobFactsSql}'s statement, its rows narrowed by `also` as well. */
function blobFactsSql(spec: StoredTableSpec, keyCount: number, also: string): string {
  const names = spec.columns.map((column) => `${joinedColumn(spec, column)} AS ${quoteIdentifier(column)}`).join(', ');
  const keys = memberInPredicate(`k.${quoteIdentifier(BLOB_KEY_COLUMN)}`, keyCount);
  return `SELECT ${names} FROM ${numberedJoinSql(spec, 'main')} WHERE ${keys}${also}`
    + ` ORDER BY ${spec.primaryKey.map((column) => joinedColumn(spec, column)).join(', ')}`;
}

/**
 * The `DELETE` that removes one partitioned blob-scoped table's rows for ONE
 * `(blob's number, partition)` pair, what a write clears in a table whose rows are
 * derived per pair, so a run that did not derive a pair leaves it alone.
 *
 * @throws TypeError When the table declares no partition column
 */
export function deleteBlobPartitionSql(spec: StoredTableSpec): string {
  return `DELETE FROM ${quoteIdentifier(spec.name)} WHERE ${blobPartitionPredicate(spec)}`;
}

/**
 * The `SELECT` of one partitioned blob-scoped table's stored rows for ONE
 * `(blob's number, partition)` pair, every column the file holds, the number
 * included: what a write measures before {@link deleteBlobPartitionSql} clears
 * the pair, so the key's recorded bytes lose exactly what the delete takes. A
 * prefix of the table's primary key.
 *
 * @throws TypeError When the table declares no partition column
 */
export function selectBlobPartitionSql(spec: StoredTableSpec): string {
  return `SELECT ${quotedList(numberedRowColumns(spec))} FROM ${quoteIdentifier(spec.name)} WHERE ${blobPartitionPredicate(spec)}`;
}

/**
 * `<number> = ? AND <partition column> = ?` for a partitioned blob table.
 *
 * @throws TypeError When the table declares no partition column
 */
function blobPartitionPredicate(spec: StoredTableSpec): string {
  if (spec.partitionColumn === undefined) {
    throw new TypeError(`Table "${spec.name}" declares no partition column to scope a statement by`);
  }
  return `${quoteIdentifier(BLOB_ID_COLUMN)} = ? AND ${quoteIdentifier(spec.partitionColumn)} = ?`;
}

/**
 * The column a blob-scoped table joins to `blobs.contentKey` through.
 *
 * It is the one column its stored rows leave to the ledger (`STORED_ROW_LAYOUTS.blob.inLedger`):
 * `contentKey` on `blobs` itself and `blob` on every table that hangs off it. A table declaring both
 * would have the second dropped from its stored rows and answered with the first's value.
 *
 * @throws TypeError When the table's tier numbers nothing, or it declares none of those columns or several
 */
export function blobKeyColumn(spec: StoredTableSpec): string {
  const { inLedger } = numberedTierOf(spec).layout;
  const [only, ...others] = spec.columns.filter((column) => Object.hasOwn(inLedger, column));
  if (only === undefined || others.length > 0) {
    throw new TypeError(`Table "${spec.name}" must name its content key by one column, and declares ${JSON.stringify(only === undefined ? [] : [only, ...others])}`);
  }
  return only;
}

/**
 * Refuse a table that declares a column of its own by the name of one put ahead
 * of it: the extent key's, a stored group row's, or a row set's number.
 *
 * SQLite would reject the `CREATE TABLE` with `duplicate column name`, which
 * names the column but not the reason — and the reason matters, because the
 * repair is never "drop one of them": the two are different facts (see
 * {@link EXTENT_KEY_COLUMNS}). A new table taking one of these names
 * should fail here, saying so.
 *
 * @throws TypeError When a declared column collides with a leading column
 */
function assertNoKeyColumnClash(spec: LaidOutTable, leading: readonly string[]): void {
  const clash = spec.columns.find((column) => leading.includes(column));
  if (clash !== undefined) {
    throw new TypeError(
      `Table "${spec.name}" declares a column named "${clash}", which the store puts ahead of every row`,
    );
  }
}

/** `storeRootId = ? AND storeTreeHash = ?`, in the order {@link EXTENT_KEY_COLUMNS} declares. */
export function extentKeyPredicate(): string {
  return EXTENT_KEY_COLUMNS.map((column) => `${quoteIdentifier(column)} = ?`).join(' AND ');
}

/**
 * `<column> IN (?, ...)`.
 *
 * @param column - The column, as the statement spells it
 * @param count - How many values are bound
 * @throws RangeError When `count` is not a positive integer
 */
function memberInPredicate(column: string, count: number): string {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`A statement over ${column} needs at least one value, got ${count}`);
  }
  return `${column} IN (${Array.from({ length: count }, () => '?').join(', ')})`;
}

/**
 * The `SELECT` of which of a set of content keys the blob ledger
 * ({@link BLOB_KEYS_TABLE}) tracks: a read's presence, never a decoded row.
 *
 * @throws RangeError When `keyCount` is not a positive integer
 */
export function selectBlobKeysPresentSql(keyCount: number): string {
  const column = quoteIdentifier(BLOB_KEY_COLUMN);
  return `SELECT ${column} FROM ${quoteIdentifier(BLOB_KEYS_TABLE)} WHERE ${memberInPredicate(column, keyCount)}`;
}

/** The bytes a tier's ledger records in all: one pass and no sort, unlike {@link tierPastBudgetSql}'s. NULL for an empty ledger. */
export function tierBytesSql(ledger: BookkeepingTable): string {
  return `SELECT SUM(${quoteIdentifier(TIER_BYTES_COLUMN)}) AS "bytes" FROM ${quoteIdentifier(ledger.name)}`;
}

/**
 * The members of one stored tier past a number of bytes, which an eviction binds below the tier's budget: the one eviction statement of every
 * byte-budgeted tier.
 *
 * The members the calling write holds are named by `member`, the one ledger column that is unique to
 * each, bound as one JSON array and read through `json_each`, and are never selected; their bytes
 * count first. The rest follow newest first (`writtenAt`, then the tie-break below), and one goes once
 * the running sum of recorded bytes up to and including it passes `bytes`. Bound as
 * `$held` (the JSON) and `$bytes`, each used twice.
 *
 * By name and not by place in the order: a store restored from a runner whose clock ran ahead
 * holds `writtenAt` values later than this write's stamp, so the newest rows are not always the
 * write's own. The running sum only grows, so the kept members are exactly a newest prefix: one
 * cut, never a knapsack. Never a pass over the stored rows.
 *
 * Two passes over the ledger: the first sums it by stamp, to find the stamp the cut falls in, and the second sorts
 * that stamp's members and the older ones, which all go. Nearly all of a ledger is newer, and sorting it with the
 * tie-break's columns in every row was most of what choosing them cost (3.7 s against 0.6 s, of 1,400,100 row sets).
 *
 * Each comes with its stamp and its bytes, and in the order of the ledger's index and not of its age: they are deleted
 * over several transactions, and a page of the index that many of them share is then written in one of them, not in each.
 *
 * A whole write shares one stamp, so when part of a write goes, the tie-break alone picks which. A
 * ledger that numbers its rows breaks it by identity, so the pick does not follow the order they were
 * filed in, nor the number, which says nothing of recency: a re-stamp keeps it. For the row-set tier
 * that is every field, its instance's read beside each ledger row, and a ledger row whose instance is
 * gone is a member like any other. A ledger with no number gives a
 * re-stamped row a new `rowid`, so its latest row stays.
 *
 * ⛔ The membership is a `CASE` condition, never a value: a value must tell a miss from NULL, which
 * can cost a walk of every held member for each unheld one.
 *
 * @param ledger - The tier's ledger
 * @param member - The column naming a member
 * @throws TypeError When the ledger declares no such column
 */
export function tierPastBudgetSql(ledger: BookkeepingTable, member: string): string {
  const name = quoteIdentifier(declaredColumn(ledger, member));
  const bytes = quoteIdentifier(TIER_BYTES_COLUMN);
  const writtenAt = quoteIdentifier(WRITTEN_AT_COLUMN);
  const ofRowSets = ledger.name === ROW_SET_KEYS_TABLE;
  const identity = ofRowSets ? ROW_SET_ID_FIELDS.map((field) => identityColumn(field)) : ledger.unique.map((column) => `k.${quoteIdentifier(column)}`);
  const ties = ledger.autoIncrement ? identity : ['k."rowid" DESC'];
  const number = quoteIdentifier(INSTANCE_ID_COLUMN);
  const instances = ofRowSets ? ` LEFT JOIN ${quoteIdentifier(ROW_SET_INSTANCES_TABLE)} AS i ON i.${number} = k.${number}` : '';
  const place = [...ledger.unique, member].map((column) => quoteIdentifier(column));
  const isFree = `CASE WHEN ${name} IN (SELECT "value" FROM json_each($held)) THEN 0 ELSE 1 END`;
  return `WITH "stamps" AS (SELECT ${isFree} AS "free", ${writtenAt}, SUM(${bytes}) AS "own" FROM ${quoteIdentifier(ledger.name)} GROUP BY 1, 2),`
    + ` "cut" AS MATERIALIZED (SELECT ${writtenAt}, "through" - "own" AS "before"`
    + ` FROM (SELECT *, SUM("own") OVER (ORDER BY "free", ${writtenAt} DESC) AS "through" FROM "stamps")`
    + ` WHERE "free" AND "through" > $bytes ORDER BY ${writtenAt} DESC LIMIT 1)`
    + ` SELECT ${name}, ${writtenAt}, ${bytes} FROM (SELECT k.*, "cut"."before" + SUM(k.${bytes}) OVER (ORDER BY k.${writtenAt} DESC, ${ties.join(', ')}`
    + ' ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS "running"'
    + ` FROM "cut" CROSS JOIN ${quoteIdentifier(ledger.name)} AS k${instances}`
    + ` WHERE k.${writtenAt} <= "cut".${writtenAt} AND ${isFree}`
    + `) WHERE "running" > $bytes ORDER BY ${place.join(', ')}`;
}

/** Every projection table, in registry order, as this module sees them. */
export function allSpecs(): readonly StoredTableSpec[] {
  return storedRelationSpecs().filter((spec) => isProjectionTable(spec));
}

/**
 * One relation a statement can name, as the run database and the compile probe create it: its
 * spec, its DDL, its `INSERT`, and whether its rows lead with the extent key.
 */
export interface QueryableRelation {
  /** The projection table's, row-set table's or derived relation's registry entry. */
  readonly spec: QueryableRelationSpec;
  /** `CREATE TABLE IF NOT EXISTS`, in today's shape. */
  readonly createSql: string;
  /** One placeholder per stored column, the extent key first when {@link extentKeyed}. */
  readonly insertSql: string;
  /** Whether each row binds `storeRootId` and `storeTreeHash` ahead of its own columns. */
  readonly extentKeyed: boolean;
}

/**
 * Every relation a statement can name — every projection table, then every row-set table, then
 * every derived relation — and nothing else: no `extents`, `blob_keys` or `row_set_keys`, nor any
 * other of the fact store's bookkeeping.
 *
 * 🔑 Read off `queryableRelationSpecs()` — the one list the planner and the SQL gate read too —
 * and the ONE source the compile probe and hydration create tables from, so the probe holds exactly
 * what hydration can create, and a statement naming anything else (`SELECT * FROM extents`)
 * refuses at preflight rather than after a population. Each spec's `kind` decides its DDL, as the
 * planner reads it too.
 */
export function queryableSpecs(): readonly QueryableRelation[] {
  return queryableRelationSpecs().map((spec): QueryableRelation => {
    switch (spec.kind) {
      case 'projection': {
        return { spec, createSql: createTableSql(spec), insertSql: insertSql(spec), extentKeyed: spec.scope === 'extent' };
      }
      case 'rowSet': {
        return { spec, createSql: createRowSetTableSql(spec), insertSql: insertRowSetSql(spec), extentKeyed: false };
      }
      case 'derived': {
        return { spec, createSql: createDerivedTableSql(spec), insertSql: insertDerivedSql(spec), extentKeyed: false };
      }
    }
  });
}
