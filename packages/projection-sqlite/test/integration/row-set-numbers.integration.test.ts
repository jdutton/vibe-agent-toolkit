/**
 * The number a stored row carries in place of its member's identity stays inside the store file and
 * decides nothing: not the order of a read, a copy or an eviction, and not which member a row belongs
 * to. A member is a row set in the row-set tier and a content key in the blob tier; one suite runs
 * over both, because one mechanism numbers both.
 *
 * Reds, each planted once and seen failing:
 *
 * - the copy, the blob read or the store's `data__values` join ordered by the number: the two fill orders;
 * - an eviction tie broken by the number: the two fill orders under one stamp;
 * - no `AUTOINCREMENT`: the reuse case;
 * - a ledger row `REPLACE`d by a write, or rows inserted ahead of their ledger row's transaction: the
 *   orphan cases;
 * - the instance left out of the ledger join: the two-instance case;
 * - a ledger or row table scanned rather than searched: the plans case;
 * - a number kept from one transaction to the next: the evict-and-return case.
 *
 * A store filled in hash order numbers its members in hash order, so it cannot show an order taken
 * from the number: each comparison is with a store filled shuffled.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  ALL_BLOB_REQUEST,
  type BlobScopedRows,
  compareRowSetIds,
  type ContentKey,
  type DataRouteRow,
  type DataVariant,
  type FactStore,
  isStoredRowsEvicted,
  orderContentKeys,
  ROW_SET_INSTANCE_FIELDS,
  type RowSetId,
  type RowSetIdOf,
  rowSetIdText,
  type StoredRowsEviction,
  type WholeRowSet,
  isRowSetTable,
  storedRelationSpecs,
} from '@vibe-agent-toolkit/resources';
import { budgetLeaving, contractRowSet, contractRowSetId, contractTsRowSet, contractTsRowSetId, uncoveredBlobWrite, uncoveredRowSetWrite } from '@vibe-agent-toolkit/resources/testing';
import { compareCodeUnits, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hydrateRunDatabase, isCopyEligible, type RelationSource, type RunDatabase } from '../../src/run-database.js';
import { allSpecs, BLOB_ID_COLUMN, ROW_SET_ID_COLUMN, queryableSpecs } from '../../src/schema-sql.js';
import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  evictBlobForTest,
  evictRowSetForTest,
  openSqliteFactStore,
} from '../../src/store.js';
import { contentKey, sampleBlobRows, storedBlobRows, storedRowSetRows, storedRowSetText, ROW_SET_LEDGER } from '../fixtures.js';

/** Every built-in instance's tables. */
const BUILT_IN_SPECS = storedRelationSpecs().filter(isRowSetTable);
/** Every one of them: what a whole read names. */
const TABLES = BUILT_IN_SPECS.map((spec) => spec.key);

/** Every blob-scoped table's SQL name. */
const BLOB_TABLES = allSpecs().filter(({ scope }) => scope === 'blob').map(({ name }) => name);

/** Those of them a run database may copy. */
const COPIED_BLOB_TABLES = queryableSpecs().filter(({ spec }) => BLOB_TABLES.includes(spec.name) && isCopyEligible(spec)).map(({ spec }) => spec.name);

let directory: string;
const opened: FactStore[] = [];

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-row-set-numbers-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.splice(0).map((store) => store.close()));
  rmSync(directory, { recursive: true, force: true });
});

/** A store under this case's directory. */
interface OpenStore {
  readonly store: FactStore;
  readonly at: string;
}

function openAt(name: string, budgets: { readonly blobTierBudgetBytes?: number; readonly rowSetTierBudgetBytes?: number } = {}): OpenStore {
  const at = safePath.join(directory, name);
  const store = openSqliteFactStore({
    directory: at,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES,
    onTierPastBudget: () => undefined,
    ...budgets,
  });
  opened.push(store);
  return { store, at };
}

/** Run `use` on a second connection to a store's file. */
function onFile<T>({ at }: OpenStore, use: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(safePath.join(at, 'projection.db'));
  try {
    return use(database);
  } finally {
    database.close();
  }
}

/** One tier whose ledger numbers its members, and what a case does with it. */
interface NumberedTier<Member> {
  readonly ledger: 'row_set_keys' | 'blob_keys';
  /** The ledger as {@link NumberedTier.tracked} reads its rows. */
  readonly readAs: string;
  /** The tables whose rows it numbers. */
  readonly tables: readonly string[];
  /** The number's column. */
  readonly number: string;
  /** The ledger columns its searches by member name, as a query plan prints them. */
  readonly searchedBy: string;
  readonly budget: 'blobTierBudgetBytes' | 'rowSetTierBudgetBytes';
  /** Members in identity order. */
  readonly members: readonly Member[];
  /** Those of them that measure alike, in the same order. */
  readonly alike: readonly Member[];
  /** The relations {@link NumberedTier.sources} fills that these members have no row of. */
  readonly rowless: readonly string[];
  readonly member: (seed: string) => Member;
  readonly text: (member: Member) => string;
  /** A ledger row's member, by text. */
  readonly tracked: (row: Record<string, string | number>) => string;
  /** One write holding some members whole, none covered; the last has its rows of one table twice when `repeated`. */
  readonly write: (store: FactStore, members: readonly Member[], repeated?: boolean) => Promise<void>;
  /** One write replacing a member with rows of other values. */
  readonly replace: (store: FactStore, member: Member) => Promise<void>;
  /** One write covering a member, replacing what a covered member's write may. */
  readonly restamp: (store: FactStore, member: Member) => Promise<void>;
  readonly evict: (store: FactStore, member: Member) => void;
  readonly read: (store: FactStore, members: readonly Member[]) => Promise<{ readonly rows: object; readonly present: ReadonlySet<string> }>;
  /** What fills a run database from the store, one hydration each. */
  readonly sources: (store: FactStore, members: readonly Member[]) => readonly ReadonlyMap<string, RelationSource>[];
  /** The member of each stored row, by text; an orphan row throws. */
  readonly owners: (database: DatabaseSync) => readonly string[];
  /** What a copy refuses with once `gone` is evicted. */
  readonly eviction: (gone: Member) => StoredRowsEviction;
}

/** Some bundles as one, table by table; the last one's rows of `twice` are there twice. */
function together<Rows extends object>(bundles: readonly Rows[], twice?: keyof Rows): Rows {
  const last = twice === undefined ? [] : (bundles.at(-1)?.[twice] as readonly unknown[] | undefined) ?? [];
  const tables = Object.keys(bundles[0] ?? {}) as (keyof Rows)[];
  return Object.fromEntries(tables.map((table) =>
    [table, [...bundles.flatMap((bundle) => bundle[table] as readonly unknown[]), ...(table === twice ? last : [])]])) as Rows;
}

/** A route naming one data row set. */
function routeTo(id: RowSetId, index: number): DataRouteRow {
  return { root: 'root-1', path: `file-${String(index).padStart(2, '0')}.json`, blob: id.contentKey, variant: id.variant as DataVariant, state: 'facts', code: null };
}

/** `data__values` joined from the stored nodes of the data row sets among `ids`. */
function valuesSource(store: FactStore, ids: readonly RowSetId[]): Map<string, RelationSource> {
  const data = ids.filter((id) => id.instance === 'data');
  return new Map([['data__values', { joined: { routes: data.map((id, index) => routeTo(id, index)), nodes: { stored: { tier: 'rowSet', store, ids: data } } } }]]);
}

/** Every row-set table copied for `ids`. */
function tableSources(store: FactStore, ids: readonly RowSetId[]): Map<string, RelationSource> {
  return new Map(BUILT_IN_SPECS.map((spec) => [spec.name, { stored: { tier: 'rowSet', store, ids: ids.filter((id) => id.instance === spec.instance) } }]));
}

function wholeRowSetOf(id: RowSetId): WholeRowSet {
  return id.instance === 'data' ? contractRowSet(id as RowSetIdOf<'data'>) : contractTsRowSet(id as RowSetIdOf<'ts'>);
}

/** A row set with each of its nodes twice: rows SQLite refuses once they are in. */
function withNodesTwice({ id, rows, keepsText }: WholeRowSet): WholeRowSet {
  const nodes = rows['dataNodes'] ?? [];
  return { id, keepsText, rows: { ...rows, dataNodes: [...nodes, ...nodes] } };
}

const DATA_IDS: readonly RowSetId[] = Array.from({ length: 12 }, (_, index) => [contractRowSetId(`n-${String(index)}`), contractRowSetId(`n-${String(index)}`, 'jsonc')])
  .flat().sort(compareRowSetIds);
const TS_IDS: readonly RowSetId[] = Array.from({ length: 6 }, (_, index) => contractTsRowSetId(`n-${String(index)}`));

/** The row-set tier: data row sets in two variants, and ts row sets. */
const ROW_SETS: NumberedTier<RowSetId> = {
  ledger: 'row_set_keys',
  readAs: ROW_SET_LEDGER,
  tables: BUILT_IN_SPECS.map(({ name }) => name),
  number: ROW_SET_ID_COLUMN,
  searchedBy: 'instanceId=? AND contentKey=? AND variant=?',
  budget: 'rowSetTierBudgetBytes',
  members: [...DATA_IDS, ...TS_IDS].sort(compareRowSetIds),
  alike: DATA_IDS,
  rowless: ['data__conditions'],
  member: (seed) => contractRowSetId(seed),
  text: rowSetIdText,
  tracked: storedRowSetText,
  write: async (store, ids, repeated = false) => {
    const sets = ids.map((id) => wholeRowSetOf(id));
    const last = sets.at(-1);
    await store.writeRowSets(uncoveredRowSetWrite(...(repeated && last !== undefined ? [...sets.slice(0, -1), withNodesTwice(last)] : sets)));
  },
  replace: async (store, id) => {
    await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id as RowSetIdOf<'data'>, 9)));
  },
  restamp: async (store, id) => {
    await store.writeRowSets({ sets: [], coveredAtRead: [id], restampsCovered: true });
  },
  evict: evictRowSetForTest,
  read: async (store, ids) => {
    const read = await store.readRowSets(ids, { tables: TABLES });
    return { rows: [...read], present: new Set(read.keys()) };
  },
  sources: (store, ids) => [tableSources(store, ids), valuesSource(store, ids)],
  owners: (database) => BUILT_IN_SPECS.flatMap((spec) => storedRowSetRows(database, spec).map(({ text }) => text)),
  eviction: (gone) => ({ tier: 'rowSet', relation: 'data__files', ids: [gone] }),
};

const BLOB_KEYS: readonly ContentKey[] = Array.from({ length: 30 }, (_, index) => contentKey(`n-${String(index)}`)).sort(orderContentKeys);

/** One blob's sample rows, its harness pair and its blob row of another size. */
function resizedBlobRows(key: ContentKey): BlobScopedRows {
  const rows = sampleBlobRows(key);
  return { ...rows, blobs: rows.blobs.map((row) => ({ ...row, frontmatterError: 'resized' })), harnessBlobFacts: rows.harnessBlobFacts.map((row) => ({ ...row, paths: ['resized/**'] })) };
}

/** The blob tier: content keys with a row in every table, one condition's key column null. */
const BLOBS: NumberedTier<ContentKey> = {
  ledger: 'blob_keys',
  readAs: '"blob_keys"',
  tables: BLOB_TABLES,
  number: BLOB_ID_COLUMN,
  searchedBy: 'contentKey=?',
  budget: 'blobTierBudgetBytes',
  members: BLOB_KEYS,
  alike: BLOB_KEYS,
  rowless: [],
  member: (seed) => contentKey(seed),
  text: (key) => key,
  tracked: (row) => String(row['contentKey']),
  write: (store, keys, repeated = false) =>
    store.writeBlobFacts(uncoveredBlobWrite(together(keys.map((key) => sampleBlobRows(key)), repeated ? 'blobReferences' : undefined))),
  replace: (store, key) => store.writeBlobFacts(uncoveredBlobWrite(resizedBlobRows(key))),
  // Its pair is not settled, so the write replaces the pair and keeps the key's other rows.
  restamp: (store, key) => store.writeBlobFacts({ rows: resizedBlobRows(key), coveredAtRead: [key], narrowAtRead: [], settledAtRead: [] }),
  evict: evictBlobForTest,
  read: (store, keys) => store.readBlobFacts(keys, ALL_BLOB_REQUEST),
  sources: (store, keys) => [new Map(COPIED_BLOB_TABLES.map((name) => [name, { stored: { tier: 'blob', store, contentKeys: keys } }]))],
  owners: (database) => BLOB_TABLES.flatMap((name) => storedBlobRows(database, name).map(({ text }) => text)),
  eviction: () => ({ tier: 'blob', relation: 'blobs', missing: 1 }),
};

/** The members in an order far from identity order, the same on every run: 7 and each tier's count share no factor. */
function shuffled<Member>(members: readonly Member[]): readonly Member[] {
  return members.map((_, index) => members[(index * 7 + 3) % members.length] as Member);
}

/** Every hydrated relation's rows as they lie in the run database, `rowid` included, with no `ORDER BY`. */
async function scanned(all: readonly ReadonlyMap<string, RelationSource>[]): Promise<Record<string, readonly Record<string, unknown>[]>> {
  const found: Record<string, readonly Record<string, unknown>[]> = {};
  for (const relations of all) {
    const database: RunDatabase = hydrateRunDatabase({ rootId: 'root-1', relations });
    try {
      for (const name of relations.keys()) found[name] = database.query(`SELECT rowid AS physical, * FROM "${name}"`);
    } finally {
      await database.close();
    }
  }
  return found;
}

/** The plan of every query the store and the run database prepare naming one of `tables` while `work` runs, one string each. */
async function plansOver(tables: readonly string[], work: () => Promise<void>): Promise<string[]> {
  const plans: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function planned(this: DatabaseSync, sql: string) {
    // The eviction's own two, the sum and the choice, are each one pass over the ledger, by design.
    const judged = tables.some((name) => sql.includes(`"${name}"`)) && !sql.includes(' OVER (') && !sql.startsWith('SELECT SUM(');
    if (/^(?:SELECT|DELETE|UPDATE|INSERT INTO .* SELECT) /u.test(sql) && judged) {
      plans.push(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row['detail'])).join('\n'));
    }
    return prepare.call(this, sql);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return plans;
}

/** The tables a plan reads end to end, but for what a call binds: the keys asked for and the run's own route. */
function tablesScanned(plan: string): string[] {
  return plan.split('\n').filter((step) => step.startsWith('SCAN ')).map((step) => String(step.split(' ')[1]))
    .filter((name) => !['ids', 'json_each', 'r'].includes(name));
}

/** The cases every numbered tier keeps. */
function numberedTierCases<Member>(tier: NumberedTier<Member>): void {
  /** Write members one write each, in the order given, so each is numbered in that order. */
  const fill = async (store: FactStore, members: readonly Member[]): Promise<void> => {
    for (const member of members) await tier.write(store, [member]);
  };
  /** Each member the ledger tracks, by text, with its number. */
  const numbers = (of: OpenStore): Map<string, number> => onFile(of, (database) =>
    new Map((database.prepare(`SELECT * FROM ${tier.readAs}`).all() as Record<string, string | number>[]).map((row) => [tier.tracked(row), Number(row[tier.number])])));
  const trackedTexts = (of: OpenStore): string[] => [...numbers(of).keys()].sort(compareCodeUnits);
  /** The members the stored rows belong to, by text, in order. */
  const membersWithRows = (of: OpenStore): string[] => [...new Set(onFile(of, tier.owners))].sort(compareCodeUnits);

  /** Who is left once a store holding `alike`, filed by `file`, takes one more member with room for five. */
  const KEPT = 5;
  const survivors = async (name: string, file: (store: FactStore) => Promise<void>): Promise<string[]> => {
    const at = openAt(name);
    await file(at.store);
    const { bytes } = onFile(at, (database) => database.prepare(`SELECT MAX("bytes") AS "bytes" FROM "${tier.ledger}"`).get()) as { bytes: number };
    const small = openAt(name, { [tier.budget]: budgetLeaving(KEPT * bytes) });
    await tier.write(small.store, [tier.member('last')]);
    expect(membersWithRows(small), 'an eviction left rows, or a member without them').toEqual(trackedTexts(small));
    return trackedTexts(small);
  };

  it('is no part of what two stores filled in two orders answer, copy or lay down, rowids included', async () => {
    const [sorted, mixed] = [openAt('sorted'), openAt('shuffled')];
    await fill(sorted.store, tier.members);
    await fill(mixed.store, shuffled(tier.members));
    // The premise: numbered in identity order in one store, and not in the other.
    const inIdentityOrder = (of: OpenStore): number[] => { const held = numbers(of); return tier.members.map((member) => held.get(tier.text(member)) ?? 0); };
    expect(inIdentityOrder(sorted)).toEqual(inIdentityOrder(sorted).toSorted((left, right) => left - right));
    expect(inIdentityOrder(mixed)).not.toEqual(inIdentityOrder(mixed).toSorted((left, right) => left - right));

    expect(await tier.read(mixed.store, tier.members)).toStrictEqual(await tier.read(sorted.store, tier.members));
    const copied = await scanned(tier.sources(sorted.store, tier.members));
    expect(Object.entries(copied).filter(([, rows]) => rows.length === 0).map(([name]) => name)).toEqual(tier.rowless);
    expect(await scanned(tier.sources(mixed.store, tier.members))).toStrictEqual(copied);
  });

  it('does not pick who is evicted when one stamp covers them all', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00.000Z') });
    const fromSorted = await survivors('sorted', (store) => fill(store, tier.alike));
    expect(fromSorted).toHaveLength(KEPT);
    expect(await survivors('shuffled', (store) => fill(store, shuffled(tier.alike)))).toEqual(fromSorted);
  });

  it('leaves the first members by identity when an eviction takes part of one write', async () => {
    const expected = [...tier.alike.slice(0, KEPT - 1), tier.member('last')].map((member) => tier.text(member)).sort(compareCodeUnits);
    expect(await survivors('one-write', (store) => tier.write(store, tier.alike))).toEqual(expected);
    expect(await survivors('one-write-reversed', (store) => tier.write(store, tier.alike.toReversed()))).toEqual(expected);
  });

  it('is searched for, with its rows, by every statement but the eviction\'s, however much the store holds', async () => {
    const [first, second] = tier.members as readonly [Member, Member];
    await fill(openAt('plans').store, tier.members);
    // Opened again under the spy: the store prepares most of its statements as it opens.
    let again: OpenStore | undefined;
    const written = await plansOver([tier.ledger, ...tier.tables], async () => {
      again = openAt('plans');
      await tier.read(again.store, tier.members);
      await tier.restamp(again.store, first);
      await tier.replace(again.store, second);
      tier.evict(again.store, second);
    });
    expect(written.length).toBeGreaterThan(0);
    expect(written.flatMap((plan) => tablesScanned(plan))).toEqual([]);

    const sources = tier.sources((again as unknown as OpenStore).store, tier.members.filter((member) => member !== second));
    const copies = await plansOver([tier.ledger], async () => { await scanned(sources); });
    // Each relation's copy, with its ledger check ahead of it.
    expect(copies).toHaveLength(2 * sources.reduce((total, relations) => total + relations.size, 0));
    for (const plan of copies) {
      expect(plan).toMatch(/SEARCH \S+ USING (?:(?:COVERING )?INDEX sqlite_autoindex_|INTEGER PRIMARY KEY)/u);
      expect(tablesScanned(plan)).toEqual([]);
    }
    // Every relation's check at least gets from the identity to the ledger row by its unique key.
    expect(copies.filter((plan) => plan.includes(`sqlite_autoindex_${tier.ledger}_1 (${tier.searchedBy})`)).length).toBeGreaterThanOrEqual(copies.length / 2);
  });

  it('is kept by a re-stamp and by a replace, whose rows stay reachable', async () => {
    const at = openAt('kept');
    const [a, b] = [tier.member('a'), tier.member('b')];
    await fill(at.store, [a, b]);
    const before = numbers(at);
    await tier.restamp(at.store, a);
    await tier.replace(at.store, b);
    expect(numbers(at)).toEqual(before);
    expect(membersWithRows(at)).toEqual(trackedTexts(at));
    // The replaced rows are what a store that only ever held them answers.
    const fresh = openAt('fresh');
    await tier.replace(fresh.store, b);
    expect(await tier.read(at.store, [b])).toStrictEqual(await tier.read(fresh.store, [b]));
    expect((await tier.read(at.store, [a, b])).present).toEqual(new Set([tier.text(a), tier.text(b)]));
  });

  it('is never given to another member, the newest one\'s after its eviction included', async () => {
    const at = openAt('reuse');
    const [a, b, c] = [tier.member('a'), tier.member('b'), tier.member('c')];
    await fill(at.store, [a, b]);
    const evicted = numbers(at).get(tier.text(b));
    tier.evict(at.store, b);
    await fill(at.store, [c]);
    expect(evicted).toBeDefined();
    expect([...numbers(at).values()]).not.toContain(evicted);
    expect((await tier.read(at.store, [a, b, c])).present).toEqual(new Set([tier.text(a), tier.text(c)]));
  });

  it('names a ledger row in every stored row after a replace, an eviction and a write rolled back', async () => {
    const at = openAt('orphans');
    const [a, b] = [tier.member('a'), tier.member('b')];
    await fill(at.store, [a, b]);
    await tier.replace(at.store, a);
    tier.evict(at.store, b);
    // The second member repeats a row's key, so SQLite refuses the write once rows of both are in.
    await expect((async () => tier.write(at.store, [tier.member('torn'), tier.member('torn-too')], true))()).rejects.toThrow(/UNIQUE/u);
    expect(trackedTexts(at)).toEqual([tier.text(a)]);
    expect(membersWithRows(at)).toEqual([tier.text(a)]);
  });

  it('is looked up afresh by each read, so a member evicted and written back is served whole', async () => {
    const at = openAt('returned');
    const [a, b] = [tier.member('a'), tier.member('b')];
    await fill(at.store, [a]);
    const first = await tier.read(at.store, [a]);
    const copied = await scanned(tier.sources(at.store, [a]));
    const before = numbers(at).get(tier.text(a));
    tier.evict(at.store, a);
    await fill(at.store, [b, a]);
    expect(numbers(at).get(tier.text(a)), 'the premise: it came back under another number').not.toBe(before);
    expect(await tier.read(at.store, [a])).toStrictEqual(first);
    expect(await scanned(tier.sources(at.store, [a]))).toStrictEqual(copied);
  });

  it('leaves the store in no relation, row or refusal', async () => {
    const at = openAt('inside');
    const [a, gone] = [tier.member('a'), tier.member('gone')];
    await fill(at.store, [a, gone]);
    for (const relation of queryableSpecs()) expect(relation.createSql, relation.spec.name).not.toContain(tier.number);
    expect(JSON.stringify([await tier.read(at.store, [a]), await scanned(tier.sources(at.store, [a]))])).not.toContain(tier.number);

    tier.evict(at.store, gone);
    const refused = await scanned(tier.sources(at.store, [a, gone])).then(() => undefined, (error: unknown) => error);
    expect(isStoredRowsEvicted(refused)).toBe(true);
    expect((refused as { eviction: unknown }).eviction).toStrictEqual(tier.eviction(gone));
  });
}

describe('a row set\'s number', () => {
  numberedTierCases(ROW_SETS);

  it('is matched with its instance: another instance\'s row set of the same bytes and variant is not copied', async () => {
    const at = openAt('instances');
    const a = contractRowSetId('a');
    await at.store.writeRowSets(uncoveredRowSetWrite(contractRowSet(a)));
    const [copied, values] = [await scanned([tableSources(at.store, [a])]), await scanned([valuesSource(at.store, [a])])];
    // No two instances share a variant today, so the foreign row set is planted: ts by its ledger row, its rows in the data tables.
    onFile(at, (database) => {
      const instance = database.prepare(`INSERT INTO "row_set_instances" (${ROW_SET_INSTANCE_FIELDS.join(', ')}) VALUES (${ROW_SET_INSTANCE_FIELDS.map(() => '?').join(', ')})`)
        .run(...ROW_SET_INSTANCE_FIELDS.map((field) => (field === 'instance' ? 'ts' : a[field]))).lastInsertRowid;
      const id = database.prepare('INSERT INTO "row_set_keys" ("instanceId", "contentKey", "variant", "writtenAt", "bytes") VALUES (?, ?, ?, \'2026-01-01\', 1)')
        .run(instance, a.contentKey, a.variant).lastInsertRowid;
      for (const spec of BUILT_IN_SPECS.filter((each) => each.instance === 'data')) {
        const own = spec.columns.filter((column) => column !== 'blob' && column !== 'variant').map((column) => `"${column}"`).join(', ');
        database.prepare(`INSERT INTO "${spec.name}" ("rowSetId", ${own}) SELECT ?, ${own} FROM "${spec.name}"`).run(id);
      }
      expect(database.prepare('SELECT COUNT(*) AS n FROM "data__nodes"').get()).toEqual({ n: 2 });
    });
    expect((await at.store.readRowSets([a], { tables: ['dataNodes'] })).get(rowSetIdText(a))?.dataNodes).toHaveLength(1);
    expect(await scanned([valuesSource(at.store, [a])])).toStrictEqual(values);
    expect(await scanned([tableSources(at.store, [a])])).toStrictEqual(copied);
  });
});

describe('a blob\'s number', () => {
  numberedTierCases(BLOBS);
});
