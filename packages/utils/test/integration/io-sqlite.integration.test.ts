/**
 * The SQLite primitives on a database in a file: the same answers and counters timed and untimed, the
 * file's place in both, and a refused open. The wrapping itself is proven in memory by `../io-sqlite.test.ts`.
 */

import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { resolvedRootSpellingsOf, vatStateSpellings } from '../../src/io/place/primitives.js';
import { withPlaceRoot } from '../../src/io/place/root-store.js';
import { safePath } from '../../src/path-core.js';
import { openDatabase } from '../../src/sqlite.js';
import { hostileTreePerTest } from '../../src/testing/hostile-tree.js';
import { ioDeltaSinceReset } from '../helpers/io-delta.js';
import { expectSameTimedAndUntimed, failure, ownMethods, resetTimed, statementRows, used } from '../helpers/sqlite-use.js';

const hostile = hostileTreePerTest('io-sqlite-');

beforeEach(() => {
  hostile.plant();
});
afterEach(() => {
  resetTimed(false);
  hostile.clear();
});

/** Run `work` from a reset, inside the tree's root, timed or not. */
async function counted<T>(timed: boolean, work: () => T): Promise<T> {
  const made = resolvedRootSpellingsOf(hostile.tree().root);
  vatStateSpellings();
  resetTimed(timed);
  return await withPlaceRoot(made, async () => await Promise.resolve(work()));
}

const openFile = (): DatabaseSync => openDatabase('vatState', safePath.join(hostile.tree().root, 'a.db'));

it('gives the same rows, errors and counters timed and untimed, and as Node gives them', async () => {
  await expectSameTimedAndUntimed((timed) => {
    hostile.clear();
    hostile.plant();
    return counted(timed, () => used(openFile()));
  });
});

it('is Node\'s own object, untouched, when io is not timed', async () => {
  const database = await counted(false, openFile);
  expect(ownMethods(database)).toEqual([]);
  database.close();
});

it('a file\'s statements are timed where the file was opened', async () => {
  await counted(true, () => {
    const database = openFile();
    database.exec('CREATE TABLE t (id INTEGER)');
    database.close();
  });
  expect(statementRows()).toEqual([{ op: 'sqlite statement', place: 'root', mode: 'sync', calls: 1 }]);
  expect(ioDeltaSinceReset()).toEqual({ 'io.sqlite.opens': 1, 'io.place.root': 1 });
});

it('an open that is refused is counted, and says what SQLite says', async () => {
  const at = safePath.join(hostile.tree().root, 'no-directory', 'a.db');
  const refused = await counted(false, () => failure(() => openDatabase('vatState', at)));
  expect(refused).toEqual(failure(() => new DatabaseSync(at)));
  expect(ioDeltaSinceReset()).toEqual({ 'io.sqlite.opens': 1, 'io.place.root': 1 });
});
