/**
 * Warm edit seeds, membership: a warm run after a file joins, leaves or moves in the tree
 * extracts only the keys the primed store lacks and serves every other from the stored blob tier
 * (the harness's `editServed` tell).
 *
 * - an untracked file added: its key is new;
 * - a tracked file deleted, renamed or copied: content keys are path-independent, so no key is
 *   new, and the miss extracts nothing.
 *
 * The three that extract nothing share one tree, each on a file of its own; the add, which extracts
 * one, has a tree to itself, so a key either extracts wrongly shows. Every change is made on disk
 * only: `HEAD` never moves.
 */

import { renameSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { corpusBytes } from '../helpers/cache-differential.js';
import { contentKeyAt, editSeed, editSeedCases, primeAndReference, sharedEditTests } from '../helpers/warm-edit-seeds.js';

const ADDED = 'docs/added.md';

const untrackedAdd = editSeed({
  name: 'untracked add',
  toB: (_arm, _dirs, corpus) => {
    writeFileSync(safePath.join(corpus, ADDED), '# Added\n\nWritten after the prime, never committed.\n');
    return Promise.resolve();
  },
  uncovered: (_dirs, corpus) => [contentKeyAt(corpus, ADDED)],
  consumed: primeAndReference((keysAt) => {
    expect(keysAt('warmSameHistory:prime', ADDED), `${ADDED}: absent from the prime`).toEqual([]);
    expect(keysAt('storeOff:measured', ADDED), `${ADDED}: a member of the measured tree`).toHaveLength(1);
  }),
});

const DELETED = 'docs/page.html';
const MOVED = 'docs/two.md';
const MOVED_TO = 'docs/second.md';
const COPIED = 'docs/guide.md';
const COPY = 'docs/guide-copy.md';

describe('warm edit: membership', () => {
  for (const seed of editSeedCases([untrackedAdd], import.meta.url)) it.skipIf(seed.unplantable)(seed.title, seed.run);
});

describe('warm edit: tracked files leaving, moving and copied', () => {
  sharedEditTests({
    seed: {
      name: 'delete, rename and copy',
      toB: (_arm, _dirs, corpus) => {
        rmSync(safePath.join(corpus, DELETED));
        renameSync(safePath.join(corpus, MOVED), safePath.join(corpus, MOVED_TO));
        // Written from the bytes read, never by spawning a copy command.
        writeFileSync(safePath.join(corpus, COPY), corpusBytes(corpus, COPIED));
        return Promise.resolve();
      },
      uncovered: () => [],
    },
    cases: {
      delete: (keysAt) => {
        expect(keysAt('warmSameHistory:prime', DELETED), `${DELETED}: a member of the prime`).toHaveLength(1);
        expect(keysAt('storeOff:measured', DELETED), `${DELETED}: deleted`).toEqual([]);
      },
      rename: (keysAt) => {
        expect(keysAt('warmSameHistory:prime', MOVED), `${MOVED}: a member of the prime`).toHaveLength(1);
        expect(keysAt('storeOff:measured', MOVED), `${MOVED}: renamed away`).toEqual([]);
        expect(keysAt('storeOff:measured', MOVED_TO), `${MOVED_TO}: the primed bytes under a new path`).toEqual(keysAt('warmSameHistory:prime', MOVED));
      },
      copy: (keysAt) => {
        expect(keysAt('warmSameHistory:prime', COPIED), `${COPIED}: a member of the prime`).toHaveLength(1);
        expect(keysAt('storeOff:measured', COPIED), `${COPIED}: still there`).toEqual(keysAt('warmSameHistory:prime', COPIED));
        expect(keysAt('storeOff:measured', COPY), `${COPY}: the original's key`).toEqual(keysAt('warmSameHistory:prime', COPIED));
      },
    },
  }, import.meta.url);
});
