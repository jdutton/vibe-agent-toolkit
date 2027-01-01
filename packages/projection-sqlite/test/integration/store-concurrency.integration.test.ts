/**
 * The claim that decided the storage engine: several OS processes can write and
 * read one store at once, losing nothing and never observing a half-written
 * projection.
 *
 * This is the arm that cannot be a unit test. The failure it hunts is **silent**
 * — a lost row, a torn read — so every assertion counts rows rather than
 * checking for a thrown error. `pglite` was rejected on exactly this arm: four
 * writers lost 100–150 of 250 rows in every trial and every process exited 0.
 *
 * 🪤 Separate **processes**, never worker threads: POSIX advisory locks are held
 * per process, so two connections inside one process are arbitrated by SQLite's
 * own machinery rather than by the file locks a second process takes. A
 * thread-based harness passes without testing the claim.
 */

import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  ALL_BLOB_REQUEST,
  ALL_EXTENT_REQUEST,
  type ContentKey,
  type FactStore,
  isProjectionTable,
  isRowSetTable,
  rowSetIdText,
  storedRelationSpecs,
} from '@vibe-agent-toolkit/resources';
import {
  budgetLeaving,
  contractBlobRows,
  contractRowSet,
  contractRowSetId,
  testContentKey,
  uncoveredBlobWrite,
  uncoveredRowSetWrite,
} from '@vibe-agent-toolkit/resources/testing';
import { compareCodeUnits, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir, resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore, type SqliteStoreOptions } from '../../src/store.js';
import { sampleExtentRows, ROW_SET_LEDGER, storedBlobRows, storedRowSetRows, storedRowSetText } from '../fixtures.js';

import { expectKilled, runWriterChild, type WriterChildResult } from './run-writer-child.js';

/** The writer script, beside this file. */
const WRITER = resolveFromImportMeta(import.meta.url, 'store-writer-child.mjs');

/** Writers in the loss arm, and blobs each writes. */
const WRITERS = 4;
const BLOBS_EACH = 40;

/** Rewrites the contended extent performs — enough that a reader gets samples. */
const CONTENDED_WRITES = 500;

/** Reads of the contended extent that count as enough evidence of atomicity. */
const ENOUGH_SAMPLES = 2_000;

/**
 * Hard deadline on the reader loop, so a stalled writer fails rather than hangs.
 *
 * A deadline and not an iteration cap: a *miss* reads in microseconds, so a cap
 * large enough to be safe on a slow machine is exhausted in a fraction of a
 * second on a fast one — and the loop then ends before the writer process has
 * even finished booting, reporting zero samples as though nothing were there.
 */
const READ_DEADLINE_MS = 20_000;

let directory: string;

/** Every writer process this file started and has not yet seen exit. */
const running = new Set<ChildProcess>();

/**
 * Kill every writer still running, and wait until each is gone: a test or a hook that failed before its writers exited
 * must not leave them running, nor the store they hold open.
 */
async function endWriters(): Promise<void> {
  const started = [...running].filter(({ pid }) => pid !== undefined);
  running.clear();
  await Promise.all(started.map(async (child) => {
    const gone = once(child, 'exit');
    child.kill('SIGKILL');
    await gone;
  }));
}

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-sqlite-conc-'));
});

afterEach(async () => {
  await endWriters();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Run one writer process to completion.
 *
 * @param writerId - Distinguishes this writer's keys from the others'
 * @param mode - `distinct` or `contended`; see the writer script
 * @param iterations - How many writes it performs
 * @param retention - `retainedExtentsPerRoot` for the child's store, when this
 *   arm must not have eviction in the picture; the child's default otherwise
 * @returns Its exit code and anything it wrote to stderr
 */
function runWriter(
  writerId: string,
  mode: string,
  iterations: number,
  retention?: number,
): Promise<{ code: number; stderr: string }> {
  const retentionArgs = retention === undefined ? [] : [String(retention)];
  return runChild([writerId, mode, String(iterations), ...retentionArgs]);
}

/**
 * Run the writer script with `args` after the shared directory, to completion.
 *
 * @param args - The script's arguments after `<directory>`
 * @returns Its exit code and anything it wrote to stderr
 */
async function runChild(args: readonly string[]): Promise<{ code: number; stderr: string }> {
  const { code, stderr } = await runWriterChild(WRITER, directory, args, running);
  return { code: code ?? -1, stderr };
}

/** Open a store on the shared directory. */
function open(options: Partial<Omit<SqliteStoreOptions, 'directory'>> = {}) {
  return openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, ...options, directory });
}

describe('connection configuration', () => {
  it('leaves the database in WAL, which is what makes readers and writers coexist', async () => {
    const store = open();
    await store.close();

    // Read it back through a connection this store never touched: WAL is
    // persisted in the file header, so a claim about the file is stronger than
    // a claim about the connection that set it.
    const probe = new DatabaseSync(safePath.join(directory, 'projection.db'));
    const mode = probe.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    probe.close();
    expect(mode?.journal_mode).toBe('wal');
  });
});

describe('concurrent writers', () => {
  it('loses nothing when four processes open a cold store and write at once', async () => {
    // Every writer opens a store that does not exist yet: `PRAGMA journal_mode = WAL` is not retried
    // through the busy handler, so simultaneous cold opens once failed with `database is locked`.
    //
    // Retention is handed to the children so it cannot participate. Each writer
    // takes its own tree under ONE root, so at the shipped default of three this
    // arm would drop the oldest of the four ON PURPOSE — indistinguishable from
    // the silent row loss it exists to detect, and a green wall against ever
    // seeing that loss again. What retention does is asserted separately, in
    // `test/store.test.ts`.
    const results = await Promise.all(
      Array.from({ length: WRITERS }, (_, index) => runWriter(`w${index}`, 'distinct', BLOBS_EACH, WRITERS)),
    );

    // Exit codes first, so a crashed writer is diagnosed as a crash rather than
    // as data loss.
    for (const [index, result] of results.entries()) {
      expect(result, `writer ${index}`).toEqual({ code: 0, stderr: '' });
    }

    const store = open();
    try {
      // Every writer's extent landed…
      for (let index = 0; index < WRITERS; index += 1) {
        const extent = await store.readExtent({ rootId: 'root-shared', treeHash: `tree-w${index}` }, ALL_EXTENT_REQUEST);
        expect(extent, `writer ${index} extent`).toBeDefined();
      }
      // …and so did every blob row. Counting is the assertion: a lost row
      // throws nothing and exits 0.
      const keys = Array.from({ length: WRITERS * BLOBS_EACH }, (_, flat) => {
        const seed = `w${Math.floor(flat / BLOBS_EACH)}${flat % BLOBS_EACH}`;
        return testContentKey('markdown', seed);
      });
      const facts = (await store.readBlobFacts([...new Set(keys)], ALL_BLOB_REQUEST)).rows;
      expect(facts.blobs).toHaveLength(new Set(keys).size);
    } finally {
      await store.close();
    }
  });

  it('never shows a reader half of a replaced extent', async () => {
    let writing = true;
    const writer = runWriter('c0', 'contended', CONTENDED_WRITES)
      .then((result) => { writing = false; return result; });

    const store = open();
    let samples = 0;
    let torn = 0;
    let attempts = 0;
    const deadline = Date.now() + READ_DEADLINE_MS;
    try {
      // Sample the shared extent while it is being rewritten. Both tables are
      // always written with the same row count, so an inequality can only come
      // from observing one table replaced and the other not.
      // Stops on evidence, not on the writer finishing: a reader looping until
      // the writer exits holds a read lock most of the time and starves it,
      // which turned a one-second arm into a twenty-second one. Enough samples
      // to catch a tear is all this needs.
      while (writing && samples < ENOUGH_SAMPLES && Date.now() < deadline) {
        attempts += 1;
        const extent = await store.readExtent({ rootId: 'root-shared', treeHash: 'tree-contended' }, ALL_EXTENT_REQUEST);
        if (extent !== undefined) {
          samples += 1;
          if (extent.roots.length !== extent.zoneProvenance.length) torn += 1;
        }
      }
    } finally {
      await store.close();
    }

    const result = await writer;
    // Exit code first: a writer that died is diagnosed as a crash, not as an
    // absence of samples.
    expect(result.code, result.stderr).toBe(0);
    // The sample count is asserted too: a zero from a loop that never observed
    // the extent is not evidence of anything.
    expect(samples, `${attempts} attempts`).toBeGreaterThan(0);
    expect(torn).toBe(0);
  });
});

/**
 * The two-writer arms. Each writer holds the same eight members and a marker of its own, nine, against a window of six,
 * so at least one evicts, and neither may take one of the eight: both hold them. An eviction is a transaction after its
 * write's commit, so one marker goes, or both; what the arms assert holds in every order of the two.
 */
/** A key of the two-writer arm, of the kind every contract key is. */
function armKey(seed: string): ContentKey {
  return testContentKey('markdown', seed);
}

const UNCOVERED = ['7', '8'].map((seed) => armKey(seed));
const MARKER_OF = { A: armKey('a'), B: armKey('b') } as const;
const COVERED = ['1', '2', '3', '4', '5', '6'].map((seed) => armKey(seed));
/** The window, in keys; an eviction under each writer's budget leaves room for this many keys' recorded bytes. */
const TWO_WRITER_WINDOW = 6;

type Writer = keyof typeof MARKER_OF;

/** Seed the covered keys, one write each, so every key has its own place in the ledger order. */
async function seedCovered(): Promise<void> {
  const store = open();
  try {
    for (const key of COVERED) await store.writeBlobFacts(uncoveredBlobWrite(contractBlobRows(key)));
  } finally {
    await store.close();
  }
}

/** A tier's ledger and rows as the file holds them, each member by its ledger text. */
interface LedgerAndRows {
  /** Member to its number. */
  readonly ledger: Map<string, number>;
  /** Member to its stamp. */
  readonly stamps: Map<string, string>;
  /** Table name to member to how many rows it has there. */
  readonly rows: Map<string, Map<string, number>>;
}

/**
 * One tier's {@link LedgerAndRows}. A row whose number the ledger lacks throws.
 *
 * @param ledger - The tier's ledger
 * @param number - Its number column
 * @param textOf - A ledger row's member
 * @param rowsOf - Each of the tier's tables, and how its stored rows are read with their members
 * @returns What the file holds
 */
function readLedgerAndRows(
  ledger: string,
  number: string,
  textOf: (row: Record<string, string | number>) => string,
  rowsOf: (database: DatabaseSync) => readonly (readonly [table: string, rows: readonly { readonly text: string }[]])[],
): LedgerAndRows {
  const database = storeFile(true);
  try {
    const tracked = (database.prepare(`SELECT * FROM ${ledger}`).all() as Record<string, string | number>[]).map((row) => ({ text: textOf(row), row }));
    const rows = new Map<string, Map<string, number>>();
    for (const [table, held] of rowsOf(database)) {
      const counted = new Map<string, number>();
      for (const { text } of held) counted.set(text, (counted.get(text) ?? 0) + 1);
      rows.set(table, counted);
    }
    return {
      ledger: new Map(tracked.map(({ text, row }) => [text, Number(row[number])] as const)),
      stamps: new Map(tracked.map(({ text, row }) => [text, String(row['writtenAt'])] as const)),
      rows,
    };
  } finally {
    database.close();
  }
}

/** @returns The blob tier's ledger and rows, each content key as itself */
function blobLedgerAndRows(): LedgerAndRows {
  const tables = storedRelationSpecs().filter((spec) => isProjectionTable(spec)).filter(({ scope }) => scope === 'blob');
  return readLedgerAndRows('"blob_keys"', 'blobId', (row) => String(row['contentKey']), (database) =>
    tables.map(({ name }) => [name, storedBlobRows(database, name)] as const));
}

/** @returns The row-set tier's ledger and rows, each row set as its text */
function rowSetLedgerAndRows(): LedgerAndRows {
  return readLedgerAndRows(ROW_SET_LEDGER, 'rowSetId', (row) => storedRowSetText(row), (database) =>
    storedRelationSpecs().filter((spec) => isRowSetTable(spec)).map((spec) => [spec.name, storedRowSetRows(database, spec)] as const));
}

/**
 * The bytes one seeded key records: every key of the arm carries the same rows
 * but its key, and every key is the same length, so all record alike, which is
 * what lets an eviction leave exactly N keys.
 *
 * @returns The one size every seeded key records
 */
function oneKeyBytes(): number {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'), { readOnly: true });
  try {
    const sizes = new Set((database.prepare('SELECT "bytes" FROM "blob_keys"').all() as { bytes: number }[]).map((row) => row.bytes));
    const [size] = sizes;
    if (sizes.size !== 1 || size === undefined) throw new Error(`the seeded keys record ${sizes.size} sizes, not one`);
    return size;
  } finally {
    database.close();
  }
}

/**
 * Require that two writers which both held `held` left every one of them, stamped by a writer and not still by the seeding,
 * though one evicted: a marker, which only its own writer holds, is gone.
 *
 * @param after - The tier once both writers are done
 * @param seeded - The tier as it was seeded
 * @param held - What both writers held, as the ledger keys it
 * @param markers - Each writer's marker, as the ledger keys it
 */
function expectBothHeldKept(after: LedgerAndRows, seeded: LedgerAndRows, held: readonly string[], markers: readonly string[]): void {
  expect(markers.filter((text) => after.ledger.has(text)).length, 'markers left: neither writer evicted').toBeLessThan(2);
  const seedStamps = new Set(seeded.stamps.values());
  expect(held.filter((text) => !after.ledger.has(text)), 'evicted though both writers held it').toEqual([]);
  expect(held.filter((text) => seedStamps.has(after.stamps.get(text) ?? '')), 'held, and stamped by neither writer').toEqual([]);
  expect(new Set(after.ledger.values()).size, 'two members share a number').toBe(after.ledger.size);
}

/**
 * Run writers A and B at once, each with the arguments `argsOf` gives it, and require both exit 0.
 * Checked first, so a crashed writer is diagnosed as a crash rather than as a ledger disagreement.
 *
 * @param argsOf - A writer's script arguments after `<directory>`
 */
async function runTwoWriters(argsOf: (writer: Writer) => readonly string[]): Promise<void> {
  const results = await Promise.all((['A', 'B'] as const).map((writer) => runChild(argsOf(writer))));
  for (const [index, result] of results.entries()) {
    expect(result.code, `writer ${index}: ${result.stderr}`).toBe(0);
  }
}

describe('two writers sharing one store', () => {
  it('leave the ledger and the rows agreeing, and keep every key both held', async () => {
    await seedCovered();
    const seeded = blobLedgerAndRows();
    const windowBytes = budgetLeaving(TWO_WRITER_WINDOW * oneKeyBytes());
    const barrier = mkdirSyncReal(safePath.join(directory, 'barrier'));
    const heldBy = (writer: Writer): string[] =>
      [...UNCOVERED, MARKER_OF[writer], ...COVERED];

    await runTwoWriters((writer) => [writer, 'covering', String(windowBytes), barrier, '2', heldBy(writer).join(',')]);
    const after = blobLedgerAndRows();
    const { ledger, rows } = after;

    // Every ledger key has its tier rows (the writers write a `blobs` and a
    // harness row per key), and no tier row's key lacks a ledger row.
    const blobs = rows.get('blobs') ?? new Map<string, number>();
    const harness = rows.get('harness_blob_facts') ?? new Map<string, number>();
    expect([...ledger.keys()].filter((key) => !blobs.has(key) || !harness.has(key)), 'ledger keys without their rows').toEqual([]);
    for (const [table, keys] of rows) {
      expect([...keys.keys()].filter((key) => !ledger.has(key)), `${table} rows without a ledger row`).toEqual([]);
    }
    expectBothHeldKept(after, seeded, [...UNCOVERED, ...COVERED], Object.values(MARKER_OF));
  });
});

/**
 * The two-writer arm's row sets: each writer covers its own three seeded ones and writes, whole, the three the other
 * covers, beside the uncovered pair and its marker. A writer that protects only what it replaced evicts its covered ones.
 */
const ROW_SET_UNCOVERED = ['rs-7', 'rs-8'];
const ROW_SET_MARKER_OF = { A: 'rs-a', B: 'rs-b' } as const;
const ROW_SET_COVERED_BY = { A: ['rs-1', 'rs-2', 'rs-3'], B: ['rs-4', 'rs-5', 'rs-6'] } as const;

/** Seed the covered row sets, one write each: {@link seedCovered} on the row-set tier. */
async function seedCoveredRowSets(): Promise<void> {
  const store = open();
  try {
    for (const seed of [...ROW_SET_COVERED_BY.A, ...ROW_SET_COVERED_BY.B]) await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(contractRowSetId(seed))));
  } finally {
    await store.close();
  }
}

/**
 * The store file.
 *
 * @param readOnly - Read-only for a count; writable to recover a killed writer's WAL first
 * @returns An open connection; close it when done
 */
function storeFile(readOnly: boolean): DatabaseSync {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'), { readOnly });
  // A writer opening the file switches it into WAL under a brief exclusive lock: wait it out, as the store does.
  database.exec('PRAGMA busy_timeout = 5000');
  return database;
}

/** @returns The one size every seeded row set records */
function oneRowSetBytes(): number {
  const database = storeFile(true);
  try {
    const sizes = new Set((database.prepare('SELECT "bytes" FROM "row_set_keys"').all() as { bytes: number }[]).map((row) => row.bytes));
    const [size] = sizes;
    if (sizes.size !== 1 || size === undefined) throw new Error(`the seeded row sets record ${sizes.size} sizes, not one`);
    return size;
  } finally {
    database.close();
  }
}

describe('two writers sharing one store\'s row-set tier', () => {
  it('leave the ledger and the rows agreeing, and keep every row set both held', async () => {
    await seedCoveredRowSets();
    const seeded = rowSetLedgerAndRows();
    const windowBytes = budgetLeaving(TWO_WRITER_WINDOW * oneRowSetBytes());
    const barrier = mkdirSyncReal(safePath.join(directory, 'barrier'));
    const other = { A: 'B', B: 'A' } as const;
    const extractedBy = (writer: Writer): string[] => [...ROW_SET_UNCOVERED, ROW_SET_MARKER_OF[writer], ...ROW_SET_COVERED_BY[other[writer]]];

    await runTwoWriters((writer) =>
      [writer, 'covering-rowsets', String(windowBytes), barrier, '2', ROW_SET_COVERED_BY[writer].join(','), extractedBy(writer).join(',')]);
    const after = rowSetLedgerAndRows();
    const { ledger, rows } = after;

    // A contract row set is one file, one document and one node: every ledger row set has them
    // all, and no row belongs to a row set the ledger lacks.
    for (const table of ['data__files', 'data__documents', 'data__nodes']) {
      const held = rows.get(table) ?? new Map<string, number>();
      expect([...ledger.keys()].filter((text) => held.get(text) !== 1), `ledger row sets without their one ${table} row`).toEqual([]);
    }
    for (const [table, held] of rows) {
      expect([...held.keys()].filter((text) => !ledger.has(text)), `${table} rows without a ledger row`).toEqual([]);
    }
    const bothHeld = [...ROW_SET_UNCOVERED, ...ROW_SET_COVERED_BY.A, ...ROW_SET_COVERED_BY.B];
    const textsOf = (seeds: readonly string[]): string[] => seeds.map((seed) => rowSetIdText(contractRowSetId(seed)));
    expectBothHeldKept(after, seeded, textsOf(bothHeld), textsOf(Object.values(ROW_SET_MARKER_OF)));
  });
});

/** Rows per member in the kill arms. The writer kills itself halfway through the runs of a statement, each of one row, so a few hundred stand for any number. */
const KILL_ARM_ROWS = 200;

/**
 * Registers one killed writer a case, each on a store of its own, all started before the first test: a writer is a process
 * that spends nine tenths of its time starting, while this one waits.
 *
 * @param cases - Each case's name, and the script's arguments after `<directory>`
 * @returns Makes a case's store the test's {@link directory}, once its writer is known to have been killed
 */
function killedWriters(cases: Readonly<Record<string, readonly string[]>>): (name: string) => void {
  let parent = '';
  const ended = new Map<string, WriterChildResult>();
  const storeOf = (name: string): string => safePath.join(parent, String(Object.keys(cases).indexOf(name)));
  beforeAll(async () => {
    parent = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-projection-sqlite-killed-'));
    await Promise.all(Object.entries(cases).map(async ([name, args]) => ended.set(name, await runWriterChild(WRITER, mkdirSyncReal(storeOf(name)), args, running))));
  });
  // No `afterEach` runs where the hook above failed, so the group ends its own writers.
  afterAll(async () => {
    await endWriters();
    rmSync(parent, { recursive: true, force: true });
  });
  return (name) => {
    const result = ended.get(name);
    if (result === undefined) throw new Error(`no writer was started for ${name}`);
    expectKilled(result);
    rmSync(directory, { recursive: true, force: true });
    directory = storeOf(name);
  };
}

/**
 * How many rows one table of the store file holds, read beside the writer.
 *
 * @param table - The table
 * @returns The count; 0 while the writer has not yet created the file or the table
 */
function committedRows(table: string): number {
  if (!existsSync(safePath.join(directory, 'projection.db'))) return 0;
  const database = storeFile(true);
  try {
    if (database.prepare('SELECT 1 FROM "sqlite_master" WHERE "name" = ?').get(table) === undefined) return 0;
    return Number((database.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
  } finally {
    database.close();
  }
}

/** What the killed-writer arm needs of one tier whose ledger numbers its members. */
interface KilledTier {
  readonly mode: 'rowsets-killed' | 'blobs-killed';
  /** A member's ledger text, by the seed the writer gave it. */
  readonly text: (seed: string) => string;
  readonly held: () => LedgerAndRows;
  /** Each table a killed-arm member has rows in, and how many. */
  readonly rows: Readonly<Record<string, number>>;
  /** Write one member the next run holds, and say whether a read then finds it. */
  readonly next: (store: FactStore, seed: string) => Promise<boolean>;
}

const KILLED_ROW_SETS: KilledTier = {
  mode: 'rowsets-killed',
  text: (seed) => rowSetIdText(contractRowSetId(seed)),
  held: rowSetLedgerAndRows,
  rows: { data__files: 1, data__documents: 1, data__nodes: KILL_ARM_ROWS },
  next: async (store, seed) => {
    const id = contractRowSetId(seed);
    await store.writeRowSets(uncoveredRowSetWrite(contractRowSet(id)));
    return (await store.readRowSets([id], { tables: ['dataFiles'] })).has(rowSetIdText(id));
  },
};

const KILLED_BLOBS: KilledTier = {
  mode: 'blobs-killed',
  text: armKey,
  held: blobLedgerAndRows,
  rows: { blobs: 1, harness_blob_facts: 1, blob_references: KILL_ARM_ROWS },
  next: async (store, seed) => {
    const key = armKey(seed);
    await store.writeBlobFacts(uncoveredBlobWrite(contractBlobRows(key)));
    return (await store.readBlobFacts([key], ALL_BLOB_REQUEST)).present.has(key);
  },
};

describe('a writer killed mid-write', () => {
  // Halfway through the rows, once a ledger row is recorded and before its rows are, and, where the
  // ledger learns its bytes last, once some are settled.
  const KILLED_AT: readonly (readonly [string, KilledTier])[] = [
    ['INSERT INTO "data__nodes"', KILLED_ROW_SETS],
    ['INSERT INTO "row_set_keys"', KILLED_ROW_SETS],
    ['INSERT INTO "blob_references"', KILLED_BLOBS],
    ['INSERT INTO "blob_keys"', KILLED_BLOBS],
    ['UPDATE "blob_keys"', KILLED_BLOBS],
  ];
  const useKilled = killedWriters(Object.fromEntries(KILLED_AT.map(([statement, { mode }]) => [statement, ['K', mode, String(KILL_ARM_ROWS), statement]])));

  it.each(KILLED_AT)('leaves no partial member when killed at %s: each one stored is whole and in the ledger, and the next write lands', async (statement, tier) => {
    const whole = [0, 1, 2, 3].map((slot) => tier.text(`K-whole-${String(slot)}`));
    useKilled(statement);
    // Writable first, so the killed writer's WAL is recovered before anything is counted.
    storeFile(false).close();
    const { ledger, rows } = tier.held();
    expect([...ledger.keys()].toSorted(compareCodeUnits), 'the write before the killed one, and nothing of the killed one').toEqual(whole.toSorted(compareCodeUnits));
    for (const [table, held] of rows) {
      const each = tier.rows[table];
      expect(held, `${table} rows`).toEqual(new Map(each === undefined ? [] : whole.map((text) => [text, each])));
    }

    const store = open();
    try {
      expect(await tier.next(store, 'after-the-kill')).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe('an extent writer killed mid-write', () => {
  // Halfway through the rows, halfway through the links, and once the oldest tree is forgotten.
  const KILLED_AT = ['INSERT INTO "zone_provenance"', 'INSERT INTO "extent_tree_groups"', 'DELETE FROM "extents"'];
  const useKilled = killedWriters(Object.fromEntries(KILLED_AT.map((statement) => [statement, ['E', 'extents-killed', String(KILL_ARM_ROWS), statement]])));

  it.each(KILLED_AT)('at %s leaves every tree it filed whole, no row no tree lists, and a store that still files and serves', async (statement) => {
    useKilled(statement);
    const filed = treesFiled();
    expect(filed, 'the writes before the killed one').toContain('tree-E-2');
    expect(filed, 'the killed one').not.toContain('tree-E-3');

    const store = open();
    try {
      // Every tree the manifest names is a hit, and holds all its rows.
      for (const treeHash of filed) {
        const extent = await store.readExtent({ rootId: 'root-shared', treeHash }, ALL_EXTENT_REQUEST);
        expect(extent?.roots, treeHash).toHaveLength(KILL_ARM_ROWS);
        expect(extent?.zoneProvenance, treeHash).toHaveLength(KILL_ARM_ROWS);
      }
    } finally {
      await store.close();
    }
    const database = storeFile(true);
    try {
      for (const table of ['roots', 'zone_provenance', 'extent_groups']) {
        const { n } = database.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "groupId" NOT IN (SELECT "groupId" FROM "extent_tree_groups")`).get() as { n: number };
        expect(n, `${table} rows no tree lists`).toBe(0);
      }
    } finally {
      database.close();
    }
    // The next run's write lands on what the kill left, and the run after it is served.
    const next = open();
    try {
      const key = { rootId: 'root-shared', treeHash: 'tree-after-the-kill' };
      const rows = sampleExtentRows('root-shared');
      await next.writeExtent(key, rows);
      expect((await next.readExtent(key, ALL_EXTENT_REQUEST))?.resources, 'the next run').toEqual(rows.resources);
    } finally {
      await next.close();
    }
  });
});

/** The trees the manifest names, read beside the writer. */
function treesFiled(): string[] {
  if (committedRows('extents') === 0) return [];
  const database = storeFile(true);
  try {
    return (database.prepare('SELECT "storeTreeHash" AS tree FROM "extents"').all() as { tree: string }[]).map(({ tree }) => tree);
  } finally {
    database.close();
  }
}
