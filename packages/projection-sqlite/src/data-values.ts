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

import { DERIVED_TABLES, quoteIdentifier, ROW_SET_TABLES, type RowSetId, type RowSetInstanceField } from '@vibe-agent-toolkit/resources';

import { INSTANCE_ID_COLUMN, joinedColumn, named, numberedJoinSql, ROW_SET_ID_COLUMN, ROW_SET_KEYS_TABLE } from './schema-sql.js';

/** Where the nodes are: the run database's own `data__nodes`, or the store's, attached under a schema name. */
export type DataNodesAt = { readonly in: 'run' } | { readonly in: 'store'; readonly schema: string };

/** The columns a row takes from its route; every other is its node's. They lead the relation's key. */
const ROUTE_COLUMNS: ReadonlySet<string> = new Set(['root', 'path', 'variant']);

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
export function insertDataValuesSql(nodes: DataNodesAt): string {
  const { columns, name } = DERIVED_TABLES.dataValues;
  const into = columns.map((column) => quoteIdentifier(column)).join(', ');
  const node = (column: string): string => nodeColumn(nodes, column);
  const from = columns.map((column) => (ROUTE_COLUMNS.has(column) ? `r.${quoteIdentifier(column)}` : node(column))).join(', ');
  return `INSERT INTO main.${quoteIdentifier(name)} (${into}) SELECT ${from}`
    + ` FROM main.${quoteIdentifier(DERIVED_TABLES.dataRoutes.name)} AS r`
    + nodesOfRouteSql(nodes)
    + ` WHERE r."state" = 'facts' AND NOT ${node('shadowed')}`
    + ` ORDER BY r.rowid, ${node('doc')}, ${pointerOrder(node('pointer'))}`;
}

/** One of the node relation's columns, where {@link nodesOfRouteSql} puts it. */
function nodeColumn(nodes: DataNodesAt, column: string): string {
  return nodes.in === 'store' ? joinedColumn(ROW_SET_TABLES.dataNodes, column) : `n.${quoteIdentifier(column)}`;
}

/** The column of a route, and of a node, holding each part of its row set's identity that is the file's. A part with no entry does not compile. */
const ROUTE_COLUMN_OF: Readonly<Record<Exclude<keyof RowSetId, RowSetInstanceField>, string>> = { contentKey: 'blob', variant: 'variant' };

/**
 * The join from a route `r` to its row set's nodes `n`. The store's are reached through the ledger rows
 * the run was given, by number; the run's own table holds its routes' row sets and no other. Either
 * way a route finds its own among them by what it carries of the identity.
 *
 * The numbers only admit a ledger row (`+` keeps them from being what it is searched by): a route
 * searches the ledger by its unique key, under each instance the numbers name, never all of them.
 *
 * @param nodes - Where the nodes are
 * @returns The `CROSS JOIN` terms
 */
function nodesOfRouteSql(nodes: DataNodesAt): string {
  const table = ROW_SET_TABLES.dataNodes;
  const terms = Object.values(ROUTE_COLUMN_OF).map((column) => `${nodeColumn(nodes, column)} = r.${quoteIdentifier(column)}`).join(' AND ');
  if (nodes.in === 'run') return ` CROSS JOIN main.${quoteIdentifier(table.name)} AS n ON ${terms}`;
  const instance = quoteIdentifier(INSTANCE_ID_COLUMN);
  const number = quoteIdentifier(ROW_SET_ID_COLUMN);
  const given = `(SELECT "value" FROM json_each(${named('held')}))`;
  const instances = `(SELECT ${instance} FROM ${quoteIdentifier(nodes.schema)}.${quoteIdentifier(ROW_SET_KEYS_TABLE)} WHERE ${number} IN ${given})`;
  return ` CROSS JOIN ${numberedJoinSql(table, nodes.schema)} AND k.${instance} IN ${instances} AND ${terms} AND +k.${number} IN ${given}`;
}
