/**
 * Check 18 of `pre-publish-check --release-readiness`, end to end: the script still runs it. The script
 * reads this checkout's own list, which has no entry left, so what the check refuses is seen only in
 * `io-boundary/stable-tag-gate.test.ts`. The list, Check 18 and this file go together.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { IO_BOUNDARY_TEMPORARY } from '../../src/io-boundary/temporary-entries.generated.js';
import { SCOPE_LISTING_PATH } from '../../src/npm-registry-guard.js';

import { fakeRegistry, fixtureTree, prePublish, releaseFixtures } from './pre-publish-fixture.js';

async function run(version: string): Promise<{ status: number | null; stdout: string }> {
  return prePublish(fixtureTree(version, {}), (await fakeRegistry({ [SCOPE_LISTING_PATH]: {} })).url);
}

describe('pre-publish-check --release-readiness: Check 18 (I/O boundary)', () => {
  afterEach(releaseFixtures);

  it.each(['1.0.0', '1.0.0-rc.1'])('passes %s, no temporary entry being left', async (version) => {
    expect(IO_BOUNDARY_TEMPORARY).toEqual({});
    const { status, stdout } = await run(version);
    expect(stdout).toContain('No temporary I/O entry blocks this version');
    expect(status).toBe(ExitCode.OK);
  });
});
