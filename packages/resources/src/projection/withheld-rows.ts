/**
 * What no store files under a content key: a row that holds text of a file on the credentials list. Both such write
 * points of a store ask here, the blob tier's (`storableBlobFacts`) and the row sets' (`assertWholeRowSet`), so what a
 * column holds is said once, by its `ColumnRole`, and a new column is covered by the role it must declare.
 */

import { isWithheldKey, parseContentKey } from '../content-key.js';
import type { DataConditionRow, DataNodeRow } from '../schemas/projection-data.js';
import { jsonPointerSegments } from '../utils.js';

import { type ColumnRoles, FILE_TEXT, type ProjectionColumnTypeSource, projectionColumnTypes } from './column-kinds.js';
import { AUTH_KEY_PREFIX } from './data-kept-keys.js';

/** What the guard reads of a table. */
type TextTable = ProjectionColumnTypeSource & { readonly columnRoles: ColumnRoles };

/** The columns that hold a file's text: the ones that say so, and every scalar, which is a value of the file. */
export function fileTextColumns({ columnRoles, ...source }: TextTable): string[] {
  return projectionColumnTypes(source).flatMap(([column, { kind }]) => (kind === 'scalar' || columnRoles[column] === FILE_TEXT ? [column] : []));
}

/** Whether a row's key is of a withheld file. One nothing can parse is judged as if it were: it cannot say that it is not. */
export function isOfWithheldFile(blob: unknown): boolean {
  const key = parseContentKey(String(blob));
  return key === undefined || isWithheldKey(key);
}

/**
 * Refuse a withheld file's row with something in a column that holds a file's text.
 */
export function refuseFileText(table: string, columns: readonly string[], row: Readonly<Record<string, unknown>>, blob: unknown): void {
  const held = columns.find((column) => !holdsNoText(row[column]));
  if (held !== undefined) refuse(table, held, blob);
}

function refuse(table: string, column: string, blob: unknown): never {
  throw new Error(`${table}.${column} holds text of ${String(blob)}, a file whose text is withheld: a defect in VAT, and nothing was stored.`);
}

/** Whether a column's value says nothing: null, an empty string or an empty list. */
function holdsNoText(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

/** The columns of a node kept through an allowlist that may hold text: its place, and the value there. */
const KEPT_NODE_COLUMNS: ReadonlySet<string> = new Set(['pointer', 'key', 'value', 'lexeme'] satisfies (keyof DataNodeRow)[]);

/**
 * Hold the nodes an allowlisted `data` variant kept of a credentials file to what the exemption claims: each is a root
 * that is a map or empty, or lies under a top-level key of `kept`, with no auth key on its way; and no other column holds text.
 */
export function refuseUnkeptNodes(table: string, columns: readonly string[], nodes: readonly DataNodeRow[], kept: ReadonlySet<string>, blob: unknown): void {
  const others = columns.filter((column) => !KEPT_NODE_COLUMNS.has(column));
  for (const node of nodes) {
    refuseFileText(table, others, node, blob);
    const path = jsonPointerSegments(node.pointer);
    if (path[0] === undefined) {
      if (node.type !== 'object' && node.type !== 'null') refuse(table, node.value === null ? 'type' : 'value', blob);
      refuseFileText(table, columns, node, blob);
    } else if (!kept.has(path[0]) || path.some((key) => key.includes(AUTH_KEY_PREFIX))) refuse(table, 'pointer', blob);
    else if (node.key !== null && node.key !== path.at(-1)) refuse(table, 'key', blob);
  }
}

/** Refuse a condition whose message is about none of the nodes kept: what it quotes was dropped. */
export function refuseUnkeptConditions(table: string, columns: readonly string[], conditions: readonly DataConditionRow[], nodes: readonly DataNodeRow[], blob: unknown): void {
  for (const condition of conditions) {
    if (!nodes.some(({ doc, ordinal }) => doc === condition.doc && ordinal === condition.node)) refuseFileText(table, columns, condition, blob);
  }
}
