/**
 * Filling one derived relation from parts: a stored answer's rows copied inside SQLite, rows in
 * hand, or both, part by part in (root, subject) order, with the scan order the same as a computed
 * run's.
 *
 * Reds, each seeded once, seen failing, then reverted. For each, the observable that goes red and
 * why a correct build stays green on it:
 *
 * - The copy orders by the relation's text key instead of the stored `rowOrdinal` (SQLite compares
 *   text by bytes): the served, computed and mixed `SELECT *` of `ts_program_files` differ, the
 *   served paths coming back with U+FF5E before the non-BMP character. A correct copy keeps the
 *   stored order, which is the code-unit order the computed rows are sorted in, so all three agree.
 * - `root` is left out of the copy's select list (the stored row's own value, null, is copied): the
 *   `root` column of the second root's rows is not that part's root. A correct copy joins the
 *   part's root, so each root's rows carry its own.
 * - Parts are not checked for order: the out-of-order cases return instead of throwing. A correct
 *   writer refuses a part that does not follow the one before it, a repeat included.
 * - `tsconfig_conditions` is filled part by part (the stored rows as a store part of their config,
 *   the invocation conditions as a null-subject rows part): the rows come out as the two package
 *   files, then the config, where `compareRows` puts the config between them. A correct caller merges
 *   the rows in hand and fills one rows part.
 * - The store part's key is not checked against `source.keys`: the foreign-key case writes its rows
 *   instead of throwing, and the relation exists afterwards. A correct writer throws first.
 * - The ledger is not checked before the copy: an evicted key copies no rows and reports success,
 *   instead of throwing a reduce-tier eviction. A correct writer names the evicted key.
 * - The copy is not inside the transaction that created the table (the transaction starts after the
 *   `CREATE`): a failed fill leaves an empty relation that answers `0`. A correct writer leaves the
 *   relation absent, so a statement naming it fails `no such table`.
 * - Copied rows are not counted (`countWork` removed): `hydration.rows.copied` is 0, not the rows of
 *   the store parts. A correct writer counts exactly those, and never rows in hand.
 */

import { mkdtempSync, rmSync } from 'node:fs';

import {
  compareRows,
  DERIVED_TABLES,
  isStoredRowsEvicted,
  type FactStore,
  type ReducedPart,
  type ReduceWrite,
} from '@vibe-agent-toolkit/resources';
import { compareCodeUnits, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/fs';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hydrateRunDatabase, type RunDatabase } from '../../src/run-database.js';
import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, evictReduceForTest, openSqliteFactStore } from '../../src/store.js';

/** The two spellings whose UTF-8 byte order and UTF-16 code-unit order disagree. */
const FULLWIDTH = `x${String.fromCodePoint(0xff5e)}`;
const ASTRAL = `x${String.fromCodePoint(0x1f600)}`;

/** Subjects named by those spellings, in code-unit order: the non-BMP character first. */
const FIRST_SUBJECT = `${ASTRAL}/tsconfig.json`;
const SECOND_SUBJECT = `${FULLWIDTH}/tsconfig.json`;

/** The relation under most cases: keyed `(root, config, path)`, text keys on both sides. */
const PROGRAM_FILES = 'ts_program_files';

let directory: string;
let store: FactStore;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-run-reduced-'));
  store = openSqliteFactStore({
    directory,
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  });
  __resetWorkCountersForTest();
});

afterEach(async () => {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * One subject's `ts_program_files` rows, rootless, in the order `compareRows` gives them: the paths
 * `ASTRAL` and `FULLWIDTH` sort differently by code units and by bytes.
 *
 * @param config - The subject
 * @returns The rows
 */
function programRows(config: string): Record<string, unknown>[] {
  return [
    { config, path: `${ASTRAL}.ts`, distance: 0, reachedOnly: false },
    { config, path: `${FULLWIDTH}.ts`, distance: 1, reachedOnly: true },
  ];
}

/**
 * One stored answer of the `tsResolve` reduce.
 *
 * @param key - The answer's key
 * @param subject - Its config
 * @param rows - Its rows by relation
 * @returns The write
 */
function resolveWrite(key: string, subject: string, rows: Record<string, readonly Record<string, unknown>[]>): ReduceWrite {
  return { reduce: 'tsResolve', subject, anchor: 'anchor', key, calls: `calls-${key}`, document: '{}', rows };
}

/**
 * File the two subjects' answers under keys `k-first` and `k-second`.
 *
 * @returns Nothing
 */
async function fileBothSubjects(): Promise<void> {
  await store.writeReduces([
    resolveWrite('k-first', FIRST_SUBJECT, { [PROGRAM_FILES]: programRows(FIRST_SUBJECT) }),
    resolveWrite('k-second', SECOND_SUBJECT, { [PROGRAM_FILES]: programRows(SECOND_SUBJECT) }),
  ], []);
}

/** A store part of the subject. */
const served = (root: string, subject: string, key: string): ReducedPart => ({ root, subject, from: 'store', key });

/** A rows part of the subject: the rows a computed subject holds. */
const computed = (root: string, subject: string | null, rows: readonly Record<string, unknown>[]): ReducedPart => ({ root, subject, from: 'rows', rows });

/**
 * A run database holding nothing, to fill by parts.
 *
 * @returns An open database
 */
function emptyRun(): RunDatabase {
  return hydrateRunDatabase({ rootId: 'root-1', relations: new Map() });
}

/**
 * Fill one relation by parts on a fresh run database and read `SELECT *`, no `ORDER BY`.
 *
 * @param relation - The derived relation
 * @param parts - The parts
 * @param keys - The keys the source holds; every store part's key by default
 * @returns Every row, in scan order
 */
async function filled(relation: string, parts: readonly ReducedPart[], keys?: readonly string[]): Promise<readonly Record<string, unknown>[]> {
  const database = emptyRun();
  try {
    database.writeReduced(relation, parts, {
      tier: 'reduce',
      store,
      keys: keys ?? parts.flatMap((part) => (part.from === 'store' ? [part.key] : [])),
    });
    return database.query(`SELECT * FROM "${relation}"`);
  } finally {
    await database.close();
  }
}

/**
 * Whether a statement naming the relation fails as the relation not existing.
 *
 * @param database - The run database
 * @param relation - The relation
 * @returns True when it is absent
 */
function isAbsent(database: RunDatabase, relation: string): boolean {
  try {
    database.query(`SELECT COUNT(*) AS n FROM "${relation}"`);
    return false;
  } catch (error) {
    return /no such table/u.test(String(error));
  }
}

describe('the fixture', () => {
  it('holds spellings whose byte order and code-unit order disagree', () => {
    expect(compareCodeUnits(ASTRAL, FULLWIDTH)).toBeLessThan(0);
    expect(Buffer.compare(Buffer.from(ASTRAL), Buffer.from(FULLWIDTH))).toBeGreaterThan(0);
  });
});

describe('writeReduced: scan order', () => {
  it('serves, computes and mixes the same subjects into identical rows, with no ORDER BY', async () => {
    await fileBothSubjects();
    const allServed = await filled(PROGRAM_FILES, [served('r1', FIRST_SUBJECT, 'k-first'), served('r1', SECOND_SUBJECT, 'k-second')]);
    const allComputed = await filled(PROGRAM_FILES, [
      computed('r1', FIRST_SUBJECT, programRows(FIRST_SUBJECT)),
      computed('r1', SECOND_SUBJECT, programRows(SECOND_SUBJECT)),
    ]);
    // Rows in hand arrive in any order; the writer sorts them as the relation's key does.
    const shuffled = await filled(PROGRAM_FILES, [
      computed('r1', FIRST_SUBJECT, [...programRows(FIRST_SUBJECT)].reverse()),
      served('r1', SECOND_SUBJECT, 'k-second'),
    ]);
    const mixed = await filled(PROGRAM_FILES, [computed('r1', FIRST_SUBJECT, programRows(FIRST_SUBJECT)), served('r1', SECOND_SUBJECT, 'k-second')]);

    expect(allServed).toHaveLength(4);
    expect(allServed.map((row) => row['path'])).toStrictEqual([`${ASTRAL}.ts`, `${FULLWIDTH}.ts`, `${ASTRAL}.ts`, `${FULLWIDTH}.ts`]);
    expect(allComputed).toStrictEqual(allServed);
    expect(mixed).toStrictEqual(allServed);
    expect(shuffled).toStrictEqual(allServed);
    const expected = allComputed.map((row) => ({ ...row })).sort(compareRows(DERIVED_TABLES.tsProgramFiles));
    expect(allServed.map((row) => ({ ...row }))).toStrictEqual(expected);
  });

  it('files one stored key under each root it is filled for', async () => {
    await fileBothSubjects();
    const rows = await filled(PROGRAM_FILES, [served('r1', FIRST_SUBJECT, 'k-first'), served('r2', FIRST_SUBJECT, 'k-first')]);
    expect(rows.map((row) => [row['root'], row['path']])).toStrictEqual([
      ['r1', `${ASTRAL}.ts`],
      ['r1', `${FULLWIDTH}.ts`],
      ['r2', `${ASTRAL}.ts`],
      ['r2', `${FULLWIDTH}.ts`],
    ]);
  });
});

describe('writeReduced: part order', () => {
  it('puts a null-subject part first', async () => {
    await fileBothSubjects();
    const skew = { config: 'skew', path: 'skew.ts', distance: 0, reachedOnly: false };
    const rows = await filled(PROGRAM_FILES, [computed('r1', null, [skew]), served('r1', FIRST_SUBJECT, 'k-first')]);
    expect(rows.map((row) => row['path'])).toStrictEqual(['skew.ts', `${ASTRAL}.ts`, `${FULLWIDTH}.ts`]);
  });

  it.each([
    ['a null subject after a subject', [served('r1', FIRST_SUBJECT, 'k-first'), computed('r1', null, [])]],
    ['subjects in byte order, not code-unit order', [served('r1', SECOND_SUBJECT, 'k-second'), served('r1', FIRST_SUBJECT, 'k-first')]],
    ['roots out of order', [served('r2', FIRST_SUBJECT, 'k-first'), served('r1', FIRST_SUBJECT, 'k-first')]],
    ['a subject twice under one root', [served('r1', FIRST_SUBJECT, 'k-first'), served('r1', FIRST_SUBJECT, 'k-first')]],
  ] as const)('throws on %s, and writes nothing', async (_name, parts) => {
    await fileBothSubjects();
    const database = emptyRun();
    try {
      expect(() => database.writeReduced(PROGRAM_FILES, parts, { tier: 'reduce', store, keys: ['k-first', 'k-second'] })).toThrow(/order/u);
      expect(isAbsent(database, PROGRAM_FILES)).toBe(true);
    } finally {
      await database.close();
    }
  });
});

const CONDITIONS = 'tsconfig_conditions';
const OUTSIDE = { path: 'b/tsconfig.json', code: 'TSCONFIG_REACHES_OUTSIDE_GIT', seq: 0, message: 'reaches', kind: 'files-entry', reached: '../x.ts' };
const invoked = (path: string): Record<string, unknown> => ({ path, code: 'TSCONFIG_INVOKED_MISSING', seq: 0, message: 'missing', kind: null, reached: null });


/** File config `b/tsconfig.json`'s one outside-git condition. */
async function fileConfigB(): Promise<void> {
  await store.writeReduces([{ reduce: 'tsconfig', subject: 'b/tsconfig.json', anchor: 'anchor', key: 'k-b', calls: 'calls-b', document: '{}', rows: { [CONDITIONS]: [OUTSIDE] } }], []);
}

describe('writeReduced: tsconfig_conditions', () => {
  it('comes out in compareRows order when the rows in hand are merged into one part', async () => {
    await fileConfigB();
    const stored = (await store.readReducedRows(['k-b'], CONDITIONS)).get('k-b')?.[CONDITIONS] ?? [];
    expect(stored).toHaveLength(1);
    const merged = [invoked('c/package.json'), ...stored, invoked('a/package.json')]
      .map((row) => ({ ...row, root: 'r1' }))
      .sort(compareRows(DERIVED_TABLES.tsconfigConditions));
    const rows = await filled(CONDITIONS, [computed('r1', null, merged)], []);
    expect(rows.map((row) => row['path'])).toStrictEqual(['a/package.json', 'b/tsconfig.json', 'c/package.json']);
  });

  it('is not filled part by part: a null-subject part would put the config last', async () => {
    await fileConfigB();
    const rows = await filled(CONDITIONS, [computed('r1', null, [invoked('a/package.json'), invoked('c/package.json')]), served('r1', 'b/tsconfig.json', 'k-b')]);
    expect(rows.map((row) => row['path'])).not.toStrictEqual(['a/package.json', 'b/tsconfig.json', 'c/package.json']);
  });
});

describe('writeReduced: what it refuses', () => {
  it('throws for a store part whose key the source does not hold, before any row is written', async () => {
    await fileBothSubjects();
    const database = emptyRun();
    try {
      expect(() => database.writeReduced(PROGRAM_FILES, [served('r1', FIRST_SUBJECT, 'k-first')], { tier: 'reduce', store, keys: ['k-second'] })).toThrow(/k-first/u);
      expect(isAbsent(database, PROGRAM_FILES)).toBe(true);
    } finally {
      await database.close();
    }
  });

  it('throws a reduce-tier eviction for a key evicted before the copy, leaving the relation absent', async () => {
    await fileBothSubjects();
    evictReduceForTest(store, 'k-second');
    const database = emptyRun();
    try {
      let thrown: unknown;
      try {
        database.writeReduced(PROGRAM_FILES, [served('r1', FIRST_SUBJECT, 'k-first'), served('r1', SECOND_SUBJECT, 'k-second')], { tier: 'reduce', store, keys: ['k-first', 'k-second'] });
      } catch (error) {
        thrown = error;
      }
      expect(isStoredRowsEvicted(thrown)).toBe(true);
      expect(thrown).toMatchObject({ eviction: { tier: 'reduce', relation: PROGRAM_FILES, keys: ['k-second'] } });
      expect(isAbsent(database, PROGRAM_FILES)).toBe(true);
    } finally {
      await database.close();
    }
  });

  it('refuses a relation no reduce stores', async () => {
    const database = emptyRun();
    try {
      expect(() => database.writeReduced('edges', [], { tier: 'reduce', store, keys: [] })).toThrow(/edges/u);
    } finally {
      await database.close();
    }
  });
});

describe('writeReduced: counters', () => {
  it('counts the store parts\' rows as hydration.rows.copied and never the rows in hand', async () => {
    await fileBothSubjects();
    await filled(PROGRAM_FILES, [computed('r1', FIRST_SUBJECT, programRows(FIRST_SUBJECT)), served('r1', SECOND_SUBJECT, 'k-second')]);
    expect(readWorkCounters()['hydration.rows.copied']).toBe(programRows(SECOND_SUBJECT).length);
  });
});
