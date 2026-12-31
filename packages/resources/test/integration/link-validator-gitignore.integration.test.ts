/**
 * Tests for git-ignore safety in link validation.
 *
 * Tests Phase 3 functionality:
 * - Non-ignored files cannot link to ignored files (error)
 * - Ignored files CAN link to ignored files (no error)
 * - Ignored files CAN link to non-ignored files (no error)
 * - External resources (outside project) skip git-ignore checks
 * - Project boundary detection with symlinks
 */

import fs from 'node:fs';
import path from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { GitTracker, runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { mkdirSyncReal, normalizedTmpdir, createSymlink, symlinkCapability, normalizePath } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fragmentIndex, validateLink } from '../../src/link-validator.js';
import { isWithinProject } from '../../src/utils.js';
import { createGitRepo, createLink, linkOptions, setupTempDirTestSuite } from '../test-helpers.js';

/**
 * Setup a test project with git and gitignore
 */
async function setupGitProject(tempDir: string): Promise<{
  projectRoot: string;
  sourceFile: string;
  ignoredFile: string;
  nonIgnoredFile: string;
}> {
  const projectRoot = tempDir;

  // Initialize git repo properly (git check-ignore needs a real repo)
  createGitRepo(projectRoot);

  // Create .gitignore
  fs.writeFileSync(
    safePath.join(projectRoot, '.gitignore'),
    '# Test gitignore\nignored/\n*.secret\n'
  );

  // Create directory structure
  mkdirSyncReal(safePath.join(projectRoot, 'docs'));
  mkdirSyncReal(safePath.join(projectRoot, 'ignored'));

  // Create files
  const sourceFile = safePath.join(projectRoot, 'docs', 'guide.md');
  const ignoredFile = safePath.join(projectRoot, 'ignored', 'secret.md');
  const nonIgnoredFile = safePath.join(projectRoot, 'docs', 'public.md');

  fs.writeFileSync(sourceFile, '# Guide\n[Link](../ignored/secret.md)\n');
  fs.writeFileSync(ignoredFile, '# Secret\n');
  fs.writeFileSync(nonIgnoredFile, '# Public\n');

  return { projectRoot, sourceFile, ignoredFile, nonIgnoredFile };
}

const suite = setupTempDirTestSuite('link-validator-gitignore-');

/**
 * Helper to validate a link with git-ignore checking
 */
async function validateWithGitIgnoreCheck(
  sourceFile: string,
  linkHref: string,
  projectRoot: string
) {
  const link = createLink('local_file', linkHref, 'Test link', 2);
  const headingsMap = fragmentIndex();

  return await validateLink(link, sourceFile, headingsMap, linkOptions({
    projectRoot,
    skipGitIgnoreCheck: false,
  }));
}

describe('isWithinProject', () => {
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('should return true for file within project', () => {
    const projectRoot = suite.tempDir;
    const filePath = safePath.join(projectRoot, 'docs', 'guide.md');

    expect(isWithinProject(filePath, projectRoot)).toBe(true);
  });

  it('should return false for file outside project', () => {
    const projectRoot = suite.tempDir;
    const filePath = safePath.join(normalizedTmpdir(), 'external', 'data.md');

    expect(isWithinProject(filePath, projectRoot)).toBe(false);
  });

  it('should return true for file at project root', () => {
    const projectRoot = suite.tempDir;
    const filePath = safePath.join(projectRoot, 'README.md');

    expect(isWithinProject(filePath, projectRoot)).toBe(true);
  });

  it('should handle non-existent files within project', () => {
    const projectRoot = suite.tempDir;
    const filePath = safePath.join(projectRoot, 'nonexistent.md');

    expect(isWithinProject(filePath, projectRoot)).toBe(true);
  });

  it('should prevent false positives with similar paths', () => {
    const projectRoot = suite.tempDir;
    // Create a path that starts with project root but is not inside it
    const parentDir = path.dirname(projectRoot);
    const similarPath = projectRoot + '-other';
    const filePath = safePath.join(parentDir, path.basename(similarPath), 'file.md');

    expect(isWithinProject(filePath, projectRoot)).toBe(false);
  });

  // Needs real symlink creation (admin/Developer Mode on Windows). This is a
  // realpath-symmetry regression for symlinked roots (e.g. macOS /tmp →
  // /private/tmp); the logic is platform-agnostic and covered on POSIX CI, so
  // skip on Windows.
  it('handles symlinked projectRoot symmetrically', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    // Regression for asymmetric realpath: when a caller passes a projectRoot
    // that traverses a symlink (e.g. macOS /tmp → /private/tmp, or any bind
    // mount), isWithinProject must canonicalize BOTH sides. Otherwise a file
    // legitimately inside the project gets false-flagged as outside, surfacing
    // in resolveLocalHref as a bogus absolute_escapes_root for leading-/ links.
    const realRoot = normalizePath(suite.tempDir, { within: suite.tempDir });
    const symlinkRoot = realRoot + '-symlink';
    createSymlink(cap, realRoot, symlinkRoot, 'dir');
    try {
      const fileInsideRealRoot = safePath.join(realRoot, 'inside.md');
      fs.writeFileSync(fileInsideRealRoot, '# inside\n');
      expect(isWithinProject(fileInsideRealRoot, symlinkRoot)).toBe(true);
    } finally {
      // `force`: a link the test never got to create is not a cleanup failure.
      fs.rmSync(symlinkRoot, { force: true });
    }
  });
});

describe('validateLink - git-ignore safety', () => {
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('should error when non-ignored file links to ignored file', async () => {
    const { projectRoot, sourceFile, ignoredFile } = await setupGitProject(suite.tempDir);

    const result = await validateWithGitIgnoreCheck(sourceFile, '../ignored/secret.md', projectRoot);

    expect(result).not.toBeNull();
    expect(result?.code).toBe('LINK_TO_GITIGNORED');
    expect(result?.message).toContain('gitignored');
    expect(result?.message).toContain(ignoredFile);
    expect(result?.fix).toBeTruthy();
    expect(result).not.toHaveProperty('suggestion');
  });

  it('should allow ignored file to link to another ignored file', async () => {
    await setupGitProject(suite.tempDir);
    const projectRoot = suite.tempDir;

    // Create another ignored file
    const anotherIgnoredFile = safePath.join(projectRoot, 'ignored', 'other.md');
    fs.writeFileSync(anotherIgnoredFile, '# Other Secret\n');

    // Create a source file that is also ignored
    const ignoredSourceFile = safePath.join(projectRoot, 'ignored', 'index.md');
    fs.writeFileSync(ignoredSourceFile, '# Index\n[Link](./secret.md)\n');

    const result = await validateWithGitIgnoreCheck(ignoredSourceFile, './secret.md', projectRoot);

    // Should be valid (ignored → ignored is allowed)
    expect(result).toBeNull();
  });

  it('should allow ignored file to link to non-ignored file', async () => {
    await setupGitProject(suite.tempDir);
    const projectRoot = suite.tempDir;

    // Create ignored source file
    const ignoredSourceFile = safePath.join(projectRoot, 'ignored', 'index.md');
    fs.writeFileSync(ignoredSourceFile, '# Index\n[Link](../docs/public.md)\n');

    const result = await validateWithGitIgnoreCheck(ignoredSourceFile, '../docs/public.md', projectRoot);

    // Should be valid (ignored → non-ignored is allowed)
    expect(result).toBeNull();
  });

  it('rejects external absolute filesystem paths as broken_file', async () => {
    // Pre-Phase 3 this test fed an external absolute filesystem path as a
    // local_file link href and expected the gitignore safety check to skip it.
    // Per RFC 3986 §4.2 leading-/ is now an absolute-path reference resolved
    // against projectRoot, so an external-looking absolute path is treated
    // as a projectRoot-relative path that doesn't exist (broken_file). Use a
    // literal leading-/ href so the test exercises the absolute-path branch on
    // Windows too (where safePath.join would produce C:/... and bypass it).
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);

    const result = await validateWithGitIgnoreCheck(
      sourceFile,
      '/external-project/external.md',
      projectRoot,
    );

    expect(result).not.toBeNull();
    expect(result?.code).toBe('LINK_BROKEN_FILE');
  });

  it('should validate non-ignored file to non-ignored file normally', async () => {
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);

    const result = await validateWithGitIgnoreCheck(sourceFile, './public.md', projectRoot);

    // Should be valid (non-ignored → non-ignored is normal operation)
    expect(result).toBeNull();
  });

  it('judges a file by what its links lead to, and a folder by the path as written', async ({ skip }) => {
    const links = symlinkCapability() ?? skip();
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);
    createSymlink(links, '../ignored/secret.md', safePath.join(projectRoot, 'docs/alias.md'), 'file');
    createSymlink(links, '../docs/public.md', safePath.join(projectRoot, 'ignored/back.md'), 'file');
    createSymlink(links, '../ignored', safePath.join(projectRoot, 'docs/folder'), 'dir');

    const codes: Record<string, string | undefined> = {};
    for (const href of ['./alias.md', '../ignored/back.md', './folder', '../ignored', './folder/secret.md']) {
      codes[href] = (await validateWithGitIgnoreCheck(sourceFile, href, projectRoot))?.code;
    }

    expect(codes).toEqual({ './alias.md': 'LINK_TO_GITIGNORED', '../ignored/back.md': 'LINK_TO_GITIGNORED', './folder': undefined, '../ignored': 'LINK_TO_GITIGNORED', './folder/secret.md': 'LINK_TO_GITIGNORED' });
  });

  it('says where a link leads, and nothing of shipping: nothing is shipped here', async ({ skip }) => {
    const links = symlinkCapability() ?? skip();
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);
    createSymlink(links, '../ignored/secret.md', safePath.join(projectRoot, 'docs/alias.md'), 'file');
    const issue = await validateWithGitIgnoreCheck(sourceFile, './alias.md', projectRoot);
    expect(issue?.message).toContain('alias.md, which is reached by a symbolic link that leads to ignored/secret.md, a file git ignores. Gitignored files are local-only');
    expect(`${issue?.message ?? ''} ${issue?.fix ?? ''}`).not.toMatch(/ship|`files:`|dest:/);
  });

  it('asks git nothing of a linked folder, or of a file its listing holds, with a tracker', async () => {
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);
    const folders = ['a', 'b', 'c', 'ignored'];
    for (const folder of folders) mkdirSyncReal(safePath.join(projectRoot, folder), { recursive: true });
    for (const folder of folders) fs.writeFileSync(safePath.join(projectRoot, folder, 'f.md'), '# F\n');
    runGitOrThrow(['add', '.'], { cwd: projectRoot });
    const gitTracker = new GitTracker(projectRoot);
    await gitTracker.initialize();
    // Git writes every command it runs here.
    const trace = safePath.join(projectRoot, '.git/trace');
    vi.stubEnv('GIT_TRACE', trace);
    const codes: (string | undefined)[] = [];
    for (const folder of folders) codes.push((await validateLink(createLink('local_file', `../${folder}`, 'x', 1), sourceFile, fragmentIndex(), linkOptions({ projectRoot, skipGitIgnoreCheck: false, gitTracker })))?.code);
    codes.push((await validateLink(createLink('local_file', '../a/f.md', 'x', 1), sourceFile, fragmentIndex(), linkOptions({ projectRoot, skipGitIgnoreCheck: false, gitTracker })))?.code);
    expect(codes).toEqual([undefined, undefined, undefined, 'LINK_TO_GITIGNORED', undefined]);
    expect(fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '').toBe('');
    await validateWithGitIgnoreCheck(sourceFile, '../a', projectRoot);
    expect(fs.readFileSync(trace, 'utf8'), 'the trace sees a git command').toContain('check-ignore');
    vi.unstubAllEnvs();
  });

  it('should handle files matching gitignore patterns', async () => {
    const { projectRoot, sourceFile } = await setupGitProject(suite.tempDir);

    // Create a file matching *.secret pattern
    const secretFile = safePath.join(projectRoot, 'docs', 'password.secret');
    fs.writeFileSync(secretFile, 'secret-data\n');

    const result = await validateWithGitIgnoreCheck(sourceFile, './password.secret', projectRoot);

    expect(result).not.toBeNull();
    expect(result?.code).toBe('LINK_TO_GITIGNORED');
  });
});
