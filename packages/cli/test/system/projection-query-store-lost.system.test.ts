/**
 * The query lane in process over a store that fails under it: one table damaged per way the run
 * reads its store, and the write lock held by another connection for each tier it writes. The answer
 * is the healthy store's, and the operator is told once. A caller's own bad SQL is never taken for a
 * store failure.
 */

import { cpSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { TEST_STORE_FAULT_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetUnscopedNoticeLedger } from '../../src/utils/operator-notices.js';
import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { askAll, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { markedDamaged, STORE_LOST, storeFileIn, zeroPages } from '../helpers/store-faults.js';
import { captureStderr } from '../projection-store-test-doubles.js';

const { plantTree, freshCache, removeAll } = queryLaneDirs();

const TREE = {
  'a.md': '# A\n\nSee [b](./b.md) and @b.md.\n',
  'b.md': '# B\n',
  'package.json': '{"name": "root", "private": true, "scripts": {"build": "tsc -p tsconfig.json"}}\n',
  'tsconfig.json': '{"include": ["src"]}\n',
  'src/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
  'src/b.ts': 'export const b = 1;\n',
};

const STATEMENTS = [
  'SELECT blob, ordinal, syntacticForm, rawRef FROM blob_references ORDER BY blob, ordinal',
  'SELECT blob, slug FROM blob_sections ORDER BY blob, slug',
  'SELECT path, pointer, value FROM data__values ORDER BY path, pointer',
  'SELECT blob, pointer FROM data__nodes ORDER BY blob, pointer',
  'SELECT config, path, target FROM ts_import_targets ORDER BY config, path, target',
  'SELECT path, name FROM workspace_packages ORDER BY path',
];

let tree: string;
let healthyCache: string;
let healthy: Awaited<ReturnType<typeof askAll>>;

beforeAll(async () => {
  tree = plantTree(TREE);
  healthyCache = freshCache();
  await askAll(tree, STATEMENTS);
  const served = readWorkCounters()['reduce.tsResolve.subjectsServed'];
  healthy = await askAll(tree, STATEMENTS);
  expect(readWorkCounters()['reduce.tsResolve.subjectsServed'] - served, 'the premise: a stored reduce is filed and served').toBe(1);
});

beforeEach(() => {
  vi.stubEnv(TEST_STORE_FAULT_ENV, '0');
  resetUnscopedNoticeLedger();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  removeAll();
});

/** Ask `statements` of the tree, and hear what the operator is told of a lost store. */
async function askHearing(statements: readonly string[]): Promise<{ settled: Awaited<ReturnType<typeof askAll>> | Error; notices: string[] }> {
  const stderr = captureStderr();
  try {
    const settled = await askAll(tree, statements).catch((error: unknown) => error as Error);
    return { settled, notices: stderr.written.filter((line) => line.includes(STORE_LOST)) };
  } finally {
    stderr.restore();
  }
}

describe('one damaged table', () => {
  it.each([
    ['resources', 'the extent'],
    ['blobs', 'a per-file relation'],
    ['blob_references', 'a per-file relation copied into the run database'],
    ['data__files', 'a row set'],
    ['data__nodes', 'a row set joined in the run database'],
    ['reduce_keys', 'which stored reduces are held'],
    ['stored_ts_import_targets', 'a stored reduce\'s rows'],
  ])('%s (%s): the healthy answer, one notice, and the file is marked', async (table) => {
    const cache = freshCache();
    cpSync(healthyCache, cache, { recursive: true });
    zeroPages(storeFileIn(cache), (name) => name === table);

    const { settled, notices } = await askHearing(STATEMENTS);

    expect(settled).toMatchObject({ rows: healthy.rows });
    expect(notices).toHaveLength(1);
    expect(markedDamaged(storeFileIn(cache))).toBe(true);
  });
});

describe('the write lock held by another connection', () => {
  const [references = '', , , nodes = ''] = STATEMENTS;

  it.each([
    ['the row sets', [references]],
    ['the stored reduces', [references, nodes, 'SELECT blob, variant FROM ts__files']],
  ])('when the run would file %s: the healthy answer, one notice, and the file is kept', async (_tier, filed) => {
    const cache = freshCache();
    await askAll(tree, filed);
    const other = new DatabaseSync(storeFileIn(cache));
    try {
      other.exec('BEGIN IMMEDIATE');
      const { settled, notices } = await askHearing(STATEMENTS);

      expect(settled).toMatchObject({ rows: healthy.rows });
      expect(notices).toEqual([expect.stringContaining('failed (database is locked)')]);
    } finally {
      other.close();
    }
    expect(storeFilesUnder(cache)).toHaveLength(1);
  });
});

describe('the shrink of the file after an eviction', () => {
  it('refused by another connection\'s lock, once the write is committed, loses the store and not the run', async () => {
    const edited = plantTree(TREE);
    const cache = freshCache();
    const statements = ['SELECT rawRef FROM blob_references ORDER BY rawRef, ordinal'];
    const answers: unknown[] = [];
    let other: DatabaseSync | undefined;
    const exec = Reflect.get(DatabaseSync.prototype, 'exec') as (sql: string) => void;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'PRAGMA incremental_vacuum') {
        other = new DatabaseSync(storeFileIn(cache));
        exec.call(other, 'BEGIN IMMEDIATE');
      }
      exec.call(this, sql);
    });
    const stderr = captureStderr();
    try {
      // The store keeps three trees of a root: the fourth write is the first that evicts.
      for (let edit = 0; edit < 4; edit += 1) {
        expect(other, 'nothing evicted yet').toBeUndefined();
        writeFileSync(safePath.join(edited, 'b.md'), `# B${'!'.repeat(edit)}\n`);
        answers.push((await askAll(edited, statements)).rows);
      }
    } finally {
      other?.close();
      stderr.restore();
      vi.restoreAllMocks();
    }

    expect(other, 'the premise: the file was shrunk').toBeDefined();
    expect(answers[3]).toEqual(answers[0]);
    expect(stderr.written.filter((line) => line.includes(STORE_LOST))).toEqual([expect.stringContaining('database is locked')]);
  });
});

describe('a caller\'s bad SQL over a healthy store', () => {
  it.each([
    ['a missing table', 'SELECT 1 FROM no_such_relation', /no_such_relation/u],
    ['a missing column', 'SELECT nope FROM blobs', /no such column: nope/u],
    ['an error raised by a row', "SELECT json(rawRef || '{') FROM blob_references", /malformed JSON/u],
  ])('%s is reported as the caller\'s: no notice, and nothing is asked twice', async (_case, sql, message) => {
    const cache = freshCache();
    cpSync(healthyCache, cache, { recursive: true });
    const before = readWorkCounters();

    const { settled, notices } = await askHearing([sql]);

    expect(settled).toMatchObject({ message: expect.stringMatching(message) });
    expect(notices).toEqual([]);
    expect(readWorkCounters()['extent.served'] - before['extent.served'], 'populated at most once').toBeLessThanOrEqual(1);
    expect(readWorkCounters()['extent.derived'] - before['extent.derived']).toBe(0);
    expect(storeFilesUnder(cache)).toHaveLength(1);
  });
});
