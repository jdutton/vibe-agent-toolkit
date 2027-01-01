/**
 * Check 18 of `pre-publish-check --release-readiness`, end to end: the verdict
 * of `release-notes.ts` (unit-tested there) reaches the exit code, on the same
 * text `extract-changelog` prints for `publish.yml`.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { SCOPE_LISTING_PATH } from '../../src/npm-registry-guard.js';
import { GITHUB_RELEASE_BODY_MAX_CHARS } from '../../src/release-notes.js';

import { fakeRegistry, fixtureTree, prePublish, releaseFixtures } from './pre-publish-fixture.js';

const TOO_LONG = `### Fixed\n\n- ${'x'.repeat(GITHUB_RELEASE_BODY_MAX_CHARS)}\n`;
const REFUSAL = 'GitHub refuses a release body over 125,000';

/** Run the check at `version` over a tree whose only notes are one fragment the bump has not folded. */
async function runUnfolded(version: string): ReturnType<typeof prePublish> {
  const root = fixtureTree(version, {
    'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n',
    '.changes/topic.md': TOO_LONG,
  });
  return prePublish(root, (await fakeRegistry({ [SCOPE_LISTING_PATH]: {} })).url);
}

describe('pre-publish-check --release-readiness: Check 18 (release notes size)', () => {
  afterEach(releaseFixtures);

  it('refuses a stable version with FINDINGS, measuring the fragments not folded yet', async () => {
    const { status, stdout } = await runUnfolded('1.0.0');
    expect(stdout).toContain(REFUSAL);
    expect(status).toBe(ExitCode.FINDINGS);
  });

  it('warns on a prerelease over the same notes, and passes it', async () => {
    const { status, stdout } = await runUnfolded('1.0.0-rc.1');
    expect(stdout).toContain(REFUSAL);
    expect(stdout).toContain('v1.0.0-rc.1 itself creates no GitHub release');
    expect(status).toBe(ExitCode.OK);
  });
});
