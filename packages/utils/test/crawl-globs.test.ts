import { writeFileSync } from 'node:fs';
import { sep } from 'node:path';

import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';

import {
  BUILD_OUTPUT_GLOBS,
  crawlDirectorySync,
  crawlPathFilter,
  NEVER_CONTENT_GLOBS,
  NEVER_CRAWL_GLOBS,
} from '../src/io/fs/file-crawler.js';
import { mkdirSyncReal } from '../src/io/fs/path-io.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import { setupSyncTempDirSuite } from '../src/testing/temp-dir.js';
import { refuseUnreadableFixture } from '../src/testing.js';

/**
 * `.turbo` — turborepo's per-package task-log and cache directory.
 *
 * **Which list it belongs on, and why it is `NEVER_CRAWL_GLOBS`.** The line
 * between the two lists is not "who produced it" — `coverage/` is tool output
 * too, and it sits in `NEVER_CRAWL_GLOBS`. The line is *does any VAT lane exist
 * precisely to look at it*. `dist/` is in `BUILD_OUTPUT_GLOBS` because skill
 * discovery must walk it to classify source vs. built skills, and `vat verify`
 * validates the dist artifacts. Nothing in VAT ever walks `.turbo`: it holds
 * `turbo-<task>.log` telemetry and, when `cacheDir` points inside it,
 * hash-keyed cache entries that are *copies* of package outputs — the same
 * duplicate-file failure `**\/.worktrees/**` is on the never-crawl list to
 * prevent.
 *
 * Putting it in `BUILD_OUTPUT_GLOBS` would have it backwards: a lane that
 * spreads only `NEVER_CRAWL_GLOBS` is by definition a lane that *wants* to see
 * built output, and that is exactly the lane that must not descend into a
 * hash-keyed cache of copies.
 *
 * Note this only bites on the manual-walk path — but that is the only path it
 * could ever bite on, since `.turbo` is gitignored, so `git ls-files` never
 * reports it. Same as every other entry on the never-crawl list.
 */
const TURBO_GLOB = '**/.turbo/**';

describe('the canonical crawl-exclusion lists', () => {
  it('never-crawls .turbo — turborepo logs and cache, no lane wants them', () => {
    expect(NEVER_CRAWL_GLOBS).toContain(TURBO_GLOB);
  });

  // Placement IS the decision here, so pin both halves: a later "tidy-up" that
  // moves it to the other list has to argue with this line.
  it('does not classify .turbo as build output', () => {
    expect([...BUILD_OUTPUT_GLOBS]).not.toContain(TURBO_GLOB);
  });
});

describe('NEVER_CONTENT_GLOBS — the never-authored part of NEVER_CRAWL_GLOBS', () => {
  it('is exactly dependencies, git internals, worktree copies and staging residue', () => {
    expect([...NEVER_CONTENT_GLOBS]).toEqual([
      '**/node_modules/**',
      '**/.git/**',
      '**/.worktrees/**',
      '**/.claude/worktrees/**',
      '**/.*.vat-staged-*',
      '**/.*.vat-staged-*/**',
    ]);
  });

  it('is NEVER_CRAWL_GLOBS less only the tool-output names an author may also use', () => {
    const content: readonly string[] = NEVER_CONTENT_GLOBS;
    expect(NEVER_CRAWL_GLOBS.filter((glob) => !content.includes(glob)).toSorted((a, b) => a.localeCompare(b)))
      .toEqual(['**/.test-output/**', '**/.turbo/**', '**/coverage/**']);
  });

  it('cannot be mutated by a consumer, and neither can the lists it is composed beside', () => {
    expect(Object.isFrozen(NEVER_CONTENT_GLOBS)).toBe(true);
    expect(Object.isFrozen(NEVER_CRAWL_GLOBS)).toBe(true);
    expect(Object.isFrozen(BUILD_OUTPUT_GLOBS)).toBe(true);
  });
});

describe('a build\'s staging residue is never crawled', () => {
  const isMember = crawlPathFilter(['**/*'], [...NEVER_CRAWL_GLOBS]);

  it('excludes a staged tree, everything under it, and a staged file', () => {
    expect(isMember('out/.skill.vat-staged-0a1b2c3d')).toBe(false);
    expect(isMember('out/.skill.vat-staged-0a1b2c3d/SKILL.md')).toBe(false);
    expect(isMember('.SKILL.md.vat-staged-0a1b2c3d.previous')).toBe(false);
  });

  it('admits a name that merely mentions the infix without the leading dot', () => {
    expect(isMember('notes/skill.vat-staged-0a1b2c3d/SKILL.md')).toBe(true);
  });
});

describe('crawlPathFilter — the one matcher both crawl lanes and the projection share', () => {
  it('excludes a directory named by a directory-shaped glob, via the trailing-slash retry', () => {
    const isMember = crawlPathFilter(['**/*'], ['docs/legacy/**']);

    // The retry's whole reason for existing: `docs/legacy/**` does not match the
    // bare path `docs/legacy`, so without `+ '/'` an excluded directory is
    // admitted as a member by any caller that enumerates directories — which the
    // projection's filesystem extent deliberately does.
    expect(isMember('docs/legacy')).toBe(false);
    expect(isMember('docs/legacy/old.md')).toBe(false);
    // Negative control: the exclude is narrow, not a blanket refusal.
    expect(isMember('docs/current.md')).toBe(true);
  });

  it("reaches inside a dot-directory, because visibility is git's decision and not picomatch's", () => {
    const isMember = crawlPathFilter(['**/*.md'], []);

    // picomatch's `dot: false` default refuses to let `**` traverse `.claude/`,
    // which is Claude's own home for the artifacts VAT exists to validate. An
    // adopter lost 68 tracked files to exactly this.
    expect(isMember('.claude/skills/a.md')).toBe(true);
  });

  // Gated: the filter takes NATIVE paths, and `docs\guide.md` is a nested native path only on win32.
  it.skipIf(sep !== '\\')('normalizes separators, so a Windows-shaped path meets the same globs', () => {
    const isMember = crawlPathFilter(['docs/**/*.md'], []);

    expect(isMember(String.raw`docs\guide.md`)).toBe(true);
  });

  // Gated: on win32 the backslash is a separator, and the case above is the contract there.
  it.skipIf(sep === '\\')('keeps a POSIX backslash as a filename character, so the name sits at the root', () => {
    const isMember = crawlPathFilter(['docs/**/*.md'], []);

    expect(isMember(String.raw`docs\guide.md`)).toBe(false);
    expect(isMember('docs/guide.md')).toBe(true);
  });
});

describe('.turbo is excluded by the crawler that ships, not just by the list', () => {
  const suite = setupSyncTempDirSuite('crawl-globs');

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  /**
   * Exercised through `crawlDirectorySync` rather than through a hand-rolled
   * picomatch call: `.turbo` is a DOT-directory, and whether a leading-dot
   * segment is traversable is decided by the crawler's own `dot: true` option.
   * A test that recompiles the pattern itself would be asserting against its own
   * matcher configuration, not the shipped one.
   *
   * `respectGitignore: false` because a `mkdtemp` fixture is not a git repo —
   * and because the manual walk is the only path these globs are consulted on.
   */
  it('a default crawl walks past .turbo and still finds real content', () => {
    const tempDir = suite.getTempDir();
    mkdirSyncReal(safePath.join(tempDir, '.turbo'), { recursive: true });
    writeFileSync(safePath.join(tempDir, '.turbo', 'turbo-build.log'), 'cache hit');
    mkdirSyncReal(safePath.join(tempDir, '.turbo', 'cache', 'abc123'), { recursive: true });
    writeFileSync(safePath.join(tempDir, '.turbo', 'cache', 'abc123', 'SKILL.md'), '# copy');
    mkdirSyncReal(safePath.join(tempDir, 'docs'), { recursive: true });
    writeFileSync(safePath.join(tempDir, 'docs', 'guide.md'), '# Guide');
     

    const found = crawlDirectorySync({ outputs: [], baseDir: tempDir, unreadable: refuseUnreadableFixture(tempDir), respectGitignore: false }).map((p) =>
      toForwardSlash(p),
    );

    expect(found.filter((p) => p.includes('/.turbo/'))).toEqual([]);
    // Negative control: the crawl really ran and really can see this fixture,
    // so the assertion above cannot pass by finding nothing at all.
    expect(found.some((p) => p.endsWith('/docs/guide.md'))).toBe(true);
  });
});
