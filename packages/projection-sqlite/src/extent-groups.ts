/**
 * The extent tier's rows, stored in groups that trees share.
 *
 * An edit anywhere mints a new tree, and nearly every row of the new tree is a row of the one
 * before it. So a tree does not own its rows: each table's rows are dealt into
 * {@link GROUPS_PER_TABLE} groups by a hash of their primary key, a group is filed once under a
 * digest of everything in it, and a tree is the list of the groups it is made of
 * (`extent_tree_groups`). Writing a tree one file away from a held one inserts the few groups that
 * file's rows fall in, and evicting a tree deletes only the groups no other tree lists.
 *
 * ## Every row is still derived, and compared by content
 *
 * Nothing here decides that a row did not change: a write is handed every row, encodes it as it
 * would bind it, and hashes it. A group is reused only when its digest says it holds exactly these
 * rows. The digest covers each value's type and length ({@link encodedText}), so NULL, `''`, `0`
 * and `'0'` never meet.
 *
 * ## What a damaged group does
 *
 * A digest names what a group was WRITTEN with. The group ledger therefore also holds its row
 * count, and the manifest how many groups the tree was made of. A tree that lists fewer groups, or
 * one with no ledger row, or whose rows do not add up to the counts, is a miss ({@link readTree}):
 * the run derives it and its write repairs it. A write counts the rows really there before it reuses
 * a group, rewriting it in place when they differ, and a group that takes a new id takes it from
 * whatever still named it. Damage that keeps every count (a value altered in place) is not detected.
 *
 * ## Order
 *
 * Groups are read back in primary-key order, whatever group a row fell in: several readers take the
 * first realization of a resource, so the order rows come back in is part of the answer.
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { STORE_BOOKKEEPING_TABLES, projectionColumnTypes, quoteIdentifier, type ExtentKey } from '@vibe-agent-toolkit/resources';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils';

import {
  EXTENT_GROUPS_TABLE,
  EXTENT_TREE_GROUPS_TABLE,
  GROUP_ID_COLUMN,
  type StoredTableSpec,
  allSpecs,
  countGroupRowsSql,
  countTreeRowsSql,
  deleteGroupRowsSql,
  extentKeyPredicate,
  groupsOfContextsSql,
  insertGroupRowSql,
  insertInto,
  selectExtentSql,
  selectGroupRowsSql,
} from './schema-sql.js';
import { decodeRow, encodeRow, type RowColumns, type SqliteResultValue, type SqliteValue } from './values.js';

/**
 * How many groups one table's rows are dealt into.
 *
 * An edit rewrites whole groups, so more groups write fewer rows per edit and cost more links per
 * tree. At 32,000 files a group holds about 130 rows. A stored group records which part it is, so a
 * store written under another number has to be cleared.
 */
const GROUPS_PER_TABLE = 256;

/** One extent-scoped row as it is bound, with the identity its primary key gives it. */
interface EncodedRow {
  readonly values: readonly SqliteValue[];
  /** {@link encodedText} of the key columns: equal exactly when the keys are, NULLs included. */
  readonly key: string;
  /** Whether a key column is NULL: such rows may repeat, as SQLite's own key would let them. */
  readonly keyHasNull: boolean;
}

/** Some of one table's rows, in order, and the digest they are filed under. */
interface RowGroup {
  readonly bucket: number;
  readonly digest: string;
  readonly rows: readonly EncodedRow[];
}

/** One extent-scoped table's statements, prepared once: see `store.ts`'s `TablePlan` on why. */
export interface ExtentTablePlan {
  readonly spec: StoredTableSpec;
  /** Each declared column paired with what it holds, in registry order. */
  readonly columns: RowColumns;
  /** Where each primary-key column is in {@link ExtentTablePlan.columns}, in key order. */
  readonly keyPositions: readonly number[];
  readonly insertRow: StatementSync;
  readonly selectTree: StatementSync;
  readonly countTree: StatementSync;
  readonly selectGroup: StatementSync;
  /** Absent for the tables with no context column. */
  readonly groupsOfContexts: StatementSync | undefined;
  readonly countRows: StatementSync;
  readonly deleteRows: StatementSync;
}

/** The extent tier's prepared statements, apart from its manifest (`extents`). */
export interface ExtentGroupTables {
  readonly plans: readonly ExtentTablePlan[];
  readonly findGroup: StatementSync;
  readonly recordGroup: StatementSync;
  readonly forgetGroup: StatementSync;
  readonly unlistedGroups: StatementSync;
  readonly linkGroup: StatementSync;
  readonly unlinkGroup: StatementSync;
  readonly unlinkTree: StatementSync;
  readonly treeGroups: StatementSync;
  readonly treeCounts: StatementSync;
}

/**
 * Prepare the extent tier's row and group statements on a connection whose schema exists.
 *
 * @param database - The connection
 * @returns The statements
 */
export function prepareExtentGroupTables(database: DatabaseSync): ExtentGroupTables {
  const groups = quoteIdentifier(EXTENT_GROUPS_TABLE);
  const links = quoteIdentifier(EXTENT_TREE_GROUPS_TABLE);
  const id = quoteIdentifier(GROUP_ID_COLUMN);
  return {
    plans: allSpecs().filter((spec) => spec.scope === 'extent').map((spec) => prepareTable(database, spec)),
    findGroup: database.prepare(`SELECT ${id} AS "id", "rowCount" FROM ${groups} WHERE "relation" = ? AND "digest" = ?`),
    // A NULL id takes the next one: the column is the table's rowid.
    recordGroup: database.prepare(`INSERT OR REPLACE INTO ${groups} (${id}, "relation", "digest", "bucket", "rowCount") VALUES (?, ?, ?, ?, ?)`),
    forgetGroup: database.prepare(`DELETE FROM ${groups} WHERE ${id} = ?`),
    unlistedGroups: database.prepare(
      `SELECT ${id} AS "id", "relation" FROM ${groups} AS g WHERE NOT EXISTS (SELECT 1 FROM ${links} AS l WHERE l.${id} = g.${id})`,
    ),
    linkGroup: database.prepare(insertInto(EXTENT_TREE_GROUPS_TABLE, STORE_BOOKKEEPING_TABLES.extentTreeGroups.columns.map(({ name }) => name))),
    unlinkGroup: database.prepare(`DELETE FROM ${links} WHERE ${id} = ?`),
    unlinkTree: database.prepare(`DELETE FROM ${links} WHERE ${extentKeyPredicate()}`),
    treeGroups: database.prepare(
      `SELECT l.${id} AS "id", g."bucket" AS "bucket" FROM ${links} AS l JOIN ${groups} AS g ON g.${id} = l.${id} WHERE l."relation" = ? AND ${extentKeyPredicate()}`,
    ),
    // A listed group whose ledger row is gone is not counted, so the tree has fewer than it was written with.
    treeCounts: database.prepare(
      `SELECT l."relation" AS "relation", COUNT(*) AS "groups", SUM(g."rowCount") AS "rows"`
      + ` FROM ${links} AS l JOIN ${groups} AS g ON g.${id} = l.${id} WHERE ${extentKeyPredicate()} GROUP BY l."relation"`,
    ),
  };
}

/** One table's statements and column positions. */
function prepareTable(database: DatabaseSync, spec: StoredTableSpec): ExtentTablePlan {
  const columns = projectionColumnTypes(spec);
  const names = columns.map(([name]) => name);
  return {
    spec,
    columns,
    keyPositions: spec.primaryKey.map((column) => declaredPosition(spec, names, column)),
    insertRow: database.prepare(insertGroupRowSql(spec)),
    selectTree: database.prepare(selectExtentSql(spec)),
    countTree: database.prepare(countTreeRowsSql(spec)),
    selectGroup: database.prepare(selectGroupRowsSql(spec)),
    groupsOfContexts: spec.contextColumn === undefined ? undefined : database.prepare(groupsOfContextsSql(spec, spec.contextColumn)),
    countRows: database.prepare(countGroupRowsSql(spec)),
    deleteRows: database.prepare(deleteGroupRowsSql(spec)),
  };
}

/**
 * Where a key column is among a table's declared columns.
 *
 * @throws TypeError When the row schema declares no such column: every row would share one key
 */
function declaredPosition(spec: StoredTableSpec, names: readonly string[], column: string): number {
  const position = names.indexOf(column);
  if (position === -1) throw new TypeError(`Table "${spec.name}" keys on "${column}", which its row schema does not declare`);
  return position;
}

/** One tree's stored rows, by table. */
export type StoredTree = ReadonlyMap<ExtentTablePlan, readonly unknown[]>;

/**
 * One tree's rows of the given tables, as stored; `undefined` when what is there does not add up to
 * what the ledger recorded, which reads as a tree never written. Called inside a transaction, after
 * the manifest named the tree.
 *
 * @param tables - The statements
 * @param key - Which root, which tree
 * @param groupCount - How many groups the manifest says it was made of
 * @param plans - The tables to read
 * @returns The stored rows by table, or `undefined` for a damaged tree
 */
export function readTree(
  tables: ExtentGroupTables,
  key: ExtentKey,
  groupCount: number,
  plans: readonly ExtentTablePlan[],
): StoredTree | undefined {
  const counts = recordedCounts(tables, key, groupCount);
  if (counts === undefined) return undefined;
  const rows = new Map<ExtentTablePlan, readonly unknown[]>();
  for (const plan of plans) {
    const stored = plan.selectTree.all(plan.spec.name, key.rootId, key.treeHash);
    if (stored.length !== (counts.get(plan.spec.name) ?? 0)) return undefined;
    rows.set(plan, stored);
  }
  return rows;
}

/**
 * How many rows of each table a tree's groups were filed with, or `undefined` when it does not list
 * the `groupCount` groups it was made of.
 */
function recordedCounts(tables: ExtentGroupTables, key: ExtentKey, groupCount: number): ReadonlyMap<unknown, number> | undefined {
  const counts = tables.treeCounts.all(key.rootId, key.treeHash);
  if (counts.reduce((total, row) => total + Number(row['groups']), 0) !== groupCount) return undefined;
  return new Map(counts.map((row) => [row['relation'], Number(row['rows'])]));
}

/**
 * Whether a tree holds every group and row it was written with: {@link readTree}'s rule, without
 * reading the rows.
 *
 * @param tables - The statements
 * @param key - Which root, which tree
 * @param groupCount - How many groups the manifest says it was made of
 * @returns Whether its rows can be kept
 */
export function treeIsWhole(tables: ExtentGroupTables, key: ExtentKey, groupCount: number): boolean {
  const counts = recordedCounts(tables, key, groupCount);
  return counts !== undefined && tables.plans.every((plan) =>
    Number(plan.countTree.get(plan.spec.name, key.rootId, key.treeHash)?.['total']) === (counts.get(plan.spec.name) ?? 0));
}

/**
 * Encode one table's rows for {@link writeTree}, each once.
 *
 * @param plan - The table
 * @param rows - Its rows
 * @returns The encoded rows, in the order given
 */
export function encodeExtentRows(plan: ExtentTablePlan, rows: readonly Readonly<Record<string, unknown>>[]): readonly EncodedRow[] {
  return rows.map((row) => {
    const values = encodeRow(plan.columns, row);
    const key = plan.keyPositions.map((position) => values[position] ?? null);
    return { values, key: encodedText(key), keyHasNull: key.includes(null) };
  });
}

/** What {@link writeTree} did. */
export interface FiledTree {
  /** How many rows were inserted. */
  readonly inserted: number;
  /** How many groups the tree is made of. */
  readonly groupCount: number;
  /** The held rows read back, by table: those of the groups the write had to file again. */
  readonly reread: StoredTree;
}

/**
 * File one tree: every table's incoming rows, with the rows the tree already holds that this write
 * does not answer for. Called under the write lock.
 *
 * Additive by context, as the port states. In a table with a context column a held row stays when
 * its context is not among `contexts`, the union the whole write names, so a table the write has no
 * rows for still loses its rows of a rewritten context. In a table without one, a held row stays
 * unless an incoming row has its key. A held group that no incoming row is dealt into, and that
 * holds no row of a named context, is listed again unread.
 *
 * @param tables - The statements
 * @param key - Which root, which tree
 * @param incoming - Every extent-scoped table's encoded rows
 * @param contexts - Every resolution context the write names
 * @param whole - Whether the tree is held with all its rows ({@link treeIsWhole}); otherwise none is kept
 * @returns What was filed
 */
export function writeTree(
  tables: ExtentGroupTables,
  key: ExtentKey,
  incoming: ReadonlyMap<ExtentTablePlan, readonly EncodedRow[]>,
  contexts: ReadonlySet<string>,
  whole: boolean,
): FiledTree {
  const kept = new Map([...incoming].map(([plan, rows]) => {
    const buckets = dealRows(rows);
    return [plan, { buckets, ...(whole ? joinHeldRows(tables, key, plan, buckets, contexts) : { untouched: [], reread: [] }) }];
  }));
  tables.unlinkTree.run(key.rootId, key.treeHash);
  let inserted = 0;
  let groupCount = 0;
  for (const [plan, { buckets, untouched }] of kept) {
    const filed = [...buckets].filter(([, rows]) => rows.length > 0).map(([bucket, rows]) => fileGroup(tables, plan, groupOf(plan, bucket, rows)));
    for (const id of [...untouched, ...filed.map((group) => group.id)]) {
      tables.linkGroup.run(key.rootId, key.treeHash, plan.spec.name, id);
      groupCount += 1;
    }
    for (const { written } of filed) inserted += written;
  }
  return { inserted, groupCount, reread: new Map([...kept].map(([plan, { reread }]) => [plan, reread])) };
}

/**
 * Put the held rows one table keeps into the buckets of the incoming ones, ahead of them: see
 * {@link writeTree}.
 *
 * @returns The groups left as they are, and every row that was read back
 */
function joinHeldRows(
  tables: ExtentGroupTables,
  key: ExtentKey,
  plan: ExtentTablePlan,
  buckets: Map<number, EncodedRow[]>,
  contexts: ReadonlySet<string>,
): { untouched: number[]; reread: unknown[] } {
  const tree = [plan.spec.name, key.rootId, key.treeHash];
  const rewritten = new Set((plan.groupsOfContexts?.all(...tree, JSON.stringify([...contexts])) ?? []).map((row) => Number(row['id'])));
  const untouched: number[] = [];
  const reread: unknown[] = [];
  for (const { id, bucket } of tables.treeGroups.all(...tree) as { id: number; bucket: number }[]) {
    const incoming = buckets.get(bucket) ?? [];
    if (incoming.length === 0 && !rewritten.has(id)) {
      untouched.push(id);
      continue;
    }
    const held = plan.selectGroup.all(id);
    for (const row of held) reread.push(row);
    buckets.set(bucket, [...keptRows(plan, held, incoming, contexts), ...incoming]);
  }
  return { untouched, reread };
}

/** The held rows of one group a write leaves in place: see {@link writeTree}. */
function keptRows(plan: ExtentTablePlan, held: readonly Record<string, unknown>[], incoming: readonly EncodedRow[], contexts: ReadonlySet<string>): readonly EncodedRow[] {
  const encoded = (rows: readonly Record<string, unknown>[]): readonly EncodedRow[] =>
    encodeExtentRows(plan, rows.map((row) => decodeRow(plan.columns, row as Record<string, SqliteResultValue>)));
  const { contextColumn } = plan.spec;
  if (contextColumn !== undefined) return encoded(held.filter((row) => !contexts.has(String(row[contextColumn]))));
  const replaced = new Set(incoming.map((row) => row.key));
  return encoded(held).filter((row) => !replaced.has(row.key));
}

/**
 * The id of the stored group holding exactly these rows, inserting it when there is none and
 * rewriting it when the rows under it are not as many as it was written with.
 */
function fileGroup(tables: ExtentGroupTables, plan: ExtentTablePlan, group: RowGroup): { id: number; written: number } {
  const { bucket, digest, rows } = group;
  const stored = tables.findGroup.get(plan.spec.name, digest);
  if (stored !== undefined && Number(stored['rowCount']) === rows.length && Number(plan.countRows.get(stored['id'] ?? null)?.['total']) === rows.length) {
    return { id: Number(stored['id']), written: 0 };
  }
  const id = Number(tables.recordGroup.run(stored?.['id'] ?? null, plan.spec.name, digest, bucket, rows.length).lastInsertRowid);
  // An id is given again once its ledger row is lost: a tree still listing it must not take these rows for its own.
  if (stored === undefined) tables.unlinkGroup.run(id);
  plan.deleteRows.run(id);
  for (const [ordinal, row] of rows.entries()) plan.insertRow.run(id, ordinal, ...row.values);
  return { id, written: rows.length };
}

/**
 * Delete every group no tree lists, rows first. Run after a write relinked or evicted trees, in the
 * same transaction.
 *
 * @param tables - The statements
 */
export function dropUnlistedGroups(tables: ExtentGroupTables): void {
  const plans = new Map(tables.plans.map((plan) => [plan.spec.name, plan]));
  for (const { id, relation } of tables.unlistedGroups.all() as { id: number; relation: string }[]) {
    plans.get(relation)?.deleteRows.run(id);
    tables.forgetGroup.run(id);
  }
}

/** Deal one table's rows into buckets by key, in the order given. */
function dealRows(rows: readonly EncodedRow[]): Map<number, EncodedRow[]> {
  const buckets = new Map<number, EncodedRow[]>();
  for (const row of rows) {
    const bucket = bucketOf(row.key);
    const into = buckets.get(bucket);
    if (into === undefined) buckets.set(bucket, [row]);
    else into.push(row);
  }
  return buckets;
}

/**
 * One bucket's rows in key order, named by their content.
 *
 * Rows of equal key keep the order they were given in: only a key holding a NULL may repeat.
 *
 * @throws TypeError When two rows share a key that holds no NULL: a bundle naming one identity twice
 */
function groupOf(plan: ExtentTablePlan, bucket: number, unordered: readonly EncodedRow[]): RowGroup {
  const rows = unordered.toSorted((left, right) => compareCodeUnits(left.key, right.key));
  for (const [index, row] of rows.entries()) {
    if (!row.keyHasNull && row.key === rows[index + 1]?.key) {
      throw new TypeError(`Two rows of "${plan.spec.name}" in one tree have the same primary key: ${row.key}`);
    }
  }
  return { bucket, digest: groupDigest(plan.spec.name, rows.map((row) => row.values)), rows };
}

/**
 * The digest a group is filed under: its table and every value of every row, in order, each row ended.
 *
 * @param relation - The table's name
 * @param rows - The rows, as bound
 * @returns SHA-256, in hex
 */
export function groupDigest(relation: string, rows: readonly (readonly SqliteValue[])[]): string {
  return createHash('sha256').update(encodedText([relation]) + rows.map((values) => `${encodedText(values)}|`).join('')).digest('hex');
}

/**
 * Bound values as one text, each with its type and, for a string, its length, so that two lists of
 * values share a text only when they are the same values: NULL, `''`, `0` and `'0'` all differ, and
 * no value can run into the next.
 */
function encodedText(values: readonly SqliteValue[]): string {
  let text = '';
  for (const value of values) {
    if (value === null) text += 'n;';
    else if (typeof value === 'string') text += `s${String(value.length)}:${value};`;
    else text += `${typeof value === 'bigint' ? 'i' : 'r'}${String(value)};`;
  }
  return text;
}

/** Which group a key's row is dealt into: 32-bit FNV-1a of its text. */
function bucketOf(key: string): number {
  let hash = 0x81_1C_9D_C5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ (key.codePointAt(index) ?? 0), 0x01_00_01_93);
  }
  return (hash >>> 0) % GROUPS_PER_TABLE;
}
