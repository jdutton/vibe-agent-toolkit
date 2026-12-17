/**
 * The reduce tier across processes: two writers that overlap on keys leave every stored answer
 * whole, and a writer killed between a key's rows and its ledger row leaves nothing of that key.
 *
 * Its own file so the time of the existing concurrency file is unchanged. Separate processes, never
 * threads, for the reason `store-concurrency.integration.test.ts` gives.
 *
 * Planted red, seen failing then reverted: commit a key's rows in their own transaction ahead of its
 * ledger row (in `writeReducesIn`). The killed writer then leaves `stored_*` rows for `torn` with no
 * ledger row, so the kill case fails on the orphan rows. A correct build writes rows, document and
 * ledger row in one transaction, so the kill rolls all of it back and the case stays green.
 *
 * Three child spawns in all (two overlapping writers, one killed).
 */

import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { storedReduceSpecs } from '@vibe-agent-toolkit/resources';
import { resolveFromImportMeta, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runWriterChild } from './run-writer-child.js';

const WRITER = resolveFromImportMeta(import.meta.url, 'store-writer-child.mjs');

/** Answers each overlapping writer writes. */
const ANSWERS = 12;

let directory: string;
const running = new Set<ChildProcess>();

beforeEach(() => {
  directory = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-reduce-conc-'));
});

afterEach(() => {
  for (const child of running) child.kill('SIGKILL');
  running.clear();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Run the writer script with `args` after the shared directory, to completion.
 *
 * @param args - Its arguments after the directory
 * @returns The exit code, the signal that ended it, and stderr
 */
function runChild(args: readonly string[]): ReturnType<typeof runWriterChild> {
  return runWriterChild(WRITER, directory, args, running);
}

/**
 * Rows per key in every table a stored answer can leave a row in, read after the file's WAL is recovered.
 *
 * @returns Table to key to row count
 */
function rowsByKey(): Map<string, Map<string, number>> {
  const database = new DatabaseSync(safePath.join(directory, 'projection.db'));
  try {
    const tables = ['reduce_keys', 'reduce_documents', ...storedReduceSpecs().map((spec) => spec.name)];
    return new Map(tables.map((table) => [
      table,
      new Map((database.prepare(`SELECT "reduceKey" AS k, COUNT(*) AS n FROM "${table}" GROUP BY "reduceKey"`).all() as { k: string; n: number }[]).map((row) => [row.k, Number(row.n)] as const)),
    ]));
  } finally {
    database.close();
  }
}

/** The shape of a contract answer: one ledger row, one document, two files, one reference. */
const WHOLE: Readonly<Record<string, number>> = { reduce_keys: 1, reduce_documents: 1, stored_ts_program_files: 2, stored_ts_import_targets: 1 };

describe('two reduce writers overlapping on keys', () => {
  it('leave every key in the ledger whole, and every stored row under a ledger key', async () => {
    const results = await Promise.all(['A', 'B'].map((writer) => runChild([writer, 'reduces', String(ANSWERS)])));
    for (const [index, result] of results.entries()) expect(result.code, `writer ${String(index)}: ${result.stderr}`).toBe(0);

    const rows = rowsByKey();
    const ledger = rows.get('reduce_keys') ?? new Map<string, number>();
    // Both writers' own keys and the keys they share: 3 * ANSWERS in all.
    expect(ledger.size).toBe(3 * ANSWERS);
    for (const [table, held] of rows) {
      expect([...held.keys()].filter((key) => !ledger.has(key)), `${table}: rows under no ledger key`).toEqual([]);
    }
    for (const [table, count] of Object.entries(WHOLE)) {
      const held = rows.get(table) ?? new Map<string, number>();
      expect([...ledger.keys()].filter((key) => held.get(key) !== count), `ledger keys without ${String(count)} ${table} rows`).toEqual([]);
    }
  });
});

describe('a reduce writer killed between a key\'s rows and its ledger row', () => {
  it('leaves nothing of that key and the earlier key whole', async () => {
    const result = await runChild(['K', 'reduces-killed']);
    // POSIX reports the signal. Windows has none: SIGKILL is TerminateProcess, so the child ends with
    // exit code 1 and signal null. An uncaught throw also exits 1 but writes stderr, so require it empty.
    if (process.platform === 'win32') {
      expect(result.code, `the writer was not killed: ${result.stderr}`).toBe(1);
      expect(result.stderr).toBe('');
    } else {
      expect(result.signal, `the writer was not killed: ${result.stderr}`).toBe('SIGKILL');
    }

    const rows = rowsByKey();
    for (const [table, count] of Object.entries(WHOLE)) {
      expect(rows.get(table)?.get('whole'), `whole: ${table}`).toBe(count);
    }
    for (const [table, held] of rows) expect(held.get('torn'), `torn: ${table}`).toBeUndefined();
  });
});
