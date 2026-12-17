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

describe('foldsCase', () => {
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
