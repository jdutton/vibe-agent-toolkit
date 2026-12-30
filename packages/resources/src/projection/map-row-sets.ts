/**
 * How the rows of adopters' maps are stored: one row set for each content a map was given, its identity the map's own
 * (`RowSetId`: its parameters, code, tables and runtime), in two tables that serve every map. No statement can name
 * either: a run copies what they hold into the tables a map declares (`<map>__<table>`).
 *
 * A row set with no row in either table is a file its map found nothing in, so such a file costs its ledger entry alone.
 *
 * {@link encodedRows} is the one way a map's rows are written, with a store and without one, and the backend's copy the one
 * way they are read, so both give a statement the same values.
 */

import type { TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { z } from 'zod';

import { ContentKeySchema } from '../content-key.js';
import { MAP_KINDS } from '../modules/declaration.js';
import type { MapRows } from '../modules/rows.js';
import { BLOB_DESC, count } from '../schemas/projection-row-set-columns.js';

import { type ColumnRoles, OTHER, projectionRowShape } from './column-kinds.js';
import { isRowSetTable, storedRelationSpecs } from './derived-table-registry.js';
import type { RowSetId } from './row-set-id.js';
import type { ROW_SET_TABLES, RowSetTableName } from './row-set-table-registry.js';

/** The instance every map's row sets are of: which map is told by the digests, so a renamed one still finds its rows. */
export const MAP_INSTANCE = 'map';

const ROW_SET_COLUMNS = { blob: ContentKeySchema.describe(BLOB_DESC), variant: z.string().describe('The kind the map read them as') };

export const MapFailureRowSchema = z.strictObject({
  ...ROW_SET_COLUMNS,
  code: z.string().describe('Why the file has no rows'),
  message: z.string().describe('The same in VAT\'s own words, which quote no value'),
  thrown: z.string().nullable().describe('What the module\'s own error said, which may quote the file; null when it threw none or it is withheld'),
  withheld: z.boolean().describe('Whether the module\'s error is left out, for only credential files held these bytes'),
}).describe('Why a map made no rows of a file whose own bytes decide it');
export type MapFailureRow = z.infer<typeof MapFailureRowSchema>;

export const MapRowRowSchema = z.strictObject({
  ...ROW_SET_COLUMNS,
  table: count().describe('Which of the map\'s tables, counted from 0 as it declares them'),
  seq: count().describe('The row\'s place among those the map gave of the file for the table'),
  row: z.string().describe('Its values as a JSON array, in the order the table declares its columns'),
}).describe('One row a map made of a file');
export type MapRowRow = z.infer<typeof MapRowRowSchema>;

/** One of the two tables, in the shape every row-set table has. */
interface MapRowSetTable<Key extends string, Row> {
  readonly kind: 'rowSet';
  readonly key: Key;
  readonly name: string;
  readonly instance: typeof MAP_INSTANCE;
  readonly variants: readonly string[];
  /** Never: what is in the ledger is held, whether or not it has a row. */
  readonly head: false;
  readonly schema: z.ZodType<Row, unknown>;
  readonly primaryKey: readonly string[];
  readonly columns: readonly string[];
  readonly columnRoles: ColumnRoles;
}

function table<Key extends string, Row>(key: Key, name: string, schema: z.ZodType<Row, unknown>, primaryKey: readonly string[], texts: readonly string[]): MapRowSetTable<Key, Row> {
  const columnRoles: ColumnRoles = Object.fromEntries(['blob', 'variant', ...texts].map((column) => [column, OTHER]));
  return { kind: 'rowSet', key, name, instance: MAP_INSTANCE, variants: MAP_KINDS, head: false, schema, primaryKey, columns: Object.keys(projectionRowShape(schema)), columnRoles };
}

/** The two tables. A store keeps them beside `ROW_SET_TABLES`, and nothing lists them as relations. */
export const MAP_ROW_SET_TABLES = {
  mapFailures: table('mapFailures', 'map_failures', MapFailureRowSchema, ['blob', 'variant'], ['code', 'message', 'thrown']),
  mapRows: table('mapRows', 'map_rows', MapRowRowSchema, ['blob', 'variant', 'table', 'seq'], ['row']),
} as const;

/** One of {@link MAP_ROW_SET_TABLES}. */
export type MapRowSetTableEntry = (typeof MAP_ROW_SET_TABLES)[keyof typeof MAP_ROW_SET_TABLES];

/** One table of the row-set tier: a built-in instance's, or one of the maps' two. */
export type StoredRowSetSpec = (typeof ROW_SET_TABLES)[RowSetTableName] | MapRowSetTableEntry;

/** Every table of the row-set tier: what a store creates, and its shape digest names. */
export function storedRowSetSpecs(): readonly StoredRowSetSpec[] {
  return [...storedRelationSpecs().filter(isRowSetTable), ...Object.values(MAP_ROW_SET_TABLES)];
}

/**
 * What a map gave of one content, as it is stored and as a run with no store holds it.
 *
 * @param id - The row set
 * @param tables - What the map declares: the order of its tables, and of their columns, is what a row is read back by
 * @param rows - What it gave, already checked against {@link tables}
 */
export function encodedRows({ contentKey: blob, variant }: Pick<RowSetId, 'contentKey' | 'variant'>, tables: TableSpecs, rows: MapRows): MapRowRow[] {
  return Object.entries(tables).flatMap(([name, columns], ordinal) => (rows[name] ?? [])
    .map((row, seq) => ({ blob, variant, table: ordinal, seq, row: JSON.stringify(Object.keys(columns).map((column) => row[column])) })));
}
