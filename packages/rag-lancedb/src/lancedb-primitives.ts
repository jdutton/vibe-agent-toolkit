/**
 * Every call into LanceDB, whose native code opens its own files: each is counted and timed by
 * `libraryCall`, and none of the library's objects leaves here. Rows are plain copies, because an
 * Arrow row's buffers can detach once its table changes or closes, or its connection is replaced.
 */

import * as lancedb from '@lancedb/lancedb';
import { appendAll } from '@vibe-agent-toolkit/utils';
import { libraryCall } from '@vibe-agent-toolkit/utils/io';

/** One row, or one record to write as one: its columns by name. */
export type RagRow = Record<string, unknown>;

/** A column of a table. */
export interface RagField {
  readonly name: string;
  /** Its Arrow type as printed: `Utf8`, `Float64`. */
  readonly type: string;
  /** How many values each of its lists holds; `null` for a column of anything but lists of one length. */
  readonly listSize: number | null;
}

/** Which rows a read gives. */
interface RagSelection {
  /** A SQL predicate; every row without one. */
  readonly where?: string | undefined;
  readonly limit?: number | undefined;
}

/** An open table. */
export interface RagTable {
  fields(): Promise<RagField[]>;
  countRows(): Promise<number>;
  /** The rows `selection` gives, with all their columns unless it names some. */
  rows(selection: RagSelection & { readonly columns?: readonly string[] | undefined }): Promise<RagRow[]>;
  /** The rows nearest `vector`, nearest first, each with its `_distance`. */
  search(vector: number[], selection: RagSelection): Promise<RagRow[]>;
  add(records: readonly RagRow[]): Promise<void>;
  delete(where: string): Promise<void>;
  /** Add columns, each filled in every row by a SQL expression. */
  addColumns(columns: ReadonlyArray<{ readonly name: string; readonly valueSql: string }>): Promise<void>;
  close(): Promise<void>;
}

/** An open database. */
export interface RagStore {
  /** Every table's name, in the order LanceDB lists them. */
  tableNames(): Promise<string[]>;
  openTable(name: string): Promise<RagTable>;
  /** Make a table of `records`, at least one, whose columns are inferred from them. */
  createTable(name: string, records: readonly RagRow[]): Promise<RagTable>;
  close(): Promise<void>;
}

/** Makes one call into the library about one database. */
type StoreCall = <T>(call: () => Promise<T>) => Promise<T>;

function fieldOf(field: { readonly name: string; readonly type: unknown }): RagField {
  const { listSize } = field.type as { readonly listSize?: unknown };
  return { name: field.name, type: String(field.type), listSize: typeof listSize === 'number' ? listSize : null };
}

/** Copies of `rows`, Arrow's own, that hold no Arrow buffer. */
function copied(rows: unknown[]): RagRow[] {
  // eslint-disable-next-line unicorn/prefer-structured-clone -- Arrow rows are proxies, which only their own toJSON copies
  return JSON.parse(JSON.stringify(rows)) as RagRow[];
}

function ragTable(table: lancedb.Table, call: StoreCall): RagTable {
  return {
    fields: async () => (await call(() => table.schema())).fields.map(fieldOf),
    countRows: () => call(() => table.countRows()),
    rows: ({ where, columns, limit }) =>
      call(async () => {
        let query = table.query();
        if (columns !== undefined) query = query.select([...columns]);
        if (where !== undefined) query = query.where(where);
        if (limit !== undefined) query = query.limit(limit);
        return copied(await query.toArray());
      }),
    search: (vector, { where, limit }) =>
      call(async () => {
        let query = table.vectorSearch(vector);
        if (limit !== undefined) query = query.limit(limit);
        if (where !== undefined) query = query.where(where);
        return copied(await query.toArray());
      }),
    add: async (records) => {
      await call(() => table.add([...records]));
    },
    delete: async (where) => {
      await call(() => table.delete(where));
    },
    addColumns: async (columns) => {
      await call(() => table.addColumns([...columns]));
    },
    close: () => call(() => Promise.resolve(table.close())),
  };
}

/**
 * The names of `connection`'s tables. `listTables` gives one page at a time, and a page may be shorter
 * than its limit without being the last: only one with no `pageToken` ends the listing.
 */
async function allTableNames(connection: lancedb.Connection, call: StoreCall): Promise<string[]> {
  const names: string[] = [];
  const readFrom = async (pageToken: string | undefined): Promise<void> => {
    const page = await call(() => connection.listTables(pageToken === undefined ? {} : { pageToken }));
    appendAll(names, page.tables);
    if (page.pageToken !== undefined && page.pageToken !== '') await readFrom(page.pageToken);
  };
  await readFrom(undefined);
  return names;
}

/**
 * Open the database in the directory at `path`, which is made when it is not there.
 *
 * @param path - The directory the operator named, or the project's own
 * @returns The open database
 */
export async function openRagStore(path: string): Promise<RagStore> {
  const call: StoreCall = (made) => libraryCall('@lancedb/lancedb', 'operatorPath', path, made);
  const connection = await call(() => lancedb.connect(path));
  return {
    tableNames: () => allTableNames(connection, call),
    openTable: async (name) => ragTable(await call(() => connection.openTable(name)), call),
    createTable: async (name, records) => ragTable(await call(() => connection.createTable(name, [...records])), call),
    close: () => call(() => Promise.resolve(connection.close())),
  };
}

/**
 * The columns a table made of `records` would have. It opens nothing: LanceDB's own inference runs here.
 *
 * @param records - At least one
 */
export function inferredFields(records: readonly RagRow[]): RagField[] {
  return lancedb.makeArrowTable([...records]).schema.fields.map(fieldOf);
}
