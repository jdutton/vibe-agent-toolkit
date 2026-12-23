/**
 * A root's spellings on a real tree, and what classifying against them costs: an answer
 * (resolvedRootSpellingsOf) makes the named and real spellings with one counted realpath per process
 * and never throws; a given root is classified lexically, plus the real spelling an answer (a bracket,
 * a walk) resolved, never realpathed by counting; `performSync` counts the operation, its place and its
 * intent, where the walk led for a followed call. Integration tier because the point is what
 * realpath says about a symlinked root.
 */

import nodeFs from 'node:fs';
import nodeOs from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VAT_CACHE_DIR_ENV } from '../../src/io/env.js';
import { followedStatSync } from '../../src/io/fs/link-following.js';
import { mkdirSyncReal, normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { classifyPlace, VAT_INSTALL_DIRECTORIES } from '../../src/io/place/classify.js';
import { cacheRootIfDecided, performLookup, performSync, resolvedRootSpellingsOf, resolvedTempRootSpellings, tempRootSpellings, vatStateSpellings } from '../../src/io/place/primitives.js';
import { withGivenRoot, withPlaceRoot } from '../../src/io/place/root-store.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { installFaultFs } from '../../src/testing/fault-fs.js';
import { type HostileTree, hostileTreePerTest } from '../../src/testing/hostile-tree.js';
import { readIoIntent, readWorkCounters, resetWorkCounterState, type WorkCounter } from '../../src/work-counters.js';

const count = (name: WorkCounter): number => readWorkCounters()[name];

/** Make the process's current directory unreadable for the rest of the test: `process.cwd()` throws EACCES. */
function cwdRefused(): void {
  vi.spyOn(process, 'cwd').mockImplementation(() => {
    throw Object.assign(new Error('EACCES: process.cwd failed'), { code: 'EACCES' });
  });
}

/** A node call that does nothing: these tests are about what is counted before it. */
const NOTHING = (): undefined => undefined;

describe('root spellings and place counting', () => {
  const hostile = hostileTreePerTest('place-root-spellings-');
  const tree = (): HostileTree => hostile.tree();
  beforeEach(() => {
    hostile.plant();
    resetWorkCounterState();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetWorkCounterState();
    hostile.clear();
  });

  it('a root named through a link classifies both spellings inside once an answer resolved it', ({ skip }) => {
    const { rootAlias, root } = tree();
    if (rootAlias === null) return skip('host cannot create symlinks');
    const made = resolvedRootSpellingsOf(rootAlias);
    expect(made).toEqual({ spellings: [rootAlias, root], failure: null });
    const given = { root: made.spellings, vatInstall: VAT_INSTALL_DIRECTORIES, vatState: vatStateSpellings };
    expect(classifyPlace(safePath.join(root, 'member'), given)).toEqual({ place: 'root', inside: true });
    expect(classifyPlace(safePath.join(rootAlias, 'member'), given)).toEqual({ place: 'root', inside: true });
    expect(count('io.fs.realpath')).toBe(1);
    expect(count('io.place.root')).toBe(1);
  });

  // Counting does no I/O on a root it has not vetted: on Windows a realpath of a link to
  // \\host\share offers the operator's credentials before any walk could refuse it.
  it('a given root is classified by its named spelling alone: never realpathed to classify it', ({ skip }) => {
    const { rootAlias, member } = tree();
    if (rootAlias === null) return skip('host cannot create symlinks');
    const named = safePath.join(rootAlias, 'member');
    // The state roots' own realpaths (asked for the path outside) are made first.
    vatStateSpellings();
    resetWorkCounterState();
    withGivenRoot(rootAlias, () => {
      for (let index = 0; index < 3; index += 1) performSync('statSync', 'io.fs.stat', named, null, NOTHING);
      withGivenRoot(rootAlias, () => performSync('statSync', 'io.fs.stat', named, null, NOTHING));
      // The real spelling no answer resolved is outside, as far as counting can tell: a known gap.
      performSync('statSync', 'io.fs.stat', member, null, NOTHING);
    });
    expect(count('io.fs.realpath')).toBe(0);
    expect(count('io.place.root')).toBe(4);
    expect(count('io.place.unintended')).toBe(1);
  });

  it('a given root takes the real spelling an answer resolved, a frame already open included, at no I/O of counting\'s own', ({ skip }) => {
    const { rootAlias, root } = tree();
    if (rootAlias === null) return skip('host cannot create symlinks');
    withGivenRoot(rootAlias, () => {
      // The walk starts from the tree's real path, so the kernel's stat is at the real spelling.
      expect(followedStatSync(safePath.join(rootAlias, 'member'), rootAlias)?.isDirectory()).toBe(true);
      expect(count('io.fs.realpath'), "the walk's own").toBe(1);
      performSync('statSync', 'io.fs.stat', safePath.join(rootAlias, 'member'), null, NOTHING);
      performSync('statSync', 'io.fs.stat', safePath.join(root, 'member'), null, NOTHING);
    });
    expect(count('io.fs.realpath')).toBe(1);
    expect(readIoIntent()).toEqual({});
  });

  it('a bracket opened with made spellings resolves nothing again, and a given root of the same tree shares them', () => {
    const made = resolvedRootSpellingsOf(tree().root);
    withPlaceRoot(made, () => {
      performSync('lstatSync', 'io.fs.lstat', tree().member, null, NOTHING);
      withGivenRoot(tree().root, () => performSync('lstatSync', 'io.fs.lstat', tree().member, null, NOTHING));
    });
    expect(count('io.fs.realpath')).toBe(1);
    expect(count('io.fs.lstat')).toBe(2);
  });

  it('a root is resolved once per process, by whichever answer asks first, and never by a given root', () => {
    withGivenRoot(tree().root, () => performSync('lstatSync', 'io.fs.lstat', tree().member, null, NOTHING));
    expect(count('io.fs.realpath')).toBe(0);
    expect(resolvedRootSpellingsOf(tree().root)).toBe(resolvedRootSpellingsOf(tree().root));
    expect(count('io.fs.realpath')).toBe(1);
  });

  it('a missing root yields its named spelling with no throw', () => {
    const missing = safePath.join(tree().root, 'not-there');
    const made = resolvedRootSpellingsOf(missing);
    expect(made.spellings).toEqual([missing]);
    expect(made.failure).toMatchObject({ code: 'ENOENT' });
  });

  it('an answer never keeps a failure: a root absent, then created, resolves on the next ask and a given root shares it', ({ skip }) => {
    const { rootAlias, root } = tree();
    if (rootAlias === null) return skip('host cannot create symlinks');
    const later = safePath.join(rootAlias, 'made-later');
    const resolved = { spellings: [later, safePath.join(root, 'made-later')], failure: null };
    withPlaceRoot(resolvedRootSpellingsOf(rootAlias), () => {
      expect(resolvedRootSpellingsOf(later)).toMatchObject({ spellings: [later], failure: { code: 'ENOENT' } });
      mkdirSyncReal(later);
      expect(resolvedRootSpellingsOf(later)).toEqual(resolved);
      withGivenRoot(later, () => performSync('statSync', 'io.fs.stat', safePath.join(root, 'made-later'), null, NOTHING));
    });
    expect(count('io.place.unintended')).toBe(0);
  });

  it('a temp root kept as a failure for counting is resolved afresh by normalizedTmpdir once it exists', ({ skip }) => {
    const { rootAlias, root } = tree();
    if (rootAlias === null) return skip('host cannot create symlinks');
    const later = safePath.join(rootAlias, 'tmp-made-later');
    vi.spyOn(nodeOs, 'tmpdir').mockReturnValue(later);
    try {
      expect(tempRootSpellings()).toMatchObject({ spellings: [later], failure: { code: 'ENOENT' } });
      const asked = count('io.fs.realpath');
      expect(tempRootSpellings()).toMatchObject({ failure: { code: 'ENOENT' } });
      expect(count('io.fs.realpath'), 'the kept failure, reused by counting').toBe(asked);
      mkdirSyncReal(later);
      expect(toForwardSlash(normalizedTmpdir())).toBe(safePath.join(root, 'tmp-made-later'));
      expect(tempRootSpellings(), 'the success replaced the kept failure').toEqual({ spellings: [later, safePath.join(root, 'tmp-made-later')], failure: null });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('normalizedTmpdir resolves the temp directory afresh on every call: a repointed temp is never answered from a memo', ({ skip }) => {
    const { member, outside } = tree();
    const cap = symlinkCapability() ?? skip();
    const temp = safePath.join(tree().root, 'temp-link');
    createSymlink(cap, member, temp, 'dir');
    vi.spyOn(nodeOs, 'tmpdir').mockReturnValue(temp);
    try {
      expect(toForwardSlash(normalizedTmpdir())).toBe(member);
      nodeFs.unlinkSync(temp);
      createSymlink(cap, outside, temp, 'dir');
      expect(toForwardSlash(normalizedTmpdir())).toBe(outside);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('mkdirSyncReal is an ordinary call: a directory the operator named outside the root counts unintended, never vatState by fiat', () => {
    withGivenRoot(tree().root, () => mkdirSyncReal(safePath.join(tree().outside, 'made')));
    expect(readIoIntent()['mkdirSync']?.unintended.count).toBe(1);
  });

  it("counting's own realpath of a state root is outside the fault harness's trace; an answer's realpath is inside it", () => {
    const temp = mkdirSyncReal(safePath.join(tree().outside, 'traced-temp'));
    vi.spyOn(nodeOs, 'tmpdir').mockReturnValue(temp);
    const session = installFaultFs({ within: temp, faults: [{ op: 'realpath', path: () => true, errno: 'EACCES' }] });
    try {
      expect(tempRootSpellings().failure, 'counting resolved its temp root, untraced').toBeNull();
      expect(session.calls).toEqual([]);
      expect(resolvedTempRootSpellings().failure, "normalizedTmpdir's answer meets the injected refusal").toMatchObject({ code: 'EACCES' });
    } finally {
      session.restore();
      vi.restoreAllMocks();
    }
  });

  it('an absent cache root is asked once: VAT state spellings after it make no second realpath', () => {
    const later = safePath.join(tree().outside, 'cache-made-later');
    vi.stubEnv(VAT_CACHE_DIR_ENV, later);
    vatStateSpellings();
    const asked = count('io.fs.realpath');
    vatStateSpellings();
    expect(count('io.fs.realpath')).toBe(asked);
  });

  it('a given root the process cannot resolve leaves its operations unclassified, never a throw', () => {
    cwdRefused();
    try {
      expect(() => withGivenRoot('relative-root', () => performSync('statSync', 'io.fs.stat', tree().member, null, NOTHING))).not.toThrow();
    } finally {
      vi.restoreAllMocks();
    }
    expect(count('io.place.unclassified')).toBe(1);
  });

  it('a lookup that found nothing, under a given root the process could not resolve, is unclassified, not host', () => {
    cwdRefused();
    try {
      withGivenRoot('relative-root', () => expect(() => performLookup('resolvePackage', 'io.resolve.calls', 'packageResolution', () => { throw new Error('nothing found'); })).toThrow('nothing found'));
    } finally {
      vi.restoreAllMocks();
    }
    expect(count('io.place.unclassified')).toBe(1);
    expect(count('io.place.host')).toBe(0);
  });

  it('classifying a path the process cannot resolve is unclassified, never a throw', () => {
    const given = { root: [tree().root], vatInstall: VAT_INSTALL_DIRECTORIES, vatState: vatStateSpellings };
    cwdRefused();
    try {
      expect(classifyPlace('relative/member', given)).toEqual({ place: 'unclassified', inside: false });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('an ordinary call outside the root counts unintended', () => {
    const secret = safePath.join(tree().victim, 'secret.txt');
    // The state roots' own realpaths count vatState too: make them before measuring.
    vatStateSpellings();
    resetWorkCounterState();
    withGivenRoot(tree().root, () => performSync('readFileSync', 'io.fs.reads', secret, null, NOTHING));
    expect(count('io.fs.reads')).toBe(1);
    expect(count('io.place.unintended')).toBe(1);
    expect(count('io.place.purposeMismatch')).toBe(0);
    // The scratch tree is under the temp root: VAT's state, as far as counting can tell.
    expect(count('io.place.vatState')).toBe(1);
  });

  // Design 2.1, the walked-path rule: a primitive that ran the guarded walk is classified by where
  // the walk led, not by the path it was handed. The in-root link that points out is THE leak.
  it('a followed stat through an in-root link to outside counts where the walk led: unintended, at the victim', ({ skip }) => {
    const { linkOut, root, victim } = tree();
    if (linkOut === null) return skip('host cannot create symlinks');
    expect(followedStatSync(linkOut, root)?.isDirectory()).toBe(true);
    expect(readIoIntent()['statSync']?.unintended).toEqual({ count: 1, paths: [victim] });
  });

  it('a followed stat through an in-root link to inside counts at the root, nothing unintended', ({ skip }) => {
    const { linkIn, root } = tree();
    if (linkIn === null) return skip('host cannot create symlinks');
    expect(followedStatSync(linkIn, root)?.isDirectory()).toBe(true);
    expect(readIoIntent()['statSync']).toBeUndefined();
  });

  it('a purpose call outside its places counts purposeMismatch, never unintended', () => {
    const secret = safePath.join(tree().victim, 'secret.txt');
    withGivenRoot(tree().root, () => {
      performSync('readFileSync', 'io.fs.reads', secret, 'claudeSettings', NOTHING);
      performSync('readFileSync', 'io.fs.reads', secret, 'vatState', NOTHING);
      // Inside the root a purpose call is never a mismatch.
      performSync('readFileSync', 'io.fs.reads', tree().member, 'claudeSettings', NOTHING);
    });
    expect(count('io.place.purposeMismatch')).toBe(1);
    expect(count('io.place.unintended')).toBe(0);
  });

  it('with no root an operation is unclassified and notes no intent', () => {
    performSync('statSync', 'io.fs.stat', tree().member, null, NOTHING);
    expect(count('io.place.unclassified')).toBe(1);
    expect(count('io.place.unintended')).toBe(0);
    expect(readIoIntent()).toEqual({});
  });
});

describe('cacheRootIfDecided', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetWorkCounterState();
  });

  it('is VAT_CACHE_DIR resolved against cwd, and makes no realpath of its own', () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, 'some-relative-cache');
    resetWorkCounterState();
    expect(cacheRootIfDecided()).toBe(safePath.resolve('some-relative-cache'));
    expect(count('io.fs.realpath')).toBe(0);
  });

  it('the state roots are resolved once per input, their realpaths counted as vatState', () => {
    // Real directories: a root that resolves is kept; one that does not is asked again (above).
    const caches = nodeFs.mkdtempSync(safePath.join(normalizedTmpdir(), 'place-state-roots-'));
    try {
      const cache = safePath.join(caches, 'another-cache');
      const third = safePath.join(caches, 'a-third-cache');
      mkdirSyncReal(cache);
      mkdirSyncReal(third);
      vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
      resetWorkCounterState();
      const first = vatStateSpellings();
      const made = count('io.fs.realpath');
      expect(made).toBeGreaterThanOrEqual(1);
      expect(count('io.place.vatState')).toBe(made);
      expect(vatStateSpellings()).toBe(first);
      expect(count('io.fs.realpath')).toBe(made);
      expect(first).toContain(cache);
      // A changed input makes them again, with no reset.
      vi.stubEnv(VAT_CACHE_DIR_ENV, third);
      expect(vatStateSpellings()).toContain(third);
      expect(count('io.fs.realpath')).toBeGreaterThan(made);
    } finally {
      nodeFs.rmSync(caches, { recursive: true, force: true });
    }
  });

  it('the model directory is VAT state, named as the home directory is and never resolved', () => {
    const home = safePath.resolve('/a-home-that-is-not-there');
    const homedir = vi.spyOn(nodeOs, 'homedir').mockReturnValue(home);
    try {
      vatStateSpellings();
      resetWorkCounterState();
      const given = { root: [safePath.resolve('/a-root')], vatInstall: VAT_INSTALL_DIRECTORIES, vatState: vatStateSpellings };
      const placeOf = (...under: string[]): string => classifyPlace(safePath.join(home, ...under), given).place;
      expect([placeOf('.cache', 'vat-onnx-models', 'm', 'vocab.txt'), placeOf('.cache', 'other')]).toEqual(['vatState', 'host']);
      homedir.mockImplementation(() => {
        throw Object.assign(new Error('A system error occurred: uv_os_homedir returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' });
      });
      expect(placeOf('.cache', 'vat-onnx-models')).toBe('host');
      expect(count('io.fs.realpath')).toBe(0);
    } finally {
      homedir.mockRestore();
    }
  });

  it('is null, never a throw, when a relative VAT_CACHE_DIR cannot be resolved', () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, 'some-relative-cache');
    cwdRefused();
    try {
      expect(cacheRootIfDecided()).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('is under the temp root when VAT_CACHE_DIR is empty, and never throws in a test process', () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, '');
    const root = cacheRootIfDecided();
    expect(root).not.toBeNull();
    expect(root?.endsWith('/.vat-cache')).toBe(true);
  });
});
