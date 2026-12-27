/**
 * Warm edit seeds, tracked files: a warm run after an edit to tracked files extracts only the
 * edited keys and serves every other from the stored blob tier (the harness's `editServed` tell).
 *
 * - fifty files edited at once, over sixty bulk files the seed commits before the prime, and a
 *   revert inside that new tree: one more file edited and run over, then restored to its primed
 *   bytes. The tree is new, so the extent misses; the restored file's key is the primed one, still
 *   held, so only the fifty are extracted. A plain revert would return to the primed tree, a
 *   whole-extent hit that never reaches the blob tier;
 * - `chmod +x`: the mode moves the tree, the bytes and so every key stay.
 *
 * A one-file edit's counts are `work-counters-validate-edit`'s, and its dump against store-off's is a
 * step of `cache-differential-edit-chain`.
 *
 * Every edit is left uncommitted: `HEAD` never moves.
 */

import { chmodSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { corpusBytes, primedUncovered } from '../helpers/cache-differential.js';
import { appendEdit, contentKeyAt, contentKeysAt, editSeed, editSeedCases, expectKeysMoved, keysOf, primeAndReference } from '../helpers/warm-edit-seeds.js';
import { writeFileTree } from '../system/test-common.js';

/** How many bulk markdown files the fifty-file seed commits beside the gate fixture's. */
const BULK_FILES = 60;

/** How many of them the fifty-file seed edits. */
const EDITED_FILES = 50;

/** A bulk file's path. */
function bulkPath(index: number): string {
  return `docs/bulk/${String(index).padStart(2, '0')}.md`;
}

/** The bulk files, each with bytes of its own. */
const BULK: Readonly<Record<string, string>> = Object.fromEntries(
  Array.from({ length: BULK_FILES }, (_, index) => [bulkPath(index), `# Bulk ${String(index)}\n\nBody of bulk file ${String(index)}.\n`]),
);

const FIFTY = Array.from({ length: EDITED_FILES }, (_, index) => bulkPath(index));

/** The file edited and run over, then restored as the fifty are edited. */
const RESTORED = 'docs/one.md';

/** Each cell's primed bytes of the restored file, taken before the intermediate edit. */
const primedBytes = new Map<string, Buffer>();

/** Each cell's key of the restored file's edited bytes, the ones the intermediate run read. */
const intermediateKeys = new Map<string, string>();

const editedAndReverted = editSeed({
  name: `${String(EDITED_FILES)} files edited, and one reverted inside the new tree`,
  stateA: (corpus, git) => {
    writeFileTree(corpus, BULK);
    git(['add', '--', 'docs/bulk']);
    git(['commit', '-q', '-m', 'bulk files']);
    return Promise.resolve();
  },
  intermediate: (_arm, dirs, corpus) => {
    primedBytes.set(dirs.root, corpusBytes(corpus, RESTORED));
    appendEdit(corpus, RESTORED);
    intermediateKeys.set(dirs.root, contentKeyAt(corpus, RESTORED));
    return Promise.resolve();
  },
  toB: (_arm, dirs, corpus) => {
    const bytes = primedBytes.get(dirs.root);
    if (bytes === undefined) throw new Error(`${RESTORED}: the intermediate step recorded no primed bytes`);
    writeFileSync(safePath.join(corpus, RESTORED), bytes);
    for (const path of FIFTY) appendEdit(corpus, path);
    return Promise.resolve();
  },
  // The intermediate run filed the edited bytes' key: the store holds both of the file's keys, so
  // restoring it extracts nothing, and the edited key is in the store, not in the new tree.
  beforeRun: async (arm, dirs) => {
    if (arm !== 'warmSameHistory') return;
    const edited = intermediateKeys.get(dirs.root);
    if (edited === undefined) throw new Error(`${RESTORED}: the intermediate step recorded no edited key`);
    expect(await primedUncovered(dirs, [edited]), `${RESTORED}: the store covers the intermediate run's edited bytes`).toEqual([]);
  },
  uncovered: (_dirs, corpus) => contentKeysAt(corpus, FIFTY),
  consumed: {
    runs: ['warmSameHistory:prime', 'warmSameHistory:intermediate', 'storeOff:measured'],
    check: (runs) => {
      const primed = keysOf(runs, 'warmSameHistory:prime', RESTORED);
      expect(primed, `${RESTORED}: one primed key`).toHaveLength(1);
      // The intermediate run happened, over the edit: it keyed the restored file afresh.
      const intermediate = keysOf(runs, 'warmSameHistory:intermediate', RESTORED);
      expect(intermediate, `${RESTORED}: one intermediate key`).toHaveLength(1);
      expect(intermediate, `${RESTORED}: the intermediate run keyed the edit`).not.toEqual(primed);
      // Then it was restored: the measured tree keys it as the prime did.
      expect(keysOf(runs, 'storeOff:measured', RESTORED), `${RESTORED}: restored to its primed bytes`).toEqual(primed);
      expectKeysMoved((label, path) => keysOf(runs, label, path), FIFTY);
    },
  },
});

const EXECUTABLE = 'docs/two.md';

const chmodExecutable = editSeed({
  name: 'chmod +x',
  toB: (_arm, _dirs, corpus, git) => {
    // The index carries the mode on every host (a Windows checkout runs `core.filemode=false`), the disk where it can.
    chmodSync(safePath.join(corpus, EXECUTABLE), 0o755);
    git(['update-index', '--chmod=+x', '--', EXECUTABLE]);
    expect(git(['ls-files', '--stage', '--', EXECUTABLE]).startsWith('100755 '), `${EXECUTABLE} is executable in the index`).toBe(true);
    return Promise.resolve();
  },
  // The bytes are unchanged, so every key is the primed one.
  uncovered: () => [],
  consumed: primeAndReference((keysAt) => {
    expect(keysAt('storeOff:measured', EXECUTABLE), `${EXECUTABLE}: a mode is no part of a content key`).toEqual(keysAt('warmSameHistory:prime', EXECUTABLE));
  }),
});

describe('warm edit: tracked files', () => {
  for (const seed of editSeedCases([editedAndReverted, chmodExecutable], import.meta.url)) {
    it.skipIf(seed.unplantable)(seed.title, seed.run);
  }
});
