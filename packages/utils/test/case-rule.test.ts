/**
 * `foldsCase`: the one case probe. Agrees with a probe made here (create `aB`, stat `Ab`), and
 * answers true where it cannot decide.
 */

import { statSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { isPathAbsentError } from '../src/errors/errno-table.js';
import { foldsCase, mkdirSyncReal } from '../src/fs.js';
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

describe('foldsCase', () => {
  // Red seen on a folding disk: a root named `ı` (dotless i) was probed as `I`, which folds to `i`, a name nothing holds, so it answered false.
  it('probes another segment when the last one has no spelling in the other case that is the same name', () => {
    const base = scratch.create();
    const made = safePath.join(base, '\u0131');
    mkdirSyncReal(made);
    expect(foldsCase(made)).toBe(probedFolding(base));
  });

  it('agrees with a probe made in a temp directory', () => {
    const base = scratch.create();
    const made = safePath.join(base, 'aB');
    mkdirSyncReal(made);
    let folds = true;
    try {
      statSync(safePath.join(base, 'Ab'));
    } catch (error) {
      if (!isPathAbsentError(error)) throw error;
      folds = false;
    }
    expect(foldsCase(made)).toBe(folds);
  });

  it('answers true for a path with no cased segment', () => {
    expect(foldsCase('/123/456')).toBe(true);
    expect(foldsCase('/')).toBe(true);
  });

  it('answers a boolean for a real root, and false for a root that does not exist', () => {
    const base = scratch.create();
    const made = safePath.join(base, 'only-here');
    mkdirSyncReal(made);
    expect(typeof foldsCase(made)).toBe('boolean');
    expect(foldsCase(safePath.join(base, 'missing-root'))).toBe(false);
  });
});
