/** The SQL relations of one adopter map: its own tables and its routes, `<map>__<table>` and `<map>__routes`. */

import type { ColumnSpec, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { z } from 'zod';

import type { MapRow } from '../modules/rows.js';
import { ROOT_PATH_COLUMNS, routeRowSchema } from '../schemas/projection-row-set-columns.js';

import { type ColumnRoles, OTHER, projectionRowShape, ROOT_RELATIVE_PATH } from './column-kinds.js';
import type { DerivedTableSpec } from './derived-table-registry.js';
import type { MapRowRow } from './map-row-sets.js';
import type { RowSetInstanceFields } from './row-set-id.js';
import type { FactStore } from './store.js';

/** The relations of one map in a run. The backend makes each table's rows from the routes and the row sets, and no row is read here. */
export interface MapRelations {
  /** `<map>__routes`: which files the map was given, the row set of each, and how it stands. */
  readonly routes: { readonly spec: DerivedTableSpec; readonly rows: readonly Readonly<Record<string, unknown>>[] };
  /** `<map>__<table>`, in the order the map declares them: a row names its table by its place here. */
  readonly tables: readonly DerivedTableSpec[];
  /** The rows of the `map_rows` table of every file in state `facts`: in hand, or in the store, under the instance the map is. */
  readonly rowSets: { readonly rows: readonly MapRowRow[] } | { readonly stored: { readonly store: FactStore; readonly instance: RowSetInstanceFields } };
}

const VariantSchema = z.string().describe('The kind the map read the file as');

function valueSchema(column: ColumnSpec): z.ZodType {
  switch (column.type) {
    case 'integer': return z.int();
    case 'real': return z.number();
    case 'boolean': return z.boolean();
    case 'text': return z.string();
  }
}

function relation(name: string, schema: z.ZodObject, primaryKey: readonly string[], texts: readonly string[]): DerivedTableSpec {
  const columnRoles: ColumnRoles = { ...Object.fromEntries(texts.map((column) => [column, OTHER])), root: OTHER, variant: OTHER, path: ROOT_RELATIVE_PATH };
  return { kind: 'derived', producer: 'map', key: name, name, schema, columns: Object.keys(projectionRowShape(schema)), primaryKey, columnRoles };
}

export function mapTableSpec(map: string, table: string, columns: TableSpecs[string]): DerivedTableSpec {
  const declared = Object.entries(columns).map(([column, spec]) => [column, spec.nullable === true ? valueSchema(spec).nullable() : valueSchema(spec)] as const);
  const schema = z.strictObject({ ...ROOT_PATH_COLUMNS, variant: VariantSchema, seq: z.int(), ...Object.fromEntries(declared) });
  const texts = Object.entries(columns).filter(([, { type }]) => type === 'text').map(([column]) => column);
  return relation(`${map}__${table}`, schema, ['root', 'path', 'variant', 'seq'], texts);
}

export function mapRoutesSpec(map: string): DerivedTableSpec {
  const name = `${map}__routes`;
  return relation(name, routeRowSchema(VariantSchema, name), ['root', 'path'], ['blob', 'state', 'code']);
}

/** Whether a column of any table holds text its module chooses: such a map is given no credential file. */
export function keepsText(tables: TableSpecs): boolean {
  return Object.values(tables).some((columns) => Object.values(columns).some((column) => column.type === 'text' && !('oneOf' in column)));
}

/** A row as SQL holds it: the declared columns, a boolean as 0 or 1. */
export function asSqlRow(row: MapRow): Readonly<Record<string, string | number | null>> {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === 'boolean' ? Number(value) : value]));
}
