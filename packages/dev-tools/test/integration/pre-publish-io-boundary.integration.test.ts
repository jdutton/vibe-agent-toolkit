/**
 * Check 18 of `pre-publish-check --release-readiness`, end to end: the flag and the script's own
 * ceilings reach the I/O boundary gate, and its refusal stops the run with FINDINGS. The decision
 * is unit-tested in `io-boundary/stable-tag-gate.test.ts`; a deleted check, or one handed the wrong
 * version or flag, is red only here.
 *
 * The script reads this checkout's ceilings and never the fixture tree's. When the last ceiling
 * reaches 0 the stable case is red: it then expects the pass line and OK.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { IO_BOUNDARY_CEILINGS } from '../../src/io-boundary/temporary-entries.generated.js';
import { SCOPE_LISTING_PATH } from '../../src/npm-registry-guard.js';

import { fakeRegistry, fixtureTree, prePublish, releaseFixtures } from './pre-publish-fixture.js';

async function run(version: string): Promise<{ status: number | null; stdout: string }> {
  return prePublish(fixtureTree(version, {}), (await fakeRegistry({ [SCOPE_LISTING_PATH]: {} })).url);
}

describe('pre-publish-check --release-readiness: Check 18 (I/O boundary)', () => {
  afterEach(releaseFixtures);

  it('refuses a stable version with FINDINGS, naming each package that still has temporary entries', async () => {
    const { status, stdout } = await run('1.0.0');
    const above = Object.entries(IO_BOUNDARY_CEILINGS).filter(([, count]) => count > 0);
    expect(above).not.toEqual([]);
    for (const [name, count] of above) expect(stdout).toContain(`  - ${name}: ${String(count)}\n`);
    expect(status).toBe(ExitCode.FINDINGS);
  });

  it('passes a prerelease over the same ceilings', async () => {
    const { status, stdout } = await run('1.0.0-rc.1');
    expect(stdout).toContain('No temporary I/O entry blocks this version');
    expect(status).toBe(ExitCode.OK);
  });
});
