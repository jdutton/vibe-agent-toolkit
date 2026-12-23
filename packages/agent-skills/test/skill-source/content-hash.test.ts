import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, DirectoryWalkRevisitedError, normalizedTmpdir, mkdirSyncReal, symlinkCapability, type SymlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashDirectory } from '../../src/skill-source/content-hash.js';

/** `levels` directories, each holding two links to the next: 2 ** levels names for the file in the last. */
function plantDoubledLinks(cap: SymlinkCapability, root: string, levels: number): void {
  for (let level = 0; level <= levels; level += 1) mkdirSyncReal(safePath.join(root, `d${level.toString()}`), { recursive: true });
  for (let level = 0; level < levels; level += 1) {
    for (const name of ['one', 'two']) createSymlink(cap, `../d${(level + 1).toString()}`, safePath.join(root, `d${level.toString()}`, name), 'dir');
  }
  writeFileSync(safePath.join(root, `d${levels.toString()}`, 'a.txt'), 'A');
}

describe('hashDirectory', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-hash-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns a 64-char lowercase hex SHA-256', async () => {
    writeFileSync(safePath.join(dir, 'a.txt'), 'hello');
    const hash = await hashDirectory(dir);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is identical for identical content regardless of file creation order', async () => {
    writeFileSync(safePath.join(dir, 'a.txt'), 'A');
    writeFileSync(safePath.join(dir, 'b.txt'), 'B');
    const first = await hashDirectory(dir);

    const dir2 = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-hash-'));
    writeFileSync(safePath.join(dir2, 'b.txt'), 'B');
    writeFileSync(safePath.join(dir2, 'a.txt'), 'A');
    const second = await hashDirectory(dir2);
    rmSync(dir2, { recursive: true, force: true });

    expect(first).toBe(second);
  });

  it('changes when file content changes', async () => {
    writeFileSync(safePath.join(dir, 'a.txt'), 'A');
    const before = await hashDirectory(dir);
    writeFileSync(safePath.join(dir, 'a.txt'), 'A2');
    const after = await hashDirectory(dir);
    expect(before).not.toBe(after);
  });

  it('changes when a file is added in a nested directory', async () => {
    writeFileSync(safePath.join(dir, 'a.txt'), 'A');
    const before = await hashDirectory(dir);
    mkdirSyncReal(safePath.join(dir, 'sub'));
    writeFileSync(safePath.join(dir, 'sub', 'c.txt'), 'C');
    const after = await hashDirectory(dir);
    expect(before).not.toBe(after);
  });

  it('reads a directory once however many links lead to it', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip('host cannot create symlinks');
    const levels = 5;
    plantDoubledLinks(cap, dir, levels);
    const session = installFaultFs({ within: dir });
    try {
      await hashDirectory(dir);
    } finally {
      session.restore();
    }
    // The root and `d0` to `d5`.
    expect(session.calls.filter(({ family }) => family === 'list')).toHaveLength(levels + 2);
  });

  it('covers what a second link to a directory leads to, and where that link is', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip('host cannot create symlinks');
    plantDoubledLinks(cap, dir, 1);
    const hashes = [await hashDirectory(dir)];
    writeFileSync(safePath.join(dir, 'd1', 'a.txt'), 'B');
    hashes.push(await hashDirectory(dir));
    createSymlink(cap, '../d1', safePath.join(dir, 'd0', 'zed'), 'dir');
    hashes.push(await hashDirectory(dir));
    rmSync(safePath.join(dir, 'd0', 'two'));
    hashes.push(await hashDirectory(dir));
    expect(new Set(hashes).size).toBe(4);
  });

  // The digest a published `provenance.json` holds: only a directory with two names may change it.
  it('gives a tree with one name for each directory the digest it always had', async () => {
    mkdirSyncReal(safePath.join(dir, 'sub'));
    writeFileSync(safePath.join(dir, 'sub', 'c.txt'), 'C');
    writeFileSync(safePath.join(dir, 'a.txt'), 'A');
    const expected = createHash('sha256').update('a.txt\0A\0sub/c.txt\0C\0').digest('hex');
    expect(await hashDirectory(dir)).toBe(expected);
  });

  it.for([
    ['a link to its own directory', [['a/loop', '.']]],
    ['a link to a directory above it', [['a/b/loop', '../..']]],
    ['two links that lead into each other', [['a/to-c', '../c'], ['c/to-a', '../a']]],
  ] as const)('refuses a loop: %s', async ([, links], { skip }) => {
    const cap = symlinkCapability() ?? skip('host cannot create symlinks');
    mkdirSyncReal(safePath.join(dir, 'a', 'b'), { recursive: true });
    mkdirSyncReal(safePath.join(dir, 'c'));
    for (const [at, target] of links) createSymlink(cap, target, safePath.join(dir, at), 'dir');

    await expect(hashDirectory(dir)).rejects.toThrow(DirectoryWalkRevisitedError);
  });
});
