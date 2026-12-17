/**
 * Make the overlapped run's checks child exist before the checks turn, on any machine.
 *
 * 🚨 The overlap is the gate's to start, not the test's: it judges the home population's settlement
 * and spawns the child while the resources phase runs on, and a run whose resources phase ends
 * first (a slow runner) is sequential, `checksOverlapped: 0`, however the case is written. An arm
 * that asserts the overlap happened passes through {@link heldUntilChildEnds}: the overlapped
 * parent's resources phase is held, on a free loop (`parent-only-hold-resources.mjs`), until its
 * child has ended (exited, or failed to start), so the spawn lands before the turn. The sequential
 * run is never held. An arm that asserts a DECLINE, or one whose own preload already holds the
 * resources phase until the spawn (`parent-only-probe-refused.mjs`), needs none of this.
 */

import type { ArmOptions } from './checks-overlap.js';

/** The preload that holds the overlapped parent's resources phase. */
const HOLD_PRELOAD = 'parent-only-hold-resources.mjs';

/** The member whose stat the overlapped resources phase is held at: after the home population settled. */
const HOLD_AT = 'docs/b.md';

/**
 * The arm, with the overlapped parent's resources phase held until its checks child has ended.
 *
 * @param arm - The arm's options
 * @returns The arm with the hold's preload and environment added
 */
export function heldUntilChildEnds(arm: ArmOptions): ArmOptions {
  return {
    ...arm,
    preloads: [...(arm.preloads ?? []), HOLD_PRELOAD],
    env: (files) => ({
      ...arm.env?.(files),
      VAT_TEST_PARENT_HOLD_STAT: HOLD_AT,
      VAT_TEST_PARENT_HELD_FILE: files.path('held'),
      VAT_TEST_PARENT_HOLD_UNTIL: 'child-exit',
    }),
  };
}
