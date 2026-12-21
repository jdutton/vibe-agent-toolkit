/**
 * `foldsCase`: the one case probe. It asks the root's own tree (an entry inside it, in the other case),
 * agrees with a probe made here (create `aB`, stat `Ab`), and answers the platform default where it cannot decide.
 */

import { statSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { isPathAbsentError } from '../src/errors/errno-table.js';
import { type CaseProbeDisk, probeCaseFolding } from '../src/io/fs/case-rule.js';
import { foldsCase, mkdirSyncReal } from '../src/io.js';
import { safePath } from '../src/path-core.js';
import { tempDirTracker } from '../src/testing/temp-dir.js';

const scratch = tempDirTracker('case-rule-');
afterAll(() => scratch.cleanupAll());

/** @returns Whether the disk under `base` folds case, by an independent probe: make `aB`, stat `Ab` */
function probedFolding(base: string): boolean {
  mkdirSyncReal(safePath.join(base, 'aB'));
  try {
    statSync(safePath.join(base, 'Ab'));
    return true;
  } catch (error) {
    if (!isPathAbsentError(error)) throw error;
    return false;
  }
}

/** The platform default an undecided probe answers. */
const PLATFORM_DEFAULT = process.platform === 'win32' || process.platform === 'darwin';

/** A fake disk: the entry names of each directory, and the identity of each path a spelling names. */
function fakeDisk(entries: readonly string[], identities: Readonly<Record<string, number>>): CaseProbeDisk {
  return {
    entries: () => entries,
    identity: (path) => (identities[path] === undefined ? undefined : { dev: 1n, ino: BigInt(identities[path]) }),
  };
}

describe('foldsCase', () => {
  // The probe asks inside the root, so a parent that folds says nothing: here `/mnt/HOST` is one folder in
  // either spelling, but the root's own `Src` is not `src`.
  it('answers from the root\'s own tree when the parent folds and the root does not', () => {
    const disk = fakeDisk(['Src'], { '/mnt/HOST/vol/Src': 7 });
    expect(probeCaseFolding('/mnt/HOST/vol', disk)).toBe(false);
    expect(foldsCase('/mnt/HOST/vol', disk)).toBe(false);
  });

  it('answers from the root\'s own tree when the root folds and its parent does not', () => {
    const disk = fakeDisk(['Src'], { '/mnt/host/vol/Src': 7, '/mnt/host/vol/SRC': 7 });
    expect(probeCaseFolding('/mnt/host/vol', disk)).toBe(true);
    expect(foldsCase('/mnt/host/vol', disk)).toBe(true);
  });

  it('skips an entry with no spelling in the other case that is the same name, and probes the next', () => {
    const disk = fakeDisk(['\u0131', '123', 'Src'], { '/r/\u0131': 1, '/r/123': 2, '/r/Src': 3, '/r/SRC': 3 });
    expect(probeCaseFolding('/r', disk)).toBe(true);
  });

  // A volume mounted over `node_modules` is another disk: its entry's inode says nothing about the root's.
  it('skips an entry on another device than the root, and answers from the next', () => {
    const device = new Map<string, bigint>([['/r', 1n], ['/r/Mounted', 9n], ['/r/MOUNTED', 4n], ['/r/Src', 1n], ['/r/SRC', 1n]]);
    const inode = new Map<string, bigint>([['/r', 2n], ['/r/Mounted', 5n], ['/r/MOUNTED', 6n], ['/r/Src', 7n], ['/r/SRC', 7n]]);
    const disk: CaseProbeDisk = {
      entries: () => ['Mounted', 'Src'],
      identity: (path) => (device.has(path) ? { dev: device.get(path) as bigint, ino: inode.get(path) as bigint } : undefined),
    };
    expect(probeCaseFolding('/r', disk)).toBe(true);
  });

  it('is undecided when every flippable entry is on another device', () => {
    const disk: CaseProbeDisk = {
      entries: () => ['Mounted'],
      identity: (path) => (path === '/r' ? { dev: 1n, ino: 2n } : { dev: 9n, ino: 5n }),
    };
    expect(probeCaseFolding('/r', disk)).toBeUndefined();
  });

  it('is undecided with no flippable entry, an inode of 0, or a refused stat, and answers the platform default', () => {
    const empty = fakeDisk(['123', '.'], {});
    expect(probeCaseFolding('/r', empty)).toBeUndefined();
    expect(foldsCase('/r', empty)).toBe(PLATFORM_DEFAULT);
    const zero = fakeDisk(['Src'], { '/r/Src': 0, '/r/SRC': 0 });
    expect(probeCaseFolding('/r', zero)).toBeUndefined();
    expect(foldsCase('/r', zero)).toBe(PLATFORM_DEFAULT);
    const refused: CaseProbeDisk = { entries: () => ['Src'], identity: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
    expect(probeCaseFolding('/r', refused)).toBeUndefined();
  });

  it('agrees with a probe made in a temp directory', () => {
    const base = scratch.create();
    const folds = probedFolding(base);
    expect(foldsCase(base)).toBe(folds);
    expect(probeCaseFolding(base)).toBe(folds);
  });

  it('is undecided for an existing root holding nothing to flip, and false for a root that does not exist', () => {
    const base = scratch.create();
    expect(probeCaseFolding(base)).toBeUndefined();
    expect(foldsCase(base)).toBe(PLATFORM_DEFAULT);
    expect(foldsCase(safePath.join(base, 'missing-root'))).toBe(false);
  });
});
