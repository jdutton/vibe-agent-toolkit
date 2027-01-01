/**
 * The text a stable release hands GitHub as its release body, and whether
 * GitHub will take it. `publish.yml` creates the GitHub release after npm has
 * published, so `pre-publish --release-readiness` asks here first.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';

import { foldUnreleased, readFragments } from './changelog-fragments.js';
import { isPrereleaseVersion } from './known-defects-gate.js';

/**
 * The longest release body GitHub accepts. Over it, the API answers "body is too long (maximum is
 * 125000 characters)", quoted in https://github.com/intuit/auto/issues/2418; the REST reference for
 * "Create a release" states no maximum. Compared with `String.length` (UTF-16 units), which is never
 * less than a count of characters, so text outside the BMP can only be refused early.
 *
 * @vendor-claim reviewed=2027-01-01 verify=Re-read https://github.com/intuit/auto/issues/2418 for the refusal's wording and search GitHub issues for a newer "body is too long" maximum; to measure it, create a draft release in a scratch repository with a body of this length (accepted) and one character more (refused).
 */
export const GITHUB_RELEASE_BODY_MAX_CHARS = 125_000;

/**
 * The release notes of `version`: its changelog section without the heading, as
 * `extract-changelog` prints them and `gh release create --notes-file` sends them.
 *
 * @returns The notes, ending in one newline, or `undefined` when `version` has no section
 */
export function releaseNotesFor(changelog: string, version: string): string | undefined {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return undefined;
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## ['));
  const section = lines.slice(start + 1, next === -1 ? lines.length : next);
  return `${section.join('\n').trim()}\n`;
}

/** `refused` stops the release; `warning` is the same finding on a version that creates no GitHub release. */
export interface ReleaseNotesVerdict {
  readonly level: 'ok' | 'warning' | 'refused';
  readonly message: string;
}

/**
 * Whether GitHub will accept the release notes of `version`. An unstamped
 * version is measured as the stable bump would fold it. A prerelease creates no
 * GitHub release, so it is measured as the stable version it leads to, and warned.
 */
export function judgeReleaseNotes(
  version: string,
  changelog: string,
  { fragments, problems }: ReturnType<typeof readFragments>,
): ReleaseNotesVerdict {
  const prerelease = isPrereleaseVersion(version);
  const stable = prerelease ? version.slice(0, version.indexOf('-')) : version;
  const level = prerelease ? 'warning' : 'refused';
  const aside = prerelease ? ` v${version} itself creates no GitHub release, so it is not refused.` : '';

  let notes = releaseNotesFor(changelog, stable);
  if (notes === undefined) {
    if (problems.length > 0) {
      const reasons = problems.map((problem) => `  - ${problem.reason}`).join('\n');
      return { level, message: `The release notes of v${stable} cannot be measured: malformed fragments.${aside}\n${reasons}` };
    }
    // The date sits in the heading, which the notes leave out.
    notes = releaseNotesFor(foldUnreleased(changelog, fragments, stable, 'unreleased'), stable) ?? '';
  }

  const size = `The release notes of v${stable} are ${notes.length.toLocaleString('en-US')} characters`;
  const limit = GITHUB_RELEASE_BODY_MAX_CHARS.toLocaleString('en-US');
  if (notes.length <= GITHUB_RELEASE_BODY_MAX_CHARS) {
    return { level: 'ok', message: `${size}, within GitHub's limit of ${limit}` };
  }
  return {
    level,
    message:
      `${size}; GitHub refuses a release body over ${limit}.${aside}\n` +
      `  Shorten the v${stable} entries in CHANGELOG.md and .changes/ (.claude/rules/changelog-adopter-visible.md) before publishing it.`,
  };
}

/** {@link judgeReleaseNotes} over the changelog and fragments under `root`. */
export function checkReleaseNotes(root: string, version: string): ReleaseNotesVerdict {
  return judgeReleaseNotes(version, readFileSync(safePath.join(root, 'CHANGELOG.md'), 'utf8'), readFragments(root));
}
