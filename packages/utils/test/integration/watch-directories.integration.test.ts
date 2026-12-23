/**
 * `watchDirectories` over a real tree, with the system's own events; and over a stand-in for `node:fs`'s
 * watch, whose events the test sends itself and whose settling time it passes itself. No test waits for
 * time to pass. Over the real tree each lets the look that follows a new watch go by first, so only an
 * event can bring the look it waits for, and then saves again until that look comes, since macOS begins
 * a watch when it gets to it. A slow machine is only slower.
 *
 * On macOS the real tree is watched both ways, whole and a directory at a time as Linux does.
 */

import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import nodeFs, { type BigIntStats, chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fsFaultOf } from '../../src/errors/errno-table.js';
import { filePatternReach } from '../../src/expand.js';
import { mkdirSyncReal, normalizePath } from '../../src/io/fs/path-io.js';
import { existsSync } from '../../src/io/fs/primitives.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { type DirectoriesWatch, watchDirectories } from '../../src/io/fs/watch.js';
import { currentRootSpellings } from '../../src/io/place/root-store.js';
import { safePath } from '../../src/path-core.js';
import { CANNOT_DENY_READS } from '../../src/testing/platform-gates.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';
import { ioDeltaOf } from '../helpers/io-delta.js';

const capability = symlinkCapability();

/** A root reached through `link`, which leads to `target`; `below` is what follows the link in its path. */
interface LinkedRoot {
  readonly link: string;
  readonly target: string;
  readonly below: string;
}

const LINKED_ROOTS: [string, LinkedRoot][] = [
  ['through a linked directory', { link: 'current', target: 'rel', below: 'docs' }],
  ['by a link', { link: 'docs', target: 'build', below: '' }],
];

const scratch = tempDirTracker('watch-directories-');
const running: DirectoriesWatch[] = [];
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let root: string;
const at = (...names: string[]): string => safePath.join(root, ...names);
const realOf = (path: string): string => normalizePath(path, { within: path });

/** Watch as this system does. */
const watchAs = (system: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value: system });
};

beforeEach(() => {
  root = safePath.join(scratch.create(), 'tree');
  mkdirSyncReal(root);
});
afterEach(() => {
  for (const watch of running.splice(0)) watch.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', platform);
  scratch.cleanupAll();
});

interface Looks {
  readonly watch: DirectoriesWatch;
  /** Each directory told of, with the error's code. */
  readonly unwatched: string[];
  readonly count: () => number;
  /** Wait for a look, from now on, at which `seen` holds. */
  readonly until: (seen: () => boolean) => Promise<void>;
}

/** Watch, each look testing what the test waits for. */
async function looksAt(directory = root, each: () => Promise<void> = async () => undefined, concerns = (_path: string): boolean => true): Promise<Looks> {
  const waiting = new Set<{ seen: () => boolean; done: () => void }>();
  const unwatched: string[] = [];
  let count = 0;
  const watch = await watchDirectories(directory, {
    concerns,
    onChange: async () => {
      count += 1;
      await each();
      for (const wait of waiting) {
        if (!wait.seen()) continue;
        waiting.delete(wait);
        wait.done();
      }
    },
    onUnwatched: (path, error) => unwatched.push(`${path} ${fsFaultOf(error)?.errno ?? String(error)}`),
  });
  running.push(watch);
  return {
    watch,
    unwatched,
    count: () => count,
    until: (seen) =>
      new Promise<void>((done) => {
        waiting.add({ seen, done });
      }),
  };
}

/** Watch a real tree, up to the end of the look that follows its new watches: the next needs an event. */
async function restingLooksAt(directory = root): Promise<Looks> {
  const looks = await looksAt(directory);
  await looks.until(() => looks.count() === 2);
  await new Promise((resolve) => setImmediate(resolve));
  return looks;
}

/** The text of `path`, or `undefined` while there is none. */
function textOf(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** Do `change`. On Windows a deleted name lingers while a handle on it is open, and refuses: it is done again later. */
function attempt(change: () => void): void {
  try {
    change();
  } catch (error: unknown) {
    if (process.platform !== 'win32' || fsFaultOf(error) === undefined) throw error;
  }
}

/** Do `change`, again and again, until a look sees `path` say `text`. */
async function seenAfter(looks: Looks, change: () => void, path: string, text: string | undefined): Promise<void> {
  let seen = false;
  const look = looks.until(() => textOf(path) === text).then(() => (seen = true));
  // The watch leaves `running` when the test is over, so a look that never comes leaves nothing behind.
  while (!seen && running.includes(looks.watch)) {
    attempt(change);
    await Promise.race([look, new Promise((resolve) => setTimeout(resolve, 20))]);
  }
}

/** Delete `directory`, up to the end of the look that follows the watch now made above it: the next needs an event. */
async function goneAfter(looks: Looks, directory: string, path: string): Promise<void> {
  await seenAfter(looks, () => rmSync(directory, { recursive: true, force: true }), path, undefined);
  await looks.until(() => true);
  await new Promise((resolve) => setImmediate(resolve));
}

const REAL_WAYS: readonly NodeJS.Platform[] = process.platform === 'darwin' ? ['darwin', 'linux'] : [process.platform];

describe.each(REAL_WAYS)('watchDirectories over a real tree, as on %s', (system) => {
  beforeEach(() => watchAs(system));

  it('sees a file saved twice by a rename, each save on its own', async () => {
    writeFileSync(at('a.md'), 'one');
    const looks = await restingLooksAt();
    for (const text of ['two', 'three']) {
      await seenAfter(looks, () => {
        writeFileSync(at('a.tmp'), text);
        renameSync(at('a.tmp'), at('a.md'));
      }, at('a.md'), text);
    }
    expect(looks.unwatched).toEqual([]);
  });

  it('sees a file added, then changed, in a directory that was there from the start', async () => {
    mkdirSyncReal(at('sub', 'deep'), { recursive: true });
    const looks = await restingLooksAt();
    for (const text of ['one', 'two']) await seenAfter(looks, () => writeFileSync(at('sub', 'deep', 'b.md'), text), at('sub', 'deep', 'b.md'), text);
    expect(looks.unwatched).toEqual([]);
  });

  it('sees a file changed in a directory made after the start, however deep', async () => {
    const looks = await restingLooksAt();
    for (const text of ['one', 'two']) {
      await seenAfter(looks, () => {
        mkdirSyncReal(at('new', 'deep'), { recursive: true });
        writeFileSync(at('new', 'deep', 'b.md'), text);
      }, at('new', 'deep', 'b.md'), text);
    }
    expect(looks.unwatched).toEqual([]);
  });

  it('waits for a root that is deleted, then made again', async () => {
    writeFileSync(at('a.md'), 'one');
    const looks = await restingLooksAt();
    await goneAfter(looks, root, at('a.md'));
    for (const text of ['two', 'three']) {
      await seenAfter(looks, () => {
        mkdirSyncReal(root, { recursive: true });
        writeFileSync(at('a.md'), text);
      }, at('a.md'), text);
    }
    expect(looks.count()).toBeGreaterThan(4);
  });

  it('waits for a root that is not there yet, two directories down', async () => {
    const later = at('not', 'yet');
    const file = safePath.join(later, 'a.md');
    const looks = await restingLooksAt(later);
    for (const text of ['one', 'two']) {
      await seenAfter(looks, () => {
        mkdirSyncReal(later, { recursive: true });
        writeFileSync(file, text);
      }, file, text);
    }
    expect(looks.unwatched).toEqual([]);
  });

  it.skipIf(capability === null).each(LINKED_ROOTS)('sees a root reached %s deleted, made again, then changed', async (_what, linked) => {
    const real = safePath.join(at(linked.target), linked.below);
    mkdirSyncReal(real, { recursive: true });
    const given = linkedRoot(linked);
    const looks = await restingLooksAt(given);
    const file = safePath.join(given, 'a.md');
    await seenAfter(looks, () => writeFileSync(file, 'one'), file, 'one');
    await goneAfter(looks, real, file);
    for (const text of ['two', 'three']) {
      await seenAfter(looks, () => {
        mkdirSyncReal(real, { recursive: true });
        writeFileSync(file, text);
      }, file, text);
    }
    expect(looks.unwatched).toEqual([]);
  });
});

function linkTo(target: string, link: string): void {
  if (capability === null) throw new Error('this host makes no links: skip the test');
  createSymlink(capability, at(target), at(link), 'junction');
}

/** Make the link, and answer the path through it. */
function linkedRoot({ link, target, below }: LinkedRoot): string {
  linkTo(target, link);
  return safePath.join(at(link), below);
}

interface StandInWatches {
  /** The directory of each watch made, in order, `/**` after one that is recursive. */
  readonly made: string[];
  /** The directories watched now. */
  readonly open: () => string[];
  /** The error the system refuses to watch a directory with, by directory. */
  readonly refused: Map<string, Error>;
  /** Called as a watch is asked for, before it is made. */
  before: (path: string) => void;
  /** Send an event at `name` in `path`, as the system would. */
  readonly send: (path: string, name: string | null) => void;
  /** End the watch on `path`, as the system would. */
  readonly fail: (path: string) => void;
}

/** What `fs.watch` throws, or emits. */
function watchError(code: string, errno: number): Error {
  return Object.assign(new Error(`${code}: refused, watch`), { code, errno, syscall: 'watch' });
}

/** Stands for `node:fs`'s watch: no system event, and no handle that would keep a deleted name on Windows. */
function standInWatches(): StandInWatches {
  const open: { path: string; changed: (event: string, name: string | null) => void; watcher: EventEmitter }[] = [];
  const last = (path: string): (typeof open)[number] => {
    const found = open.findLast((one) => one.path === path);
    if (found === undefined) throw new Error(`nothing watches ${path}`);
    return found;
  };
  const drop = (watcher: EventEmitter): void => {
    const index = open.findIndex((one) => one.watcher === watcher);
    if (index !== -1) open.splice(index, 1);
  };
  const watches: StandInWatches = {
    made: [],
    open: () => open.map((one) => one.path),
    refused: new Map(),
    before: () => undefined,
    send: (path, name) => last(path).changed('change', name),
    fail: (path) => {
      const { watcher } = last(path);
      drop(watcher);
      watcher.emit('error', watchError('EMFILE', -24));
    },
  };
  const watch = (path: string, { recursive }: { recursive: boolean }, changed: (event: string, name: string | null) => void): EventEmitter => {
    watches.before(path);
    const refusal = watches.refused.get(path) ?? (existsSync(path) ? undefined : watchError('ENOENT', -2));
    if (refusal !== undefined) throw refusal;
    const watcher = Object.assign(new EventEmitter(), { close: () => drop(watcher) });
    watches.made.push(recursive ? `${path}/**` : path);
    // The system's events arrive in the context the watch was asked for in.
    open.push({ path, changed: AsyncResource.bind(changed), watcher });
    return watcher;
  };
  vi.spyOn(nodeFs, 'watch').mockImplementation(watch as unknown as typeof nodeFs.watch);
  return watches;
}

/** Let the settling time pass, and the looks it brings finish. */
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(100);
};

/** Nothing is left that would bring a look. */
const expectRest = (): void => expect(vi.getTimerCount()).toBe(0);

/** Watch, and let the look that follows the new watches go by. */
async function settledLooksAt(...options: Parameters<typeof looksAt>): Promise<Looks> {
  const looks = await looksAt(...options);
  await settle();
  expect(looks.count()).toBe(2);
  expectRest();
  return looks;
}

describe('watchDirectories, event by event', () => {
  let watches: StandInWatches;
  let here: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    watches = standInWatches();
    here = realOf(root);
  });

  it.each(['darwin', 'win32'] as const)('watches the whole tree in one counted watch on %s, and lists nothing', async (system) => {
    watchAs(system);
    mkdirSyncReal(at('a', 'b'), { recursive: true });
    const delta = await ioDeltaOf(() => looksAt());
    expect(watches.made).toEqual([`${here}/**`]);
    expect(delta['io.fs.watch']).toBe(1);
    expect(delta['io.fs.readdir']).toBeUndefined();
  });

  it('watches each directory the caller cares about on Linux, all in the tree it was given', async () => {
    watchAs('linux');
    for (const directory of ['docs/a', 'node_modules/x', '.git/objects']) mkdirSyncReal(at(directory), { recursive: true });
    const concerns = filePatternReach('docs/**/*.md', { directory: root, dotFiles: false });
    const delta = await ioDeltaOf(() => looksAt(root, undefined, concerns));
    expect(watches.made).toEqual([here, `${here}/docs`, `${here}/docs/a`]);
    expect(delta['io.fs.watch']).toBe(3);
    const operations = Object.entries(delta).filter(([name]) => name.startsWith('io.fs.'));
    const places = Object.entries(delta).filter(([name]) => name.startsWith('io.place.'));
    expect(places).toEqual([['io.place.root', operations.reduce((sum, [, count]) => sum + count, 0)]]);
  });

  it.each(['darwin', 'win32', 'linux'] as const)('looks for an event about what the caller cares about, and for no other, on %s', async (system) => {
    watchAs(system);
    mkdirSyncReal(at('docs'));
    const asked: string[] = [];
    const looks = await settledLooksAt(root, undefined, (path) => {
      asked.push(path);
      return ['docs', 'docs/a.md'].includes(path);
    });
    asked.length = 0;
    watches.send(here, 'other');
    expectRest();
    expect(asked).toEqual(['other']);
    if (system === 'linux') watches.send(`${here}/docs`, 'a.md');
    else watches.send(here, safePath.join('docs', 'a.md'));
    expect(asked).toEqual(['other', 'docs/a.md']);
    await settle();
    expect(looks.count()).toBe(3);
  });

  it.each([['with no name', () => null], ['about the directory itself', () => 'tree']])('looks for an event %s, whatever the caller cares about', async (_what, name) => {
    const looks = await settledLooksAt(root, undefined, () => false);
    watches.send(here, name());
    await settle();
    expect(looks.count()).toBe(3);
  });

  it('does not enter a linked directory', async (ctx) => {
    if (capability === null) return ctx.skip('this process may not make a link');
    watchAs('linux');
    createSymlink(capability, scratch.create(), at('linked'), 'dir');
    await looksAt();
    expect(watches.made).toEqual([here]);
  });

  it('never runs two looks at once, and makes one more for any number of events during one', async () => {
    let inside = 0;
    let most = 0;
    const held = { until: Promise.resolve() };
    const looks = await settledLooksAt(root, async () => {
      inside += 1;
      most = Math.max(most, inside);
      await held.until;
      inside -= 1;
    });
    const release = Promise.withResolvers<void>();
    held.until = release.promise;
    watches.send(here, 'a');
    await settle();
    expect(looks.count()).toBe(3);
    watches.send(here, 'b');
    watches.send(here, 'c');
    expectRest();
    release.resolve();
    await settle();
    await settle();
    expect(looks.count()).toBe(4);
    expect(most).toBe(1);
    expectRest();
  });

  it('makes one look of a burst, counted from its first event', async () => {
    const looks = await settledLooksAt();
    watches.send(here, 'a');
    await vi.advanceTimersByTimeAsync(60);
    watches.send(here, 'b');
    await vi.advanceTimersByTimeAsync(40);
    expect(looks.count()).toBe(3);
    expectRest();
  });

  it('watches a directory that was deleted and made again, not the one that is gone', async () => {
    watchAs('linux');
    mkdirSyncReal(at('sub'));
    await settledLooksAt();
    // Made beside the old one first, so the two are never one inode reused.
    mkdirSyncReal(at('next'));
    rmSync(at('sub'), { recursive: true });
    renameSync(at('next'), at('sub'));
    watches.send(here, 'sub');
    await settle();
    expect(watches.made).toEqual([here, `${here}/sub`, `${here}/sub`]);
    expect(watches.open()).toEqual([here, `${here}/sub`]);
  });

  it('looks from where the caller asked, not from inside the watch', async () => {
    const roots: unknown[] = [];
    await settledLooksAt(root, async () => {
      roots.push(currentRootSpellings());
    });
    watches.send(here, 'a');
    await settle();
    expect(roots).toEqual([null, null, null]);
  });

  it('says why the system stopped watching a directory, and never tries that one again', async () => {
    watchAs('linux');
    mkdirSyncReal(at('sub'));
    const looks = await settledLooksAt();
    watches.fail(`${here}/sub`);
    await settle();
    expect(looks.count()).toBe(3);
    expect(looks.unwatched).toEqual([`${here}/sub EMFILE`]);
    expectRest();
    watches.send(here, 'a');
    await settle();
    expect(looks.unwatched).toHaveLength(1);
    expect(watches.made).toEqual([here, `${here}/sub`]);
  });

  it.each(['darwin', 'linux'] as const)('ends, saying why, when the system stops watching a root that is there (%s)', async (system) => {
    watchAs(system);
    const looks = await settledLooksAt();
    const ended = expect(looks.watch.ended).rejects.toThrow(`${here} cannot be watched: EMFILE: refused, watch`);
    watches.fail(here);
    await settle();
    await ended;
    expect(looks.unwatched).toEqual([`${here} EMFILE`]);
    expect(looks.count()).toBe(2);
    expect(watches.open()).toEqual([]);
    expectRest();
  });

  it('waits above a root that is gone when the system ends its watch, and says nothing', async () => {
    const looks = await settledLooksAt();
    rmSync(root, { recursive: true });
    watches.fail(here);
    await settle();
    expect(watches.open()).toEqual([realOf(safePath.join(root, '..'))]);
    await settle();
    expectRest();
    mkdirSyncReal(root);
    watches.send(realOf(safePath.join(root, '..')), 'unrelated');
    expectRest();
    watches.send(realOf(safePath.join(root, '..')), 'TREE');
    await settle();
    expect(watches.open()).toEqual([here]);
    expect(looks.unwatched).toEqual([]);
  });

  it('waits above a root that goes between being found and being watched', async () => {
    watches.before = (path) => {
      if (path === here) rmSync(root, { recursive: true, force: true });
    };
    const looks = await looksAt();
    expect(watches.open()).toEqual([realOf(safePath.join(root, '..'))]);
    expect(looks.unwatched).toEqual([]);
  });

  it.skipIf(capability === null)('watches a linked root where it really is, and tells of what lies below it', async () => {
    watchAs('linux');
    mkdirSyncReal(at('build', 'sub'), { recursive: true });
    const asked = new Set<string>();
    const looks = await settledLooksAt(linkedRoot({ link: 'docs', target: 'build', below: '' }), undefined, (path) => {
      asked.add(path);
      return true;
    });
    expect(watches.made).toEqual([`${here}/build`, `${here}/build/sub`]);
    watches.send(`${here}/build/sub`, 'a.md');
    await settle();
    expect(looks.count()).toBe(3);
    expect([...asked]).toEqual(['sub', 'sub/a.md']);
  });

  it.skipIf(capability === null).each(LINKED_ROOTS)('waits for a root reached %s where it will really be', async (_what, linked) => {
    if (linked.below !== '') mkdirSyncReal(at(linked.target));
    const above = linked.below === '' ? here : `${here}/${linked.target}`;
    const looks = await settledLooksAt(linkedRoot(linked));
    expect(watches.open()).toEqual([above]);
    const real = safePath.join(at(linked.target), linked.below);
    mkdirSyncReal(real);
    watches.send(above, linked.below === '' ? linked.target : linked.below);
    await settle();
    expect(watches.open()).toEqual([realOf(real)]);
    expect(looks.unwatched).toEqual([]);
  });

  it.skipIf(capability === null)('names a root that is a link to itself, and waits for another', async () => {
    linkTo('loop', 'loop');
    const looks = await settledLooksAt(at('loop'));
    expect(looks.unwatched).toEqual([`${at('loop')} ELOOP`]);
    expect(watches.open()).toEqual([here]);
  });

  it('names each directory above a missing root that the system will not watch', async () => {
    mkdirSyncReal(at('a', 'b'), { recursive: true });
    watches.refused.set(`${here}/a/b`, watchError('EACCES', -13)).set(`${here}/a`, watchError('EACCES', -13));
    const looks = await settledLooksAt(at('a', 'b', 'missing'));
    expect(looks.unwatched).toEqual([`${here}/a/b EACCES`, `${here}/a EACCES`]);
    expect(watches.open()).toEqual([here]);
  });

  it('names a directory again when it is refused again', async () => {
    watchAs('linux');
    mkdirSyncReal(at('full'));
    const full = `${here}/full`;
    const refusal = watchError('ENOSPC', -28);
    watches.refused.set(full, refusal);
    const looks = await settledLooksAt();
    watches.refused.clear();
    watches.send(here, 'a');
    await settle();
    expect(watches.open()).toEqual([here, full]);
    rmSync(at('full'), { recursive: true });
    watches.send(here, 'a');
    await settle();
    mkdirSyncReal(at('full'));
    watches.refused.set(full, refusal);
    watches.send(here, 'a');
    await settle();
    expect(looks.unwatched).toEqual([`${full} ENOSPC`, `${full} ENOSPC`]);
  });

  it('watches a directory made again with the number of the one that is gone', async () => {
    watchAs('linux');
    mkdirSyncReal(at('sub'));
    await settledLooksAt();
    // Linux gives a new directory the number of one just deleted: only the time it was made differs.
    const real = nodeFs.lstatSync.bind(nodeFs) as (...args: unknown[]) => BigIntStats;
    const madeAgain = (path: string, ...rest: unknown[]): BigIntStats => {
      const stats = real(path, ...rest);
      return path === `${here}/sub` ? Object.assign(stats, { birthtimeNs: stats.birthtimeNs + 1n }) : stats;
    };
    vi.spyOn(nodeFs, 'lstatSync').mockImplementation(madeAgain as unknown as typeof nodeFs.lstatSync);
    watches.send(here, 'sub');
    await settle();
    expect(watches.made).toEqual([here, `${here}/sub`, `${here}/sub`]);
  });

  it('names a directory the system will not watch once, watches the rest, and picks it up when it can', async () => {
    watchAs('linux');
    mkdirSyncReal(at('full'));
    const full = `${here}/full`;
    watches.refused.set(full, watchError('ENOSPC', -28));
    const looks = await settledLooksAt();
    watches.send(here, 'a');
    await settle();
    expect(looks.unwatched).toEqual([`${full} ENOSPC`]);
    watches.refused.clear();
    watches.send(here, 'a');
    await settle();
    expect(watches.open()).toEqual([here, full]);
    expect(looks.unwatched).toHaveLength(1);
  });

  it.skipIf(CANNOT_DENY_READS)('names a directory it may not list, and watches the rest', async () => {
    watchAs('linux');
    mkdirSyncReal(at('closed'));
    mkdirSyncReal(at('open'));
    chmodSync(at('closed'), 0o000);
    try {
      const looks = await settledLooksAt();
      expect(looks.unwatched).toEqual([`${here}/closed EACCES`]);
      expect(watches.open()).toEqual([here, `${here}/open`]);
    } finally {
      chmodSync(at('closed'), 0o755);
    }
  });

  it('throws, saying why, when no directory at all can be watched', async () => {
    const refusal = watchError('EMFILE', -24);
    watches.before = () => {
      throw refusal;
    };
    await expect(looksAt()).rejects.toMatchObject({ message: `${here} cannot be watched: EMFILE: refused, watch`, cause: refusal });
  });

  it('throws a defect as it is, never as a directory that cannot be watched', async () => {
    const defect = new TypeError('a defect');
    watches.before = () => {
      throw defect;
    };
    await expect(looksAt()).rejects.toBe(defect);
  });

  it('ends, rejecting, and closes every watch when a look throws', async () => {
    let fails = false;
    const looks = await settledLooksAt(root, async () => {
      if (fails) throw new Error('the look failed');
    });
    fails = true;
    const ended = expect(looks.watch.ended).rejects.toThrow('the look failed');
    watches.send(here, 'a');
    await settle();
    await ended;
    expect(watches.open()).toEqual([]);
  });

  it('closes every watch when the first look throws', async () => {
    await expect(looksAt(root, () => Promise.reject(new Error('the first look failed')))).rejects.toThrow('the first look failed');
    expect(watches.open()).toEqual([]);
    expectRest();
  });

  it.each([['with nothing pending', false], ['with a look pending', true]])('closes every watch and looks no more, %s', async (_what, pending) => {
    watchAs('linux');
    mkdirSyncReal(at('sub'));
    const looks = await settledLooksAt();
    if (pending) watches.send(here, 'a');
    expect(vi.getTimerCount()).toBe(pending ? 1 : 0);
    looks.watch.close();
    await looks.watch.ended;
    expect(watches.open()).toEqual([]);
    expectRest();
    expect(looks.count()).toBe(2);
  });

  it('looks no more when it is closed during a look an event came in', async () => {
    let during = (): void => undefined;
    const looks = await settledLooksAt(root, async () => during());
    during = () => {
      watches.send(here, 'b');
      looks.watch.close();
    };
    watches.send(here, 'a');
    await settle();
    expect(looks.count()).toBe(3);
    expectRest();
  });
});
