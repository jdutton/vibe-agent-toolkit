import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

import { fsFaultOf, readWorkCounters, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, setupSyncTempDirSuite, withReaddirSyncRefused } from '@vibe-agent-toolkit/utils/testing';
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';


import { scan } from '../src/scanners/local-scanner.js';

/** What one non-recursive scan of `dir` spent on listings and on looks at single paths. */
async function listingCostOf(dir: string): Promise<{ readdir: number; looks: number }> {
  const before = readWorkCounters();
  await scan({ path: dir });
  const after = readWorkCounters();
  const spent = (name: 'io.fs.readdir' | 'io.fs.lstat' | 'io.fs.stat'): number => after[name] - before[name];
  return { readdir: spent('io.fs.readdir'), looks: spent('io.fs.lstat') + spent('io.fs.stat') };
}

describe('scan', () => {
  const suite = setupSyncTempDirSuite('discovery');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('should scan single SKILL.md file', async () => {
    const skillPath = safePath.join(tempDir, 'SKILL.md');
    fs.writeFileSync(skillPath, '# Test Skill');

    const result = await scan({ path: skillPath });

    expect(result.totalScanned).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.format).toBe('agent-skill');
    expect(result.results[0]?.path).toBe(skillPath);
  });

  // A path under a directory without search permission is not absent — the OS
  // refused to look. `existsSync` answers false there, which used to become
  // "Path does not exist" and send the reader hunting for a typo.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a root under an untraversable directory as unreadable, not as nonexistent',
    async () => {
      const locked = safePath.join(tempDir, 'locked');
      mkdirSyncReal(safePath.join(locked, 'skills'), { recursive: true });
      fs.chmodSync(locked, 0o000);
      try {
        const failure = await scan({ path: safePath.join(locked, 'skills') }).then(
          () => undefined,
          (error: unknown) => error as NodeJS.ErrnoException,
        );
        expect(failure?.message).not.toMatch(/does not exist/);
        expect(failure?.message).toMatch(/cannot be read \(EACCES\)/);
        expect((failure?.cause as NodeJS.ErrnoException | undefined)?.code).toBe('EACCES');
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  it('should scan directory non-recursively', async () => {
    fs.writeFileSync(safePath.join(tempDir, 'SKILL.md'), '# Skill');
    fs.writeFileSync(safePath.join(tempDir, 'README.md'), '# Readme');
    mkdirSyncReal(safePath.join(tempDir, 'sub'));
    fs.writeFileSync(safePath.join(tempDir, 'sub', 'agent.yaml'), 'name: test');

    const result = await scan({ path: tempDir, recursive: false });

    expect(result.totalScanned).toBe(2);
    expect(result.byFormat['agent-skill']).toBe(1);
    expect(result.byFormat['markdown']).toBe(1);
  });

  it('lists a folder once and looks at none of its plain files or directories one by one', async () => {
    fs.writeFileSync(safePath.join(tempDir, 'SKILL.md'), '# Skill');
    // The first scan also finds the git root, which is remembered: the two compared come after it.
    await scan({ path: tempDir });
    const oneFile = await listingCostOf(tempDir);
    for (const name of ['a.md', 'b.md', 'c.md']) fs.writeFileSync(safePath.join(tempDir, name), '# More');
    mkdirSyncReal(safePath.join(tempDir, 'sub'));
    const manyEntries = await listingCostOf(tempDir);

    expect(oneFile.readdir).toBe(1);
    // The scan root itself is looked at, so a counter that counted nothing would show here.
    expect(oneFile.looks).toBeGreaterThan(0);
    expect(manyEntries).toStrictEqual(oneFile);
  });

  it('finds a link to a file, and neither a dangling link nor a link to a directory', async ({ skip }) => {
    const links = symlinkCapability();
    if (links === null) return skip('this host cannot create symlinks');
    const outside = safePath.join(tempDir, 'outside');
    const scanned = safePath.join(tempDir, 'scanned');
    mkdirSyncReal(outside);
    mkdirSyncReal(scanned);
    fs.writeFileSync(safePath.join(outside, 'target.md'), '# Target');
    createSymlink(links, safePath.join(outside, 'target.md'), safePath.join(scanned, 'linked.md'), 'file');
    createSymlink(links, safePath.join(outside, 'gone.md'), safePath.join(scanned, 'dangling.md'), 'file');
    createSymlink(links, outside, safePath.join(scanned, 'folder.md'), 'dir');

    const result = await scan({ path: scanned });

    expect(result.results.map((r) => r.relativePath)).toEqual(['linked.md']);
  });

  // Read permission lists a directory's names and kinds; search permission is needed to look at
  // an entry. The listing already says a plain file is one, so no file is looked at; the scan
  // still cannot say whether git ignores the file, because the `.git` lookup is refused.
  it.skipIf(CANNOT_DENY_READS)('refuses a directory it may list but not search at the git root lookup, not at its plain file', async () => {
    const listable = safePath.join(tempDir, 'listable');
    mkdirSyncReal(listable);
    fs.writeFileSync(safePath.join(listable, 'SKILL.md'), '# Skill');
    fs.chmodSync(listable, 0o400);
    try {
      expect(() => fs.lstatSync(safePath.join(listable, 'SKILL.md')), 'the fixture must refuse a look').toThrow(/EACCES/);
      const failure = await scan({ path: listable }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(fsFaultOf(failure)?.errno).toBe('EACCES');
      expect(failure?.message).toContain('/listable/.git');
    } finally {
      fs.chmodSync(listable, 0o755);
    }
  });

  it('should scan directory recursively', async () => {
    fs.writeFileSync(safePath.join(tempDir, 'SKILL.md'), '# Skill');
    mkdirSyncReal(safePath.join(tempDir, 'sub'));
    fs.writeFileSync(safePath.join(tempDir, 'sub', 'agent.yaml'), 'name: test');

    const result = await scan({ path: tempDir, recursive: true });

    expect(result.totalScanned).toBe(2);
    expect(result.byFormat['agent-skill']).toBe(1);
    expect(result.byFormat['unknown']).toBe(1);
  });

  it('should respect include patterns', async () => {
    fs.writeFileSync(safePath.join(tempDir, 'test.md'), '# Test');
    fs.writeFileSync(safePath.join(tempDir, 'test.ts'), 'code');

    const result = await scan({
      path: tempDir,
      include: ['*.md']
    });

    expect(result.totalScanned).toBe(1);
    expect(result.results[0]?.format).toBe('markdown');
  });

  it('should respect exclude patterns', async () => {
    mkdirSyncReal(safePath.join(tempDir, 'node_modules'));
    fs.writeFileSync(safePath.join(tempDir, 'README.md'), '# Readme');
    fs.writeFileSync(safePath.join(tempDir, 'node_modules', 'pkg.md'), '# Pkg');

    const result = await scan({
      path: tempDir,
      recursive: true,
      exclude: ['**/node_modules/**']
    });

    expect(result.totalScanned).toBe(1);
    expect(result.results[0]?.relativePath).toBe('README.md');
  });

  it('should detect gitignored files', async () => {
    // Initialize git repo for git check-ignore to work
    const gitPath = 'git';
    spawnSync(gitPath, ['init'], { cwd: tempDir, stdio: 'pipe' });
    spawnSync(gitPath, ['config', 'user.email', 'test@example.com'], { cwd: tempDir, stdio: 'pipe' });
    spawnSync(gitPath, ['config', 'user.name', 'Test User'], { cwd: tempDir, stdio: 'pipe' });

    fs.writeFileSync(safePath.join(tempDir, '.gitignore'), 'dist/\n');
    mkdirSyncReal(safePath.join(tempDir, 'dist'));
    fs.writeFileSync(safePath.join(tempDir, 'dist', 'SKILL.md'), '# Built');
    fs.writeFileSync(safePath.join(tempDir, 'SKILL.md'), '# Source');

    const result = await scan({ path: tempDir, recursive: true });

    // `.gitignore` is scanned too: the crawler no longer refuses to see paths
    // whose segments begin with a dot. That is the point — it is what lets
    // discovery reach `.claude/skills/` (asserted below) — and callers narrow
    // the result with `include` patterns anyway.
    expect(result.totalScanned).toBe(3);
    expect(result.sourceFiles).toHaveLength(2);
    expect(result.buildOutputs).toHaveLength(1);
    expect(result.sourceFiles.map((f) => f.relativePath).sort((a, b) => a.localeCompare(b))).toEqual(
      ['.gitignore', 'SKILL.md']
    );
  });

  // A directory the crawl cannot list is a gap in what this scan says exists —
  // every skill beneath it is absent from `results` — and the summary must carry
  // the gap beside the results rather than answer with fewer skills (the old
  // shape) or abort the whole listing (a `vat skills list --user` over one
  // root-owned plugin dir). The refusal is a `readdirSync` spy so it runs on
  // every platform and as root.
  it('reports a directory it could not list beside the skills it could', async () => {
    mkdirSyncReal(safePath.join(tempDir, 'open'), { recursive: true });
    fs.writeFileSync(safePath.join(tempDir, 'open', 'SKILL.md'), '# Open');
    const locked = safePath.join(tempDir, 'locked');
    mkdirSyncReal(locked, { recursive: true });
    fs.writeFileSync(safePath.join(locked, 'SKILL.md'), '# Locked');

    const result = await withReaddirSyncRefused(locked, 'EACCES', () =>
      scan({ path: tempDir, recursive: true, include: ['**/SKILL.md'] }),
    );

    expect(result.results.map((r) => toForwardSlash(r.relativePath))).toEqual(['open/SKILL.md']);
    expect(result.unreadable).toEqual([
      { kind: 'directory_unreadable', code: 'EACCES', directory: toForwardSlash(locked), transient: false },
    ]);
  });

  it('reports no unreadable directories when every listing succeeds', async () => {
    fs.writeFileSync(safePath.join(tempDir, 'SKILL.md'), '# Test');
    const result = await scan({ path: tempDir, recursive: true });
    expect(result.unreadable).toEqual([]);
  });

  it('discovers a skill inside a dot-directory', async () => {
    mkdirSyncReal(safePath.join(tempDir, '.claude', 'skills', 'house'), { recursive: true });
    fs.writeFileSync(safePath.join(tempDir, '.claude', 'skills', 'house', 'SKILL.md'), '# House');

    const result = await scan({ path: tempDir, recursive: true, include: ['**/SKILL.md'] });

    expect(result.results.map((r) => toForwardSlash(r.relativePath))).toEqual([
      '.claude/skills/house/SKILL.md',
    ]);
    expect(result.results[0]?.format).toBe('agent-skill');
  });
});
