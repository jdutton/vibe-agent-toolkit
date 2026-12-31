/**
 * The one way a run reads and writes its fact store: every population and lens of a run reads the
 * store through its `PopulationRun.stored`, so a stored row is decoded once per run, whichever
 * population asked first. Nothing else calls the port's reads or writes
 * (`local/fact-store-access-boundary`).
 *
 * ## A key's blob rows are held per unit, one read per unit, each read with the key's presence
 *
 * The run holds a content key's blob rows in UNITS: one per non-partitioned table, one per
 * reference form of `blobReferences`, and one for the two harness tables together. Each unit of a
 * key holds the store read its rows come from, registered, in flight or settled, before the request
 * that starts the read awaits anything. A request reads, for each key, only the units with no read
 * yet, and awaits each read its units hold, once: overlapping callers share one read per unit, a
 * repeated request reads nothing, and no row is decoded twice in a run. A store read is ONE promise
 * however many keys and units it answers. One that rejects is withdrawn from every unit it was
 * registered under, so a later request reads those units again. Every read returns, in the rows'
 * own transaction, which of its keys the ledger holds (`present`).
 *
 * Joining units from several reads is sound because blob rows are a function of the key under one
 * VAT version and leave the store only with the key's ledger row: an evict-and-rewrite files the
 * same rows again. So every read that finds the key present returns rows of the same set, and the
 * one hazard is a read that finds it gone. A key any read finds absent is absent for the rest of
 * the run, whichever read settles last: every request is answered with no rows for it and reads
 * nothing, and no read that finds it present, whenever it began, revives it. Only a write that
 * moves the key forgets that. Without the check, an eviction between two reads would leave the
 * key judged covered on its first read's rows (the coverage predicate reads no lexical reference)
 * with its second read's rows missing. A key's `blobReferences` rows are answered in primary-key
 * order, so rows joined from several reads equal one whole read's.
 *
 * Row sets are held by the same engine, over a tier descriptor (`HeldTier`): a row set
 * (`RowSetId`, matched whole) is held per table, each table one unit (row-set tables are never
 * partitioned), and every read of a row set answers its ledger presence beside its rows. A row set a
 * read finds absent is forgotten whole, sticky for the run, exactly as a key is. The port answers
 * each row set's rows under its id and the reader hands them on so: no row is ever filed by what the
 * row says of itself.
 *
 * The harness tables are one unit per key, not per `(key, harness)` pair: a pair's facts and
 * imports must come from one read, and the pairs are derived lazily. A pair the store gains after
 * the key's harness read is not held: the harness pass finds it unsettled and derives it, and its
 * write forgets the key.
 *
 * Extent rows are not immutable: a tree is rewritten in place. So a tree is still held from ONE
 * read, and a request wider than it holds reads the tree again, whole, under both requests: a tree
 * read in two parts could pair one write's realizations with another's identity rows.
 *
 * ## A write is what moves a held key
 *
 * Blob rows are immutable per key and leave only with their ledger row, so a key held with its
 * rows stays right for the run. What a run holds for a key that a write then fills (a key its read
 * did not cover, or one a harness pass added a pair to) is no longer what the store holds, so the
 * write forgets it, absence included, and the next ask reads it. A row-set write forgets every row
 * set it files. A read still in flight for a
 * forgotten key settles into what the run no longer holds. An extent write rewrites its tree, so it
 * forgets the tree.
 */

import { appendAll, compareCodeUnits, VatError } from '@vibe-agent-toolkit/utils';

import { parseContentKey, type ContentKey } from '../content-key.js';
import { ReferenceSyntacticFormSchema, type ReferenceSyntacticForm } from '../schemas/projection-blobs.js';
import type { RootlessRows } from '../schemas/stored-reduce.js';

import { isProjectionTable, storedRelationSpecs } from './derived-table-registry.js';
import { compareRows, type RowComparator } from './export.js';
import { isStoredRowsEvicted } from './query-projection.js';
import { rowSetIdText, type RowSetId } from './row-set-id.js';
import {
  EMPTY_STORED_TIER,
  emptyBlobRows,
  StoreRequestUnmetError,
  storedBlobTier,
  type StoredBlobTier,
} from './store-hydration.js';
import {
  ALL_BLOB_REQUEST,
  type BlobFactsWrite,
  type BlobRequest,
  type BlobScopedRows,
  type BlobScopedTableName,
  type ExtentKey,
  type ExtentRequest,
  type ExtentScopedRows,
  type ExtentScopedTableName,
  type FactStore,
  type ReduceCandidate,
  type ReduceSubjectId,
  type ReduceWrite,
  type MapRowSetsRead,
  type RowSetGroup,
  type RowSetRead,
  type RowSetRequest,
  type RowSetWrite,
} from './store.js';
import { PROJECTION_TABLES } from './table-registry.js';

/** The code of a stored tier that could not be read ({@link StoreTierReadError}): the store's refusal. */
export const PROJECTION_STORE_READ_FAILED_CODE = 'PROJECTION_STORE_READ_FAILED';

/** A stored tier the reader holds per unit: content-keyed blob facts, or row sets. */
type HeldTierName = 'blob' | 'rowSet';

/** Every stored tier a read can fail in: the held ones and the reduce tier, which holds nothing. */
type ReadTierName = HeldTierName | 'reduce';

/** What each tier holds, in a message. */
const TIER_NOUNS: Readonly<Record<ReadTierName, string>> = {
  blob: 'blob facts',
  rowSet: 'row sets',
  reduce: 'stored reduce answers',
};

/**
 * A stored tier could not be read. The store's failure, never a file's: coded,
 * so the per-file read classifier cannot file it as a file's errno whatever the
 * store's own error carries, and the run refuses.
 */
class StoreTierReadError extends VatError {
  /**
   * @param tier - The tier whose read failed
   * @param cause - What the store's read rejected with
   */
  constructor(tier: ReadTierName, cause: unknown) {
    super(
      PROJECTION_STORE_READ_FAILED_CODE,
      `The projection store's ${TIER_NOUNS[tier]} could not be read: ${cause instanceof Error ? cause.message : String(cause)}. `
        + 'The store is a cache: clear it (`vat cache clear`) or point VAT_CACHE_DIR elsewhere.',
      { cause },
    );
  }
}

/** The `blobReferences` table, the one whose rows a request narrows by form. */
const REFERENCES: BlobScopedTableName = 'blobReferences';

/** Every reference form. */
const EVERY_FORM: ReadonlySet<ReferenceSyntacticForm> = new Set(ReferenceSyntacticFormSchema.options);

/** The blob-scoped tables' registry entries. */
const BLOB_SPECS = storedRelationSpecs().filter(isProjectionTable).filter((spec) => spec.scope === 'blob');

/** The partitioned blob tables (registry `partitionColumn`): one unit, always read together. */
const HARNESS_TABLES: readonly BlobScopedTableName[] = BLOB_SPECS
  .filter((spec) => (spec as { readonly partitionColumn?: string }).partitionColumn !== undefined)
  .map((spec) => spec.key as BlobScopedTableName);

/** `blobReferences` rows in primary-key order: how a key holds them, however many reads they came from. */
const compareReferences = compareRows(PROJECTION_TABLES.blobReferences);

/** One stored row, of any table. */
type Row = Readonly<Record<string, unknown>>;

/** Rows by table, of any tables. */
type TableRows = Partial<Record<string, readonly Row[]>>;

/**
 * One unit an identity's rows are held in: whole tables, or, of a blob key, one reference form of
 * `blobReferences`.
 */
interface HeldUnit {
  readonly id: string;
  readonly tables: readonly string[];
  /** The one form of `blobReferences` it holds, or `undefined` for a unit of whole tables. */
  readonly form: ReferenceSyntacticForm | undefined;
}

/** The harness tables, one unit per key. */
const HARNESS_UNIT: HeldUnit = { id: 'harness', tables: HARNESS_TABLES, form: undefined };

/** One store read's rows, by table, then by the text of the identity they are filed under; an identity with no row of a table is not in it. */
type GroupRead = ReadonlyMap<string, ReadonlyMap<string, readonly Row[]>>;

/**
 * What a run holds of one identity (a content key, or a row set): the store read each unit's rows
 * come from, in flight or settled and shared by every identity and unit it answers, and whether any
 * read found the identity absent from the ledger (sticky until a write or the lane forgets it).
 */
interface HeldIdentity {
  absent: boolean;
  readonly units: Map<string, Promise<GroupRead>>;
}

/**
 * One stored tier the reader holds per unit: how its ids, requests and units are named, and how
 * the port reads it. Blob keys and row sets are held by the one engine below, over this.
 */
interface HeldTier<Id, Request> {
  readonly name: HeldTierName;
  /** @returns An id as the text the run holds it under */
  textOf(id: Id): string;
  /** @returns The tables a request reads */
  tablesOf(request: Request): readonly string[];
  /** @returns The units a request asks for, each once */
  unitsOf(request: Request): readonly HeldUnit[];
  /** @returns The one request reading the units of `request` an identity holds no read of, or `undefined` when it holds them all */
  missingFrom(held: HeldIdentity, request: Request): Request | undefined;
  /** @returns A request's identity, so the ids read under the same request are read together */
  requestId(request: Request): string;
  /**
   * @returns The port's answer for `ids` under `request`: its rows by identity, and the identities the ledger holds
   * @throws What the store's read rejects with, {@link StoreTierReadError} for a damaged row, or
   *   {@link StoreRequestUnmetError} when the answer lacks a requested table or its presence
   */
  read(store: FactStore, ids: readonly Id[], request: Request): Promise<TierRead>;
  /** @returns The order an identity holds a table's rows in when they may come from several reads, or `undefined` when they never do */
  heldOrder(table: string): RowComparator | undefined;
}

/** What one port read answered: each identity's rows, and which of the asked identities the ledger holds, as text. */
interface TierRead {
  readonly rows: GroupRead;
  readonly present: ReadonlySet<string>;
}

/** One store's reads and writes for one run. */
export interface StoreReads {
  /**
   * The rows of `request` for `contentKeys`: of each key, only the units the run does not already
   * hold are read, and a key a read finds absent from the store answers with no rows.
   *
   * @throws A {@link StoreTierReadError} when the store's read rejects
   * @throws A {@link StoreRequestUnmetError} when its answer lacks a requested table or its presence
   */
  blobs<Table extends BlobScopedTableName>(contentKeys: readonly ContentKey[], request: BlobRequest<Table>): Promise<Pick<BlobScopedRows, Table>>;
  /**
   * The rows of `request` for some row sets, by row set: each table of a row set is held from one
   * read, and a request reads only the tables the run does not already hold. Exactly the row sets the
   * ledger held at every read have an entry, each with every requested table: one a read finds absent
   * is forgotten whole and answered by no request for the rest of the run, until a write moves it.
   * The caller names a head table when it judges coverage on it; the reader adds none.
   *
   * @throws A {@link StoreTierReadError} when the store's read rejects
   * @throws A {@link StoreRequestUnmetError} when its answer is no map or lacks a requested table
   */
  rowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>>;
  /**
   * {@link FactStore.readMapRowSets} through the reader. Never held: a run asks once for each staging of its maps.
   *
   * @throws A {@link StoreTierReadError} when the store's read rejects
   */
  mapSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]>;
  /** The rows of `request` for one tree, from one read, read only when the run does not already hold them. */
  extent<Table extends ExtentScopedTableName>(key: ExtentKey, request: ExtentRequest<Table>): Promise<Pick<ExtentScopedRows, Table> | undefined>;
  /**
   * {@link FactStore.writeBlobFacts} through the reader, forgetting what the write moves.
   *
   * @param write - The write
   * @returns Every content key its rows name: what the store holds once it is filed, but for a key
   *   read narrowly that was evicted since, which a copy of these keys finds missing
   */
  writeBlobs(write: BlobFactsWrite): Promise<readonly ContentKey[]>;
  /**
   * {@link FactStore.writeRowSets} through the reader, forgetting what the write moves: every row
   * set it files. Not named `writeRowSets`: the access
   * boundary matches port members by spelling, and this is the reader's member, not the port's.
   *
   * @returns How many row sets the write evicted
   */
  writeSets(write: RowSetWrite): Promise<number>;
  /** {@link FactStore.writeExtent} through the reader, forgetting the tree. @param key - The tree @param rows - Its rows */
  writeTree(key: ExtentKey, rows: ExtentScopedRows): Promise<void>;
  /**
   * {@link FactStore.readReduces} through the reader. Never held: a lookup is answered by the store
   * each time, since validation replays every candidate's calls against the current tree anyway.
   *
   * @throws A {@link StoreTierReadError} when the store's read rejects
   */
  reduces(subjects: readonly ReduceSubjectId[], limit: number): Promise<ReadonlyMap<string, readonly ReduceCandidate[]>>;
  /**
   * {@link FactStore.writeReduces} through the reader, holding `held`, the writes' own keys and every
   * key an earlier write of the run held or filed, whichever stored reduce it came from: so no write
   * of the run evicts an answer the run served or wrote. Not named `writeReduces`: the access
   * boundary matches port members by spelling, and this is the reader's member, not the port's.
   */
  writeReduceSubjects(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean>;
  /**
   * {@link FactStore.readReducedRows} through the reader.
   *
   * @throws A `StoredRowsEvictedError` of the reduce tier when a key left the store
   */
  reducedRows(keys: readonly string[], relation: string): Promise<ReadonlyMap<string, RootlessRows<string>>>;
}

/** A run's store reads, one {@link StoreReads} per store it reads. */
export interface RunStoredReads {
  /**
   * @param store - A store the run reads
   * @returns The run's reads of it: the same object for the same store
   */
  of(store: FactStore): StoreReads;
}

/** The forms a request names. */
function formsOf(request: BlobRequest<BlobScopedTableName>): ReadonlySet<ReferenceSyntacticForm> {
  if (!request.tables.includes(REFERENCES)) return new Set();
  return request.referenceForms === 'all' ? EVERY_FORM : request.referenceForms;
}

/** Two requests as one: every table and every form either names. */
function unionOf(left: BlobRequest<BlobScopedTableName>, right: BlobRequest<BlobScopedTableName>): BlobRequest<BlobScopedTableName> {
  const forms = new Set([...formsOf(left), ...formsOf(right)]);
  return { tables: [...new Set([...left.tables, ...right.tables])], referenceForms: forms.size === EVERY_FORM.size ? 'all' : forms };
}

/** The unit of one whole table. */
function tableUnit(table: string): HeldUnit {
  return { id: table, tables: [table], form: undefined };
}

/** The unit a blob table other than `blobReferences` is held in. */
function unitOfTable(table: BlobScopedTableName): HeldUnit {
  return HARNESS_TABLES.includes(table) ? HARNESS_UNIT : tableUnit(table);
}

/** The unit one reference form is held in. */
function unitOfForm(form: ReferenceSyntacticForm): HeldUnit {
  return { id: `${REFERENCES}\0${form}`, tables: [REFERENCES], form };
}

/** The units a blob request asks for. */
function blobUnitsOf(request: BlobRequest<BlobScopedTableName>): HeldUnit[] {
  const units = new Map<string, HeldUnit>();
  for (const table of request.tables) {
    for (const unit of table === REFERENCES ? [...formsOf(request)].map((form) => unitOfForm(form)) : [unitOfTable(table)]) units.set(unit.id, unit);
  }
  return [...units.values()];
}

/**
 * The units of a blob request a key holds no read of, as the one request that reads them: a
 * requested harness table brings the other, so a `(key, harness)` pair's facts and imports come
 * from one read.
 */
function blobsMissingFrom(held: HeldIdentity, request: BlobRequest<BlobScopedTableName>): BlobRequest<BlobScopedTableName> | undefined {
  const asked = formsOf(request);
  const forms = new Set([...asked].filter((form) => !held.units.has(unitOfForm(form).id)));
  const tables = request.tables.flatMap((table) => {
    if (table === REFERENCES) return forms.size > 0 ? [REFERENCES] : [];
    const unit = unitOfTable(table);
    return held.units.has(unit.id) ? [] : (unit.tables as readonly BlobScopedTableName[]);
  });
  if (tables.length === 0) return undefined;
  return { tables: [...new Set(tables)], referenceForms: forms.size === asked.size ? request.referenceForms : forms };
}

/** A blob request's identity, so the keys read under the same request are read together. */
function requestId(request: BlobRequest<BlobScopedTableName>): string {
  return `${[...request.tables].sort(compareCodeUnits).join(',')}|${[...formsOf(request)].sort(compareCodeUnits).join(',')}`;
}

/** The column a blob-scoped table names its content key in: its first key column. */
function keyColumnOf(table: BlobScopedTableName): string {
  const [first] = PROJECTION_TABLES[table].primaryKey as readonly string[];
  if (first === undefined) throw new TypeError(`${table} declares no key column`);
  return first;
}

/**
 * The content key a stored row is filed under, read through the one parser: a boundary check on
 * the grouping column a read is split by, so a damaged store is refused rather than its rows
 * silently dropped. The row's other key columns are typed by the store, not parsed per row.
 *
 * @throws {StoreTierReadError} When the column holds no content key: a damaged store
 */
function storedKeyOf(table: string, column: string, row: Row): ContentKey {
  const text = String(row[column]);
  const key = parseContentKey(text);
  if (key === undefined) throw new StoreTierReadError('blob', new Error(`a stored ${table} row's ${column} is "${text}", not a content key`));
  return key;
}

/** The blob tier: content keys, held per table, per reference form, and the harness tables together. */
const BLOB_TIER: HeldTier<ContentKey, BlobRequest<BlobScopedTableName>> = {
  name: 'blob',
  textOf: (key) => key,
  tablesOf: (request) => request.tables,
  unitsOf: blobUnitsOf,
  missingFrom: blobsMissingFrom,
  requestId,
  read: async (store, keys, request) => {
    const { rows, present } = await store.readBlobFacts(keys, request);
    // Typed as present, but a backend is code outside this module: hold it to the port.
    if (!((present as unknown) instanceof Set)) {
      throw new StoreRequestUnmetError('blob', 'present', 'is absent from the answer, which must name the requested content keys the ledger holds');
    }
    return { rows: blobRowsByKey(request.tables, rows), present };
  },
  heldOrder: (table) => (table === REFERENCES ? compareReferences : undefined),
};

/** The row-set tier: row sets, each table one unit (row-set tables are never partitioned). */
const ROW_SET_TIER: HeldTier<RowSetId, RowSetRequest<string>> = {
  name: 'rowSet',
  textOf: (id) => rowSetIdText(id),
  tablesOf: (request) => request.tables,
  unitsOf: (request) => request.tables.map((table) => tableUnit(table)),
  missingFrom: (held, request) => {
    const tables = request.tables.filter((table) => !held.units.has(table));
    return tables.length === 0 ? undefined : { tables };
  },
  requestId: (request) => [...request.tables].sort(compareCodeUnits).join(','),
  read: async (store, ids, request) => {
    const read: unknown = await store.readRowSets(ids, request);
    // As for the blob tier: a backend's answer is held to the port.
    if (!(read instanceof Map)) throw new StoreRequestUnmetError('rowSet', 'a map', 'of the row sets the ledger holds, by id, is required and is not what the store answered');
    return { rows: rowSetRowsByTable(request.tables, read as ReadonlyMap<string, TableRows>), present: new Set(read.keys() as Iterable<string>) };
  },
  // Each table of a row set is one unit, so it comes from one read.
  heldOrder: () => undefined,
};

/** The refusal of an answer without a table the request named. */
function tableUnmet(tier: HeldTierName, table: string): StoreRequestUnmetError {
  return new StoreRequestUnmetError(tier, table, 'was requested and is absent from the stored rows');
}

/**
 * One blob read's rows, split by content key.
 *
 * @throws {StoreRequestUnmetError} When a requested table is absent
 * @throws {StoreTierReadError} When a stored row names no content key: a damaged store
 */
function blobRowsByKey(tables: readonly BlobScopedTableName[], answered: TableRows): GroupRead {
  return new Map(tables.map((table) => {
    const rows = answered[table];
    if (rows === undefined) throw tableUnmet('blob', table);
    const column = keyColumnOf(table);
    return [table, Map.groupBy(rows, (row): string => storedKeyOf(table, column, row))] as const;
  }));
}

/**
 * One row-set read's rows by table, each row set's under the id it was read by.
 *
 * @throws {StoreRequestUnmetError} When a present row set lacks a requested table
 */
function rowSetRowsByTable(tables: readonly string[], read: ReadonlyMap<string, TableRows>): GroupRead {
  return new Map(tables.map((table) => [table, new Map([...read].map(([text, rowSet]) => {
    const rows = rowSet[table];
    if (rows === undefined) throw tableUnmet('rowSet', table);
    return [text, rows] as const;
  }))] as const));
}

/**
 * One reduce-tier read, a failed one rejecting as the store's ({@link StoreTierReadError}). An
 * eviction the store reports (`StoredRowsEvictedError`) passes through unchanged: it is the answer
 * a caller retries on, not a refusal.
 *
 * @throws {StoredRowsEvictedError} When the store reports a stored answer evicted
 * @throws {StoreTierReadError} For any other failure
 */
function reduceRead<T>(read: () => Promise<T>): Promise<T> {
  return read().catch((error: unknown) => {
    if (isStoredRowsEvicted(error)) throw error;
    throw new StoreTierReadError('reduce', error);
  });
}

/**
 * Read a tier for `ids`, a failed read rejecting as the store's ({@link StoreTierReadError}); an
 * answer the port does not allow is refused as itself.
 */
function readTier<Id, Request>(tier: HeldTier<Id, Request>, store: FactStore, ids: readonly Id[], request: Request): Promise<TierRead> {
  return tier.read(store, ids, request).catch((error: unknown) => {
    if (error instanceof StoreRequestUnmetError || error instanceof StoreTierReadError) throw error;
    throw new StoreTierReadError(tier.name, error);
  });
}

/**
 * The keys a blob write may move, as their text: those its read did not cover, and those it
 * carries a harness pair for that its read did not settle. Every other key's stored rows are the
 * ones the run read. Text, because the write's rows are the run's own and are only matched
 * against the keys the run holds, never read back as keys.
 */
function keysMovedBy(write: BlobFactsWrite): ReadonlySet<string> {
  const covered = new Set<string>(write.coveredAtRead);
  const settled = new Set(write.settledAtRead.map((pair) => `${pair.contentKey}\0${pair.harness}`));
  const moved = new Set<string>();
  const rows = write.rows as unknown as TableRows;
  for (const spec of BLOB_SPECS) {
    const table = spec.key as BlobScopedTableName;
    const column = keyColumnOf(table);
    const partition = (spec as { readonly partitionColumn?: string }).partitionColumn;
    for (const row of rows[table] ?? []) {
      const key = String(row[column]);
      if (!covered.has(key) || (partition !== undefined && !settled.has(`${key}\0${String(row[partition])}`))) moved.add(key);
    }
  }
  return moved;
}

/** Every key a blob write's rows name, whichever table names it (a `blobs` row alone does not decide). */
function keysNamedBy(write: BlobFactsWrite): readonly ContentKey[] {
  const rows = write.rows as unknown as TableRows;
  const named = new Set<string>();
  for (const { key } of BLOB_SPECS) {
    const column = keyColumnOf(key as BlobScopedTableName);
    for (const row of rows[key] ?? []) named.add(String(row[column]));
  }
  return [...named].map((text) => {
    const key = parseContentKey(text);
    if (key === undefined) throw new Error(`a blob row names ${JSON.stringify(text)}, which is no content key`);
    return key;
  });
}

/** The rows a caller asked for, out of each identity's rows. */
function answerOf(identityRows: readonly TableRows[], tables: readonly string[]): Record<string, Row[]> {
  const answer: Record<string, Row[]> = {};
  for (const table of tables) {
    const rows: Row[] = [];
    for (const held of identityRows) appendAll(rows, held[table] ?? []);
    answer[table] = rows;
  }
  return answer;
}

/** A tree's held rows narrowed to a request. */
function pickTables(rows: TableRows, request: ExtentRequest<ExtentScopedTableName>): TableRows {
  return Object.fromEntries(request.tables.map((table) => [table, rows[table] ?? []]));
}

/**
 * Whether what the run holds of a tree answers a request: every table it asks for. A request's
 * steps are not compared: the store reads tables and runs no step (`selectRequestedRows` runs them
 * over what the read returns, caller-side), so the same tables read under other steps are the same
 * rows.
 */
function holdsExtent(held: HeldExtent, request: ExtentRequest<ExtentScopedTableName>): boolean {
  return request.tables.every((table) => held.request.tables.includes(table));
}

/** The one request a tree is read under: what it held, and what is now asked. */
function widenedExtentRequest(held: HeldExtent | undefined, request: ExtentRequest<ExtentScopedTableName>): ExtentRequest<ExtentScopedTableName> {
  if (held === undefined) return request;
  return {
    tables: [...new Set([...held.request.tables, ...request.tables])],
    steps: [...new Set([...held.request.steps, ...request.steps])],
  };
}

/** What a run holds of one tree: the request its one read answered, and that read's rows, or `undefined` for a tree never written. */
interface HeldExtent {
  readonly request: ExtentRequest<ExtentScopedTableName>;
  readonly rows: TableRows | undefined;
}

/** One identity a caller asks for: the id, and what the run holds of it. */
interface AskedIdentity<Id> {
  readonly id: Id;
  readonly held: HeldIdentity;
}

/**
 * Start, for each identity, the read of the units of `request` it holds none of: one read per group
 * of identities missing the same units, registered under each of those units before anything is
 * awaited. Settling, it marks absent the identities the ledger does not hold; rejecting, it
 * withdraws itself, so a later request reads those units again. An identity a read found absent
 * reads nothing.
 */
function readMissingUnits<Id, Request>(tier: HeldTier<Id, Request>, store: FactStore, asked: ReadonlyMap<string, AskedIdentity<Id>>, request: Request): void {
  const groups = new Map<string, { readonly request: Request; readonly members: [string, AskedIdentity<Id>][] }>();
  for (const [text, member] of asked) {
    const missing = member.held.absent ? undefined : tier.missingFrom(member.held, request);
    if (missing === undefined) continue;
    const id = tier.requestId(missing);
    const group = groups.get(id) ?? { request: missing, members: [] };
    group.members.push([text, member]);
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    const read = readTier(tier, store, group.members.map(([, member]) => member.id), group.request).then(({ rows, present }) => {
      for (const [text, member] of group.members) if (!present.has(text)) member.held.absent = true;
      return rows;
    });
    const unitIds = tier.unitsOf(group.request).map((unit) => unit.id);
    for (const [, { held }] of group.members) for (const id of unitIds) held.units.set(id, read);
    read.catch(() => {
      for (const [, { held }] of group.members) for (const id of unitIds) if (held.units.get(id) === read) held.units.delete(id);
    });
  }
}

/** The store read an identity holds a unit's rows from: every unit asked for was registered before it is awaited. */
function readHolding(tierName: HeldTierName, held: HeldIdentity, unit: HeldUnit): Promise<GroupRead> {
  const read = held.units.get(unit.id);
  if (read === undefined) throw new TypeError(`the stored ${tierName} unit ${unit.id} was asked and never registered`);
  return read;
}

/** Every store read some identities' units are held from, settled, each awaited once. */
async function settledReads<Id>(tierName: HeldTierName, asked: Iterable<AskedIdentity<Id>>, units: readonly HeldUnit[]): Promise<ReadonlyMap<Promise<GroupRead>, GroupRead>> {
  const reads = new Set<Promise<GroupRead>>();
  for (const { held } of asked) {
    if (!held.absent) for (const unit of units) reads.add(readHolding(tierName, held, unit));
  }
  return new Map(await Promise.all([...reads].map(async (read) => [read, await read] as const)));
}

/** One identity's rows of the units a caller asks for, out of the settled reads they are held from; undefined for one a read found absent. */
function identityRowsOf<Id, Request>(
  tier: HeldTier<Id, Request>,
  [text, { held }]: readonly [string, AskedIdentity<Id>],
  units: readonly HeldUnit[],
  settled: ReadonlyMap<Promise<GroupRead>, GroupRead>,
): TableRows | undefined {
  if (held.absent) return undefined;
  const merged: Record<string, readonly Row[]> = {};
  for (const unit of units) {
    const read = settled.get(readHolding(tier.name, held, unit));
    for (const table of unit.tables) {
      const all = read?.get(table)?.get(text) ?? [];
      const rows = unit.form === undefined ? all : all.filter((row) => row['syntacticForm'] === unit.form);
      const before = merged[table];
      merged[table] = before === undefined ? rows : [...before, ...rows];
    }
  }
  for (const [table, rows] of Object.entries(merged)) {
    const order = tier.heldOrder(table);
    if (order !== undefined) merged[table] = [...rows].sort(order);
  }
  return merged;
}

/** What a run holds of one tier of one store, per identity, per unit. */
interface HeldReads<Id, Request> {
  /**
   * @param ids - The caller's ids
   * @param request - What the caller reads
   * @returns Each distinct identity the ledger held, by its text, with its rows of the request's units, in first-asked order
   */
  rowsOf(ids: readonly Id[], request: Request): Promise<ReadonlyMap<string, TableRows>>;
  /** @param texts - Identities, as text, whose held state (absence included) to forget */
  forget(texts: Iterable<string>): void;
}

/** The one held-unit engine, over one tier of one store. */
function heldReads<Id, Request>(tier: HeldTier<Id, Request>, store: FactStore): HeldReads<Id, Request> {
  const held = new Map<string, HeldIdentity>();
  const heldOf = (text: string): HeldIdentity => {
    let identity = held.get(text);
    if (identity === undefined) {
      identity = { absent: false, units: new Map() };
      held.set(text, identity);
    }
    return identity;
  };
  return {
    rowsOf: async (ids, request) => {
      const asked = new Map<string, AskedIdentity<Id>>();
      for (const id of ids) {
        const text = tier.textOf(id);
        if (!asked.has(text)) asked.set(text, { id, held: heldOf(text) });
      }
      readMissingUnits(tier, store, asked, request);
      const units = tier.unitsOf(request);
      const settled = await settledReads(tier.name, asked.values(), units);
      const answer = new Map<string, TableRows>();
      for (const member of asked) {
        const rows = identityRowsOf(tier, member, units, settled);
        if (rows !== undefined) answer.set(member[0], rows);
      }
      return answer;
    },
    forget: (texts) => {
      for (const text of texts) held.delete(text);
    },
  };
}

/** One store's reads and writes for one run. */
function storeReads(store: FactStore): StoreReads {
  const blobUnits = heldReads(BLOB_TIER, store);
  const rowSetUnits = heldReads(ROW_SET_TIER, store);
  const extents = new Map<string, HeldExtent>();
  const extentId = (key: ExtentKey): string => `${key.rootId}\0${key.treeHash}`;
  // Every reduce key the run served or wrote, across every stored reduce: each write holds them all.
  const reducesHeld = new Set<string>();
  return {
    blobs: async <Table extends BlobScopedTableName>(contentKeys: readonly ContentKey[], request: BlobRequest<Table>) => {
      const keyRows = await blobUnits.rowsOf(contentKeys, request);
      return answerOf([...keyRows.values()], request.tables) as unknown as Pick<BlobScopedRows, Table>;
    },
    rowSets: async <Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>) =>
      (await rowSetUnits.rowsOf(ids, request)) as unknown as RowSetRead<Table>,
    mapSets: (groups) => store.readMapRowSets(groups).catch((error: unknown) => {
      throw new StoreTierReadError('rowSet', error);
    }),
    extent: async <Table extends ExtentScopedTableName>(key: ExtentKey, request: ExtentRequest<Table>) => {
      const id = extentId(key);
      let held = extents.get(id);
      const wanted = request as unknown as ExtentRequest<ExtentScopedTableName>;
      if (held === undefined || !holdsExtent(held, wanted)) {
        const read = widenedExtentRequest(held, wanted);
        held = { request: read, rows: (await store.readExtent(key, read)) as TableRows | undefined };
        extents.set(id, held);
      }
      return held.rows === undefined ? undefined : (pickTables(held.rows, wanted) as unknown as Pick<ExtentScopedRows, Table>);
    },
    writeBlobs: async (write) => {
      await store.writeBlobFacts(write);
      blobUnits.forget(keysMovedBy(write));
      return keysNamedBy(write);
    },
    writeSets: async (write) => {
      const evicted = await store.writeRowSets(write);
      rowSetUnits.forget(write.sets.map(({ id }) => rowSetIdText(id)));
      return evicted;
    },
    writeTree: async (key, rows) => {
      await store.writeExtent(key, rows);
      extents.delete(extentId(key));
    },
    reduces: (subjects, limit) => reduceRead(() => store.readReduces(subjects, limit)),
    writeReduceSubjects: (writes, held) => {
      for (const key of [...held, ...writes.map((write) => write.key)]) reducesHeld.add(key);
      return store.writeReduces(writes, [...reducesHeld]);
    },
    reducedRows: (keys, relation) => reduceRead(() => store.readReducedRows(keys, relation)),
  };
}

/** A run's store reads: one {@link StoreReads} per store, made on its first use. */
export function runStoredReads(): RunStoredReads {
  const byStore = new Map<FactStore, StoreReads>();
  return {
    of: (store) => {
      let reads = byStore.get(store);
      if (reads === undefined) {
        reads = storeReads(store);
        byStore.set(store, reads);
      }
      return reads;
    },
  };
}

/**
 * The stored blob tier one population reads: a hit's keys under the hit's request, the
 * derivation's base keys, and any key a demand promotion added, judged together.
 */
export interface StoredTierReads {
  /** Every key asked so far, as one tier. */
  current(): StoredBlobTier;
  /** The covered keys not every row was asked of: what the write reports as `narrowAtRead`. */
  narrow(): readonly ContentKey[];
  /** Ask for `request` of `contentKeys`, through the run's reads. */
  cover(contentKeys: readonly ContentKey[], request: BlobRequest<BlobScopedTableName>): Promise<StoredBlobTier>;
}

/** The request that leaves nothing of a key out. */
const WHOLE_REQUEST = requestId(ALL_BLOB_REQUEST);

/** The tier one population reads, over the run's reads of its store. */
export function storedTierReads(reads: StoreReads | undefined): StoredTierReads {
  const asked = new Map<ContentKey, BlobRequest<BlobScopedTableName>>();
  let tier = EMPTY_STORED_TIER;
  return {
    current: () => tier,
    narrow: () => [...asked].filter(([key, request]) => tier.covered.has(key) && requestId(request) !== WHOLE_REQUEST).map(([key]) => key),
    cover: async (contentKeys, request) => {
      if (reads === undefined) return tier;
      for (const key of contentKeys) {
        const before = asked.get(key);
        asked.set(key, before === undefined ? request : unionOf(before, request));
      }
      const groups = new Map<string, { readonly request: BlobRequest<BlobScopedTableName>; readonly keys: ContentKey[] }>();
      for (const [key, keyRequest] of asked) {
        const id = requestId(keyRequest);
        const group = groups.get(id) ?? { request: keyRequest, keys: [] };
        group.keys.push(key);
        groups.set(id, group);
      }
      const answers = await Promise.all([...groups.values()].map((group) => reads.blobs(group.keys, group.request)));
      const rows: Record<string, Readonly<Record<string, unknown>>[]> = { ...(emptyBlobRows() as unknown as Record<string, Readonly<Record<string, unknown>>[]>) };
      for (const answer of answers) {
        for (const [table, tableRows] of Object.entries(answer as TableRows)) rows[table] = [...(rows[table] ?? []), ...(tableRows ?? [])];
      }
      // The one predicate, over every key asked: a key's coverage is judged on all its rows.
      tier = storedBlobTier(rows as unknown as BlobScopedRows, [...asked.keys()]);
      return tier;
    },
  };
}
