import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';

import { normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { gitFindRoot } from '../../src/io/git/git-root.js';
import { gitLsFiles, isGitIgnored } from '../../src/io/git/git-utils.js';
import { gitExecutable } from '../../src/testing/executables.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { refuseUnreadableFixture } from '../../src/testing.js';
import { createGitRepo } from '../test-helpers.js';

const GITIGNORE_FILENAME = '.gitignore';

/**
 * Helper to set up a git repository with user config for testing
 */
function setupGitRepo(tempDir: string): void {
  createGitRepo(tempDir);
  const gitPath = 'git';
  spawnSync(gitPath, ['config', 'user.email', 'test@example.com'], { cwd: tempDir, stdio: 'pipe' });
  spawnSync(gitPath, ['config', 'user.name', 'Test User'], { cwd: tempDir, stdio: 'pipe' });
}

/**
 * Helper to set up a git test suite with temp directory and git repo
 * Reduces duplication across test suites
 */
function setupGitTestSuite(suiteName: string) {
  const suite = setupSyncTempDirSuite(suiteName);
  let tempDir: string;

  const getTempDir = () => tempDir;

  const hooks = {
    beforeAll: suite.beforeAll,
    afterAll: suite.afterAll,
    beforeEach: () => {
      suite.beforeEach();
      tempDir = suite.getTempDir();
      setupGitRepo(tempDir);
    },
  };

  return { ...hooks, getTempDir };
}

describe('gitFindRoot', () => {
  const suite = setupSyncTempDirSuite('git-find-root');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('should find git root in repository', () => {
    createGitRepo(tempDir);

    // Create subdirectory
    const subDir = safePath.join(tempDir, 'src', 'components');
    mkdirSyncReal(subDir, { recursive: true });

    const result = gitFindRoot(subDir);

    expect(result).toBe(tempDir);
  });

  it('should return null when not in git repository', () => {
    // Use temp directory without .git
    const result = gitFindRoot(tempDir);

    expect(result).toBeNull();
  });

  it('should handle directory at filesystem root', () => {
    // Test with a path near filesystem root (won't have .git)
    const result = gitFindRoot(normalizedTmpdir());

    // Should return null or a parent git repo (both are valid)
    // Most systems won't have .git at root
    expect(result === null || typeof result === 'string').toBe(true);
  });
});

describe('gitLsFiles', () => {
  const suite = setupSyncTempDirSuite('git-ls-files');
  let tempDir: string;
  const TRACKED_FILE = 'tracked.md';

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
    setupGitRepo(tempDir);
  });

  /** The fixture's listing, with the policy a fixture states: refuse. */
  const listFixture = (extra: { patterns?: string[]; includeUntracked?: boolean } = {}): string[] | null =>
    gitLsFiles({ cwd: tempDir, unreadable: refuseUnreadableFixture(tempDir), ...extra });

  it('should list tracked files', () => {
    // Create and track files
    const file1 = safePath.join(tempDir, 'README.md');
    const file2 = safePath.join(tempDir, 'src', 'index.ts');

    fs.writeFileSync(file1, '# Test');
    mkdirSyncReal(safePath.join(tempDir, 'src'));
    fs.writeFileSync(file2, 'export {}');

    // Add files to git
    spawnSync(gitExecutable(), ['add', '.'], { cwd: tempDir, stdio: 'pipe' });

    const result = listFixture();

    expect(result).not.toBeNull();
    expect(result).toContain('README.md');
    expect(result).toContain('src/index.ts');
  });

  it('should filter by patterns', () => {
    // Create files
    fs.writeFileSync(safePath.join(tempDir, 'README.md'), '# Test');
    fs.writeFileSync(safePath.join(tempDir, 'test.txt'), 'test');

    // Add files to git
    spawnSync(gitExecutable(), ['add', '.'], { cwd: tempDir, stdio: 'pipe' });

    const result = listFixture({ patterns: ['*.md'] });

    expect(result).not.toBeNull();
    expect(result).toContain('README.md');
    expect(result).not.toContain('test.txt');
  });

  it('should include untracked files when requested', () => {
    // Create tracked file
    fs.writeFileSync(safePath.join(tempDir, TRACKED_FILE), '# Tracked');
    spawnSync(gitExecutable(), ['add', TRACKED_FILE], { cwd: tempDir, stdio: 'pipe' });

    // Create untracked file
    fs.writeFileSync(safePath.join(tempDir, 'untracked.md'), '# Untracked');

    const result = listFixture({ includeUntracked: true });

    expect(result).not.toBeNull();
    expect(result).toContain(TRACKED_FILE);
    expect(result).toContain('untracked.md');
  });

  it('should return null when not in git repository', () => {
    const nonGitDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'non-git-'));

    try {
      const result = gitLsFiles({ cwd: nonGitDir, unreadable: refuseUnreadableFixture(nonGitDir) });
      expect(result).toBeNull();
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('should handle empty repository', () => {
    // Fresh repo with no files
    const result = listFixture();

    expect(result).not.toBeNull();
    expect(result).toEqual([]);
  });

  it("should return exact non-ASCII filenames, not git's quoted/escaped form", () => {
    // By default `git ls-files` quotes any path containing non-ASCII bytes
    // (wraps it in double quotes with octal escapes), e.g. "café.md" comes
    // back as `"caf\\303\\251.md"` unless the `-z` flag is used. Without `-z`,
    // this filename is unusable to any exact-string lookup against it.
    const nonAsciiFile = 'café.md';
    fs.writeFileSync(safePath.join(tempDir, nonAsciiFile), '# Café\n');
    spawnSync(gitExecutable(), ['add', nonAsciiFile], { cwd: tempDir, stdio: 'pipe' });

    const result = listFixture();

    expect(result).not.toBeNull();
    expect(result).toContain(nonAsciiFile);
  });
});

describe('isGitIgnored', () => {
  const suite = setupGitTestSuite('git-utils');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('should return true for gitignored file', () => {
    // Create .gitignore
    fs.writeFileSync(safePath.join(tempDir, GITIGNORE_FILENAME), 'node_modules/\n');
    mkdirSyncReal(safePath.join(tempDir, 'node_modules'));

    const result = isGitIgnored(safePath.join(tempDir, 'node_modules', 'test.js'), tempDir);

    expect(result).toBe(true);
  });

  it('should return false for non-gitignored file', () => {
    fs.writeFileSync(safePath.join(tempDir, GITIGNORE_FILENAME), 'node_modules/\n');

    const result = isGitIgnored(safePath.join(tempDir, 'src', 'test.js'), tempDir);

    expect(result).toBe(false);
  });

  it('should handle absolute paths', () => {
    const gitignorePath = safePath.join(tempDir, GITIGNORE_FILENAME);
    fs.writeFileSync(gitignorePath, '.worktrees/\n');

    const result = isGitIgnored(safePath.join(tempDir, '.worktrees', 'feat'), tempDir);

    expect(result).toBe(true);
  });

  it('should detect gitignored files through symlinks via ancestor walk', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    // Simulate: data/ is gitignored, data/linked-content is a symlink to external dir
    // git check-ignore fails with "beyond a symbolic link" for paths through symlinks,
    // but ancestor walk should detect that data/ itself is gitignored
    const dataDir = safePath.join(tempDir, 'data');
    const externalDir = safePath.join(tempDir, 'external-content');
    const linkedDir = safePath.join(dataDir, 'linked-content');

    mkdirSyncReal(dataDir);
    mkdirSyncReal(externalDir);
    fs.writeFileSync(safePath.join(externalDir, 'doc.md'), '# Test');
    createSymlink(cap, externalDir, linkedDir, 'dir');
    fs.writeFileSync(safePath.join(tempDir, GITIGNORE_FILENAME), 'data/\n');

    const result = isGitIgnored(safePath.join(tempDir, 'data', 'linked-content', 'doc.md'), tempDir);

    expect(result).toBe(true);
  });
});

