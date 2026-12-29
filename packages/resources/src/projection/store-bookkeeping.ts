/**
 * The store's own bookkeeping tables, declared as data: what a backend records
 * beside the projection rows to tell a written extent from an unwritten one and
 * to evict each tier.
 *
 * Declared here, in `resources`, and not as DDL in the backend, because their
 * shape is part of what a stored projection IS: a store whose `blob_keys` lacks
 * a column this build writes cannot be read by it. {@link shapeDigestOf} hashes
 * this declaration, the row layouts ({@link STORED_ROW_LAYOUTS}) and the byte measure
 * ({@link BLOB_BYTE_MEASURE}) beside
 * every stored relation (`storedRelationSpecs()`), so editing a bookkeeping column, a layout or a
 * measure constant moves the store to another directory, exactly as editing a row schema does.
 * The SQLite backend builds the `CREATE TABLE` for each from this declaration
 * and from nothing else.
 *
 * Every column is `NOT NULL`, and the backend emits that for each, but a number SQLite assigns
 * (`autoIncrement`): SQLite never leaves that one null, and declares it by its own spelling.
 */

import { ROW_SET_INSTANCE_FIELDS, type RowSetId } from './row-set-id.js';

/** A bookkeeping column's storage type: the two SQLite affinities these tables use. */
export type BookkeepingColumnType = 'TEXT' | 'INTEGER';

/** One bookkeeping column. */
export interface BookkeepingColumn {
  readonly name: string;
  readonly type: BookkeepingColumnType;
}

/**
 * One bookkeeping table: its name, its columns in order, its primary key and, when a lookup needs
 * one, its secondary indexes (each a column list, in order). The property is absent from a table
 * with none, so a table declared without indexes reads as it always did.
 */
export interface BookkeepingTable {
  readonly name: string;
  readonly columns: readonly BookkeepingColumn[];
  readonly primaryKey: readonly string[];
  /**
   * Whether the primary key, one INTEGER column, is a number SQLite assigns and never assigns
   * twice, even after its row is deleted (`AUTOINCREMENT`).
   */
  readonly autoIncrement: boolean;
  /** The columns no two rows may share beside the primary key, in order; empty when the primary key is the identity. */
  readonly unique: readonly string[];
  readonly indexes?: readonly (readonly string[])[];
}

/**
 * How one tier's fact rows are laid out in the store, beside the relation they hold. The backend
 * builds each tier's `CREATE TABLE` from this and {@link shapeDigestOf} hashes it, so a layout change
 * opens a new store directory and never meets rows of the old one.
 */
export interface StoredRowLayout {
  /** Columns put ahead of a row's own, each `NOT NULL`, in order. */
  readonly leading: readonly BookkeepingColumn[];
  /** Columns of the relation the stored row leaves out, each to the column of the tier's ledger row that holds it. */
  readonly inLedger: Readonly<Record<string, string>>;
  /** Whether the key is the leading columns alone, or those and then the relation's own key columns that are stored. */
  readonly key: 'leading' | 'leading-then-own';
  /**
   * Whether the rows are kept in the key's own B-tree, with no hidden rowid and no second copy of the
   * key. SQLite takes no null in such a key, so a table whose row schema makes a stored key column
   * nullable keeps its rowid whatever this says.
   */
  readonly withoutRowid: boolean;
}

/** The layout of every stored tier: total, so a tier without one does not compile. */
export type StoredRowLayouts = Readonly<Record<'blob' | 'extent' | 'rowSet' | 'reduce', StoredRowLayout>>;

/**
 * The bookkeeping tables, by role: the extent ledger, the two tables its trees share rows through, one ledger per stored tier, the instances the row-set ledger names, and the reduce
 * tier's documents, kept apart from its ledger so an eviction scan never reads them. A record type
 * rather than an interface so `Object.values` of it is typed: every consumer that walks the tables
 * walks this one list.
 */
export type StoreBookkeepingTables = Readonly<
  Record<'extents' | 'extentGroups' | 'extentTreeGroups' | 'blobKeys' | 'rowSetInstances' | 'rowSetKeys' | 'reduceKeys' | 'reduceDocuments', BookkeepingTable>
>;

/**
 * The columns naming which tree an extent-scoped row was observed in.
 *
 * Order matters: they lead both the column list and the primary key of every
 * extent-scoped table of the run database, of `extents` and of
 * `extent_tree_groups`, so `WHERE storeRootId = ? AND storeTreeHash = ?` is a
 * prefix of the key's own index.
 *
 * 🪤 **Prefixed, and not simply `rootId`, because `resolution_contexts` already
 * declares a `rootId`** — SQLite rejects the `CREATE TABLE` outright, which is
 * how this was found. The two columns are genuinely different facts: a
 * projection may be federated over several roots, so a row's own `rootId` names
 * which of those roots the row belongs to, while this names the whole snapshot
 * the store filed the projection under.
 */
export const EXTENT_KEY_COLUMNS = ['storeRootId', 'storeTreeHash'] as const;

/**
 * One value as a backend binds it to storage, after its encoder: what
 * `node:sqlite` accepts and returns. A boolean is already 0 or 1, an instant
 * an ISO-8601 string, a JSON value its serialized text.
 */
export type EncodedStoreValue = null | number | bigint | string | Uint8Array;

/**
 * The byte measure's constants, as data: what each kind of encoded value counts
 * as. A byte array counts its length, which has no constant.
 *
 * {@link shapeDigestOf} hashes this beside the bookkeeping tables, because
 * `blob_keys.bytes` is recorded in this unit: a store written under one measure
 * and budgeted under another would sum two units, so changing a constant moves
 * the store to another directory.
 */
export interface BlobByteMeasure {
  /** What a null counts as. */
  readonly nullBytes: number;
  /** What a number or bigint counts as. */
  readonly numberBytes: number;
  /** The encoding a string's length is counted in. */
  readonly stringEncoding: 'utf8' | 'utf16le';
}

/**
 * The byte measure {@link storedRowBytes} applies: a null is 0, a number or bigint
 * 8 (SQLite's widest integer and its real are eight bytes), a string its UTF-8
 * length. Shared by both stored tiers; the name is the blob tier's, where it
 * began.
 */
export const BLOB_BYTE_MEASURE: BlobByteMeasure = { nullBytes: 0, numberBytes: 8, stringEncoding: 'utf8' };

/**
 * The logical bytes of one stored row: each value measured by
 * {@link BLOB_BYTE_MEASURE} (a string's UTF-8 length, 8 for a number or bigint,
 * 0 for null) or, for a byte array, its length, summed over the row's values.
 *
 * The unit of both stored tiers' byte budgets (`blob_keys.bytes`,
 * `row_set_keys.bytes`). Logical, not file bytes: page and index overhead are
 * out of the count, and a backend's default budget is set from a measured ratio
 * of the two. Measured over ENCODED values, so a row read back from storage
 * measures exactly what the row written did, which is what keeps each ledger
 * equal to the measure of what it counts: a tier's stored rows, and in `row_set_keys` the ledger row
 * too ({@link rowSetKeyRowBytes}).
 *
 * @param values - The row's encoded values, in any order
 * @returns The row's logical bytes
 */
export function storedRowBytes(values: Iterable<EncodedStoreValue>): number {
  let bytes = 0;
  for (const value of values) bytes += valueBytes(value);
  return bytes;
}

/**
 * One encoded value's logical bytes — see {@link storedRowBytes}.
 *
 * @param value - The encoded value
 * @returns Its bytes
 */
function valueBytes(value: EncodedStoreValue): number {
  if (value === null) return BLOB_BYTE_MEASURE.nullBytes;
  if (typeof value === 'string') return Buffer.byteLength(value, BLOB_BYTE_MEASURE.stringEncoding);
  if (typeof value === 'number' || typeof value === 'bigint') return BLOB_BYTE_MEASURE.numberBytes;
  return value.byteLength;
}

/**
 * The logical bytes of one row set's own ledger row, which `row_set_keys.bytes` counts with those of
 * its stored rows: a row set with no rows still costs its key. Every column the ledger declares is
 * counted; its numbers measure alike whatever they are.
 *
 * @param id - The row set
 * @param writtenAt - The row's stamp; every stamp has one length, so a re-stamp changes no bytes
 * @returns The ledger row's bytes, by {@link storedRowBytes}
 * @throws TypeError When the ledger declares a text column a row set gives no value for
 */
export function rowSetKeyRowBytes({ contentKey, variant }: RowSetId, writtenAt: string): number {
  const texts = new Map([[CONTENT_KEY.name, contentKey], [VARIANT.name, variant], [WRITTEN_AT.name, writtenAt]]);
  return storedRowBytes(STORE_BOOKKEEPING_TABLES.rowSetKeys.columns.map(({ name, type }) => {
    const value = type === 'INTEGER' ? 0 : texts.get(name);
    if (value === undefined) throw new TypeError(`A row set's ledger row has no value for "${name}"`);
    return value;
  }));
}

/** The column a ledger stamps on a write; the tier ledgers order eviction by it. */
const WRITTEN_AT: BookkeepingColumn = { name: 'writtenAt', type: 'TEXT' };

/** The column `extents` orders eviction by: stamped on a write and on every served read. */
const USED_AT: BookkeepingColumn = { name: 'usedAt', type: 'TEXT' };

/** The column a tier's ledger records a member's logical bytes in ({@link storedRowBytes}): its stored rows', and a row set's ledger row's. */
const BYTES: BookkeepingColumn = { name: 'bytes', type: 'INTEGER' };

/** The column naming a content key, in both tier ledgers. */
const CONTENT_KEY: BookkeepingColumn = { name: 'contentKey', type: 'TEXT' };

/** The column numbering a content key, in the blob ledger and ahead of each of its stored rows. */
const BLOB_ID: BookkeepingColumn = { name: 'blobId', type: 'INTEGER' };

/** The column numbering a row set, in its ledger and ahead of each of its stored rows. */
const ROW_SET_ID: BookkeepingColumn = { name: 'rowSetId', type: 'INTEGER' };

/** The column numbering a row set's instance, in the instances table and in each of its ledger rows. */
const INSTANCE_ID: BookkeepingColumn = { name: 'instanceId', type: 'INTEGER' };

/** The column naming how an instance read the bytes. */
const VARIANT: BookkeepingColumn = { name: 'variant', type: 'TEXT' };

/** The column a stored reduce row set is filed under, in the ledger, its documents and its rows. */
const REDUCE_KEY: BookkeepingColumn = { name: 'reduceKey', type: 'TEXT' };

/**
 * The column that keeps a stored subject's rows in the order the step wrote them: a row's index in
 * its relation's list. Not `ordinal`, which some of the relations carry as a column of their own.
 */
const REDUCE_ORDINAL: BookkeepingColumn = { name: 'rowOrdinal', type: 'INTEGER' };

/** The column naming a group of extent-scoped rows, in both group tables. */
const GROUP_ID: BookkeepingColumn = { name: 'groupId', type: 'INTEGER' };

/** The column naming the extent-scoped table a group's rows are in, in both group tables. */
const RELATION: BookkeepingColumn = { name: 'relation', type: 'TEXT' };

/**
 * The bookkeeping tables.
 *
 * - `extents` records that an extent was written at all: without it "this tree
 *   holds no resources" and "this tree was never scanned" are the same empty
 *   result. `usedAt` (ISO-8601, stamped by a write and by a served read) orders
 *   a root's trees for eviction, least recently used first, `rowid` breaking the
 *   tie; `writtenAt` stays the last write's stamp. `groupCount` is how many groups the tree was
 *   made of when written: a tree that lists fewer is damaged, and reads as never written.
 * - `extent_groups` and `extent_tree_groups` are how trees share their rows: the extent-scoped rows
 *   are stored in groups, `extent_groups` holds each group's table (`relation`), the digest of its
 *   rows, which part of the table it is (`bucket`) and how many rows there are (`rowCount`, checked before a group is reused or a tree served), and
 *   `extent_tree_groups` lists the groups each tree is made of. A group no tree lists is deleted.
 * - `blob_keys` records, per content key, when a write last held it and the
 *   logical bytes its stored rows measure (`storedRowBytes`, summed over every
 *   blob-scoped row of the key). The blob tier is evicted by those bytes against
 *   a byte budget, newest kept first. `blobId` is the number its stored rows carry in place of the
 *   content key. It means nothing outside this file: it is read and used inside one transaction and
 *   orders nothing. It is never assigned twice, as defence in depth: a write clears a number's rows
 *   before it files its own under it.
 * - `row_set_instances` holds the part of a row set's identity that is its instance's
 *   (`ROW_SET_INSTANCE_FIELDS`), once for each instance with a row set, under a number its ledger rows
 *   carry: a digest repeated for every file would be most of the store. Its rows are in no budget;
 *   one leaves with the last ledger row naming it.
 * - `row_set_keys` is the row-set tier's own ledger, the same record per row set
 *   (`contentKey`, its instance's number and `variant`: with `row_set_instances`, every field of a
 *   `RowSetId`, never a hash of them), against its own budget, which its own bytes count towards
 *   ({@link rowSetKeyRowBytes}). Unique by the instance first, so an instance's rows are found by
 *   its number alone. Presence is read from it;
 *   one ledger per tier, so a large data corpus never evicts blob facts. `rowSetId` is the number its
 *   stored rows carry in place of the content key and the variant (the instance is the table's own),
 *   on `blobId`'s terms. Every read and join matches the whole identity too, so no row left behind could be
 *   read as another row set's even if a number were assigned twice.
 * - `reduce_keys` is the reduce tier's ledger: one row per stored subject answer, under the digest
 *   of its reduce, subject, anchor and recorded calls (`reduceKey`, `reduceKeyOf`), with the subject
 *   and the anchor that narrow a lookup and
 *   the logical bytes of its rows, document and calls. `reduce_documents` holds the calls and the
 *   document apart from it.
 */
export const STORE_BOOKKEEPING_TABLES: StoreBookkeepingTables = {
  extents: {
    name: 'extents',
    columns: [...EXTENT_KEY_COLUMNS.map((name) => ({ name, type: 'TEXT' as const })), WRITTEN_AT, USED_AT, { name: 'groupCount', type: 'INTEGER' }],
    primaryKey: [...EXTENT_KEY_COLUMNS],
    autoIncrement: false,
    unique: [],
  },
  extentGroups: {
    name: 'extent_groups',
    columns: [GROUP_ID, RELATION, { name: 'digest', type: 'TEXT' }, { name: 'bucket', type: 'INTEGER' }, { name: 'rowCount', type: 'INTEGER' }],
    primaryKey: [GROUP_ID.name],
    autoIncrement: false,
    unique: [],
    indexes: [[RELATION.name, 'digest']],
  },
  extentTreeGroups: {
    name: 'extent_tree_groups',
    columns: [...EXTENT_KEY_COLUMNS.map((name) => ({ name, type: 'TEXT' as const })), RELATION, GROUP_ID],
    primaryKey: [...EXTENT_KEY_COLUMNS, RELATION.name, GROUP_ID.name],
    autoIncrement: false,
    unique: [],
    indexes: [[GROUP_ID.name]],
  },
  blobKeys: {
    name: 'blob_keys',
    columns: [BLOB_ID, CONTENT_KEY, WRITTEN_AT, BYTES],
    primaryKey: [BLOB_ID.name],
    autoIncrement: true,
    unique: [CONTENT_KEY.name],
  },
  rowSetInstances: {
    name: 'row_set_instances',
    columns: [INSTANCE_ID, ...ROW_SET_INSTANCE_FIELDS.map((name) => ({ name, type: 'TEXT' as const }))],
    primaryKey: [INSTANCE_ID.name],
    autoIncrement: true,
    unique: [...ROW_SET_INSTANCE_FIELDS],
  },
  rowSetKeys: {
    name: 'row_set_keys',
    columns: [ROW_SET_ID, INSTANCE_ID, CONTENT_KEY, VARIANT, WRITTEN_AT, BYTES],
    primaryKey: [ROW_SET_ID.name],
    autoIncrement: true,
    unique: [INSTANCE_ID.name, CONTENT_KEY.name, VARIANT.name],
  },
  reduceKeys: {
    name: 'reduce_keys',
    columns: [
      REDUCE_KEY,
      { name: 'reduce', type: 'TEXT' },
      { name: 'subject', type: 'TEXT' },
      { name: 'anchor', type: 'TEXT' },
      WRITTEN_AT,
      BYTES,
    ],
    primaryKey: [REDUCE_KEY.name],
    autoIncrement: false,
    unique: [],
    indexes: [['reduce', 'subject', 'anchor', WRITTEN_AT.name]],
  },
  reduceDocuments: {
    name: 'reduce_documents',
    columns: [REDUCE_KEY, { name: 'calls', type: 'TEXT' }, { name: 'document', type: 'TEXT' }],
    primaryKey: [REDUCE_KEY.name],
    autoIncrement: false,
    unique: [],
  },
};

/** The column holding an extent-scoped row's place in its group. */
const GROUP_ORDINAL: BookkeepingColumn = { name: 'groupOrdinal', type: 'INTEGER' };

/**
 * The declared layouts.
 *
 * - `blob`: the ledger's number in place of the content key, which every row of a key would repeat:
 *   `contentKey` in `blobs`, `blob` in the tables that hang off it.
 * - `extent`: rows of groups that trees share, keyed by group and place in it.
 * - `rowSet`: the ledger's number in place of the content key and the variant, which every row of a
 *   row set would repeat.
 * - `reduce`: rows of one stored answer, keyed by the answer and their place in it.
 */
export const STORED_ROW_LAYOUTS: StoredRowLayouts = {
  blob: { leading: [BLOB_ID], inLedger: { contentKey: CONTENT_KEY.name, blob: CONTENT_KEY.name }, key: 'leading-then-own', withoutRowid: true },
  extent: { leading: [GROUP_ID, GROUP_ORDINAL], inLedger: {}, key: 'leading', withoutRowid: true },
  rowSet: { leading: [ROW_SET_ID], inLedger: { blob: CONTENT_KEY.name, variant: VARIANT.name }, key: 'leading-then-own', withoutRowid: true },
  reduce: { leading: [REDUCE_KEY, REDUCE_ORDINAL], inLedger: {}, key: 'leading', withoutRowid: false },
};
