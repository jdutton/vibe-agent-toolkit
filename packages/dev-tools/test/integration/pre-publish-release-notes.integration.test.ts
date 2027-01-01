/**
 * Check 18 of `pre-publish-check --release-readiness`, end to end: the verdict
 * of `release-notes.ts` (unit-tested there) reaches the exit code. And
 * `extract-changelog`, whose output `publish.yml` sends to GitHub, prints the
 * text that verdict measures and nothing else.
 */

import { readFileSync } from 'node:fs';

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, describe, expect, it } from 'vitest';

import { SCOPE_LISTING_PATH } from '../../src/npm-registry-guard.js';
import { GITHUB_RELEASE_BODY_MAX_CHARS, releaseNotesFor } from '../../src/release-notes.js';

import { fakeRegistry, fixtureTree, prePublish, releaseFixtures, runDevTool } from './pre-publish-fixture.js';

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

describe('extract-changelog', () => {
  afterEach(releaseFixtures);

  it('prints exactly the text the size check measures', async () => {
    const root = fixtureTree('1.0.0', {
      'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n- next\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- a\n\n## [0.9.0] - 2025-01-01\n\n- old\n',
    });
    const measured = releaseNotesFor(readFileSync(safePath.join(root, 'CHANGELOG.md'), 'utf8'), '1.0.0');

    expect(measured).toBe('### Fixed\n\n- a\n');
    expect(await runDevTool('extract-changelog', ['1.0.0'], root)).toEqual({ status: ExitCode.OK, stdout: measured });
  });
});
