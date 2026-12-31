/**
 * The row-set budget as runs of the query lane meet it: what a run that reaches few files leaves of
 * what one that reached them all stored, and what a run is told when its own rows pass the budget.
 *
 * The budget is injected through the backend's own export, the one place the CLI reads it.
 */

import { writeFileSync } from 'node:fs';

import type * as ProjectionSqliteModule from '@vibe-agent-toolkit/projection-sqlite';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { rowSetLedgerByInstance } from '../helpers/data-rows.js';
import { ask, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { captureStderr } from '../projection-store-test-doubles.js';

const injected = vi.hoisted(() => ({ shipped: 0, budget: undefined as number | undefined }));

vi.mock('@vibe-agent-toolkit/projection-sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectionSqliteModule>();
  injected.shipped = actual.DEFAULT_ROW_SET_TIER_BUDGET_BYTES;
  return { ...actual, get DEFAULT_ROW_SET_TIER_BUDGET_BYTES() { return injected.budget ?? injected.shipped; } };
});

/** What one run over every file of a large repository was measured to store, in the budget's bytes. */
const LARGE_RUN_BYTES = 212_353_091;

const DATA_SQL = 'SELECT blob, COUNT(*) AS n FROM data__nodes GROUP BY blob ORDER BY blob';
/** Both instances: the run over every file. */
const EVERY_SQL = "SELECT 'data' AS instance, blob FROM data__files UNION ALL SELECT 'ts', blob FROM ts__files ORDER BY 1, 2";

/** More TypeScript files than a run's first write holds, so a run over them all writes more than once. */
const TS_FILES = 20;
const TREE = {
  'package.json': '{ "name": "tree", "private": true }\n',
  ...Object.fromEntries(Array.from({ length: TS_FILES }, (_, n) => [`src/f${String(n)}.ts`, `export const value${String(n)} = ${String(n)};\n`])),
};

const { plantTree, freshCache, removeAll } = queryLaneDirs();
let cache: string;
let root: string;

beforeEach(() => {
  injected.budget = undefined;
  cache = freshCache();
  root = plantTree(TREE);
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeAll();
});

/** Ask one statement: its rows, how many row sets the run computed, and what it wrote to stderr. */
async function run(sql: string): Promise<{ readonly rows: unknown; readonly computed: number; readonly stderr: string }> {
  const stderr = captureStderr();
  const before = readWorkCounters()['rowSet.extracted'];
  try {
    const { rows } = await ask(root, sql);
    return { rows, computed: readWorkCounters()['rowSet.extracted'] - before, stderr: stderr.written.join('') };
  } finally {
    stderr.restore();
  }
}

const storedBytes = (): number => Object.values(rowSetLedgerByInstance(cache)).reduce((sum, { bytes }) => sum + bytes, 0);

// Red at a shipped budget of 190,000,000, below one large run: the narrow run pushed TypeScript row sets out.
it('a run over few files that writes leaves the rows a large run over every file stored', async () => {
  const cold = await run(EVERY_SQL);
  expect(cold.computed, 'premise: the first run computes every file').toBe(TS_FILES + 1);
  // This tree's run is to the budget what the large one is to the shipped budget.
  injected.budget = injected.shipped * (storedBytes() / LARGE_RUN_BYTES);

  writeFileSync(safePath.join(root, 'package.json'), '{ "name": "edited", "private": true }\n');
  expect((await run(DATA_SQL)).computed, 'premise: the narrow run writes').toBe(1);
  expect((await run(EVERY_SQL)).computed).toBe(0);
});

it('a run whose own rows pass the budget says so once on stderr, and answers the same', async () => {
  const within = await run(EVERY_SQL);
  expect(within.stderr).not.toContain('projection store');

  injected.budget = 1;
  cache = freshCache();
  const over = await run(EVERY_SQL);
  expect(over.rows).toEqual(within.rows);
  expect(over.stderr.match(/more than the 1 bytes the projection store/gu)).toHaveLength(1);
  expect(over.stderr).toMatch(/later runs may compute .* again.*answers are unaffected/su);
  // It holds them all, and a run that writes nothing pushes nothing out.
  expect(await run(EVERY_SQL)).toMatchObject({ computed: 0, stderr: '' });
});
