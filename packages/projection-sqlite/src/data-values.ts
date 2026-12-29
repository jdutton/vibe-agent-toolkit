/**
 * The derived `data__values` relation, defined once, as SQL over two others: every routed path
 * joined to the nodes of its row set that no later sibling shadows.
 *
 * The last occurrence of a key wins (the fact layer's one meaning of a duplicate key): a node the
 * extractor marked `shadowed`, itself or through an ancestor, has no row, so `{"a": {"x": 1}, "a":
 * {"y": 2}}` answers `/a` and `/a/y`, never `/a/x`. The relation's key `(root, path, variant,
 * doc, pointer)` is unique as stored text too: the extractor refuses a key holding a lone surrogate
 * (`DATA_LONE_SURROGATE`), the one way two distinct JavaScript keys encode to one UTF-8 string.
 *
 * Every run that answers SQL hydrates a run database, store on or off, so this one statement serves
 * them all and no JavaScript derivation stands beside it.
 */

import { DERIVED_TABLES, quoteIdentifier, ROW_SET_TABLES, type RowSetId, type RowSetInstanceField, type StoredRowSetSpec } from '@vibe-agent-toolkit/resources';

import { INSTANCE_ID_COLUMN, joinedColumn, named, numberedJoinSql, ROW_SET_ID_COLUMN, ROW_SET_KEYS_TABLE } from './schema-sql.js';

/**
 * Where a row-set table is: the run database's own, or the store's, attached under a schema name. The store's are the
 * run's by their ledger numbers (`held`, one JSON array), or by the number of the one instance they are all of (`instanceId`).
 */
export type RowsAt = { readonly in: 'run' } | { readonly in: 'store'; readonly schema: string; readonly givenBy: 'numbers' | 'instance' };

/** The columns a row takes from its route, for `data__values` and a map's tables alike. They lead the relation's key. */
export const ROUTE_COLUMNS: ReadonlySet<string> = new Set(['root', 'path', 'variant']);

/**
 * A node's pointer as SQLite must compare it to order rows as `compareRows` does. SQLite compares
 * UTF-8 bytes and `compareRows` UTF-16 code units; they differ only where a character past U+FFFF
 * (lead bytes F0 to F4) meets one of U+E000 to U+FFFF (lead bytes EE and EF), which code units order
 * the other way. Moving those two lead bytes past F4 makes the byte order the code-unit order; `EE`
 * and `EF` occur in UTF-8 only as lead bytes, so nothing else moves.
 */
function pointerOrder(pointer: string): string {
  return `replace(replace(${pointer}, CAST(x'EE' AS TEXT), CAST(x'F5' AS TEXT)), CAST(x'EF' AS TEXT), CAST(x'F6' AS TEXT))`;
}

/**
 * The statement that fills `main.data__values` from `main.data__routes` and the nodes: each `facts`
 * route's row set, unshadowed, in `compareRows` order, so the relation scans as an inserted one does.
 * The routes are read first (`CROSS JOIN` fixes it) and in the order they were inserted, which is
 * canonical already; only one route's nodes are ever sorted.
 *
 * @param nodes - Where the nodes are
 * @returns The `INSERT ... SELECT`: over the store's, `held` bound by name to the ledger numbers of the
 *   run's row sets as one JSON array; over the run's, with no placeholder
 */
export function insertDataValuesSql(nodes: RowsAt): string {
  const { columns, name } = DERIVED_TABLES.dataValues;
  const into = columns.map((column) => quoteIdentifier(column)).join(', ');
  const node = (column: string): string => rowColumn(ROW_SET_TABLES.dataNodes, nodes, column);
  const from = columns.map((column) => (ROUTE_COLUMNS.has(column) ? `r.${quoteIdentifier(column)}` : node(column))).join(', ');
  return `INSERT INTO main.${quoteIdentifier(name)} (${into}) SELECT ${from}`
    + ` FROM main.${quoteIdentifier(DERIVED_TABLES.dataRoutes.name)} AS r`
    + rowsOfRouteSql(ROW_SET_TABLES.dataNodes, nodes)
    + ` WHERE r."state" = 'facts' AND NOT ${node('shadowed')}`
    + ` ORDER BY r.rowid, ${node('doc')}, ${pointerOrder(node('pointer'))}`;
}

/** One of a row-set table's columns, where {@link rowsOfRouteSql} puts it. */
export function rowColumn(table: StoredRowSetSpec, at: RowsAt, column: string): string {
  return at.in === 'store' ? joinedColumn(table, column) : `n.${quoteIdentifier(column)}`;
}

/** The column of a route, and of a row, holding each part of its row set's identity that is the file's. A part with no entry does not compile. */
const ROUTE_COLUMN_OF: Readonly<Record<Exclude<keyof RowSetId, RowSetInstanceField>, string>> = { contentKey: 'blob', variant: 'variant' };

/** What finds the ledger row `k` of a route `r` beside its instance: what the identity has of the file. */
function fileOfRoute(): string {
  return Object.entries(ROUTE_COLUMN_OF).map(([field, column]) => ` AND k.${quoteIdentifier(field)} = r.${quoteIdentifier(column)}`).join('');
}

/** The instance a statement is bound to, by its number. */
const BOUND_INSTANCE = `k.${quoteIdentifier(INSTANCE_ID_COLUMN)} = ${named(INSTANCE_ID_COLUMN)}`;

/**
 * The files of a run whose row set the ledger does not hold: one statement over every `facts` route, by the whole
 * identity, whatever the row set's number was when the run was served it.
 *
 * @param routes - The SQL name of the routes, already filled
 * @param schema - The schema the store is attached under
 * @returns The `SELECT` of each one's content key and variant, `instanceId` bound by name
 */
export function rowSetsGoneSql(routes: string, schema: string): string {
  const fields = Object.entries(ROUTE_COLUMN_OF).map(([field, column]) => `r.${quoteIdentifier(column)} AS ${quoteIdentifier(field)}`).join(', ');
  return `SELECT DISTINCT ${fields} FROM main.${quoteIdentifier(routes)} AS r WHERE r."state" = 'facts'`
    + ` AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(schema)}.${quoteIdentifier(ROW_SET_KEYS_TABLE)} AS k WHERE ${BOUND_INSTANCE}${fileOfRoute()})`;
}

/**
 * The join from a route `r` to its row set's rows `n` of one table. The store's are reached through the ledger rows
 * the run was given; the run's own table holds its routes' row sets and no other. Either
 * way a route finds its own among them by what it carries of the identity.
 *
 * Numbers only admit a ledger row (`+` keeps them from being what it is searched by): a route
 * searches the ledger by its unique key, under each instance the numbers name, never all of them.
 *
 * @param table - The table
 * @param at - Where it is
 * @returns The `CROSS JOIN` terms, `held` or `instanceId` bound by name over the store's
 */
export function rowsOfRouteSql(table: StoredRowSetSpec, at: RowsAt): string {
  const terms = Object.values(ROUTE_COLUMN_OF).map((column) => `${rowColumn(table, at, column)} = r.${quoteIdentifier(column)}`).join(' AND ');
  if (at.in === 'run') return ` CROSS JOIN main.${quoteIdentifier(table.name)} AS n ON ${terms}`;
  if (at.givenBy === 'instance') return ` CROSS JOIN ${numberedJoinSql(table, at.schema)} AND ${BOUND_INSTANCE}${fileOfRoute()}`;
  const instance = quoteIdentifier(INSTANCE_ID_COLUMN);
  const number = quoteIdentifier(ROW_SET_ID_COLUMN);
  const given = `(SELECT "value" FROM json_each(${named('held')}))`;
  const instances = `(SELECT ${instance} FROM ${quoteIdentifier(at.schema)}.${quoteIdentifier(ROW_SET_KEYS_TABLE)} WHERE ${number} IN ${given})`;
  return ` CROSS JOIN ${numberedJoinSql(table, at.schema)} AND k.${instance} IN ${instances} AND ${terms} AND +k.${number} IN ${given}`;
}
