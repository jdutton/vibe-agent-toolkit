import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, DirectoryWalkRevisitedError, normalizedTmpdir, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashDirectory } from '../../src/skill-source/content-hash.js';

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

  // The names are what is hashed, so two names for one directory are two copies of its files.
  it('hashes a directory two links lead to under both names', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip('host cannot create symlinks');
    for (const tree of ['linked', 'copied']) {
      for (const name of tree === 'linked' ? ['real'] : ['real', 'one', 'two']) {
        mkdirSyncReal(safePath.join(dir, tree, name, 'sub'), { recursive: true });
        writeFileSync(safePath.join(dir, tree, name, 'sub', 'a.txt'), 'A');
      }
    }
    for (const name of ['one', 'two']) createSymlink(cap, 'real', safePath.join(dir, 'linked', name), 'dir');

    expect(await hashDirectory(safePath.join(dir, 'linked'))).toBe(await hashDirectory(safePath.join(dir, 'copied')));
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
