/**
 * Check 18 of `pre-publish-check --release-readiness`, end to end: the flag and the script's own
 * temporary entries reach the I/O boundary gate, and its refusal stops the run with FINDINGS. The decision
 * is unit-tested in `io-boundary/stable-tag-gate.test.ts`; a deleted check, or one handed the wrong
 * version or flag, is red only here.
 *
 * The script reads this checkout's entries and never the fixture tree's. When the last entry goes the
 * stable case is red: the list, Check 18 and this file are then deleted together.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { countByPackage } from '../../src/io-boundary/entries.js';
import { IO_BOUNDARY_TEMPORARY } from '../../src/io-boundary/temporary-entries.generated.js';
import { SCOPE_LISTING_PATH } from '../../src/npm-registry-guard.js';

import { fakeRegistry, fixtureTree, prePublish, releaseFixtures } from './pre-publish-fixture.js';

async function run(version: string): Promise<{ status: number | null; stdout: string }> {
  return prePublish(fixtureTree(version, {}), (await fakeRegistry({ [SCOPE_LISTING_PATH]: {} })).url);
}

describe('pre-publish-check --release-readiness: Check 18 (I/O boundary)', () => {
  afterEach(releaseFixtures);

  it('refuses a stable version with FINDINGS, naming each package that still has temporary entries', async () => {
    const { status, stdout } = await run('1.0.0');
    const left = [...countByPackage(IO_BOUNDARY_TEMPORARY)];
    expect(left).not.toEqual([]);
    for (const [name, count] of left) expect(stdout).toContain(`  - ${name}: ${String(count)}\n`);
    expect(status).toBe(ExitCode.FINDINGS);
  });

  it('passes a prerelease with the same entries left', async () => {
    const { status, stdout } = await run('1.0.0-rc.1');
    expect(stdout).toContain('No temporary I/O entry blocks this version');
    expect(status).toBe(ExitCode.OK);
  });
});
