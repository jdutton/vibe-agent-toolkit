/**
 * The guarded walk and its probes on the fs primitives (S2): fsBoundary, pathPresent, the followed
 * reads, path-io, the case probe and the absence confirmation count each io operation they make,
 * classified against the root they were given (fsBoundary's roots, a followed read's `within`, the
 * case probe's root) or, with none, against the innermost place-root frame. Their answers are
 * unchanged.
 */

import nodeFs from 'node:fs';

import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { classifyFsFault, everywhere } from '../src/errors/fs-fault.js';
import { probeCaseFolding } from '../src/io/fs/case-rule.js';
import { requireConfirmedAbsent } from '../src/io/fs/confirmed-absent.js';
import { fsBoundary } from '../src/io/fs/fs-boundary.js';
import { followedStatSync, walkedPlaceSync, withPlaceKindSnapshot, withWalkPlaceKindSnapshot } from '../src/io/fs/link-following.js';
import { mkdirSyncReal, mkdirSyncRealAs, normalizedTmpdir } from '../src/io/fs/path-io.js';
import { entryPresentAs, pathPresent } from '../src/io/fs/path-present.js';
import { findConfigFile, findNodeWorkspaceRoot, findProjectRoot, resetProjectRootCaches } from '../src/io/fs/project-utils.js';
import { gitFindRoot } from '../src/io/git/git-root.js';
import type { IoPurpose } from '../src/io/place/purposes.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import { setupAsyncTempDirSuite } from '../src/testing/temp-dir.js';

import { type IoDelta, measuredIo, useCountedTempSuite } from './helpers/io-delta.js';

const suite = setupAsyncTempDirSuite('io-place-fs-boundary');

/** {@link measuredIo} inside `root` as the given root. */
function measuredIn<T>(root: string, run: () => T): { readonly answer: T; readonly delta: IoDelta } {
  return withGivenRoot(root, () => measuredIo(run));
}

/** The place counters a delta moved. */
function placesOf(delta: IoDelta): string[] {
  return Object.keys(delta).filter((counter) => counter.startsWith('io.place.'));
}

/** The operations a delta counted: every io counter but the places and the byte counts. */
function operationsOf(delta: IoDelta): number {
  let sum = 0;
  for (const [counter, moved] of Object.entries(delta)) {
    if (!counter.startsWith('io.place.') && !counter.endsWith('Bytes')) sum += moved;
  }
  return sum;
}

/** Every operation in `delta` touched the root, and nothing outside it was asked. */
function expectAllInsideTheRoot(delta: IoDelta): void {
  expect(placesOf(delta)).toEqual(['io.place.root']);
  expect(delta['io.place.root']).toBe(operationsOf(delta));
}

describe('the guarded walk and its probes count and classify their io (S2)', () => {
  let root = '';
  const at = (relative: string): string => safePath.join(root, relative);

  useCountedTempSuite(suite);
  beforeEach(() => {
    root = suite.getTempDir();
    mkdirSyncReal(at('src/dir'), { recursive: true });
    mkdirSyncReal(at('out'));
    nodeFs.writeFileSync(at('src/dir/file.txt'), 'x');
  });
  afterEach(suite.afterEach);

  it('fsBoundary sides a path inside its root as before, counting its lstats against that root', () => {
    const boundary = fsBoundary({ source: [at('src')], destination: [at('out')] });
    const { answer, delta } = measuredIo(() => boundary.sideOf(at('src/dir/file.txt')));
    expect(answer).toBe('source');
    expect(delta['io.fs.lstat']).toBeGreaterThan(0);
    expectAllInsideTheRoot(delta);
  });

  it('fsBoundary sides a rename refused as absent by its absent source, its lstat counted against that root', () => {
    const from = at('src/gone.txt');
    const to = at('out/landed.txt');
    const refused = (): Error => Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}' -> '${to}'`), { code: 'ENOENT', errno: -2, syscall: 'rename', path: from, dest: to });
    const boundary = fsBoundary({ source: [at('src')], destination: [at('out')] });
    const { answer, delta } = measuredIo(() => boundary.classify(refused(), 'move the file', 'destination'));
    expect(answer).toEqual(classifyFsFault(refused(), { side: 'source', action: 'move the file' }));
    expect(delta['io.fs.lstat']).toBeGreaterThan(0);
    expectAllInsideTheRoot(delta);
  });

  it('pathPresent counts its one lstat and its place', () => {
    const { answer, delta } = measuredIn(root, () => pathPresent(at('src/dir/file.txt'), 'entry', everywhere('source'), 'probe'));
    expect(answer).toBe(true);
    expect(delta).toEqual({ 'io.fs.lstat': 1, 'io.place.root': 1 });
  });

  it('entryPresentAs counts its one lstat at the place its purpose states, there or not', () => {
    const outside = measuredIn(at('src'), () => [entryPresentAs('vatState', at('out'), everywhere('destination')), entryPresentAs('vatState', at('gone'), everywhere('destination'))]);
    expect(outside.answer).toEqual([true, false]);
    expect(outside.delta).toEqual({ 'io.fs.lstat': 2, 'io.place.vatState': 2 });
  });

  it('a followed stat counts its stat against the tree it is crawled in, with no frame open', () => {
    const { answer, delta } = measuredIo(() => followedStatSync(at('src/dir/file.txt'), at('src'))?.isFile());
    expect(answer).toBe(true);
    expect(delta['io.fs.stat']).toBe(1);
    expectAllInsideTheRoot(delta);
  });

  it('a place-kind snapshot makes its root spellings once, as resolvedRootSpellingsOf counts them', () => {
    const { answer, delta } = measuredIo(() => withPlaceKindSnapshot(at('src'), () => 'ran'));
    expect(answer).toBe('ran');
    expect(delta).toEqual({ 'io.fs.realpath': 1, 'io.place.root': 1 });
  });

  it('two brackets over one root, and a walk beneath it outside both, ask one realpath of it between them', () => {
    const { delta } = measuredIo(() => {
      withPlaceKindSnapshot(at('src'), () => 'one bracket');
      withWalkPlaceKindSnapshot(at('src'), () => 'another');
      followedStatSync(at('src/dir/file.txt'), at('src'));
    });
    expect(delta['io.fs.realpath']).toBe(1);
    expectAllInsideTheRoot(delta);
  });

  it('where a file lies is read off the run\'s one walk: a file beside it costs its own look, and the same file none', () => {
    nodeFs.writeFileSync(at('src/dir/beside.txt'), 'x');
    withPlaceKindSnapshot(at('src'), () => {
      const placed = (name: string) => measuredIo(() => walkedPlaceSync(at(name), at('src')));
      expect(placed('src/dir/file.txt').answer).toBe(at('src/dir/file.txt'));
      expect(placed('src/dir/beside.txt').delta).toEqual({ 'io.fs.lstat': 1, 'io.place.root': 1 });
      expect(placed('src/dir/file.txt').delta).toEqual({});
      expect(placed('src/dir/gone.txt').answer).toBeUndefined();
    });
  });

  it('a walk that resolved its root first leaves the bracket after it nothing to ask', () => {
    followedStatSync(at('src/dir/file.txt'), at('src'));
    expect(measuredIo(() => withPlaceKindSnapshot(at('src'), () => 'ran')).delta).toEqual({});
  });

  it('a bracket keeps no failure: over an absent root each asks again, and over the root made since it resolves', () => {
    const later = at('made-later');
    const bracket = (): IoDelta => measuredIo(() => withPlaceKindSnapshot(later, () => 'ran')).delta;
    const absent = bracket();
    expect(absent['io.fs.realpath']).toBeGreaterThan(0);
    expect(bracket()).toEqual(absent);
    mkdirSyncReal(later);
    expect(bracket()).toEqual({ 'io.fs.realpath': 1, 'io.place.root': 1 });
    expect(bracket()).toEqual({});
  });

  it('mkdirSyncReal is an ordinary call: a directory made outside the root counts its mkdir unintended', () => {
    const { answer, delta } = measuredIn(at('src'), () => mkdirSyncReal(at('scratch/deep'), { recursive: true }));
    expect(toForwardSlash(answer).endsWith('/scratch/deep')).toBe(true);
    expect(delta['io.fs.mkdir']).toBe(1);
    expect(delta['io.place.unintended']).toBe(1);
    expect(delta['io.place.purposeMismatch']).toBeUndefined();
  });

  it('mkdirSyncRealAs takes a stated purpose only: with none there is mkdirSyncReal', () => {
    expectTypeOf(mkdirSyncRealAs).parameter(0).toEqualTypeOf<IoPurpose>();
  });

  it('mkdirSyncRealAs states its purpose: the same directory outside the root is not unintended', () => {
    const { answer, delta } = measuredIn(at('src'), () => mkdirSyncRealAs('vatState', at('scratch/deep'), { recursive: true }));
    expect(toForwardSlash(answer).endsWith('/scratch/deep')).toBe(true);
    expect(delta['io.fs.mkdir']).toBe(1);
    expect(delta['io.place.vatState']).toBeGreaterThan(0);
    expect(delta['io.place.unintended']).toBeUndefined();
    expect(delta['io.place.purposeMismatch']).toBeUndefined();
  });

  it("normalizedTmpdir resolves VAT's own temp root: counted vatState, never unintended", () => {
    const { delta } = measuredIn(at('src'), () => normalizedTmpdir());
    expect(delta).toEqual({ 'io.fs.realpath': 1, 'io.place.vatState': 1 });
  });

  it('the case probe lists its root once and counts every probe against that root', () => {
    const { answer, delta } = measuredIo(() => probeCaseFolding(at('src')));
    expect(typeof answer).toBe('boolean');
    expect(delta['io.fs.readdir']).toBe(1);
    expectAllInsideTheRoot(delta);
  });

  it("confirming an absence lists the parent once, counted against the frame's root", () => {
    const missing = at('src/dir/missing.txt');
    const absent = Object.assign(new Error('ENOENT'), { code: 'ENOENT', syscall: 'lstat', path: missing });
    const { delta } = measuredIn(root, () => requireConfirmedAbsent(missing, absent, { action: 'examine the path', path: missing }, { follows: false, sideOf: everywhere('source') }));
    expect(delta).toEqual({ 'io.fs.readdir': 1, 'io.place.root': 1 });
  });

  it('each normalizedTmpdir call resolves the temp directory afresh, as an answer always is', () => {
    const { answer, delta } = measuredIo(() => [normalizedTmpdir(), normalizedTmpdir()]);
    expect(answer[0]).toBe(answer[1]);
    expect(delta['io.fs.realpath']).toBe(2);
  });

  // Each climbs from beneath the root to the filesystem's root, finding nothing on the way (the
  // temp directory holds no project): every probe above the root states its purpose.
  it.each([
    ['gitFindRoot', gitFindRoot],
    ['findProjectRoot', findProjectRoot],
    ['findConfigFile', findConfigFile],
    ['findNodeWorkspaceRoot', findNodeWorkspaceRoot],
  ])('a %s climb above the root counts no unintended place', (_name, climb) => {
    resetProjectRootCaches();
    const { delta } = measuredIn(at('src'), () => climb(at('src/dir')));
    expect(delta['io.place.root']).toBeGreaterThan(0);
    expect(placesOf(delta).filter((place) => place !== 'io.place.root')).not.toEqual([]);
    expect(delta['io.place.unintended']).toBeUndefined();
  });
});
