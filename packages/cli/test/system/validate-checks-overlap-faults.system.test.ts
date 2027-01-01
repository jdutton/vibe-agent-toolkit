/**
 * 🚨 `vat validate` with a FAULTY checks child, as the checks overlap's same-build differential
 * (`test-helpers/checks-overlap.ts`): one build run on a warm store overlapped (the child spawned
 * during the resources phase, its stderr held until its turn) and sequential, and the two must
 * publish the same bytes. The child writes more than its report to its stdout, and exits by its report
 * or against it; each fault is a test-only preload acting in the child alone. A run the resources
 * phase refuses, with such a child unread, shows none of what it wrote. Their check is committed: a config edited
 * per case is a tree the store has not seen. The other faulty-child cases, standalone and under
 * `vat validate`, and the nested-project cases: `validate-checks-phase-faults.system.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir } from './test-common.js';
import { heldUntilChildEnds } from './test-helpers/checks-overlap-hold.js';
import { expectReplayedAtTurn, findingsOf } from './test-helpers/checks-overlap-kill.js';
import { type BothModes, CHECKS_BANNER, CHILD_MARKER, createOverlapFixture, type ModeRun, type OverlapFixture, overlappedFacts, runBothModes, runMode } from './test-helpers/checks-overlap.js';
import { expectStrayOnStderr, RUN_INTEGRITY, STRAY_PRELOAD, TXT_ROWS } from './test-helpers/checks-phase.js';

// ⛔ Disposal paths: every `vat` process (and its checks child) inherits the scratch TMPDIR.
useScratchTmpdir('vat-scratch-checks-overlap-faults-');

/** The one RESOURCE_CHECK_BROKEN finding the phase published, for a run whose phase has findings. */
function brokenFinding(run: ModeRun): string | undefined {
  expect(run.code, run.stderr).toBe(1);
  expect(run.phases, run.mode).toContain('checks:findings');
  const broken = findingsOf(run).filter((finding) => finding.code === RUN_INTEGRITY);
  expect(broken, run.mode).toHaveLength(1);
  return broken[0]?.message;
}

/** A collection whose stored answers the resources phase reads back after its members. */
const STORED_ANSWERS = {
  files: { 'data/one.json': '{"name": "one"}\n', 'schemas/record.json': '{"type": "object", "required": ["name"]}\n' },
  resources: '  collections:\n    records:\n      include: ["data/*.json"]\n      validation:\n        dataSchema: schemas/record.json\n',
} as const;

/** Every stray line in each run, after the checks banner, and the two runs the same bytes without them. */
function expectStrayInItsTurn(both: BothModes): void {
  const { stderr } = both.overlapped;
  expect(stderr.indexOf('stray '), stderr).toBeGreaterThan(stderr.indexOf(CHECKS_BANNER));
  expectReplayedAtTurn({
    overlapped: { ...both.overlapped, stderr: expectStrayOnStderr(both.overlapped) },
    sequential: { ...both.sequential, stderr: expectStrayOnStderr(both.sequential) },
  });
}

describe('vat validate — the checks phase, a faulty child, same build, both modes', () => {
  /** The committed check every run of this fixture runs. */
  const CHECKS = [['quick', TXT_ROWS]] as const;
  let fixture: OverlapFixture;

  beforeAll(async () => {
    fixture = await createOverlapFixture('vat-validate-checks-faults-overlap-', { checks: CHECKS, ...STORED_ANSWERS });
  });

  afterAll(() => {
    cleanupTestTempDir(fixture.scratch);
  });

  it('a report beside something else on the child\'s stdout is the phase\'s, the rest on stderr (exit 0)', async () => {
    const both = await runBothModes(fixture, [], heldUntilChildEnds({ store: 'warm', preloads: [STRAY_PRELOAD] }));

    expect(both.overlapped.code, both.overlapped.stderr).toBe(0);
    expect(both.overlapped.phases).toEqual(['resources:ok', 'checks:ok']);
    expectStrayInItsTurn(both);
  });

  it('the same with an exit that contradicts its clean report fails the phase (RESOURCE_CHECK_BROKEN, exit 1)', async () => {
    const both = await runBothModes(fixture, [], heldUntilChildEnds({ store: 'warm', preloads: [STRAY_PRELOAD, 'child-only-exit-disagrees.mjs'] }));

    expect(brokenFinding(both.overlapped)).toContain('verdict is exit 0, and then exited 3');
    expectStrayInItsTurn(both);
  });

  it('a run the resources phase refuses shows nothing such a child wrote, as it shows none of its stderr (exit 2)', async () => {
    const run = await runMode(fixture, 'overlapped', [], heldUntilChildEnds({
      store: 'warm',
      preloads: [STRAY_PRELOAD, 'parent-only-store-fails-once-child-ended.mjs'],
    }), 'refused');

    expect(run.facts).toEqual(overlappedFacts(expect.any(Number)));
    expect(run.childStarted).toBe(true);
    expect(run.code, run.stderr).toBe(2);
    expect(run.stderr).toContain('test-only: the store failed');
    for (const unread of [CHECKS_BANNER, CHILD_MARKER, 'stray ']) expect(run.stdout + run.stderr).not.toContain(unread);
  });
});
