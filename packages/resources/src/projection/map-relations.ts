/** The SQL relations of an adopter's maps and reduces: `<name>__<table>` for each table one declares, and a map's `<map>__routes`. */

import type { ColumnSpec, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { z } from 'zod';

import { ROOT_PATH_COLUMNS, routeRowSchema } from '../schemas/projection-row-set-columns.js';

import { type ColumnRoles, OTHER, projectionRowShape, ROOT_RELATIVE_PATH } from './column-kinds.js';
import type { DerivedTableSpec } from './derived-table-registry.js';
import type { MapRowRow } from './map-row-sets.js';
import type { RowSetInstanceFields } from './row-set-id.js';
import type { FactStore } from './store.js';

/** A relation, and its rows as SQL holds them. */
export interface SqlTable { readonly spec: DerivedTableSpec; readonly rows: readonly Readonly<Record<string, unknown>>[] }

/** The relations of one map in a run. The backend makes each table's rows from the routes and the row sets, and no row is read here. */
export interface MapRelations {
  /** `<map>__routes`: which files the map was given, the row set of each, and how it stands. */
  readonly routes: SqlTable;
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

/** The columns a map's relations have beside the texts each declares. */
const MAP_ROLES: ColumnRoles = { root: OTHER, variant: OTHER, path: ROOT_RELATIVE_PATH };

function relation(producer: 'map' | 'reduce', name: string, schema: z.ZodObject, primaryKey: readonly string[], texts: readonly string[], roles: ColumnRoles): DerivedTableSpec {
  const columnRoles: ColumnRoles = { ...Object.fromEntries(texts.map((column) => [column, OTHER])), ...roles };
  return { kind: 'derived', producer, key: name, name, schema, columns: Object.keys(projectionRowShape(schema)), primaryKey, columnRoles };
}

/** The columns a table declares, as schemas, and which of them are texts. */
function declaredColumns(columns: TableSpecs[string]): { readonly schemas: Readonly<Record<string, z.ZodType>>; readonly texts: readonly string[] } {
  return {
    schemas: Object.fromEntries(Object.entries(columns).map(([column, spec]) => [column, spec.nullable === true ? valueSchema(spec).nullable() : valueSchema(spec)])),
    texts: Object.entries(columns).filter(([, { type }]) => type === 'text').map(([column]) => column),
  };
}

export function mapTableSpec(map: string, table: string, columns: TableSpecs[string]): DerivedTableSpec {
  const { schemas, texts } = declaredColumns(columns);
  const schema = z.strictObject({ ...ROOT_PATH_COLUMNS, variant: VariantSchema, seq: z.int(), ...schemas });
  // `variant` is last: a file has one, so a join that leaves it out still finds its row by the key.
  return relation('map', `${map}__${table}`, schema, ['root', 'path', 'seq', 'variant'], texts, MAP_ROLES);
}

/** A table of a reduce: each row's root, its place among those the reduce gave of that root, and the columns it declares. */
export function reduceTableSpec(reduce: string, table: string, columns: TableSpecs[string]): DerivedTableSpec {
  const { schemas, texts } = declaredColumns(columns);
  return relation('reduce', `${reduce}__${table}`, z.strictObject({ root: ROOT_PATH_COLUMNS.root, seq: z.int(), ...schemas }), ['root', 'seq'], texts, { root: OTHER });
}

export function mapRoutesSpec(map: string): DerivedTableSpec {
  const name = `${map}__routes`;
  return relation('map', name, routeRowSchema(VariantSchema, name), ['root', 'path'], ['blob', 'state', 'code'], MAP_ROLES);
}

/** Whether a column of any table holds text its module chooses: such a map is given no credential file. */
export function keepsText(tables: TableSpecs): boolean {
  return Object.values(tables).some((columns) => Object.values(columns).some((column) => column.type === 'text' && !('oneOf' in column)));
}
