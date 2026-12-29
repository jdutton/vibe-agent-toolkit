/**
 * The tables of an adopter's map, defined once, as SQL over its routes and the `map_rows` of the files they name: each
 * value read out of the row's JSON array by its column's place. The one reading of `encodedRows`, wherever the rows are.
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { type DerivedTableSpec, MAP_ROW_SET_TABLES, projectionColumnTypes, quoteIdentifier } from '@vibe-agent-toolkit/resources';

import { ROUTE_COLUMNS, type RowsAt, rowColumn, rowsOfRouteSql } from './data-values.js';
import { named } from './schema-sql.js';

const JSON_REAL = 'vat_json_real';

/**
 * Lets a connection read a real out of JSON as JavaScript wrote it while `fill` runs: SQLite before 3.50 can be a bit off
 * in the last place. A function cannot be taken back, so after it this one throws SQLite's own error, and a statement of
 * the run that calls it fails as one that calls any unknown function does.
 */
export function readingJsonReals(database: DatabaseSync, fill: () => void): void {
  let isFilling = true;
  database.function(JSON_REAL, { deterministic: true }, (json: SQLInputValue) => {
    if (!isFilling) throw Object.assign(new Error(`no such function: ${JSON_REAL}`), { code: 'ERR_SQLITE_ERROR', errcode: 1 });
    return typeof json === 'string' ? JSON.parse(json) as number | null : null;
  });
  try {
    fill();
  } finally {
    isFilling = false;
  }
}

/**
 * The statement that fills one table of a map, in the order of the routes, which is canonical, then of the rows.
 *
 * @param spec - The table
 * @param routes - The SQL name of the map's routes, already filled
 * @param at - Where `map_rows` is
 * @returns The `INSERT ... SELECT`, `table` bound by name to the table's place in the map, and over the store's what `at` says
 */
export function insertMapTableSql(spec: DerivedTableSpec, routes: string, at: RowsAt): string {
  const table = MAP_ROW_SET_TABLES.mapRows;
  const [seq, row, ordinal] = ['seq', 'row', 'table'].map((column) => rowColumn(table, at, column)) as [string, string, string];
  const types = projectionColumnTypes(spec);
  const given = types.filter(([column]) => !ROUTE_COLUMNS.has(column) && column !== 'seq').map(([column]) => column);
  const from = types.map(([column, { kind }]) => {
    if (ROUTE_COLUMNS.has(column)) return `r.${quoteIdentifier(column)}`;
    if (column === 'seq') return seq;
    const place = `'$[${String(given.indexOf(column))}]'`;
    return kind === 'real' ? `${JSON_REAL}(${row} -> ${place})` : `${row} ->> ${place}`;
  });
  return `INSERT INTO main.${quoteIdentifier(spec.name)} (${types.map(([column]) => quoteIdentifier(column)).join(', ')}) SELECT ${from.join(', ')}`
    + ` FROM main.${quoteIdentifier(routes)} AS r${rowsOfRouteSql(table, at)}`
    + ` WHERE r."state" = 'facts' AND ${ordinal} = ${named('table')} ORDER BY r.rowid, ${seq}`;
}
