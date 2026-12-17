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

import { DatabaseSync, type StatementSync } from 'node:sqlite';

import {
  compareRows,
  compareRowSetIds,
  type ContentKey,
  ContentKeySchema,
  type DerivedTableName,
  type DerivedTableSpec,
  type FactStore,
  type QueryableRelationSpec,
  type ReducedPart,
  type RowComparator,
  type RowSetId,
  type RowSetTableEntry,
  type StoredReduceSpec,
  allDerivedSpecs,
  projectionColumnTypes,
  projectionRowShape,
  quoteIdentifier,
  REDUCE_KEY_COLUMN,
  REDUCE_ORDINAL_COLUMN,
  rowSetIdText,
  STORE_BOOKKEEPING_TABLES,
  storedReduceSpecs,
  StoredRowsEvictedError,
} from '@vibe-agent-toolkit/resources';
import { compareCodeUnits, countWork, promised } from '@vibe-agent-toolkit/utils';

import { registerScalarFunctions } from './scalar-functions.js';
import {
  BLOB_KEY_COLUMN,
  BLOB_KEYS_TABLE,
  blobKeyColumn,
  createDerivedTableSql,
  insertDerivedSql,
  type QueryableRelation,
  queryableSpecs,
  REDUCE_KEYS_TABLE,
  REDUCE_LEDGER_KEY_COLUMN,
} from './schema-sql.js';
import { type GateConnection, openGate, refreshRelationPagesAfter, runGated } from './sql-gate.js';
import { failAfter, inTransaction } from './store.js';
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
     * The run's routed row sets, and only those: each `(content key, variant)` is matched as a
     * pair, never as two independent sets, so a foreign variant of the same bytes is never copied.
     */
    readonly ids: readonly RowSetId[];
  }
  | {
    readonly tier: 'reduce';
    /** The store the run's stored answers were read from, attached as for the other tiers. */
    readonly store: FactStore;
    /** Every key a store part of {@link RunDatabase.writeReduced} names, and no other. */
    readonly keys: readonly string[];
  };

/**
 * Where one hydrated relation's rows come from: the run's own decoded rows, or the store the run was
 * served from, copied inside SQLite. Required and one of the two, so no relation is hydrated from a
 * source its caller did not name: a store-off or derived run always passes `rows`.
 */
export type RelationSource = { readonly rows: RelationRows } | { readonly stored: StoredRows };

/**
 * Whether a relation's stored rows may be copied into a run database by a {@link StoredRows} source.
 *
 * A stored relation keyed by content — a blob-scoped projection table or a row-set table; an extent
 * table has no content key to filter by — that one derivation writes in full (no `partitionColumn`:
 * a partitioned table is written per pair as a run reaches it, so a key's stored rows can be a
 * subset of what this run would hold), whose first primary-key column is its content key (declared
 * as a `ContentKeySchema`, the column a copy filters by), and whose every other primary-key column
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

/** A Zod schema's definition, read structurally: this package takes no dependency on Zod. */
type SchemaDefinition = { readonly typeName?: unknown; readonly checks?: unknown; readonly values?: unknown } | undefined;

/**
 * The pattern sources a string column's schema checks, or `undefined` for any other schema.
 *
 * @param schema - A column's schema
 * @returns Its regex checks' sources, in declaration order
 */
function stringPatterns(schema: unknown): readonly string[] | undefined {
  const definition = (schema as { readonly _def?: SchemaDefinition } | undefined)?._def;
  if (definition?.typeName !== 'ZodString' || !Array.isArray(definition.checks)) return undefined;
  return (definition.checks as readonly { readonly kind?: unknown; readonly regex?: unknown }[])
    .flatMap((check) => (check.kind === 'regex' && check.regex instanceof RegExp ? [check.regex.source] : []));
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
  const definition = (schema as { readonly _def?: SchemaDefinition } | undefined)?._def;
  if (definition?.typeName !== 'ZodEnum' || !Array.isArray(definition.values)) return false;
  return definition.values.every((value: unknown) => typeof value === 'string'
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
   * Fill one derived relation part by part, replacing its contents. A store part is copied inside
   * SQLite from `source` with its part's `root` joined in, in the order the answer stored it; a rows
   * part is sorted by the relation's key and inserted. Counts the copied rows as
   * `hydration.rows.copied`.
   *
   * 🔑 Parts must be ordered by `(root, subject)`, a null subject first, each pair once, compared by
   * UTF-16 code units as the computed rows are. The copy never orders by the relation's text key:
   * SQLite compares text by bytes, which disagrees with code units for a character past U+FFFF. A
   * relation that interleaves subjects in its key (`tsconfig_conditions`) is merged by the caller
   * and filled as one rows part.
   *
   * All or nothing: a refusal leaves the relation absent, or as it was.
   *
   * @param relation - A derived relation some reduce stores
   * @param parts - The parts, in order
   * @param source - The store and every store part's key
   * @throws TypeError When no reduce stores `relation`, the parts are out of order, or a store part's key is not in `source.keys`; nothing is written
   * @throws {@link StoredRowsEvictedError} Of the reduce tier, when a key left the store's ledger
   */
  writeReduced(relation: string, parts: readonly ReducedPart[], source: Extract<StoredRows, { tier: 'reduce' }>): void;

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
 *   since the database is new), or the store's rows copied inside SQLite
 *   (`copyStoredRelation`). Counted as one `hydration.writes` when it filled a relation,
 *   every inserted row as `hydration.rows.written` and every copied row as
 *   `hydration.rows.copied`.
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
 * @throws Error When a mapped name is not a queryable relation: a driver
 *   invariant, since the caller plans from the same registries
 */
export function hydrateRunDatabase(hydration: RunDatabaseHydration): RunDatabase {
  const byName = new Map(queryableSpecs().map((relation) => [relation.spec.name, relation]));
  const fromRows: { relation: QueryableRelation; rows: RelationRows }[] = [];
  const fromStore: { relation: QueryableRelation; stored: StoredRows }[] = [];
  for (const [name, source] of hydration.relations) {
    const relation = byName.get(name);
    if (relation === undefined) {
      throw new Error(`"${name}" is not a queryable relation, so a run database cannot hold it.`);
    }
    if ('rows' in source) {
      fromRows.push({ relation, rows: source.rows });
    } else if (isCopyEligible(relation.spec)) {
      fromStore.push({ relation, stored: source.stored });
    } else {
      throw new Error(`"${name}" cannot be copied from the store: it is not copy-eligible (isCopyEligible), so its copied rows are not proved to be the run's in compareRows' order.`);
    }
  }
  const database = new DatabaseSync(':memory:');
  try {
    registerScalarFunctions(database);
    // 🚨 Only what was planned. A relation absent from the map is ABSENT from
    // the database, so a statement naming it fails `no such table` rather than
    // reading an empty table that answers `0`.
    if (fromRows.length > 0) {
      const leading = [hydration.rootId, RUN_TREE_HASH];
      let written = 0;
      inTransaction(database, () => {
        for (const { relation, rows } of fromRows) {
          written += insertRelation(database, relation, relation.extentKeyed ? leading : [], rows);
        }
      });
      countWork('hydration.rows.written', written);
    }
    let copied = 0;
    for (const { relation, stored } of fromStore) copied += copyStoredRelation(database, relation, stored);
    if (fromStore.length > 0) countWork('hydration.rows.copied', copied);
    if (fromRows.length + fromStore.length > 0) countWork('hydration.writes', 1);
    return new SqliteRunDatabase(database);
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Create one relation and fill it by copying the store's rows for the run's identities inside
 * SQLite: no row is decoded into JavaScript or re-encoded.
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
 * @param relation - A relation {@link isCopyEligible} admits
 * @param stored - The store and the identities, by tier
 * @returns How many rows it copied
 * @throws {@link StoredRowsEvictedError} When an identity left the tier's ledger, naming it by tier
 * @throws TypeError When the source's tier is not the relation's
 * @throws Error When the store has no file to attach, or is closed
 */
function copyStoredRelation(database: DatabaseSync, relation: QueryableRelation, stored: StoredRows): number {
  const filter = copyFilterOf(relation.spec, stored);
  const table = quoteIdentifier(relation.spec.name);
  const columns = projectionColumnTypes(relation.spec).map(([column]) => quoteIdentifier(column)).join(', ');
  const order = relation.spec.primaryKey.map((column) => quoteIdentifier(column)).join(', ');
  database.exec(relation.createSql);
  return stored.store.attachedTo(database, STORE_SCHEMA, () => {
    database.exec('BEGIN');
    try {
      filter.assertHeld(database);
      const { changes } = database
        .prepare(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM ${STORE_SCHEMA}.${table} WHERE ${filter.where} ORDER BY ${order}`)
        .run(filter.parameter);
      database.exec('COMMIT');
      return Number(changes);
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
   * @throws {@link StoredRowsEvictedError} Naming what left, by tier
   */
  readonly assertHeld: (database: DatabaseSync) => void;
  /** The copy's `WHERE` over the relation's identity columns, with one placeholder. */
  readonly where: string;
  /** The identities as one JSON array, bound to {@link CopyFilter.where}'s placeholder. */
  readonly parameter: string;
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
    if (spec.kind !== 'projection') throw new TypeError(`"${spec.name}" is not a blob-scoped table, so a blob-tier source cannot fill it.`);
    return blobCopyFilter(spec.name, blobKeyColumn(spec), stored.contentKeys);
  }
  if (stored.tier === 'reduce') {
    throw new TypeError(`"${spec.name}" is filled from a reduce-tier source by writeReduced, never by hydration.`);
  }
  if (spec.kind !== 'rowSet') throw new TypeError(`"${spec.name}" is not a row-set table, so a row-set source cannot fill it.`);
  return rowSetCopyFilter(spec, stored.ids);
}

/**
 * The blob tier's filter: the content-key column `IN` the keys, checked against `blob_keys`.
 *
 * @param relation - The relation's SQL name, for the eviction
 * @param keyColumn - Its content-key column
 * @param contentKeys - The hit's keys; a key named twice is one
 * @returns The filter
 */
function blobCopyFilter(relation: string, keyColumn: string, contentKeys: readonly ContentKey[]): CopyFilter {
  const keys = [...new Set(contentKeys)];
  const parameter = JSON.stringify(keys);
  const admitted = 'IN (SELECT value FROM json_each(?))';
  return {
    where: `${quoteIdentifier(keyColumn)} ${admitted}`,
    parameter,
    assertHeld: (database) => {
      const { held } = database
        .prepare(`SELECT COUNT(*) AS held FROM ${STORE_SCHEMA}.${quoteIdentifier(BLOB_KEYS_TABLE)} WHERE ${quoteIdentifier(BLOB_KEY_COLUMN)} ${admitted}`)
        .get(parameter) as { held: number };
      if (held !== keys.length) throw new StoredRowsEvictedError({ tier: 'blob', relation, missing: keys.length - held });
    },
  };
}

/** The row-set ledger. */
const ROW_SET_LEDGER = STORE_BOOKKEEPING_TABLES.rowSetKeys;

/**
 * One of the row-set ledger's key columns, by the `RowSetId` field it holds, quoted: bound by NAME,
 * as `store.ts` binds the ledger key, so a reordered declaration cannot swap two columns here.
 *
 * @param name - The column, a `RowSetId` field
 * @returns The quoted column
 * @throws TypeError When the ledger's key does not name the column
 */
function rowSetLedgerColumn(name: keyof RowSetId): string {
  if (!(ROW_SET_LEDGER.primaryKey as readonly string[]).includes(name)) {
    throw new TypeError(`"${ROW_SET_LEDGER.name}" keys a row set on no '${name}' column`);
  }
  return quoteIdentifier(name);
}

/**
 * The row-set tier's filter: `(blob, variant)` matched as a PAIR against the ids, and every id
 * looked up in `row_set_keys` by the whole triple, the instance being the table's.
 *
 * ⛔ Never `blob IN (...) AND variant IN (...)`: with `(A, json)` and `(B, jsonc)` routed, that
 * admits the store's `(A, jsonc)`, a foreign row set of the same bytes read as another variant.
 *
 * @param spec - The row-set table being copied
 * @param ids - The run's row sets; an id named twice is one
 * @returns The filter
 * @throws TypeError When an id belongs to another instance than the table's
 */
function rowSetCopyFilter(spec: RowSetTableEntry, ids: readonly RowSetId[]): CopyFilter {
  const foreign = ids.find((id) => id.instance !== spec.instance);
  if (foreign !== undefined) {
    throw new TypeError(`"${spec.name}" holds the "${spec.instance}" instance's row sets, not "${foreign.instance}"'s.`);
  }
  const unique = [...new Map(ids.map((id) => [rowSetIdText(id), id])).values()].sort(compareRowSetIds);
  const parameter = JSON.stringify(unique.map((id) => [id.contentKey, id.variant]));
  const pair = (source: string): string => `json_extract(${source}, '$[0]'), json_extract(${source}, '$[1]')`;
  const [blobColumn, variantColumn] = spec.primaryKey;
  if (blobColumn === undefined || variantColumn === undefined) {
    throw new TypeError(`"${spec.name}" must key a row set by content key and variant.`);
  }
  const ledgerHolds = `${rowSetLedgerColumn('instance')} = ? AND (${rowSetLedgerColumn('contentKey')}, ${rowSetLedgerColumn('variant')}) = (${pair('ids.value')})`;
  return {
    where: `(${quoteIdentifier(blobColumn)}, ${quoteIdentifier(variantColumn)}) IN (SELECT ${pair('value')} FROM json_each(?))`,
    parameter,
    assertHeld: (database) => {
      // Which ids the ledger does NOT hold, by their position in the bound array: exactly the
      // evicted ids, with no text form of an id rebuilt from a row.
      const gone = database
        .prepare(`SELECT ids.key AS position FROM json_each(?) AS ids WHERE NOT EXISTS (SELECT 1 FROM ${STORE_SCHEMA}.${quoteIdentifier(ROW_SET_LEDGER.name)} WHERE ${ledgerHolds}) ORDER BY ids.key`)
        .all(parameter, spec.instance) as { position: number }[];
      const missing = gone.flatMap(({ position }) => unique.slice(position, position + 1));
      if (missing.length > 0) throw new StoredRowsEvictedError({ tier: 'rowSet', relation: spec.name, ids: missing });
    },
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
  relation: QueryableRelation,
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
 * Refuse parts that are not strictly ascending by `(root, subject)`, a null subject first.
 *
 * @param relation - The relation, for the message
 * @param parts - The parts
 * @throws TypeError At the first part that does not follow the one before it
 */
function assertPartsOrdered(relation: string, parts: readonly ReducedPart[]): void {
  for (let index = 1; index < parts.length; index += 1) {
    const before = parts[index - 1];
    const part = parts[index];
    if (before === undefined || part === undefined) continue;
    if (comparePartIds(before, part) >= 0) {
      throw new TypeError(`"${relation}" parts must ascend by (root, subject), a null subject first, each once: part ${String(index)} (${part.root}, ${String(part.subject)}) does not follow (${before.root}, ${String(before.subject)}) in code-unit order.`);
    }
  }
}

/**
 * Compare two parts' `(root, subject)` by code units, a null subject before any other.
 *
 * @param left - A part
 * @param right - Another
 * @returns Negative, zero or positive per the `Array.prototype.sort` contract
 */
function comparePartIds(left: ReducedPart, right: ReducedPart): number {
  const roots = compareCodeUnits(left.root, right.root);
  if (roots !== 0) return roots;
  if (left.subject === null || right.subject === null) return Number(left.subject !== null) - Number(right.subject !== null);
  return compareCodeUnits(left.subject, right.subject);
}

/**
 * The store parts' keys, each once, every one checked against what the source holds.
 *
 * @param relation - The relation, for the message
 * @param parts - The parts
 * @param source - The source
 * @returns The keys
 * @throws TypeError For a key the source does not hold
 */
function storeKeysOf(relation: string, parts: readonly ReducedPart[], source: Extract<StoredRows, { tier: 'reduce' }>): readonly string[] {
  const held = new Set(source.keys);
  const keys = new Set<string>();
  for (const part of parts) {
    if (part.from !== 'store') continue;
    if (!held.has(part.key)) throw new TypeError(`"${relation}" has a store part under key ${part.key}, which the source does not hold.`);
    keys.add(part.key);
  }
  return [...keys];
}

/**
 * Refuse, inside the copy's read transaction, when a key left the store's reduce ledger.
 *
 * @param database - The run database, the store attached
 * @param relation - The relation, for the eviction
 * @param keys - The keys the copy reads
 * @throws {@link StoredRowsEvictedError} Naming every key the ledger does not hold
 */
function assertReduceKeysHeld(database: DatabaseSync, relation: string, keys: readonly string[]): void {
  const column = quoteIdentifier(REDUCE_LEDGER_KEY_COLUMN);
  const present = database
    .prepare(`SELECT ${column} AS key FROM ${STORE_SCHEMA}.${quoteIdentifier(REDUCE_KEYS_TABLE)} WHERE ${column} IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(keys)) as { key: string }[];
  const held = new Set(present.map((row) => row.key));
  const missing = keys.filter((key) => !held.has(key));
  if (missing.length > 0) throw new StoredRowsEvictedError({ tier: 'reduce', relation, keys: missing });
}

/**
 * The statement copying one stored answer's rows of a relation into the run's table: the part's
 * root, then the stored columns, in the order the answer stored them.
 *
 * 🔑 `ORDER BY rowOrdinal`, never the relation's text key: SQLite orders text by bytes, a computed
 * run by code units.
 *
 * @param spec - The derived relation
 * @param stored - Its stored table
 * @returns An `INSERT … SELECT` with two placeholders: the root, then the key
 */
function copyReducedSql(spec: DerivedTableSpec, stored: StoredReduceSpec): string {
  const columns = spec.columns.map((column) => quoteIdentifier(column)).join(', ');
  const select = spec.columns.map((column) => (column === 'root' ? '?' : quoteIdentifier(column))).join(', ');
  return `INSERT INTO ${quoteIdentifier(spec.name)} (${columns}) SELECT ${select} FROM ${STORE_SCHEMA}.${quoteIdentifier(stored.name)} WHERE ${quoteIdentifier(REDUCE_KEY_COLUMN)} = ? ORDER BY ${quoteIdentifier(REDUCE_ORDINAL_COLUMN)}`;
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
  const database = new DatabaseSync(':memory:');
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
    return promised(() => {
      this.#assertOpen();
      const bundle = rows as Record<string, readonly Record<string, unknown>[] | undefined>;
      const knownBefore = new Set(this.#derivedPlans.keys());
      let failed = false;
      try {
        this.#writeDerivedRows(bundle);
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

  /**
   * `writeDerived`'s transaction: create, clear and fill each supplied relation.
   *
   * @param bundle - The rows, by registry key
   */
  #writeDerivedRows(bundle: Readonly<Record<string, readonly Record<string, unknown>[] | undefined>>): void {
    inTransaction(this.#database, () => {
      for (const spec of allDerivedSpecs()) {
        const supplied = bundle[spec.key];
        // Omitted is not the same as empty: an omitted relation is one this
        // evaluation has nothing to say about, and clearing — or creating — it
        // would be this method inventing a claim. An empty ARRAY does mean "no
        // rows", and creates-then-clears — which is why the two are
        // distinguished here rather than collapsed with `?? []`.
        if (supplied === undefined) continue;
        const plan = this.#derivedPlanFor(spec);
        plan.clear.run();
        // In canonical order, as hydration inserts: a statement without
        // `ORDER BY` then answers alike whatever order the lens produced.
        for (const row of [...supplied].sort(plan.compare)) {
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
  writeReduced(relation: string, parts: readonly ReducedPart[], source: Extract<StoredRows, { tier: 'reduce' }>): void {
    this.#assertOpen();
    const stored = storedReduceSpecs().find((candidate) => candidate.relation === relation);
    if (stored === undefined) throw new TypeError(`no reduce stores a relation named "${relation}"`);
    const spec = allDerivedSpecs().find((candidate) => candidate.name === relation);
    if (spec === undefined) throw new TypeError(`"${relation}" is not a derived relation`);
    assertPartsOrdered(relation, parts);
    const keys = storeKeysOf(relation, parts, source);
    const knownBefore = new Set(this.#derivedPlans.keys());
    let failed = false;
    try {
      const fill = (): number => this.#fillReduced(spec, stored, parts, keys);
      const copied = keys.length === 0 ? fill() : source.store.attachedTo(this.#database, STORE_SCHEMA, fill);
      countWork('hydration.rows.copied', copied);
    } catch (error) {
      failed = true;
      // The rollback removed a table this write created; forget its plan, as `writeDerived` does.
      for (const key of this.#derivedPlans.keys()) {
        if (!knownBefore.has(key)) this.#derivedPlans.delete(key);
      }
      throw error;
    } finally {
      refreshRelationPagesAfter(this.#gate, failed);
    }
  }

  /**
   * `writeReduced`'s transaction: a deferred `BEGIN` (never `BEGIN IMMEDIATE`, which would lock the
   * attached store), the ledger check, then create, clear and fill the relation, so a refusal rolls
   * the table back with its rows.
   *
   * @param spec - The derived relation
   * @param stored - Its stored table
   * @param parts - The ordered parts
   * @param keys - The store parts' keys, each once
   * @returns How many rows it copied
   */
  #fillReduced(spec: DerivedTableSpec, stored: StoredReduceSpec, parts: readonly ReducedPart[], keys: readonly string[]): number {
    this.#database.exec('BEGIN');
    try {
      if (keys.length > 0) assertReduceKeysHeld(this.#database, spec.name, keys);
      const plan = this.#derivedPlanFor(spec);
      plan.clear.run();
      const copy = keys.length === 0 ? undefined : this.#database.prepare(copyReducedSql(spec, stored));
      let copied = 0;
      for (const part of parts) {
        if (part.from === 'store') {
          copied += Number(copy?.run(part.root, part.key).changes ?? 0);
          continue;
        }
        const rows = part.rows.map((row) => ({ ...row, root: part.root })).toSorted(plan.compare);
        for (const row of rows) plan.insert.run(...encodeRow(plan.columns, row));
      }
      this.#database.exec('COMMIT');
      return copied;
    } catch (error) {
      failAfter(error, () => this.#database.exec('ROLLBACK'));
    }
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
