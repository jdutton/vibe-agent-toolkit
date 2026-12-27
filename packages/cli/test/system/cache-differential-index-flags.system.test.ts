/**
 * I0, git's index flags: a tracked file flagged `--assume-unchanged` or `--skip-worktree`, or
 * written under `core.ignoreStat`, is one `git status` does not read, so an edit to it leaves the
 * status clean. The snapshot sees it anyway: its temp index clears assume-unchanged, and
 * skip-worktree on an entry present on disk, so the edit moves the tree hash and each store-on
 * run keys, misses where the bytes moved, and answers as store-off does (`flaggedEditSeed` and
 * `flaggedRevertSeed` state the two directions). Sparse checkouts, where skip-worktree comes from
 * the checkout's patterns, are `cache-differential-sparse-checkout`.
 *
 * Over the gate fixture, whose custom SQL checks read edges: `vat resources check` and
 * `vat validate`, whose checks phase is a child process that keys the tree again. Each flag hides
 * its own file, so one tree carries all three and each is judged on its own file.
 */

import { describe, it } from 'vitest';

import { expectFlaggedEditSeen, expectFlaggedRevertSeen, flaggedEditSeed, flaggedRevertSeed, GATE_FIXTURE, seedSuite, sharedSeed, type FlaggedFile } from '../helpers/cache-differential.js';

/** Each flag's file: the gate fixture's bytes, and a link to a file it does not hold. */
const FLAGGED: readonly FlaggedFile[] = ([
  ['assume-unchanged', 'docs/two.md'],
  ['skip-worktree', 'docs/guide.md'],
  ['core.ignoreStat', 'docs/one.md'],
] as const).map(([flag, path]) => ({ flag, path, edited: `${GATE_FIXTURE[path] ?? ''}\nNow [gone](./gone.md).\n` }));

const VERBS = ['check', 'vatValidate'] as const;

describe('files git is told not to look at, edited after the prime', () => {
  const recorded = sharedSeed(seedSuite(import.meta.url), flaggedEditSeed(FLAGGED, { arms: ['storeOff', 'cold', 'warmSameHistory'], verbs: VERBS }));

  it('answers as store-off does, and misses where the bytes moved', recorded.expectWhole);
  for (const file of FLAGGED) {
    it(`${file.flag}: every arm reads the edit to ${file.path}`, () => {
      expectFlaggedEditSeen(recorded.runs(), file);
    });
  }
});

describe('files git is told not to look at, their edits reverted before the measured run', () => {
  // No cold arm: over the reverted, unflagged tree it is the gate's.
  const recorded = sharedSeed(seedSuite(import.meta.url), flaggedRevertSeed(FLAGGED, { arms: ['storeOff', 'warmSameHistory'], verbs: VERBS }));

  it('answers as store-off does, and misses where the bytes moved', recorded.expectWhole);
  for (const file of FLAGGED) {
    it(`${file.flag}: the prime keyed the edit to ${file.path}, and no measured run reports it`, () => {
      expectFlaggedRevertSeen(recorded.runs(), file);
    });
  }
});
