/**
 * The run database: the one handle SQL runs on, and the compile probe beside it.
 *
 * A run's statements never reach the fact store. That store is **one database
 * per VAT release, shared by every root on the machine**, and arbitrary SQL
 * carries no key predicate, so a statement run there answers from every
 * projection on the machine. The run database is opened only by hydration
 * ({@link hydrateRunDatabase}): it holds exactly the relations the run's
 * statements name, filled with the run's own rows, and is gone when it closes.
 *
 * ## Why it cannot become a second storage contract
 *
 * It is declared here, in the implementing package, and nowhere else. It shares
 * no operation with the `FactStore` port — it has no read, write or extent
 * operation, since it is filled when opened — so neither type is assignable to
 * the other. And only the CLI's one store module may import this package
 * (the `projection-sqlite-import-boundary` check in `vibe-agent-toolkit.config.yaml`, which
 * runs in the full validate tier and CI, not in the pre-commit tier or the editor).
 *
 * ## A relation the run did not hydrate does not exist here
 *
 * Hydration creates only the relations it is handed, so a statement naming any
 * other fails `no such table` in SQLite itself — refused, never answered from an
 * empty table — and the SQL gate's introspection check stops a statement from
 * learning which relations exist by asking the schema instead.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  compareRows,
  compareRowSetIds,
  type ContentKey,
  ContentKeySchema,
  type DerivedTableName,
  type DataValuesSource,
  type DerivedTableSpec,
  type FactStore,
  type MapRelations,
  type SqlTable,
  type QueryableRelationSpec,
  type RowComparator,
  type RowSetId,
  type RowSetInstanceFields,
  type StoredRowSetSpec,
  allDerivedSpecs,
  DERIVED_TABLES,
  MAP_ROW_SET_TABLES,
  projectionColumnTypes,
  projectionRowShape,
  quoteIdentifier,
  ROW_SET_TABLES,
  rowSetIdText,
  StoredRowsEvictedError,
} from '@vibe-agent-toolkit/resources';
import { countWork, promised } from '@vibe-agent-toolkit/utils';
import { openMemoryDatabase } from '@vibe-agent-toolkit/utils/sqlite';

import { insertDataValuesSql, type RowsAt, rowSetsGoneSql } from './data-values.js';
import { FixedDates } from './fixed-functions.js';
import { insertMapTableSql, readingJsonReals } from './map-tables.js';
import { registerScalarFunctions } from './scalar-functions.js';
import {
  BLOB_KEY_COLUMN,
  BLOB_KEYS_TABLE,
  createDerivedTableSql,
  createRowSetTableSql,
  insertDerivedSql,
  insertRowSetSql,
  INSTANCE_ID_COLUMN,
  joinedColumn,
  numberedJoinSql,
  type QueryableRelation,
  queryableSpecs,
  ROW_SET_ID_COLUMN,
  selectInstanceNumberSql,
  type StoredTableSpec,
} from './schema-sql.js';
import { fixedColumnsGated, fixedRowsGated, type GateConnection, openGate, refreshRelationPagesAfter, runGated } from './sql-gate.js';
import { failAfter, inTransaction, instanceFieldsOf, prepareRowSetLookup, rowSetNumbersOf } from './store.js';
import { encodeRow, type RowColumns, type SqliteValue } from './values.js';

/** One relation's rows, as a projection or a lens holds them. */
type RelationRows = readonly Readonly<Record<string, unknown>>[];

/**
 * The store rows one relation is copied from: the store the run was served from, and exactly the
 * identities this run holds, by the tier the relation belongs to.
 *
 * The discriminant is required, and must match the relation: a blob-tier source cannot fill a
 * row-set table, whose copy filtered by content key alone would admit the store's row set of the
 * same bytes under another variant.
 */
export type StoredRows =
  | {
    readonly tier: 'blob';
    /**
     * The store the hit was read from. The copy reads it through the port's `attachedTo`, which
     * every wrapper forwards; a store with no file to attach, or a closed one, throws.
     */
    readonly store: FactStore;
    /**
     * The hit's keyed content keys, and only those. 🚨 The store is shared by every root on the
     * machine; the keys are what keeps the copy to this run's tree.
     */
    readonly contentKeys: readonly ContentKey[];
  }
  | {
    readonly tier: 'rowSet';
    /** The store the run's row sets were written to and read from, attached as for the blob tier. */
    readonly store: FactStore;
    /**
     * The run's routed row sets, and only those: each is matched by its whole identity, so neither
     * another variant of the same bytes nor another version of its instance is ever copied.
     */
    readonly ids: readonly RowSetId[];
  };

/**
 * Where one hydrated relation's rows come from: the run's own decoded rows, the store the run was
 * served from, copied inside SQLite, or, for `data__values` alone, the routes and nodes it is joined
 * from there (`insertDataValuesSql`). Required and one of the three, so no relation is hydrated from
 * a source its caller did not name: a store-off or derived run never passes `stored`.
 */
export type RelationSource = { readonly rows: RelationRows } | { readonly stored: StoredRows } | { readonly joined: DataValuesSource };

/**
 * Whether a relation's stored rows may be copied into a run database by a {@link StoredRows} source.
 *
 * A stored relation keyed by content — a blob-scoped projection table or a row-set table; an extent
 * table has no content key to filter by — that one derivation writes in full (no `partitionColumn`:
 * a partitioned table is written per pair as a run reaches it, so a key's stored rows can be a
 * subset of what this run would hold), whose first primary-key column is its content key (declared
 * as a `ContentKeySchema`, what a copy filters by), and whose every other primary-key column
 * is an enum of ASCII literals or an integer. There `ORDER BY` the key equals `compareRows` (content
 * keys and ASCII text order alike under SQLite's `BINARY` and a code-unit compare), so a copied
 * relation scans in the order a hydrated one does.
 *
 * Derived from the spec, never listed. **Eligible is not copied:** which relations a lane copies
 * stays that lane's decision. Asserted both ways over every stored relation in
 * `run-database-stored-copy.integration.test.ts`.
 *
 * @param spec - Any relation a statement can name
 * @returns True when a stored source may fill it
 */
export function isCopyEligible(spec: QueryableRelationSpec): boolean {
  if (spec.kind === 'derived') return false;
  if (spec.kind === 'projection' && (spec.scope !== 'blob' || 'partitionColumn' in spec)) return false;
  const [contentKeyColumn, ...rest] = spec.primaryKey as readonly string[];
  if (contentKeyColumn === undefined) return false;
  const kinds = new Map(projectionColumnTypes(spec));
  const shape = projectionRowShape(spec.schema);
  if (!isContentKeyColumn(shape[contentKeyColumn])) return false;
  return rest.every((column) => kinds.get(column)?.kind === 'integer' || isAsciiEnum(shape[column]));
}

/** A Zod check's definition, as far as it is read here. */
type CheckDefinition = { readonly format?: unknown; readonly pattern?: unknown };

/** A Zod schema's definition, read structurally: this package takes no dependency on Zod. */
type SchemaDefinition = {
  readonly type?: unknown;
  readonly checks?: readonly { readonly _zod: { readonly def: CheckDefinition } }[];
  readonly entries?: Readonly<Record<string, unknown>>;
} | undefined;

/** @returns The schema's definition, or `undefined` for no schema */
function definitionOf(schema: unknown): SchemaDefinition {
  return (schema as { readonly _zod?: { readonly def?: SchemaDefinition } } | undefined)?._zod?.def;
}

/**
 * The pattern sources a string column's schema checks, or `undefined` for any other schema.
 *
 * @param schema - A column's schema
 * @returns Its regex checks' sources, in declaration order
 */
function stringPatterns(schema: unknown): readonly string[] | undefined {
  const definition = definitionOf(schema);
  if (definition?.type !== 'string') return undefined;
  return (definition.checks ?? []).flatMap(({ _zod: { def } }) => (def.format === 'regex' && def.pattern instanceof RegExp ? [def.pattern.source] : []));
}

/**
 * Whether a column is declared as a content key: a non-null string holding exactly
 * `ContentKeySchema`'s patterns, so a copy's filter by content key selects what it names.
 *
 * @param schema - The column's schema, as the row shape declares it
 * @returns True for a content-key column
 */
function isContentKeyColumn(schema: unknown): boolean {
  const patterns = stringPatterns(schema);
  return patterns !== undefined && patterns.length > 0 && JSON.stringify(patterns) === JSON.stringify(stringPatterns(ContentKeySchema));
}

/** The first code unit past ASCII. */
const ASCII_LIMIT = 0x80;

/**
 * Whether a column's schema is an enum whose every option is ASCII. Read by Zod's own type tag: an
 * enum classifies as `text` like any string, and this package takes no dependency on Zod.
 *
 * @param schema - The column's schema, as the row shape declares it
 * @returns True for an enum of ASCII literals
 */
function isAsciiEnum(schema: unknown): boolean {
  const definition = definitionOf(schema);
  if (definition?.type !== 'enum' || definition.entries === undefined) return false;
  return Object.values(definition.entries).every((value: unknown) => typeof value === 'string'
    && [...value].every((unit) => (unit.codePointAt(0) ?? ASCII_LIMIT) < ASCII_LIMIT));
}

/** What {@link hydrateRunDatabase} fills a run database with. */
export interface RunDatabaseHydration {
  /**
   * The id every extent-scoped row is filed under, read off the run's root row by the caller —
   * the driver mints it, and the rows carry it as their foreign key.
   */
  readonly rootId: string;
  /**
   * Exactly the relations to create and fill, by SQL name, each with where its rows come from. A
   * `Map`, so a whole `Projection` is not assignable: hydration takes the needed set and nothing else.
   */
  readonly relations: ReadonlyMap<string, RelationSource>;
}

/** The schema name the store is attached under while a copy runs, and detached before any statement. */
const STORE_SCHEMA = 'vat_store';

/**
 * The tree hash a run database's one extent is filed under.
 *
 * ⚠️ Deliberately NOT a tree hash. Nothing else ever opens this database, no
 * read-back compares the key against another run's, and the database is gone at
 * the end of the run — so the key only has to be internally consistent. A real
 * git tree hash here would cost a spawn to produce a value nobody reads.
 */
const RUN_TREE_HASH = 'ephemeral';

/**
 * The one handle SQL runs on: the relations one run's statements name, in memory, plus the derived
 * relations the run's lenses write.
 *
 * SQL is declared here and not on the `FactStore` port because it is a
 * property of *this backend*, not of storing a projection. The export format is
 * deliberately engine-free so a consumer can choose DuckDB, a JSON reader or a
 * golden diff; a `query` on the port would quietly make SQLite the one engine
 * every future backend had to reimplement.
 */
export interface RunDatabase {
  /**
   * Run one read-only statement and return its rows.
   *
   * 🪤 **Values come back exactly as SQLite holds them** — a boolean as `0`/`1`,
   * a date and a JSON column as text. This does not run `decodeRows`, and the
   * reason is that it *cannot*: decoding needs a {@link StoredTableSpec}, and
   * arbitrary SQL has none. `SELECT COUNT(*)`, an alias, a join and an
   * expression all produce columns no registry describes. Decoding only bare
   * column selections would mean one store answering `true` or `1` for the same
   * underlying row depending on how the caller phrased the question.
   *
   * @param sql - One `SELECT`, `WITH` or `VALUES` statement
   * @param parameters - Bound in order, for every `?` in the statement — and
   *   exactly one per `?`. The engine refuses a value with no slot but binds a
   *   slot with no value to NULL, which on this surface is a wrong answer that
   *   reports success; both directions are refused here, naming the counts
   * @returns The rows, in the order SQLite produced them
   * @throws If the statement is not a query (`SELECT`, `WITH` or `VALUES`), if
   *   it is not read-only, if it is more than one statement, if its
   *   placeholders and `parameters` do not pair off exactly, if it names a
   *   parameter (`:x`) positional values cannot reach, if two result columns
   *   share a name, or if SQLite rejects it — an unknown column included
   */
  query(sql: string, ...parameters: readonly SqliteValue[]): readonly Record<string, unknown>[];

  /**
   * The result columns one read-only statement would produce, in order —
   * without running it.
   *
   * 🔑 Beside {@link RunDatabase.query} rather than folded into it,
   * because rows cannot carry this: a statement that selects nothing still has
   * a shape, and a caller that read its column names off the first row would
   * publish none for every empty answer. SQLite knows the names at PREPARE
   * time, so this compiles and never steps — no row is computed.
   *
   * @param sql - One `SELECT`, `WITH` or `VALUES` statement
   * @param parameters - The values {@link RunDatabase.query} would bind, gated the same way
   * @returns Each result column's name — its alias where the statement gives one
   * @throws What {@link RunDatabase.query} throws for a statement refused
   *   by its gates or when it COMPILES — a write, an unknown name, a statement
   *   with no result column, two columns under one name. ⚠️ Not a refusal SQLite
   *   raises only when the statement RUNS (`json('{bad')`, a value over the
   *   length limit): this never steps, so it cannot see one.
   */
  columns(sql: string, ...parameters: readonly SqliteValue[]): readonly string[];

  /**
   * Write the rows one lens evaluation produced, so SQL can ask about them.
   *
   * A lens's rows never reach the fact store, and that is a property of the
   * types: this is the only handle with this method, and the factory of the
   * file-backed store returns the `FactStore` port, which has none.
   *
   * The table is created by the first write that names it — an empty array
   * included, because "evaluated, no rows" is a real answer. Until then a
   * statement naming it fails with SQLite's own `no such table`. That absence is
   * the query lane's refusal of a relation no lens filled: a table that existed
   * EMPTY would answer `SELECT COUNT(*)` with `0` at exit 0, and nothing that
   * scans the statement's text can be trusted to notice every way of naming it.
   * ⛔ Do not "simplify" by creating every derived relation up front.
   *
   * ⛔ Nor by moving the derived DDL into `createSchema`. That is the obvious
   * "why do these two schemas differ?" cleanup, and it would make the write
   * succeed silently on a database shared by every
   * repository on the machine — where the rows are also **unevictable** (they
   * carry no extent key, and eviction goes by the extent manifest) and where
   * this method's per-relation `DELETE` has **no root predicate**, so one
   * repository's evaluation would empty another's.
   *
   * The rule matters because the on-disk store is **one database per VAT
   * release, shared by every root on the machine**, retaining three tree hashes
   * per root. A lens's rows are a function of bytes AND of the lens, and a
   * question asked once — so persisting them would mean a later run reading one
   * lens's answers under another lens's question, across repositories.
   *
   * ⚠️ **Replaces the relation's contents.** Two evaluations in one process are
   * two answers to two questions, not an accumulation; appending would silently
   * union them and make every `GROUP BY` double-count.
   *
   * @param rows - Each derived relation's rows, keyed by `DERIVED_TABLES`'s own
   *   keys. A relation the caller omits is left UNTOUCHED — not emptied, and
   *   not created
   * @throws If a row carries a value no column type can store
   */
  writeDerived(rows: DerivedRows): Promise<void>;

  /**
   * Create and fill the relations of adopters' maps, once in a run: each map's routes, then its tables,
   * joined inside SQLite from the routes and the map's row sets. After a failure some may be left, so the
   * caller closes the database.
   *
   * @param maps - Each map's relations
   * @throws {@link StoredRowsEvictedError} When a stored row set has left the store
   */
  writeMaps(maps: readonly MapRelations[]): Promise<void>;

  /**
   * The columns {@link fixedRows} would give of a statement, had without reading a row.
   *
   * @throws VatError `PROJECTION_STATEMENT_REFUSED` when the statement is wrong as written
   */
  fixedColumns(sql: string): readonly string[];

  /**
   * The rows of one statement of a reduce, read as the caller takes them. It may call only functions whose answer is the
   * same on every run and machine, and a date function fails over `now`, as does a text with a NUL where the runtime
   * would cut it.
   *
   * @throws VatError `PROJECTION_STATEMENT_REFUSED` when the statement is wrong as written, and
   *   `PROJECTION_ROWS_UNREADABLE` when it fails on a value: both as the rows are read
   */
  fixedRows(sql: string): Iterable<Record<string, unknown>>;

  /** Create and fill the tables of one reduce, once in a run. */
  writeReduce(tables: readonly SqlTable[]): Promise<void>;

  /** Release the connection. Idempotent; every other call refuses afterwards. */
  close(): Promise<void>;
}

/**
 * The full queryable schema — every projection table AND every derived
 * relation — holding no rows, able only to COMPILE a statement.
 *
 * 🔑 **Why this is not a method on {@link RunDatabase}.** A statement is
 * compiled before the run has evaluated any lens, so the preflight needs every
 * derived relation to exist. The run database deliberately has none until a lens
 * writes it — that absence is how a statement over an unevaluated relation is
 * refused. A compile method on the run database would therefore reject every
 * check over `edges`; one on a database WITH the relations would be a run database
 * whose empty tables answer `0`. A type that can compile and cannot answer is
 * the only shape where neither mistake is expressible.
 */
export interface ProjectionCompileProbe {
  /**
   * Compile one statement and throw it away, running NOTHING.
   *
   * 🔑 **The point is what it does not do.** SQLite resolves every table and
   * column name at *prepare* time, so a typo is knowable before a single row
   * exists — but the only way to learn that was to run the statement, and by
   * then the caller had paid for a full projection population. Measured on a
   * real adopter: `SELECT path, no_such_column FROM blobs` cost **8.3 s**, all
   * of it building a projection the statement could never have read.
   *
   * ⚠️ It must not EXECUTE, and that is why this exists rather than a
   * `query()` against an empty store. Execution is where a check's unbounded
   * cost lives — `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c)`
   * compiles instantly and then never returns, so a preflight that stepped it
   * would hang before the run it was meant to make cheap even started.
   * `EXPLAIN` is not the alternative: `assertIsQuery` refuses it by
   * design, because admitting a prefix means deciding safety past the first
   * token.
   *
   * Runs the same kind, single-statement and placeholder-count gates as
   * {@link RunDatabase.query}, so a statement refused for what it IS — or for what the
   * caller forgot to bind — is refused just as early as one refused for what
   * it names.
   *
   * @param sql - One `SELECT`, `WITH` or `VALUES` statement
   * @param parameters - What the caller WILL bind when it runs the statement.
   *   Required rather than defaulted, because an omitted argument would read as
   *   "no values" and silently pass every under-bound statement through the
   *   very preflight meant to catch it early
   * @throws The same errors {@link RunDatabase.query} throws for a statement that is not a
   *   query, is more than one statement, does not pair its placeholders with
   *   `parameters`, or names something the schema lacks
   */
  assertCompiles(sql: string, parameters: readonly SqliteValue[]): void;

  /** Release the connection. Idempotent; every other call refuses afterwards. */
  close(): Promise<void>;
}

/**
 * The rows of one lens evaluation, keyed by {@link DERIVED_TABLES}'s own keys.
 *
 * Every relation is optional, and omitting one leaves it UNTOUCHED while passing
 * an empty array CLEARS it.
 *
 * 🪤 **Omitting is not equivalent to passing empty, and the difference is a
 * hazard rather than a convenience.** An earlier docstring said the two "read
 * the same to SQL" — true only on a virgin store. Write `{lensContexts, edges}`
 * and then `{edges}`, and `edges` describes the second evaluation while
 * `lens_contexts` still describes the first: a join across two answers to two
 * questions, which is the exact double-count `writeDerived` clears each relation
 * to prevent. ⇒ **A caller should pass every relation it evaluated, every time.**
 * `EvaluatedLenses` makes all three fields required for precisely this reason.
 */
type DerivedRows = {
  readonly [Name in DerivedTableName]?: readonly Record<string, unknown>[];
};

/**
 * One derived relation's prepared statements.
 *
 * Deliberately not a `TablePlan` (in `store.ts`) with the extent fields left absent: six
 * of that type's seven optional members exist to serve the extent partition,
 * which a derived relation does not have, and reusing it would invite a reader
 * to look for a `selectExtent` that is missing for a reason no comment states.
 * The statement-reuse requirement in `TablePlan`'s header applies here
 * identically, which is why these are memoized rather than prepared per write.
 */
interface DerivedPlan {
  readonly spec: DerivedTableSpec;
  /** Each declared column paired with what it holds, in registry order: what a row encodes by. */
  readonly columns: RowColumns;
  /** The canonical row order its rows are inserted in. */
  readonly compare: RowComparator;
  readonly insert: StatementSync;
  /** Empty the relation, so one evaluation replaces another rather than joining it. */
  readonly clear: StatementSync;
}

/**
 * Open the run database: create exactly the relations handed in, and fill each with its rows.
 *
 * The point is not speed — it is that **the same SQL gets the same answer
 * whether or not a fact store exists**. Whatever `populate()` returns, served
 * from the store or derived, is what the caller hands in, and the SQL runs here.
 *
 * - **Exactly the mapped relations**, in today's table shape (an extent-scoped
 *   table leads with `storeRootId` and `storeTreeHash`), from the one
 *   {@link queryableSpecs} the compile probe also creates from. No `extents`,
 *   no `blob_keys`.
 * - **Canonical order**: each relation's rows are inserted sorted by
 *   `compareRows`, so a statement without `ORDER BY` answers alike whichever
 *   order the population produced them in.
 * - **Each relation from the source its caller named** ({@link RelationSource}): the run's
 *   decoded rows in one transaction of plain `INSERT`s (nothing to clear, evict or vacuum,
 *   since the database is new), the store's rows copied inside SQLite
 *   (`copyStoredRelation`), or `data__values` joined there (`joinDataValues`). Counted as one
 *   `hydration.writes` when it filled a relation, every inserted row as `hydration.rows.written`
 *   and every copied or joined row as `hydration.rows.copied`.
 *
 * 🪤 **This deliberately does not configure the connection the way the
 * file-backed store does, and that is not a tidiness choice.** Every pragma that
 * configuration sets is a property of a *file*:
 *
 * - `journal_mode = WAL` is the sharp one. On an in-memory database SQLite
 *   *accepts the statement without throwing* and leaves the mode at `memory`,
 *   so the WAL switch's retry loop never sees `'wal'`, burns every attempt on a
 *   blocking wait, and ends about a second later naming a rollback journal,
 *   when this is a memory journal. Wrong answer, wrong diagnosis, one second of
 *   latency to deliver them.
 * - `busy_timeout` covers contention between connections; nothing else can
 *   reach this database.
 * - `auto_vacuum` and `synchronous` describe how pages reach a file there is
 *   none of.
 *
 * @param hydration - The run's root id and the relations to hydrate
 * @returns The open run database, holding those relations; close it when done
 * @throws Error When a mapped name is not a queryable relation, or a source cannot fill the relation
 *   it is mapped to: driver invariants, since the caller plans from the same registries
 */
export function hydrateRunDatabase(hydration: RunDatabaseHydration): RunDatabase {
  const { fromRows, fromStore, joined } = plannedFills(hydration.relations);
  const database = openMemoryDatabase();
  try {
    registerScalarFunctions(database);
    let written = 0;
    // 🚨 Only what was planned. A relation absent from the map is ABSENT from
    // the database, so a statement naming it fails `no such table` rather than
    // reading an empty table that answers `0`.
    if (fromRows.length > 0) {
      const leading = [hydration.rootId, RUN_TREE_HASH];
      inTransaction(database, () => {
        for (const { relation, rows } of fromRows) {
          written += insertRelation(database, relation, relation.extentKeyed ? leading : [], rows);
        }
      });
    }
    let copied = 0;
    for (const { relation, stored } of fromStore) copied += copyStoredRelation(database, relation, stored);
    if (joined !== undefined) {
      const filled = joinDataValues(database, joined, hydration.relations);
      written += filled.written;
      copied += filled.joined;
    }
    if (written > 0) countWork('hydration.rows.written', written);
    if (copied > 0) countWork('hydration.rows.copied', copied);
    if (hydration.relations.size > 0) countWork('hydration.writes', 1);
    return new SqliteRunDatabase(database);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** A hydration's relations, by how each is filled. */
interface PlannedFills {
  readonly fromRows: readonly { readonly relation: QueryableRelation; readonly rows: RelationRows }[];
  readonly fromStore: readonly { readonly relation: QueryableRelation; readonly stored: StoredRows }[];
  /** What `data__values` is joined from, when it is named so. */
  readonly joined: DataValuesSource | undefined;
}

/**
 * Sort a hydration's relations by how each is filled, before any database is opened.
 *
 * @param relations - The relations to hydrate, by SQL name
 * @returns Them, by kind of source
 * @throws Error When a name is not a queryable relation, or its source cannot fill it
 */
function plannedFills(relations: RunDatabaseHydration['relations']): PlannedFills {
  const byName = new Map(queryableSpecs().map((relation) => [relation.spec.name, relation]));
  const fromRows: { relation: QueryableRelation; rows: RelationRows }[] = [];
  const fromStore: { relation: QueryableRelation; stored: StoredRows }[] = [];
  let joined: DataValuesSource | undefined;
  for (const [name, source] of relations) {
    const relation = byName.get(name);
    if (relation === undefined) {
      throw new Error(`"${name}" is not a queryable relation, so a run database cannot hold it.`);
    }
    if ('rows' in source) {
      fromRows.push({ relation, rows: source.rows });
    } else if ('joined' in source) {
      if (name !== DERIVED_TABLES.dataValues.name) throw new Error(`"${name}" is not joined from routes and nodes: only "${DERIVED_TABLES.dataValues.name}" is.`);
      joined = source.joined;
    } else if (isCopyEligible(relation.spec)) {
      fromStore.push({ relation, stored: source.stored });
    } else {
      throw new Error(`"${name}" cannot be copied from the store: it is not copy-eligible (isCopyEligible), so its copied rows are not proved to be the run's in compareRows' order.`);
    }
  }
  return { fromRows, fromStore, joined };
}

/**
 * Create one relation and fill it by copying the store's rows for the run's identities inside
 * SQLite: no row is decoded into JavaScript or re-encoded.
 *
 * @param database - The run database, outside any transaction
 * @param relation - A relation {@link isCopyEligible} admits
 * @param stored - The store and the identities, by tier
 * @returns How many rows it copied
 * @throws What {@link insertFromStore} throws, and TypeError When the source's tier is not the relation's
 */
function copyStoredRelation(database: DatabaseSync, relation: QueryableRelation, stored: StoredRows): number {
  const filter = copyFilterOf(relation.spec, stored);
  const table = quoteIdentifier(relation.spec.name);
  const names = projectionColumnTypes(relation.spec).map(([column]) => column);
  const columns = names.map((column) => quoteIdentifier(column)).join(', ');
  const from = names.map((column) => filter.column(column)).join(', ');
  const order = relation.spec.primaryKey.map((column) => filter.column(column)).join(', ');
  database.exec(relation.createSql);
  return insertFromStore(database, stored.store, filter.assertHeld, (held) => Number(database
    .prepare(`INSERT INTO main.${table} (${columns}) SELECT ${from} FROM ${filter.from} WHERE ${filter.where} ORDER BY ${order}`)
    .run(held).changes));
}

/**
 * Create `data__values` and fill it by joining the run's routes to its nodes inside SQLite.
 *
 * The nodes are read where they already are: the run database's own `data__nodes` when this hydration
 * filled it from the same source, else the attached store's. Only rows in hand with no `data__nodes`
 * named must be inserted first. That table and the routes' are scratch, dropped before this returns:
 * a relation nobody named must not exist (see the header), and a named `data__routes` is written by
 * {@link RunDatabase.writeDerived} afterwards.
 *
 * @param database - The run database, outside any transaction, its other relations filled
 * @param source - The routes and the nodes' source
 * @param relations - What this hydration was handed, by SQL name
 * @returns How many scratch rows it inserted and how many rows it joined
 * @throws What {@link insertFromStore} throws
 * @throws Error When `data__routes` is hydrated too, or `data__nodes` from another source: the join
 *   would then read, and drop, a relation that is not its own
 */
function joinDataValues(database: DatabaseSync, source: DataValuesSource, relations: RunDatabaseHydration['relations']): { readonly written: number; readonly joined: number } {
  const { nodes } = source;
  const relationOf = new Map(queryableSpecs().map((relation) => [relation.spec, relation]));
  const [values, routesTable, nodesTable] = [DERIVED_TABLES.dataValues, DERIVED_TABLES.dataRoutes, ROW_SET_TABLES.dataNodes]
    .map((spec) => relationOf.get(spec)) as [QueryableRelation, QueryableRelation, QueryableRelation];
  const hydratedNodes = relations.get(nodesTable.spec.name);
  if (relations.has(routesTable.spec.name) || (hydratedNodes !== undefined && hydratedNodes !== nodes)) {
    throw new Error(`"${values.spec.name}" is joined from its own routes and nodes, so "${routesTable.spec.name}" cannot be hydrated beside it, nor "${nodesTable.spec.name}" from another source.`);
  }
  const scratch = [{ relation: routesTable, rows: source.routes as RelationRows }];
  if (hydratedNodes === undefined && 'rows' in nodes) scratch.push({ relation: nodesTable, rows: nodes.rows });
  let written = 0;
  inTransaction(database, () => {
    database.exec(values.createSql);
    for (const { relation, rows } of scratch) written += insertRelation(database, relation, [], rows);
  });
  const joinFrom = (at: RowsAt, bound: Record<string, string>): number => Number(database.prepare(insertDataValuesSql(at)).run(bound).changes);
  const joined = hydratedNodes === undefined && 'stored' in nodes
    ? insertFromStore(database, nodes.stored.store, rowSetCopyFilter(ROW_SET_TABLES.dataNodes, nodes.stored.ids, values.spec.name).assertHeld, (held) => joinFrom({ in: 'store', schema: STORE_SCHEMA, givenBy: 'numbers' }, { held }))
    : joinFrom({ in: 'run' }, {});
  for (const { relation } of scratch) database.exec(`DROP TABLE main.${quoteIdentifier(relation.spec.name)}`);
  return { written, joined };
}

/**
 * Run one `INSERT ... SELECT` over the store's rows of the run's identities, inside SQLite.
 *
 * The store is attached READ-ONLY for the copy and DETACHED before this returns, success or not, so
 * no statement the run asks can reach it (the SQL gate maps root pages only after hydration, and
 * refuses `ATTACH` and schema reads besides). The tier's ledger check and the copy share one read
 * transaction, so they see one snapshot: an identity the ledger holds there has exactly the rows the
 * run's read saw (stored rows are immutable per identity and leave only with their ledger row).
 *
 * 🪤 A deferred `BEGIN`, never {@link inTransaction}'s `BEGIN IMMEDIATE`: that takes a write lock on
 * every attached database, the shared store included.
 *
 * @param database - The run database, outside any transaction (`ATTACH` cannot run inside one)
 * @param store - The store the identities were read from
 * @param assertHeld - The identities' ledger check
 * @param insert - Runs the statement, reading the store under {@link STORE_SCHEMA}, given what the check answered
 * @returns How many rows it inserted
 * @throws {@link StoredRowsEvictedError} When an identity left the tier's ledger, naming it by tier
 * @throws Error When the store has no file to attach, or is closed
 */
function insertFromStore<Held>(database: DatabaseSync, store: FactStore, assertHeld: (database: DatabaseSync) => Held, insert: (held: Held) => number): number {
  return store.attachedTo(database, STORE_SCHEMA, () => {
    database.exec('BEGIN');
    try {
      const inserted = insert(assertHeld(database));
      database.exec('COMMIT');
      return inserted;
    } catch (error) {
      failAfter(error, () => database.exec('ROLLBACK'));
    }
  });
}

/** How one copy is kept to the run's identities: its tier's ledger check, and the copy's predicate. */
interface CopyFilter {
  /**
   * Refuse, inside the copy's transaction, when an identity left the tier's ledger.
   *
   * @returns What {@link CopyFilter.where}'s placeholder is bound to, good only in that transaction
   * @throws {@link StoredRowsEvictedError} Naming what left, by tier
   */
  readonly assertHeld: (database: DatabaseSync) => string;
  /** What the copy reads: the relation's stored table, joined to its ledger where that holds some of its columns. */
  readonly from: string;
  /** One of the relation's columns as {@link CopyFilter.from} spells it. */
  readonly column: (name: string) => string;
  /** The copy's `WHERE` over the ledger rows, with one placeholder. */
  readonly where: string;
}

/**
 * The filter for one relation's copy, by the source's tier, refusing a tier that is not the
 * relation's.
 *
 * @param spec - The relation being copied
 * @param stored - The store and the identities, by tier
 * @returns The filter
 * @throws TypeError When the source's tier is not the relation's
 */
function copyFilterOf(spec: QueryableRelationSpec, stored: StoredRows): CopyFilter {
  if (stored.tier === 'blob') {
    if (spec.kind !== 'projection' || spec.scope !== 'blob') throw new TypeError(`"${spec.name}" is not a blob-scoped table, so a blob-tier source cannot fill it.`);
    return blobCopyFilter(spec, stored.contentKeys);
  }
  if (spec.kind !== 'rowSet') throw new TypeError(`"${spec.name}" is not a row-set table, so a row-set source cannot fill it.`);
  return rowSetCopyFilter(spec, stored.ids);
}

/**
 * The blob tier's filter: the ledger's rows of the keys, and each one's stored rows found by its
 * number, which joins and does nothing else, as {@link rowSetCopyFilter}'s does. Checked against
 * `blob_keys`.
 *
 * @param spec - The blob-scoped table being copied
 * @param contentKeys - The hit's keys; a key named twice is one
 * @returns The filter
 */
function blobCopyFilter(spec: StoredTableSpec, contentKeys: readonly ContentKey[]): CopyFilter {
  const keys = [...new Set(contentKeys)];
  const parameter = JSON.stringify(keys);
  const admitted = 'IN (SELECT value FROM json_each(?))';
  return {
    from: numberedJoinSql(spec, STORE_SCHEMA),
    column: (column) => joinedColumn(spec, column),
    where: `k.${quoteIdentifier(BLOB_KEY_COLUMN)} ${admitted}`,
    assertHeld: (database) => {
      const { held } = database
        .prepare(`SELECT COUNT(*) AS held FROM ${STORE_SCHEMA}.${quoteIdentifier(BLOB_KEYS_TABLE)} WHERE ${quoteIdentifier(BLOB_KEY_COLUMN)} ${admitted}`)
        .get(parameter) as { held: number };
      if (held !== keys.length) throw new StoredRowsEvictedError({ tier: 'blob', relation: spec.name, missing: keys.length - held });
      return parameter;
    },
  };
}

/**
 * The row-set tier's filter: the run's ids as the ledger's numbers ({@link rowSetNumbersOf}), read by
 * the check and bound to the copy beside it, so each identity is matched once. The numbers only
 * select and join: the copy orders by the relation's own key.
 *
 * @param spec - The row-set table being copied
 * @param ids - The run's row sets; an id named twice is one
 * @param relation - The relation being filled, for the eviction: another than the table when it is joined from it
 * @returns The filter
 * @throws TypeError When an id belongs to another instance than the table's
 */
function rowSetCopyFilter(spec: StoredRowSetSpec, ids: readonly RowSetId[], relation: string = spec.name): CopyFilter {
  const foreign = ids.find((id) => id.instance !== spec.instance);
  if (foreign !== undefined) {
    throw new TypeError(`"${spec.name}" holds the "${spec.instance}" instance's row sets, not "${foreign.instance}"'s.`);
  }
  const unique = [...new Map(ids.map((id) => [rowSetIdText(id), id])).values()].sort(compareRowSetIds);
  return {
    from: numberedJoinSql(spec, STORE_SCHEMA),
    column: (column) => joinedColumn(spec, column),
    where: `k.${quoteIdentifier(ROW_SET_ID_COLUMN)} IN (SELECT value FROM json_each(?))`,
    assertHeld: (database) => {
      const numbers = rowSetNumbersOf(prepareRowSetLookup(database, STORE_SCHEMA), unique);
      const missing = unique.filter((_, index) => numbers[index] === undefined);
      if (missing.length > 0) throw new StoredRowsEvictedError({ tier: 'rowSet', relation, ids: missing });
      return JSON.stringify(numbers);
    },
  };
}

/** The number of the instance some routes' row sets are of, as the statements that join them bind it; null when the ledger names none. */
type InstanceBound = Readonly<Record<typeof INSTANCE_ID_COLUMN, number | null>>;

/**
 * The ledger check of a map's tables, joined from its routes: every `facts` route's row set is still held. It reads the routes
 * where the join does and looks each up by its whole identity in the join's own snapshot, so nothing the run learned of
 * the store before is trusted, and one statement checks however many there are.
 *
 * @param instance - The instance every route's row set is of
 * @param routes - The SQL name of the routes, already filled
 * @param relation - What is joined from them, for the eviction
 * @returns The check, for {@link insertFromStore}
 */
function routesHeld(instance: RowSetInstanceFields, routes: string, relation: string): (database: DatabaseSync) => InstanceBound {
  return (database) => {
    const number = database.prepare(selectInstanceNumberSql(STORE_SCHEMA)).get(instanceFieldsOf(instance))?.[INSTANCE_ID_COLUMN];
    const bound = { [INSTANCE_ID_COLUMN]: number === undefined ? null : Number(number) };
    const gone = database.prepare(rowSetsGoneSql(routes, STORE_SCHEMA)).all(bound) as unknown as Pick<RowSetId, 'contentKey' | 'variant'>[];
    if (gone.length > 0) throw new StoredRowsEvictedError({ tier: 'rowSet', relation, ids: gone.map((file) => ({ ...instance, ...file })) });
    return bound;
  };
}

/**
 * Create one relation and insert its rows in canonical order.
 *
 * @param database - The run database, inside the hydration transaction
 * @param relation - The relation's DDL and `INSERT`
 * @param leading - Values bound ahead of each row's own columns: the extent key, or nothing
 * @param rows - The run's rows of it
 * @returns How many rows it inserted
 */
function insertRelation(
  database: DatabaseSync,
  relation: Pick<QueryableRelation, 'createSql' | 'insertSql'> & { readonly spec: Pick<QueryableRelationSpec | StoredRowSetSpec, 'primaryKey' | 'columns' | 'schema'> },
  leading: readonly string[],
  rows: RelationRows,
): number {
  database.exec(relation.createSql);
  const insert = database.prepare(relation.insertSql);
  const columns = projectionColumnTypes(relation.spec);
  for (const row of [...rows].sort(compareRows(relation.spec))) {
    insert.run(...leading, ...encodeRow(columns, row));
  }
  return rows.length;
}

/**
 * Open a {@link ProjectionCompileProbe}: the full queryable schema, derived
 * relations included, in memory, with no rows and no way to ask for any.
 *
 * Every derived relation is created up front HERE, which is exactly what the
 * run database must not do — and safe here only because nothing can read this
 * database's empty tables as an answer. Created from {@link queryableSpecs},
 * the source hydration creates from, so the probe holds exactly what hydration
 * can create: `SELECT * FROM extents` refuses at preflight.
 *
 * @returns An open probe; close it when done
 */
export function openProjectionCompileProbe(): ProjectionCompileProbe {
  const database = openMemoryDatabase();
  try {
    registerScalarFunctions(database);
    for (const { createSql } of queryableSpecs()) database.exec(createSql);
    return new SqliteCompileProbe(database);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** The {@link ProjectionCompileProbe} contract over one in-memory connection. */
class SqliteCompileProbe implements ProjectionCompileProbe {
  /** This handle's gate state, the reference pointers read off its own connection. */
  readonly #gate: GateConnection;
  #closed = false;

  /** @param database - An open connection holding the full queryable schema */
  constructor(database: DatabaseSync) {
    this.#gate = openGate(database);
  }

  /** @inheritdoc */
  assertCompiles(sql: string, parameters: readonly SqliteValue[]): void {
    if (this.#closed) throw new Error('This compile probe is closed');
    // Compiled and discarded: the step callback does nothing. `.all()` is
    // deliberately NOT called — stepping is the unbounded half, and the whole
    // value of this method is being the half that is not.
    runGated(this.#gate, sql, parameters, () => undefined);
  }

  /** @inheritdoc */
  close(): Promise<void> {
    return promised(() => {
      // Nothing reads this database after the preflight, so there is no
      // transaction or statement cache to settle first.
      if (!this.#closed) {
        this.#closed = true;
        this.#gate.database.close();
      }
    });
  }
}

/** The {@link RunDatabase} contract over one in-memory connection. */
class SqliteRunDatabase implements RunDatabase {
  readonly #database: DatabaseSync;
  /** This handle's gate state, the reference pointers read off its own connection. */
  readonly #gate: GateConnection;
  /**
   * Derived-relation statements by registry key, each prepared by the write that
   * CREATED its table — so a key's presence here means the relation exists. See
   * {@link SqliteRunDatabase.writeDerived}.
   */
  readonly #derivedPlans = new Map<string, DerivedPlan>();
  /** Made by the first statement of a reduce. */
  #dates: FixedDates | undefined;
  #closed = false;

  /** @param database - An open in-memory connection, already hydrated */
  constructor(database: DatabaseSync) {
    this.#database = database;
    this.#gate = openGate(database);
  }

  /** @inheritdoc */
  query(sql: string, ...parameters: readonly SqliteValue[]): readonly Record<string, unknown>[] {
    this.#assertOpen();

    // 🪤 A write is refused by the gate before it runs, from the compiled
    // program and never from the text: `StatementSync` exposes no read-only flag
    // (verified on Node 24.13.1 — `readOnly` is simply absent), and
    // pattern-matching the caller's SQL is a denylist that loses to the first
    // `WITH c AS (…) DELETE FROM …` nobody thought of. The gate's `EXPLAIN`
    // shows the write transaction such a program opens, whatever its spelling.
    // `PRAGMA query_only` stays armed while the statement steps, as a second
    // guard: the engine refusing, which no phrasing talks out of it.
    //
    // ⚠️ **The blast radius, as shipped.** Two axes, and the pragma only covers
    // the first.
    //
    // *Writes.* Measured on Node 24.13.1 under `query_only = 1`: `DELETE` is
    // refused, and so are temp tables and views, `load_extension` and
    // `readfile`. `VACUUM INTO '/any/path'` throws `attempt to write a readonly
    // database` but creates the file first. `ATTACH DATABASE '/any/path' AS x`
    // is ACCEPTED and creates a zero-byte file there — a nuisance-write
    // primitive rather than a destructive one, since neither truncates an
    // existing non-SQLite file (`ATTACH` on one fails `file is not a database`
    // with the contents intact). `ATTACH` and `PRAGMA` no longer arrive here at
    // all: the kind gate refuses both, which also closed `PRAGMA cache_size` and
    // `PRAGMA temp_store_directory = '/tmp'`, each of which the pragma accepted.
    //
    // *Compute and memory, uncovered.* There is **no timeout and no row cap**,
    // and `.all()` materialises every row before returning. A runaway statement
    // therefore blocks the event loop, which is why no in-process timer can
    // rescue it: `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c)
    // SELECT count(*) FROM c` was still running at 25 s and 115 MB RSS through
    // the CLI, and `SELECT length(randomblob(64*1024*1024))` returns
    // 67,108,864 — allocated. Every one of those is a plain `SELECT`, so no gate
    // here can see it; a real timeout needs a kill-able execution context, which
    // is a design decision above this function. Stated rather than implied
    // because a reader sizing up the blast radius deserves the real one.
    //
    // Restored in `finally` because this connection is the one `writeDerived`
    // uses too: leaving it read-only would turn the next lens write into
    // "attempt to write a readonly database" somewhere with no query in sight.
    //
    // Counts one `statement.explained` (the gate's `EXPLAIN`); the load that filled
    // this database was counted as hydration when it happened.
    return runGated(
      this.#gate,
      sql,
      parameters,
      (statement) => statement.all(...parameters) as readonly Record<string, unknown>[],
    );
  }

  /** @inheritdoc */
  columns(sql: string, ...parameters: readonly SqliteValue[]): readonly string[] {
    this.#assertOpen();
    // Through the same gates as `query`, and then prepared but never stepped.
    // `StatementSync.columns()` is why the engines floor is 22.16.0, not 22.13.0:
    // Node added it in 22.16.0 (see the package header for the rejected
    // alternative).
    return runGated(this.#gate, sql, parameters, (statement) => statement.columns().map((column) => column.name));
  }

  /**
   * @inheritdoc
   *
   * Each relation's table is created — and its statements prepared — by the
   * first write that names it, never before: the absence of an unwritten
   * relation is the query lane's refusal of it (see the interface).
   *
   * Counts no work counter: a lens's rows are the lens-evaluation cost, counted
   * where that mechanism lands, not hydration.
   */
  writeDerived(rows: DerivedRows): Promise<void> {
    const bundle = rows as Record<string, readonly Record<string, unknown>[] | undefined>;
    // Omitted is not the same as empty: an omitted relation is one this evaluation has nothing to say
    // about, and clearing or creating it would be this method inventing a claim. An empty ARRAY does
    // mean "no rows", and creates-then-clears, so the two are told apart here.
    const relations = allDerivedSpecs().flatMap((spec) => {
      const supplied = bundle[spec.key];
      return supplied === undefined ? [] : [{ spec, rows: supplied }];
    });
    return this.#writing(() => { this.#writeRows(relations); });
  }

  /** @inheritdoc */
  writeMaps(maps: readonly MapRelations[]): Promise<void> {
    return this.#writing(() => {
      readingJsonReals(this.#database, () => { for (const map of maps) this.#writeMap(map); });
    });
  }

  /** @inheritdoc */
  fixedColumns(sql: string): readonly string[] {
    const dates = this.#openDates();
    try {
      return fixedColumnsGated(this.#gate, sql);
    } finally {
      dates.close();
    }
  }

  /** @inheritdoc */
  * fixedRows(sql: string): Generator<Record<string, unknown>, void> {
    const dates = this.#openDates();
    try {
      yield* fixedRowsGated(this.#gate, sql);
    } finally {
      dates.close();
    }
  }

  #openDates(): FixedDates {
    this.#assertOpen();
    this.#dates ??= new FixedDates(this.#database);
    this.#dates.open();
    return this.#dates;
  }

  /** @inheritdoc */
  writeReduce(tables: readonly SqlTable[]): Promise<void> {
    return this.#writing(() => { this.#writeRows(tables); });
  }

  /** One map's relations: the routes are read by the joins that fill the tables. */
  #writeMap({ routes, tables, rowSets }: MapRelations): void {
    const database = this.#database;
    this.#writeRows([routes]);
    for (const spec of tables) database.exec(createDerivedTableSql(spec));
    const fill = (at: RowsAt, bound: InstanceBound | Record<string, never>): number => tables.reduce(
      (filled, spec, table) => filled + Number(database.prepare(insertMapTableSql(spec, routes.spec.name, at)).run({ ...bound, table }).changes),
      0,
    );
    const table = MAP_ROW_SET_TABLES.mapRows;
    if ('stored' in rowSets) {
      const { store, instance } = rowSets.stored;
      if (routes.rows.some(({ state }) => state === 'facts')) insertFromStore(database, store, routesHeld(instance, routes.spec.name, routes.spec.name), (bound) => fill({ in: 'store', schema: STORE_SCHEMA, givenBy: 'instance' }, bound));
      return;
    }
    inTransaction(database, () => {
      insertRelation(database, { spec: table, createSql: createRowSetTableSql(table), insertSql: insertRowSetSql(table) }, [], rowSets.rows);
      fill({ in: 'run' }, {});
      // Scratch: a statement must not find it, nor the next map's rows meet this one's.
      database.exec(`DROP TABLE main.${quoteIdentifier(table.name)}`);
    });
  }

  /** Runs one write, and keeps what it leaves known to the handle. */
  #writing(write: () => void): Promise<void> {
    return promised(() => {
      this.#assertOpen();
      const knownBefore = new Set(this.#derivedPlans.keys());
      let failed = false;
      try {
        write();
      } catch (error) {
        failed = true;
        // The rollback removed every table this write created; forget their plans
        // too, or the next write would skip the `CREATE` and fail `no such table`.
        for (const key of this.#derivedPlans.keys()) {
          if (!knownBefore.has(key)) this.#derivedPlans.delete(key);
        }
        throw error;
      } finally {
        // A created relation has root pages the gate must map, or a statement naming it
        // reads a page no relation holds. After a failed write the original failure wins.
        refreshRelationPagesAfter(this.#gate, failed);
      }
    });
  }

  /** One write's transaction: create, clear and fill each relation. */
  #writeRows(relations: readonly SqlTable[]): void {
    inTransaction(this.#database, () => {
      for (const { spec, rows } of relations) {
        const plan = this.#derivedPlanFor(spec);
        plan.clear.run();
        // In canonical order, as hydration inserts: a statement without
        // `ORDER BY` then answers alike whatever order the rows came in.
        for (const row of [...rows].sort(plan.compare)) {
          plan.insert.run(...encodeRow(plan.columns, row));
        }
      }
    });
  }

  /**
   * One derived relation's statements — creating its table on first use.
   *
   * Called inside `writeDerived`'s transaction, so a write that fails rolls the
   * `CREATE TABLE` back with its rows. 🪤 The memo is then ahead of the schema:
   * it holds statements for a table the rollback removed. Dropped on failure for
   * that reason, so the next write creates the table again.
   *
   * @param spec - The relation
   * @returns Its plan
   */
  #derivedPlanFor(spec: DerivedTableSpec): DerivedPlan {
    const cached = this.#derivedPlans.get(spec.key);
    if (cached !== undefined) return cached;
    this.#database.exec(createDerivedTableSql(spec));
    const plan: DerivedPlan = {
      spec,
      columns: projectionColumnTypes(spec),
      compare: compareRows(spec),
      insert: this.#database.prepare(insertDerivedSql(spec)),
      clear: this.#database.prepare(`DELETE FROM ${quoteIdentifier(spec.name)}`),
    };
    this.#derivedPlans.set(spec.key, plan);
    return plan;
  }

  /** @inheritdoc */
  close(): Promise<void> {
    return promised(() => {
      if (this.#closed) return;
      this.#closed = true;
      this.#database.close();
    });
  }

  /**
   * @throws Error When the run database has been closed
   */
  #assertOpen(): void {
    if (this.#closed) {
      throw new Error('This run database is closed');
    }
  }
}
