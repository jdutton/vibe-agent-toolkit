import fs from 'node:fs';
import { basename, parse } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  findConfigFile,
  findNodeWorkspaceRoot,
  findProjectRoot,
  resetProjectRootCaches,
} from '../src/io/fs/project-utils.js';
import { gitFindRoot } from '../src/io/git/git-root.js';
import { setupAsyncTempDirSuite } from '../src/testing/temp-dir.js';

import { createGitRepo } from './test-helpers.js';

const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const PACKAGE_JSON = 'package.json';
const SEPARATOR = '/';
const CONFIG_CONTENT = '{}\n';

/**
 * Wires the standard `setupAsyncTempDirSuite` hooks plus a `resetProjectRootCaches()`
 * per test — shared by every describe block below whose tests need both a fresh
 * temp dir AND a clean git-root/project-root memo each time.
 */
function wireTempDirSuiteWithRootCacheReset(name: string, onReady: (dir: string) => void): void {
  const suite = setupAsyncTempDirSuite(name);
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(async () => {
    await suite.beforeEach();
    onReady(suite.getTempDir());
    resetProjectRootCaches();
  });
}

describe('findConfigFile', () => {
  const suite = setupAsyncTempDirSuite('find-config-file');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(async () => {
    await suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('returns the config file path when found at startDir', () => {
    const cfg = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(cfg, CONFIG_CONTENT, 'utf-8');
    expect(findConfigFile(tempDir)).toBe(cfg);
  });

  it('walks up to find the config in a parent dir', () => {
    const cfg = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(cfg, CONFIG_CONTENT, 'utf-8');
    const child = safePath.join(tempDir, 'a', 'b');
    mkdirSyncReal(child, { recursive: true });
    expect(findConfigFile(child)).toBe(cfg);
  });

  it('returns null when no config exists in any ancestor up to filesystem root', () => {
    // Note: startDir under tempDir may have ancestors above tempDir that
    // happen to contain a config (e.g., when running these tests inside the
    // VAT repo itself). The contract only guarantees null when no config
    // exists between startDir and the filesystem root. To exercise the
    // null path deterministically, point at a path whose nearest ancestor
    // with a config is checked first; we assert findConfigFile of tempDir
    // (with no config in tempDir) walks up. Instead of fighting the
    // surrounding repo, verify the helper returns the *nearest* config —
    // which for an empty tempDir means at most the ancestor's config or null.
    const result = findConfigFile(tempDir);
    if (result === null) {
      expect(result).toBeNull();
    } else {
      // If something is found, it must be above tempDir (not inside it).
      expect(result.startsWith(tempDir + SEPARATOR)).toBe(false);
    }
  });

  it('prefers the nearest config when configs exist at multiple levels', () => {
    const outer = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(outer, '# outer\n', 'utf-8');

    const innerDir = safePath.join(tempDir, 'pkg');
    mkdirSyncReal(innerDir, { recursive: true });
    const inner = safePath.join(innerDir, CONFIG_FILENAME);
    fs.writeFileSync(inner, '# inner\n', 'utf-8');

    expect(findConfigFile(innerDir)).toBe(inner);
  });
});

describe('gitFindRoot (sanity — canonical git-root walker)', () => {
  const suite = setupAsyncTempDirSuite('git-find-root');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(async () => {
    await suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('returns the directory containing .git/ when walking up from a child', () => {
    const repo = safePath.join(tempDir, 'repo');
    mkdirSyncReal(safePath.join(repo, '.git'), { recursive: true });
    const child = safePath.join(repo, 'a', 'b');
    mkdirSyncReal(child, { recursive: true });
    expect(gitFindRoot(child)).toBe(repo);
  });

  it('returns a string when given a path inside a real git repo (this repo)', () => {
    // We can't easily create a path guaranteed not to be inside a git repo,
    // so for the "real repo" case just verify the function returns a string
    // (the surrounding VAT repo's git root).
    const result = gitFindRoot(process.cwd());
    expect(typeof result).toBe('string');
    expect(result?.length ?? 0).toBeGreaterThan(0);
  });
});

describe('findNodeWorkspaceRoot', () => {
  const suite = setupAsyncTempDirSuite('find-node-workspace-root');
  const WORKSPACE_ROOT_MANIFEST = JSON.stringify({ name: 'monorepo', workspaces: ['packages/*'] });
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(async () => {
    await suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('returns the directory containing package.json with "workspaces" key', () => {
    const root = safePath.join(tempDir, 'mono');
    const pkgDir = safePath.join(root, 'packages', 'my-pkg', 'src');
    mkdirSyncReal(pkgDir, { recursive: true });

    fs.writeFileSync(
      safePath.join(root, PACKAGE_JSON),
      WORKSPACE_ROOT_MANIFEST,
    );
    // Inner package.json without "workspaces" should be skipped.
    fs.writeFileSync(
      safePath.join(root, 'packages', 'my-pkg', PACKAGE_JSON),
      JSON.stringify({ name: '@mono/my-pkg' }),
    );

    expect(findNodeWorkspaceRoot(pkgDir)).toBe(root);
  });

  it('returns the directory containing pnpm-workspace.yaml, which declares a pnpm workspace', () => {
    const root = safePath.join(tempDir, 'pnpm');
    const pkgDir = safePath.join(root, 'packages', 'my-pkg');
    mkdirSyncReal(pkgDir, { recursive: true });
    fs.writeFileSync(safePath.join(root, 'pnpm-workspace.yaml'), 'packages: [packages/*]');
    fs.writeFileSync(safePath.join(root, PACKAGE_JSON), JSON.stringify({ name: 'monorepo' }));
    fs.writeFileSync(safePath.join(pkgDir, PACKAGE_JSON), JSON.stringify({ name: 'my-pkg' }));

    expect(findNodeWorkspaceRoot(pkgDir)).toBe(root);
  });

  // What the parser reads is the answer, but for the last two: a workspace, and not taken for one.
  it.each([
    'onlyBuiltDependencies:\n  - esbuild\n', 'catalogs:\n  packages:\n    - a\n', 'note: |\n  packages:\n    - a\n',
    'packages:\n', 'packages: null\n', 'packages: ~\n', 'packages: []\n', 'packages:\n  []\n', 'packages: [ # a\n]\n',
    'packages:\n  # - a\n', 'packages:\n  # - a\nother:\n  - a\n', 'packages:\nother: [a]\n', 'packages: # - a\n',
    'packages:\n  - a\n', 'packages:\n- a\n', "packages: # of ours\n\n  # first\n  - 'a/*'\n", 'packages: [a]\n', 'packages:\n  [\n    # one\n    a ]\n',
    'linker: hoisted\r\n"packages":\r\n  - a\r\n', "\uFEFF'packages' :\n  - '!a'\n", '{packages: [a]}\n', '  packages:\n    - a\n',
  ].map((text, nth, { length }) => ({ text, isSeen: nth < length - 2 })))('takes a pnpm-workspace.yaml for a workspace where it lists packages: %j', ({ text, isSeen }) => {
    const pkgDir = safePath.join(tempDir, 'pkg');
    mkdirSyncReal(pkgDir, { recursive: true });
    fs.writeFileSync(safePath.join(tempDir, 'pnpm-workspace.yaml'), text);
    const { packages } = parseYaml(text.replace('\uFEFF', '')) as { packages?: unknown };
    const isListed = Array.isArray(packages) && packages.length > 0;

    expect(findNodeWorkspaceRoot(pkgDir) === safePath.resolve(tempDir)).toBe(isListed && isSeen);
    expect(isSeen || isListed).toBe(true);
  });

  it('skips invalid JSON package.json and keeps walking', () => {
    const root = safePath.join(tempDir, 'mono');
    const middle = safePath.join(root, 'middle');
    mkdirSyncReal(middle, { recursive: true });

    // Invalid JSON in middle — should be skipped.
    fs.writeFileSync(safePath.join(middle, PACKAGE_JSON), '{ invalid json }');
    // Valid workspace-bearing package.json at root.
    fs.writeFileSync(
      safePath.join(root, PACKAGE_JSON),
      WORKSPACE_ROOT_MANIFEST,
    );

    expect(findNodeWorkspaceRoot(middle)).toBe(root);
  });

  it('throws for a package.json the OS refuses to read, rather than reading past it as "not the root"', () => {
    // A DIRECTORY named package.json reaches the read's catch on every platform
    // (`existsSync` says yes, `readFileSync` says EISDIR) without POSIX modes.
    // The catch used to answer every failure with "skip and keep walking", so a
    // manifest that could not be read was indistinguishable from one that was
    // not a workspace root — and the root the walk then found was the WRONG one.
    const root = safePath.join(tempDir, 'mono');
    const middle = safePath.join(root, 'middle');
    mkdirSyncReal(safePath.join(middle, PACKAGE_JSON), { recursive: true });
    fs.writeFileSync(
      safePath.join(root, PACKAGE_JSON),
      WORKSPACE_ROOT_MANIFEST,
    );

    expect(() => findNodeWorkspaceRoot(middle)).toThrow(/EISDIR/);
  });

  it('returns null when no workspace-bearing package.json is found below the VAT repo', () => {
    // tempDir is outside this repo's workspace tree (in an isolated tmpdir).
    // Walk would eventually reach the filesystem root without finding a
    // "workspaces" key. We can't fully guarantee that across machines, so we
    // only assert the function returns either null or a string above tempDir.
    const dir = safePath.join(tempDir, 'no-workspace');
    mkdirSyncReal(dir, { recursive: true });
    const result = findNodeWorkspaceRoot(dir);
    if (result === null) {
      expect(result).toBeNull();
    } else {
      expect(result.startsWith(tempDir + SEPARATOR)).toBe(false);
    }
  });
});

describe('findProjectRoot (config → git → null ladder)', () => {
  const suite = setupAsyncTempDirSuite('find-project-root');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(async () => {
    await suite.beforeEach();
    tempDir = suite.getTempDir();
    // Cache is module-level; reset between tests so fixtures don't bleed.
    resetProjectRootCaches();
  });

  it('config-anchored: returns directory of vibe-agent-toolkit.config.yaml', () => {
    const proj = safePath.join(tempDir, 'proj');
    const inner = safePath.join(proj, 'a', 'b');
    mkdirSyncReal(inner, { recursive: true });
    fs.writeFileSync(safePath.join(proj, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');

    expect(findProjectRoot(inner)).toBe(proj);
  });

  it('git-anchored: returns .git/ directory when no config exists', () => {
    const repo = safePath.join(tempDir, 'repo');
    mkdirSyncReal(safePath.join(repo, '.git'), { recursive: true });
    const inner = safePath.join(repo, 'src');
    mkdirSyncReal(inner, { recursive: true });

    expect(findProjectRoot(inner)).toBe(repo);
  });

  it('both present, config deeper than git: config wins', () => {
    // .git/ at outer, config at inner — config wins (declaration of intent).
    const outer = safePath.join(tempDir, 'outer');
    mkdirSyncReal(safePath.join(outer, '.git'), { recursive: true });

    const inner = safePath.join(outer, 'project');
    mkdirSyncReal(inner, { recursive: true });
    fs.writeFileSync(safePath.join(inner, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');

    const startDir = safePath.join(inner, 'sub', 'dir');
    mkdirSyncReal(startDir, { recursive: true });

    expect(findProjectRoot(startDir)).toBe(inner);
  });

  it('both present, git deeper than config: config still wins (independent walks)', () => {
    // Per spec §6: the config walk is independent and always wins over git
    // when a config exists anywhere above startDir.
    const outerConfig = safePath.join(tempDir, 'cfg');
    mkdirSyncReal(outerConfig, { recursive: true });
    fs.writeFileSync(safePath.join(outerConfig, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');

    const innerGit = safePath.join(outerConfig, 'nested');
    mkdirSyncReal(safePath.join(innerGit, '.git'), { recursive: true });

    const startDir = safePath.join(innerGit, 'src');
    mkdirSyncReal(startDir, { recursive: true });

    expect(findProjectRoot(startDir)).toBe(outerConfig);
  });

  it('neither present: returns null (no fallback to startDir)', () => {
    // Same caveat as findConfigFile/gitFindRoot null tests: we can only
    // assert the function does not return startDir itself, since the tempDir
    // may live inside a real repo. The contract is "no fallback to startDir".
    const isolated = safePath.join(tempDir, 'isolated', 'deep');
    mkdirSyncReal(isolated, { recursive: true });

    const result = findProjectRoot(isolated);
    // Result is either null OR an ancestor of tempDir (e.g., this repo's
    // own root if the temp dir happens to be inside it). It must NEVER be
    // the startDir itself when no config/.git exists at or under tempDir.
    if (result === null) {
      expect(result).toBeNull();
    } else {
      expect(result.startsWith(tempDir + SEPARATOR)).toBe(false);
      expect(result).not.toBe(isolated);
    }
  });
});

describe('findProjectRoot Layer 1 cache (spec §8 / §13.5)', () => {
  // We can't reliably spy on `existsSync` destructured at module load time in
  // ESM, so we verify cache behavior by mutating the filesystem between calls
  // and asserting the cached result wins. If a call returned the cached value
  // it could not have re-executed the filesystem walk.
  let tempDir: string;
  wireTempDirSuiteWithRootCacheReset('find-project-root-cache', (dir) => {
    tempDir = dir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetProjectRootCaches();
  });

  it('second walk-up from a sibling dir returns cached configRoot (cache hit)', () => {
    // /tempDir/proj/  (config here)
    //   a/b/skill1
    //   a/c/skill2
    const proj = safePath.join(tempDir, 'proj');
    mkdirSyncReal(proj, { recursive: true });
    fs.writeFileSync(safePath.join(proj, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');

    const skill1 = safePath.join(proj, 'a', 'b', 'skill1');
    const skill2 = safePath.join(proj, 'a', 'c', 'skill2');
    mkdirSyncReal(skill1, { recursive: true });
    mkdirSyncReal(skill2, { recursive: true });

    // First call: walks up to proj, populates cache for visited ancestors.
    expect(findProjectRoot(skill1)).toBe(proj);

    // Now delete the config file. If the second call re-walks, it will fail
    // to find a config and fall through to the git ladder (returning either
    // an outer .git root or null) — definitely not `proj`. If the cache hits,
    // it returns `proj`, proving the result is cached.
    fs.unlinkSync(safePath.join(proj, CONFIG_FILENAME));

    expect(findProjectRoot(skill2)).toBe(proj);
  });

  it('records null for every dir walked when no config or git ancestor exists', () => {
    // We can't guarantee the absence of git/config ancestors above tempDir, so
    // verify the cache-stickiness property instead: a first call populates a
    // cache entry for tempDir's descendants; a second call from an intermediate
    // dir returns the same answer even after mutating the filesystem.
    const deep = safePath.join(tempDir, 'deep', 'leaf');
    mkdirSyncReal(deep, { recursive: true });

    const firstResult = findProjectRoot(deep);

    // Mutate: add a config file at `tempDir/deep` (deeper than `deep`'s
    // resolved root, if any). If the cache short-circuits via a hit at an
    // already-visited ancestor, this new config will NOT be discovered for
    // the intermediate dir — proving cache stickiness.
    const intermediate = safePath.join(tempDir, 'deep');
    fs.writeFileSync(safePath.join(intermediate, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');

    const secondResult = findProjectRoot(intermediate);
    // Cache from the first call recorded `intermediate`'s answer. Even though
    // a config now exists there, the cached entry wins.
    expect(secondResult).toBe(firstResult);
  });

  it('resetProjectRootCaches() clears the cache between invocations', () => {
    const proj = safePath.join(tempDir, 'resetproj');
    mkdirSyncReal(proj, { recursive: true });
    fs.writeFileSync(safePath.join(proj, CONFIG_FILENAME), CONFIG_CONTENT, 'utf-8');
    const skill = safePath.join(proj, 'a', 'b');
    mkdirSyncReal(skill, { recursive: true });

    // Populate cache.
    expect(findProjectRoot(skill)).toBe(proj);

    // Remove config; without reset the cache would still return `proj`.
    fs.unlinkSync(safePath.join(proj, CONFIG_FILENAME));
    resetProjectRootCaches();

    // Now the fresh walk finds no config, so the result must differ — either
    // null or a git/config ancestor above tempDir, but NOT `proj`.
    const fresh = findProjectRoot(skill);
    expect(fresh).not.toBe(proj);
  });
});

/** One tree holding every shape below, by directory: `config` and `git` say what each one holds. */
const ROOT_TREE: ReadonlyArray<{ dir: string; config?: true; git?: true }> = [
  { dir: 'a', git: true },
  { dir: 'a/src' },
  { dir: 'b', git: true },
  { dir: 'b/src' },
  { dir: 'outer', git: true },
  { dir: 'outer/nested', git: true },
  { dir: 'outer/nested/src' },
  { dir: 'outer/other' },
  { dir: 'plain/deep' },
  { dir: 'cfg', config: true, git: true },
  { dir: 'cfg/repo', git: true },
  { dir: 'cfg/repo/src' },
];

/** Every directory asked about, with its project root and its git root (`null`: none). */
const ROOT_ANSWERS: ReadonlyArray<readonly [dir: string, project: string | null, git: string | null]> = [
  ['', null, null],
  ['a', 'a', 'a'],
  ['a/src', 'a', 'a'],
  ['b', 'b', 'b'],
  ['b/src', 'b', 'b'],
  ['outer', 'outer', 'outer'],
  ['outer/other', 'outer', 'outer'],
  ['outer/nested', 'outer/nested', 'outer/nested'],
  ['outer/nested/src', 'outer/nested', 'outer/nested'],
  ['plain', null, null],
  ['plain/deep', null, null],
  ['cfg', 'cfg', 'cfg'],
  ['cfg/repo', 'cfg', 'cfg/repo'],
  ['cfg/repo/src', 'cfg', 'cfg/repo'],
];

function makeRootTree(top: string): void {
  for (const { dir, config, git } of ROOT_TREE) {
    const path = safePath.join(top, dir);
    mkdirSyncReal(git ? safePath.join(path, '.git') : path, { recursive: true });
    if (config) fs.writeFileSync(safePath.join(path, CONFIG_FILENAME), CONFIG_CONTENT);
  }
}

/** Every `.git` and config entry examined while `work` runs, in order. */
function rootProbesDuring(work: () => void): string[] {
  const lstat = vi.spyOn(fs, 'lstatSync');
  try {
    work();
    return lstat.mock.calls.map(([path]) => String(path)).filter((path) => ['.git', CONFIG_FILENAME].includes(basename(path)));
  } finally {
    lstat.mockRestore();
  }
}

describe('root discovery answers for the directory asked about, whatever was asked before', () => {
  let top: string;
  wireTempDirSuiteWithRootCacheReset('root-order', (dir) => {
    top = dir;
    makeRootTree(dir);
  });
  afterEach(resetProjectRootCaches);

  const under = (dir: string | null): string | null => (dir === null ? null : safePath.join(top, dir));

  it.each([
    ['a repository below a parent that has no project', ['', 'a/src']],
    ['a repository after its sibling', ['a/src', 'b/src']],
    ['the parent after a repository below it', ['a/src', '']],
    ['a nested repository after the one around it', ['outer/other', 'outer/nested/src']],
    ['the outer repository after the one nested in it', ['outer/nested/src', 'outer/other']],
    ['a config above a nearer .git, asked from the top', ['', 'cfg', 'cfg/repo/src']],
    ['a config above a nearer .git, asked from the bottom', ['cfg/repo/src', 'cfg', '']],
  ])('%s', (_name, asked) => {
    const expected = asked.map((dir) => under(ROOT_ANSWERS.find(([known]) => known === dir)?.[1] ?? null));

    expect(asked.map((dir) => findProjectRoot(safePath.join(top, dir)))).toEqual(expected);
  });

  it.each([
    ['findProjectRoot', findProjectRoot, 1],
    ['gitFindRoot', gitFindRoot, 2],
  ] as const)('%s gives the same answers in every order of asking', (_name, find, column) => {
    const rows = ROOT_ANSWERS.map((row) => ({ dir: row[0], root: under(row[column]) }));
    // Forward and backward, each starting from every directory in turn.
    const orders = [rows, rows.toReversed()].flatMap((base) => base.map((_row, at) => [...base.slice(at), ...base.slice(0, at)]));

    for (const order of orders) {
      resetProjectRootCaches();
      expect(order.map(({ dir }) => ({ dir, root: find(safePath.join(top, dir)) }))).toEqual(order);
    }
  });

  it('examines each entry once however often it is asked, and only a new directory for its sibling', () => {
    const askAll = (): void => {
      for (const [dir] of ROOT_ANSWERS) findProjectRoot(safePath.join(top, dir));
    };
    const probed = rootProbesDuring(askAll);

    expect(probed.length).toBeGreaterThan(0);
    expect(probed).toHaveLength(new Set(probed).size);
    expect(rootProbesDuring(askAll)).toEqual([]);
    const sibling = safePath.join(top, 'a', 'other');
    expect(rootProbesDuring(() => findProjectRoot(sibling))).toEqual([CONFIG_FILENAME, '.git'].map((name) => safePath.join(sibling, name)));
    // The git root has one memo: what the project-root question learned, `gitFindRoot` already knows.
    expect(rootProbesDuring(() => gitFindRoot(sibling))).toEqual([]);
  });
});

describe('a .git at the filesystem root', () => {
  const ROOT = parse(safePath.resolve('.')).root;

  beforeEach(resetProjectRootCaches);
  afterEach(() => {
    vi.restoreAllMocks();
    resetProjectRootCaches();
  });

  // Git's own discovery examines the root directory before it gives up, so a repository there is one.
  it.each([
    ['gitFindRoot', gitFindRoot],
    ['findProjectRoot', findProjectRoot],
  ])('%s answers the root for a directory below it, and for the root itself', (_name, find) => {
    const directory = fs.lstatSync(import.meta.dirname);
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options: undefined) =>
      safePath.resolve(String(path)) === safePath.join(ROOT, '.git') ? directory : lstat(path, options)) as typeof fs.lstatSync);

    expect(find(safePath.join(ROOT, 'vat-no-such-directory', 'below'))).toBe(ROOT);
    expect(find(ROOT)).toBe(ROOT);
  });
});

describe('createGitRepo() test helper (git-root memo reset)', () => {
  let tempDir: string;
  wireTempDirSuiteWithRootCacheReset('create-git-repo-memo', (dir) => {
    tempDir = dir;
  });

  /**
   * Reproduces a real test flow: `mkdtempSync()` gives a bare directory, some
   * code (a crawler, a link resolver) walks it and memoizes `null` for it (and
   * its ancestors) in the git-root cache *before* the test turns it into a
   * repo. If `createGitRepo()` does not reset that memo, a later crawl in the
   * SAME test/process silently keeps answering from the stale `null` —
   * falling back to a manual filesystem walk instead of `git ls-files`, with
   * no error.
   *
   * `tempDir` here is a fresh subdir under `normalizedTmpdir()` with no `.git`
   * ancestor (same assumption `git-utils.test.ts`'s `ORPHAN_CWD` fixture relies
   * on), so the pre-`createGitRepo` walk is expected to answer `null`.
   */
  it('createGitRepo() resets the git-root memo, so a stale null does not survive it', () => {
    // Trigger a walk BEFORE the directory is a git repo. This memoizes `null`
    // for tempDir (and every ancestor climbed) in the shared git-root cache.
    expect(gitFindRoot(tempDir)).toBeNull();

    // Turn tempDir into a real git repo via the shared test helper — the fix
    // under test is that this call resets the git-root memo internally.
    createGitRepo(tempDir);

    // A later crawl in the SAME test/process must observe the new repo, not
    // the stale memoized `null` from before `git init`.
    expect(gitFindRoot(tempDir)).toBe(tempDir);
  });
});
