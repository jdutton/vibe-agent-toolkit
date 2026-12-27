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

import { DERIVED_TABLES, quoteIdentifier, ROW_SET_TABLES } from '@vibe-agent-toolkit/resources';

/** The columns a row takes from its route; every other is its node's. They lead the relation's key. */
const ROUTE_COLUMNS: ReadonlySet<string> = new Set(['root', 'path', 'variant']);

/**
 * A node's pointer as SQLite must compare it to order rows as `compareRows` does. SQLite compares
 * UTF-8 bytes and `compareRows` UTF-16 code units; they differ only where a character past U+FFFF
 * (lead bytes F0 to F4) meets one of U+E000 to U+FFFF (lead bytes EE and EF), which code units order
 * the other way. Moving those two lead bytes past F4 makes the byte order the code-unit order; `EE`
 * and `EF` occur in UTF-8 only as lead bytes, so nothing else moves.
 */
const POINTER_ORDER = "replace(replace(n.\"pointer\", CAST(x'EE' AS TEXT), CAST(x'F5' AS TEXT)), CAST(x'EF' AS TEXT), CAST(x'F6' AS TEXT))";

/**
 * The statement that fills `main.data__values` from `main.data__routes` and the nodes: each `facts`
 * route's row set, unshadowed, in `compareRows` order, so the relation scans as an inserted one does.
 * The routes are read first (`CROSS JOIN` fixes it) and in the order they were inserted, which is
 * canonical already; only one route's nodes are ever sorted.
 *
 * @param nodesSchema - The schema holding `data__nodes`: `main`, or the store's while it is attached
 * @returns The `INSERT ... SELECT`, with no placeholder
 */
export function insertDataValuesSql(nodesSchema: string): string {
  const { columns, name } = DERIVED_TABLES.dataValues;
  const into = columns.map((column) => quoteIdentifier(column)).join(', ');
  const from = columns.map((column) => `${ROUTE_COLUMNS.has(column) ? 'r' : 'n'}.${quoteIdentifier(column)}`).join(', ');
  return `INSERT INTO main.${quoteIdentifier(name)} (${into}) SELECT ${from}`
    + ` FROM main.${quoteIdentifier(DERIVED_TABLES.dataRoutes.name)} AS r`
    + ` CROSS JOIN ${quoteIdentifier(nodesSchema)}.${quoteIdentifier(ROW_SET_TABLES.dataNodes.name)} AS n`
    + ' ON n."blob" = r."blob" AND n."variant" = r."variant"'
    + ` WHERE r."state" = 'facts' AND NOT n."shadowed"`
    + ` ORDER BY r.rowid, n."doc", ${POINTER_ORDER}`;
}
