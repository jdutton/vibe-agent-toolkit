/**
 * The create and delete edit kinds, run by the built candidate beside a clean
 * warm arm of the same build: every round's tree is one the store has not
 * seen (create names its file by round; delete takes a rotating window), so
 * every round is derived and valid, and the clone the arms edit is left as
 * committed.
 *
 * Two rounds of one command: the second is the first that could meet a tree the store has seen.
 * `perf-arms-edit.system.test.ts` runs the whole `ci-c` sequence, in three, for the modify kind only: no system
 * test runs `ci-c`'s resources and skills surfaces over a created or a deleted file.
 *
 * System-tier: real git, the built vat, warm arms under a cleared environment.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { fixtureArmGit } from '../arm-tree-fixtures.js';
import { cleanupVerdictFixtures, tempDir } from '../integration/verdict-fixtures.js';

import { captureBuildArms, repetitionsOf, CHECK_ONLY, twelveFileSubject, UNLINKED_PAGES } from './edit-arms.js';

const ROUNDS = 2;

afterAll(cleanupVerdictFixtures);

describe('perf arms: create and delete edit arms', () => {
  it('makes every round valid for both kinds and restores the clone', async () => {
    const { report, clone } = await captureBuildArms(
      twelveFileSubject(),
      [
        { ...CHECK_ONLY, state: 'warm' },
        { ...CHECK_ONLY, state: { warm: 'edit', count: 2, kind: 'create' } },
        { ...CHECK_ONLY, state: { warm: 'edit', count: 1, kind: 'delete' } },
      ],
      UNLINKED_PAGES,
      ROUNDS,
    );

    expect(report.arms.map((arm) => [arm.state, arm.failure])).toEqual([
      ['warm', null],
      ['warm-edit2:create', null],
      ['warm-edit1:delete', null],
    ]);
    const created = repetitionsOf(report, CHECK_ONLY.arm, 'warm-edit2:create');
    expect(created.map((repetition) => repetition.edits?.paths)).toEqual([
      ['docs/lab-edit-0-0.md', 'docs/lab-edit-0-1.md'],
      ['docs/lab-edit-1-0.md', 'docs/lab-edit-1-1.md'],
    ]);
    const deleted = repetitionsOf(report, CHECK_ONLY.arm, 'warm-edit1:delete');
    // A rotating window: a delete arm that repeated round 0's window was served from the store from round 1 on.
    expect(deleted.map((repetition) => repetition.edits?.paths)).toEqual(UNLINKED_PAGES.slice(0, ROUNDS).map((page) => [page]));
    for (const repetition of [...created, ...deleted]) {
      expect(repetition.violation).toBeNull();
      expect(repetition.steps.map((step) => step.provenance?.resources)).toEqual(['derived']);
    }
    expect(created.map((repetition) => repetition.edits?.changed)).toEqual([2, 2]);
    expect(deleted.map((repetition) => repetition.edits?.changed)).toEqual([1, 1]);
    // A lab-made tree, so read as the arms read it: under the arm's git (`arm-git.ts`).
    expect(fixtureArmGit(tempDir('lab-edit-kinds-git-'))(['status', '--porcelain', '--untracked-files=all'], clone).stdout).toBe('');
  });
});
