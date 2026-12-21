/**
 * The reduce tier of the SQLite store: stored answers of a per-subject reduce, kept under the digest
 * of their recorded calls, in their own ledger, documents and nine `stored_*` tables.
 *
 * Reds, each seeded once, seen failing, then reverted. For each, the observable that goes red and
 * why a correct build stays green on it:
 *
 * - Candidates ignore `anchor` (drop it from `reduceCandidates`): the candidates of a subject
 *   under another anchor include the foreign key. A correct lookup returns only its own anchor's.
 * - Candidates break a millisecond tie the wrong way (`rowid ASC`): with the clock held at one
 *   instant the newest-eight list is not the written order reversed. A correct lookup breaks the
 *   tie by newest insertion. (Dropping the tie-break outright stays green: SQLite walks the lookup
 *   index backwards, which is rowid order, so that mutant is equivalent and is not claimed.)
 * - Eviction breaks the tie the wrong way (`position ASC` in `tierPastBudgetSql`): with the clock
 *   held at one instant the key evicted is not the oldest. A correct one evicts the oldest.
 * - The shape digest leaves the reduce specs out: asserted in `projection-store-contract.test.ts`.
 * - A stored table keeps a `root` column (leave it in `storedReduceSpecs`): the contract test's
 *   no-root case and the `PRAGMA table_info` case here list `root`. A correct build lists none.
 * - A relation a statement may name (add the stored tables to `queryableRelationSpecs`): the probe
 *   compiles `SELECT * FROM stored_ts_import_targets`. A correct build refuses it as no such table.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  isStoredRowsEvicted,
  reduceSubjectText,
  storedReduceSpecs,
  storedRowBytes,
  type FactStore,
  type ReduceSubjectId,
} from '@vibe-agent-toolkit/resources';
import {
  REDUCE_WRITER_CONTRACT,
  contractReduceRows,
  contractReduceSubject,
  contractReduceWrite,
  type ReduceWriterContractFactory,
} from '@vibe-agent-toolkit/resources/testing';
import { isVatError, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openProjectionCompileProbe } from '../src/run-database.js';
import { REDUCE_KEYS_TABLE } from '../src/schema-sql.js';
import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  PROJECTION_STORE_BUDGET_INVALID_CODE,
  evictReduceForTest,
  openSqliteFactStore,
} from '../src/store.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-reduce-tier-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * A store in its own directory under this case's.
 *
 * @param reduceTierBudgetBytes - The reduce budget; the default when omitted
 * @returns The store and the directory it lives in
 */
function openTier(reduceTierBudgetBytes?: number, busyTimeoutMs?: number): { readonly store: FactStore; readonly at: string } {
  const at = mkdtempSync(safePath.join(directory, 'tier-'));
  const store = openSqliteFactStore({
    directory: at,
    ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
    blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: reduceTierBudgetBytes ?? DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  });
  return { store, at };
}

/**
 * Run `read` on a read-only connection onto a store's file.
 *
 * @param at - The store directory
 * @param read - What to read
 * @returns What `read` returns
 */
function onFile<T>(at: string, read: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(safePath.join(at, 'projection.db'), { readOnly: true });
  try {
    return read(database);
  } finally {
    database.close();
  }
}

/** Every stored reduce table's name. */
const STORED_TABLES = storedReduceSpecs().map((spec) => spec.name);

/**
 * The reduce ledger as the file holds it.
 *
 * @param at - The store directory
 * @returns Each tracked key and its recorded bytes
 */
function ledgerOf(at: string): Record<string, number> {
  return onFile(at, (database) => {
    const rows = database.prepare(`SELECT "reduceKey", "bytes" FROM "${REDUCE_KEYS_TABLE}"`).all() as Record<string, string | number>[];
    return Object.fromEntries(rows.map((row) => [String(row['reduceKey']), Number(row['bytes'])]));
  });
}

/**
 * `storedRowBytes` of each key's stored rows, calls and document, measured from the file's tables.
 *
 * @param at - The store directory
 * @returns Each key and the bytes of what is stored for it
 */
function storedBytesOf(at: string): Record<string, number> {
  return onFile(at, (database) => {
    const bytes: Record<string, number> = {};
    for (const table of STORED_TABLES) {
      for (const row of database.prepare(`SELECT * FROM "${table}"`).all() as Record<string, string | number | null>[]) {
        const key = String(row['reduceKey']);
        const own = Object.entries(row).filter(([column]) => column !== 'reduceKey' && column !== 'rowOrdinal').map(([, value]) => value);
        bytes[key] = (bytes[key] ?? 0) + storedRowBytes(own);
      }
    }
    for (const row of database.prepare('SELECT "reduceKey", "calls", "document" FROM "reduce_documents"').all() as Record<string, string>[]) {
      bytes[String(row['reduceKey'])] = (bytes[String(row['reduceKey'])] ?? 0) + storedRowBytes([String(row['calls']), String(row['document'])]);
    }
    return bytes;
  });
}

/**
 * The key counts of every table a stored answer can leave a row in.
 *
 * @param at - The store directory
 * @param key - The answer's key
 * @returns Rows by table, for the ledger, the documents and the nine relations
 */
function rowsOfKey(at: string, key: string): Record<string, number> {
  return onFile(at, (database) => Object.fromEntries([REDUCE_KEYS_TABLE, 'reduce_documents', ...STORED_TABLES].map((table) => [
    table,
    (database.prepare(`SELECT COUNT(*) AS total FROM "${table}" WHERE "reduceKey" = ?`).get(key) as { total: number }).total,
  ])));
}

const openForContract: ReduceWriterContractFactory = ({ reduceTierBudgetBytes }) => {
  const { store, at } = openTier(reduceTierBudgetBytes);
  return Promise.resolve({
    store,
    evict: (key) => {
      evictReduceForTest(store, key);
      return Promise.resolve();
    },
    ledgerBytes: () => Promise.resolve(ledgerOf(at)),
    storedBytes: () => Promise.resolve(storedBytesOf(at)),
  });
};

describe('the reduce writer contract', () => {
  for (const contractCase of REDUCE_WRITER_CONTRACT) {
    it(contractCase.name, async () => {
      await expect(contractCase.run(openForContract), contractCase.mutant).resolves.toBeUndefined();
    });
  }

  it('refuses to evict from a store that is not a SQLite fact store', () => {
    expect(() => evictReduceForTest({} as FactStore, 'k')).toThrow(TypeError);
  });
});

describe('the stored relations', () => {
  it('are three, none with a root column, each keyed (reduceKey, rowOrdinal)', async () => {
    const { store, at } = openTier();
    await store.close();
    const tables = onFile(at, (database) => STORED_TABLES.map((table) => ({
      table,
      columns: (database.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[]),
    })));

    expect(tables).toHaveLength(3);
    for (const { table, columns } of tables) {
      const names = columns.map((column) => column.name);
      expect(names, table).not.toContain('root');
      expect(names.slice(0, 2), table).toStrictEqual(['reduceKey', 'rowOrdinal']);
      expect(columns.filter((column) => column.pk > 0).map((column) => column.name), table).toStrictEqual(['reduceKey', 'rowOrdinal']);
    }
  });

  it('are not nameable by a statement', async () => {
    const probe = openProjectionCompileProbe();
    try {
      expect(() => probe.assertCompiles('SELECT * FROM stored_ts_import_targets', [])).toThrow(/no such table: stored_ts_import_targets/);
      expect(() => probe.assertCompiles('SELECT * FROM reduce_keys', [])).toThrow(/no such table/);
    } finally {
      await probe.close();
    }
  });
});

describe('a stored answer', () => {
  it('is whole in the ledger, the documents and every relation it carries, and nowhere else', async () => {
    const { store, at } = openTier();
    const subject = contractReduceSubject('packages/a/tsconfig.json');
    await store.writeReduces([contractReduceWrite('k-a', subject), contractReduceWrite('k-b', contractReduceSubject('packages/b/tsconfig.json'))], []);

    expect(rowsOfKey(at, 'k-a')).toStrictEqual({
      reduce_keys: 1,
      reduce_documents: 1,
      stored_ts_import_targets: 1,
      stored_ts_program_files: 2,
      stored_ts_import_conditions: 0,
    });
    evictReduceForTest(store, 'k-a');
    expect(Object.values(rowsOfKey(at, 'k-a')).every((count) => count === 0)).toBe(true);
    expect(rowsOfKey(at, 'k-b')['stored_ts_program_files']).toBe(2);
    await store.close();
  });

  it('refuses a relation its reduce does not store, and stores nothing of the write', async () => {
    const { store, at } = openTier();
    const subject = contractReduceSubject('packages/a/tsconfig.json');
    const bad = { ...contractReduceWrite('k-bad', subject), rows: { ...contractReduceRows('packages/a/tsconfig.json', 'x'), tsconfig_files: [] } };

    await expect(store.writeReduces([bad], [])).rejects.toThrow(/stores no relation named "tsconfig_files"/);

    expect(ledgerOf(at)).toStrictEqual({});
    expect(rowsOfKey(at, 'k-bad')['stored_ts_program_files']).toBe(0);
    await store.close();
  });

  it('reads one key\'s rows of one relation in stored order, and nothing of another key or relation', async () => {
    const { store } = openTier();
    const subject = contractReduceSubject('packages/a/tsconfig.json');
    await store.writeReduces([contractReduceWrite('k-a', subject), contractReduceWrite('k-b', subject)], []);

    const files = await store.readReducedRows(['k-a'], 'ts_program_files');
    expect([...files.keys()]).toStrictEqual(['k-a']);
    expect(files.get('k-a')).toStrictEqual({ ts_program_files: contractReduceRows('packages/a/tsconfig.json', 'k-a').ts_program_files });
    // Ordinal order is written order: `z` was written before `a`, which key order would reverse.
    expect(files.get('k-a')?.['ts_program_files']?.map((row) => row['path'])).toStrictEqual(['z-k-a.ts', 'a-k-a.ts']);

    await expect(store.readReducedRows(['k-a'], 'no_such_relation')).rejects.toThrow(TypeError);
    await store.close();
  });

  it('throws the reduce tier\'s eviction for a missing key, naming it', async () => {
    const { store } = openTier();
    const error = await store.readReducedRows(['k-never'], 'ts_program_files').catch((caught: unknown) => caught);

    expect(isStoredRowsEvicted(error)).toBe(true);
    expect(isStoredRowsEvicted(error) ? error.eviction : undefined).toStrictEqual({ tier: 'reduce', relation: 'ts_program_files', keys: ['k-never'] });
    await store.close();
  });
});

/**
 * `writtenAt` has millisecond resolution, so a run of writes lands inside one millisecond. Only
 * `Date` is faked, which is what the store reads; no clock seam exists in it.
 */
function holdTheClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
}

describe('candidates and eviction under a clock that does not move', () => {
  it('orders nine keys written in one millisecond newest first, to the limit of eight', async () => {
    holdTheClock();
    const { store } = openTier();
    const subject = contractReduceSubject('packages/a/tsconfig.json', 'same');
    const keys = Array.from({ length: 9 }, (_, index) => `n${String(index)}`);
    for (const key of keys) await store.writeReduces([contractReduceWrite(key, subject)], []);

    const candidates = (await store.readReduces([subject], 8)).get(reduceSubjectText(subject)) ?? [];

    expect(candidates.map((candidate) => candidate.key)).toStrictEqual(keys.slice(1).reverse());
    await store.close();
  });

  it('keeps one subject\'s keys apart from the same subject under another anchor', async () => {
    holdTheClock();
    const { store } = openTier();
    const own = contractReduceSubject('packages/a/tsconfig.json', 'anchor-own');
    const foreign = contractReduceSubject('packages/a/tsconfig.json', 'anchor-foreign');
    await store.writeReduces([contractReduceWrite('own-1', own)], []);
    await store.writeReduces([contractReduceWrite('foreign-1', foreign)], []);

    const answer = await store.readReduces([own, foreign], 8);

    expect(answer.get(reduceSubjectText(own))?.map((candidate) => candidate.key)).toStrictEqual(['own-1']);
    expect(answer.get(reduceSubjectText(foreign))?.map((candidate) => candidate.key)).toStrictEqual(['foreign-1']);
    await store.close();
  });

  it('shares one anchor between two repositories with byte-identical config text: the ninth alternating write leaves the oldest unreachable, never a wrong answer', async () => {
    holdTheClock();
    const { store } = openTier();
    // The anchor is the config's own text, so two repositories whose `packages/a/tsconfig.json`
    // read the same bytes share subject and anchor. Each writes its own answer (its own calls).
    const shared: ReduceSubjectId = contractReduceSubject('packages/a/tsconfig.json', 'identical-text');
    const writes = Array.from({ length: 9 }, (_, index) => contractReduceWrite(`${index % 2 === 0 ? 'repo1' : 'repo2'}-${String(index)}`, shared));
    for (const write of writes) await store.writeReduces([write], []);

    const candidates = (await store.readReduces([shared], 8)).get(reduceSubjectText(shared)) ?? [];

    // The oldest (repo1-0) is the one unreachable; the other eight are, newest first.
    expect(candidates.map((candidate) => candidate.key)).toStrictEqual(writes.slice(1).map((write) => write.key).reverse());
    expect(candidates.map((candidate) => candidate.key)).not.toContain('repo1-0');
    await store.close();
  });

  it('evicts the oldest of keys written in one millisecond', async () => {
    holdTheClock();
    const probe = openTier();
    await probe.store.writeReduces([contractReduceWrite('k0', contractReduceSubject('p0/tsconfig.json'))], []);
    const size = ledgerOf(probe.at)['k0'] ?? 0;
    await probe.store.close();
    const { store, at } = openTier(2 * size);

    for (const n of [1, 2, 3]) await store.writeReduces([contractReduceWrite(`k${String(n)}`, contractReduceSubject(`p${String(n)}/tsconfig.json`))], []);

    expect(Object.keys(ledgerOf(at)).sort((a, b) => a.localeCompare(b))).toStrictEqual(['k2', 'k3']);
    await store.close();
  });
});

describe('the reduce budget', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a budget of %s', (budget) => {
    let thrown: unknown;
    try {
      openTier(budget);
    } catch (error) {
      thrown = error;
    }
    expect(isVatError(thrown, PROJECTION_STORE_BUDGET_INVALID_CODE)).toBe(true);
  });
});

describe('a re-stamp alone on a store that cannot take it', () => {
  it('reports that it did not land and throws nothing, while a write that files an answer fails loudly', async () => {
    // Another connection holds the write lock; the store has a zero busy wait for a re-stamp. Any SQLite failure
    // (read-only, full, I/O) takes the same path: `openSqliteFactStore` cannot open a read-only file to test that one.
    // A short busy wait, so the filing write below gives up quickly rather than after the default.
    const { store, at } = openTier(undefined, 50);
    const subject = contractReduceSubject('packages/a/tsconfig.json');
    const write = contractReduceWrite('key-contended', subject);
    await store.writeReduces([write], []);
    const holder = new DatabaseSync(safePath.join(at, 'projection.db'));
    holder.exec('BEGIN IMMEDIATE');
    try {
      await expect(store.writeReduces([], [write.key])).resolves.toBe(false);
      const filing = contractReduceWrite('key-filed', contractReduceSubject('packages/b/tsconfig.json'));
      await expect(store.writeReduces([filing], [])).rejects.toThrow();
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    await expect(store.writeReduces([], [write.key])).resolves.toBe(true);
    // Windows cannot remove a directory holding an open database.
    await store.close();
  });
});

describe('a re-stamp alone that fails for a reason other than SQLite', () => {
  it('throws: only a SQLite failure is best-effort', async () => {
    const { store } = openTier();
    // A key that is not text is refused by the binding itself, before SQLite runs: a bug, not the machine's state.
    await expect(store.writeReduces([], [Symbol('not text') as unknown as string])).rejects.toThrow();
    await store.close();
  });
});
