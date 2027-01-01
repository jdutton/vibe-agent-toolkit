/**
 * A stable release whose notes GitHub would refuse must stop before npm
 * publishes: `publish.yml` creates the GitHub release last. These cases pin the
 * text measured (what `extract-changelog` prints, or what the fold would make)
 * and the verdict each kind of version gets.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { foldUnreleased, isFragmentProblem, parseFragment, type ChangelogFragment } from '../src/changelog-fragments.js';
import { PROJECT_ROOT } from '../src/common.js';
import { GITHUB_RELEASE_BODY_MAX_CHARS, judgeReleaseNotes, releaseNotesFor } from '../src/release-notes.js';

const OLDER = '## [0.9.0] - 2025-01-01\n\n- old\n';
const STAMP = '## [1.0.0] - 2026-01-01';
const NO_FRAGMENTS = { fragments: [], problems: [] };

function changelog(unreleased: string, stamped = ''): string {
  return `# Changelog\n\n## [Unreleased]\n${unreleased}\n${stamped}${OLDER}`;
}

/** A changelog whose 1.0.0 release notes are exactly `length` characters, final newline included. */
function stampedNotesOf(length: number): string {
  return changelog('', `${STAMP}\n\n${'x'.repeat(length - 1)}\n\n`);
}

function fragmentOf(text: string): ChangelogFragment {
  const parsed = parseFragment(text, '.changes/topic.md');
  if (isFragmentProblem(parsed)) throw new Error(parsed.reason);
  return parsed;
}

describe('releaseNotesFor', () => {
  it('returns the version section without its heading, ending in one newline', () => {
    expect(releaseNotesFor(changelog('\n- next\n', `${STAMP}\n\n- a\n- b\n\n`), '1.0.0')).toBe('- a\n- b\n');
  });

  it('reads the last section to the end of the file', () => {
    expect(releaseNotesFor(changelog(''), '0.9.0')).toBe('- old\n');
  });

  it('returns undefined for a version with no section', () => {
    expect(releaseNotesFor(changelog(''), '1.0.0')).toBeUndefined();
  });
});

describe('foldUnreleased', () => {
  it('moves the [Unreleased] body and the fragments under the new heading, leaving [Unreleased] empty', () => {
    const folded = foldUnreleased(changelog('\n### Fixed\n\n- a\n'), [fragmentOf('### Fixed\n\n- b\n')], '1.0.0', '2026-01-01');

    expect(folded).toBe(`# Changelog\n\n## [Unreleased]\n\n${STAMP}\n\n### Fixed\n\n- a\n\n- b\n\n${OLDER}`);
  });

  it('refuses a changelog with no [Unreleased] section', () => {
    expect(() => foldUnreleased(OLDER, [], '1.0.0', '2026-01-01')).toThrow(/missing the \[Unreleased\] section/);
  });
});

describe('judgeReleaseNotes', () => {
  it('passes a stable version whose notes are exactly at the limit', () => {
    expect(judgeReleaseNotes('1.0.0', stampedNotesOf(GITHUB_RELEASE_BODY_MAX_CHARS), NO_FRAGMENTS).level).toBe('ok');
  });

  it('refuses a stable version one character over, naming the size, the limit and the remedy', () => {
    const verdict = judgeReleaseNotes('1.0.0', stampedNotesOf(GITHUB_RELEASE_BODY_MAX_CHARS + 1), NO_FRAGMENTS);

    expect(verdict.level).toBe('refused');
    expect(verdict.message).toContain('are 125,001 characters');
    expect(verdict.message).toContain('over 125,000');
    expect(verdict.message).toContain('Shorten');
  });

  it('measures what the fold would make when the version is not stamped yet', () => {
    const big = fragmentOf(`### Fixed\n\n- ${'x'.repeat(GITHUB_RELEASE_BODY_MAX_CHARS)}\n`);
    const unstamped = changelog('\n### Added\n\n- a\n');

    expect(judgeReleaseNotes('1.0.0', unstamped, { fragments: [big], problems: [] }).level).toBe('refused');
    expect(judgeReleaseNotes('1.0.0', unstamped, NO_FRAGMENTS).level).toBe('ok');
  });

  it('warns on a prerelease, which creates no GitHub release, about the stable version it leads to', () => {
    const unstamped = changelog(`\n${'x'.repeat(GITHUB_RELEASE_BODY_MAX_CHARS + 1)}\n`);
    const verdict = judgeReleaseNotes('1.0.0-rc.1', unstamped, NO_FRAGMENTS);

    expect(verdict.level).toBe('warning');
    expect(verdict.message).toContain('release notes of v1.0.0 are');
    expect(verdict.message).toContain('v1.0.0-rc.1 itself creates no GitHub release');
  });

  it.each([
    ['1.0.0', 'refused'],
    ['1.0.0-rc.1', 'warning'],
  ])('does not pass %s when a malformed fragment leaves the notes unmeasurable', (version, level) => {
    const problems = [{ relPath: '.changes/bad.md', reason: '.changes/bad.md:1: nope' }];
    const verdict = judgeReleaseNotes(version, changelog('\n- a\n'), { fragments: [], problems });

    expect(verdict.level).toBe(level);
    expect(verdict.message).toContain('.changes/bad.md:1: nope');
  });
});

interface WorkflowStep {
  readonly if?: string;
  readonly run?: string;
  readonly 'continue-on-error'?: boolean;
}

describe('publish.yml', () => {
  const workflow = parse(readFileSync(safePath.join(PROJECT_ROOT, '.github/workflows/publish.yml'), 'utf8')) as {
    jobs: Record<string, { steps: WorkflowStep[] }>;
  };

  it('measures the release notes before anything is published, on every tag', () => {
    const steps = workflow.jobs['publish']?.steps ?? [];
    const measuring = steps.findIndex((step) => /\bpre-publish\b.*--release-readiness\b/.test(step.run ?? ''));
    const publishing = steps.findIndex((step) => /\bpublish-packages\b|\bmarketplace publish\b/.test(step.run ?? ''));

    expect(measuring).toBeGreaterThan(-1);
    expect(publishing).toBeGreaterThan(measuring);
    expect(steps[measuring]).not.toHaveProperty('if');
    expect(steps[measuring]).not.toHaveProperty('continue-on-error');
  });

  it('creates a GitHub release on a stable tag only, from what extract-changelog wrote', () => {
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    const creating = steps.filter((step) => step.run?.includes('gh release create'));
    const extracting = steps.filter((step) => step.run?.includes('bun run extract-changelog'));

    expect(creating.map((step) => step.if)).toEqual(["steps.version.outputs.is_stable == 'true'"]);
    expect(creating[0]?.run).toContain('--notes-file /tmp/release-notes.md');
    expect(extracting.map((step) => step.run?.trim().endsWith('> /tmp/release-notes.md'))).toEqual([true]);
  });
});
