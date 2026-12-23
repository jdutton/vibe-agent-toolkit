/**
 * `watchDirectories` over a real tree, and over a `node:fs` watch whose events the test sends itself
 * where the order of events is the subject. No test waits for time to pass: each waits for the look
 * that sees what it did, and saves again until then, since macOS begins a watch when it gets to it. A
 * slow machine is only slower.
 *
 * On Windows every test runs but the linked directory's, where the process may not make a link.
 */

import { AsyncResource } from 'node:async_hooks';
import nodeFs, { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal, normalizePath } from '../../src/io/fs/path-io.js';
import { existsSync } from '../../src/io/fs/primitives.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { type DirectoriesWatch, watchDirectories } from '../../src/io/fs/watch.js';
import { currentRootSpellings } from '../../src/io/place/root-store.js';
import { safePath } from '../../src/path-core.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';
import { ioDeltaOf } from '../helpers/io-delta.js';

const scratch = tempDirTracker('watch-directories-');
const running: DirectoriesWatch[] = [];
let root: string;
const at = (...names: string[]): string => safePath.join(root, ...names);

beforeEach(() => {
  root = safePath.join(scratch.create(), 'tree');
  mkdirSyncReal(root);
});
afterEach(() => {
  for (const watch of running.splice(0)) watch.close();
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

/** The text of `path`, or `undefined` while there is none. */
function textOf(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

interface Looks {
  readonly watch: DirectoriesWatch;
  readonly unwatched: string[];
  /** Wait for a look, from now on, at which `seen` holds. */
  readonly until: (seen: () => boolean) => Promise<void>;
}

/** Watch {@link root}, each look testing what the test waits for. */
async function looksAt(directory = root, each: () => Promise<void> = async () => undefined): Promise<Looks> {
  const waiting = new Set<{ seen: () => boolean; done: () => void }>();
  const unwatched: string[] = [];
  const watch = await watchDirectories(directory, {
    settleMs: 1,
    onChange: async () => {
      await each();
      for (const wait of waiting) {
        if (!wait.seen()) continue;
        waiting.delete(wait);
        wait.done();
      }
    },
    onUnwatched: (path) => unwatched.push(path),
  });
  running.push(watch);
  return {
    watch,
    unwatched,
    until: (seen) =>
      new Promise<void>((done) => {
        waiting.add({ seen, done });
      }),
  };
}

/** Do `change`, again and again, until a look sees `path` say `text`. */
async function seenAfter(looks: Looks, change: () => void, path: string, text: string | undefined): Promise<void> {
  let seen = false;
  const look = looks.until(() => textOf(path) === text).then(() => (seen = true));
  // The watch leaves `running` when the test is over, so a look that never comes leaves nothing behind.
  while (!seen && running.includes(looks.watch)) {
    change();
    await Promise.race([look, new Promise((resolve) => setTimeout(resolve, 20))]);
  }
}

interface CapturedWatches {
  /** The directory of each watch made, in order. */
  readonly paths: () => string[];
  /** Directories the OS refuses to watch while they are here. */
  readonly refused: Set<string>;
  /** Send an event for `path`, as the OS would. */
  readonly send: (path: string) => void;
  /** End the watch on `path`, as the OS would. */
  readonly fail: (path: string) => void;
  /** Settles once every watch made is closed. */
  readonly allClosed: () => Promise<unknown>;
}

/** Every watch asked of `node:fs`, made for real, its events sent only by the test. */
function capturedWatches(): CapturedWatches {
  const made: { path: string; changed: () => void; watcher: nodeFs.FSWatcher; closed: Promise<void> }[] = [];
  const refused = new Set<string>();
  const real = nodeFs.watch.bind(nodeFs) as (path: string, listener: () => void) => nodeFs.FSWatcher;
  const captured = (path: string, changed: () => void): nodeFs.FSWatcher => {
    if (refused.has(path)) throw watchError('ENOSPC', -28);
    const watcher = real(path, () => undefined);
    // The OS's events arrive in the context the watch was asked for in.
    made.push({ path, changed: AsyncResource.bind(changed), watcher, closed: new Promise((resolve) => watcher.once('close', resolve)) });
    return watcher;
  };
  vi.spyOn(nodeFs, 'watch').mockImplementation(captured as typeof nodeFs.watch);
  const last = (path: string): (typeof made)[number] => {
    const found = made.findLast((one) => one.path === path);
    if (found === undefined) throw new Error(`nothing watches ${path}`);
    return found;
  };
  return {
    paths: () => made.map((one) => one.path),
    refused,
    send: (path) => last(path).changed(),
    fail: (path) => {
      last(path).watcher.emit('error', watchError('EPERM', -1));
    },
    allClosed: () => Promise.all(made.map((one) => one.closed)),
  };
}

/** What `fs.watch` throws, or emits. */
function watchError(code: string, errno: number): Error {
  return Object.assign(new Error(`${code}: refused, watch`), { code, errno, syscall: 'watch' });
}

/** The turn whose look was seen is over: what it schedules, it has scheduled. */
const rested = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const realOf = (path: string): string => normalizePath(path, { within: path });

describe('watchDirectories over a real tree', () => {
  it('sees a file saved twice by a rename, each save on its own', async () => {
    writeFileSync(at('a.md'), 'one');
    const looks = await looksAt();
    for (const text of ['two', 'three']) {
      await seenAfter(looks, () => {
        writeFileSync(at('a.tmp'), text);
        renameSync(at('a.tmp'), at('a.md'));
      }, at('a.md'), text);
    }
    expect(looks.unwatched).toEqual([]);
  });

  it('sees a file changed in a directory made after the start, however deep', async () => {
    const looks = await looksAt();
    await seenAfter(looks, () => {
      mkdirSyncReal(at('new', 'deep'), { recursive: true });
      writeFileSync(at('new', 'deep', 'b.md'), 'one');
    }, at('new', 'deep', 'b.md'), 'one');
    await seenAfter(looks, () => writeFileSync(at('new', 'deep', 'b.md'), 'two'), at('new', 'deep', 'b.md'), 'two');
    expect(looks.unwatched).toEqual([]);
  });

  it('waits for a root that is deleted, then made again', async () => {
    writeFileSync(at('a.md'), 'one');
    const looks = await looksAt();
    await seenAfter(looks, () => rmSync(root, { recursive: true, force: true }), at('a.md'), undefined);
    await seenAfter(looks, () => {
      mkdirSyncReal(root, { recursive: true });
      writeFileSync(at('a.md'), 'two');
    }, at('a.md'), 'two');
    await seenAfter(looks, () => writeFileSync(at('a.md'), 'three'), at('a.md'), 'three');
    expect(looks.unwatched).toEqual([]);
  });

  it('waits for a root that is not there yet, two directories down', async () => {
    const later = at('not', 'yet');
    const looks = await looksAt(later);
    const file = safePath.join(later, 'a.md');
    await seenAfter(looks, () => {
      mkdirSyncReal(later, { recursive: true });
      writeFileSync(file, 'one');
    }, file, 'one');
    await seenAfter(looks, () => writeFileSync(file, 'two'), file, 'two');
    expect(looks.unwatched).toEqual([]);
  });
});

describe('watchDirectories, event by event', () => {
  it('asks for one counted watch per directory, all in the tree it was given', async () => {
    mkdirSyncReal(at('a', 'b'), { recursive: true });
    const delta = await ioDeltaOf(() => looksAt());
    expect(delta['io.fs.watch']).toBe(3);
    const operations = Object.entries(delta).filter(([name]) => name.startsWith('io.fs.'));
    const places = Object.entries(delta).filter(([name]) => name.startsWith('io.place.'));
    expect(places).toEqual([['io.place.root', operations.reduce((sum, [, count]) => sum + count, 0)]]);
  });

  it('does not enter a linked directory', async (ctx) => {
    const capability = symlinkCapability();
    if (capability === null) return ctx.skip('this process may not make a link');
    const elsewhere = scratch.create();
    createSymlink(capability, elsewhere, at('linked'), 'dir');
    const watches = capturedWatches();
    await looksAt();
    expect(watches.paths()).toEqual([realOf(root)]);
  });

  it('never runs two looks at once, and makes one more for any number of events during one', async () => {
    const watches = capturedWatches();
    const here = realOf(root);
    let running = 0;
    let most = 0;
    let looks = 0;
    const held = Promise.withResolvers<void>();
    let holding = false;
    const counted = await looksAt(root, async () => {
      running += 1;
      looks += 1;
      most = Math.max(most, running);
      if (holding) await held.promise;
      running -= 1;
    });
    holding = true;
    const second = counted.until(() => looks === 2);
    const third = counted.until(() => looks === 3);
    watches.send(here);
    await vi.waitUntil(() => looks === 2);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    watches.send(here);
    watches.send(here);
    expect(timers).not.toHaveBeenCalled();
    held.resolve();
    await second;
    await third;
    expect(most).toBe(1);
    expect(looks).toBe(3);
  });

  it('watches a directory that was deleted and made again, not the one that is gone', async () => {
    mkdirSyncReal(at('sub'));
    const watches = capturedWatches();
    const looks = await looksAt();
    const sub = safePath.join(realOf(root), 'sub');
    // Made beside the old one first, so the two are never one inode reused.
    mkdirSyncReal(at('next'));
    rmSync(at('sub'), { recursive: true });
    renameSync(at('next'), at('sub'));
    const seen = looks.until(() => watches.paths().filter((path) => path === sub).length === 2);
    watches.send(realOf(root));
    await seen;
    expect(watches.paths().filter((path) => path === sub)).toHaveLength(2);
  });

  it('looks once more after a new directory, and then rests', async () => {
    const watches = capturedWatches();
    let count = 0;
    const looks = await looksAt(root, async () => {
      count += 1;
    });
    await looks.until(() => count === 2);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const asked = looks.until(() => count === 3);
    watches.send(realOf(root));
    await asked;
    await rested();
    expect(timers).toHaveBeenCalledTimes(1);
  });

  it('looks from where the caller asked, not from inside the watch', async () => {
    const watches = capturedWatches();
    const roots: unknown[] = [];
    const looks = await looksAt(root, async () => {
      roots.push(currentRootSpellings());
    });
    await looks.until(() => roots.length === 2);
    await rested();
    const seen = looks.until(() => roots.length === 3);
    watches.send(realOf(root));
    await seen;
    expect(roots).toEqual([null, null, null]);
  });

  it('watches a directory again when the OS ends its watch', async () => {
    const watches = capturedWatches();
    const looks = await looksAt();
    const here = realOf(root);
    const seen = looks.until(() => watches.paths().length === 2);
    watches.fail(here);
    await seen;
    expect(watches.paths()).toEqual([here, here]);
    expect(looks.unwatched).toEqual([]);
  });

  it('names a directory the OS will not watch once, watches the rest, and picks it up when it can', async () => {
    mkdirSyncReal(at('full'));
    const watches = capturedWatches();
    const full = safePath.join(realOf(root), 'full');
    watches.refused.add(full);
    const looks = await looksAt();
    expect(looks.unwatched).toEqual([full]);
    const again = looks.until(() => true);
    watches.send(realOf(root));
    await again;
    expect(looks.unwatched).toEqual([full]);
    watches.refused.clear();
    const recovered = looks.until(() => watches.paths().includes(full));
    watches.send(realOf(root));
    await recovered;
    expect(looks.unwatched).toEqual([full]);
  });

  it('throws when no directory at all can be watched', async () => {
    const refusal = watchError('EMFILE', -24);
    vi.spyOn(nodeFs, 'watch').mockImplementation(() => {
      throw refusal;
    });
    await expect(looksAt()).rejects.toMatchObject({ message: expect.stringContaining('Nothing can be watched') as string, cause: refusal });
  });

  it('throws a defect as it is, never as a directory that cannot be watched', async () => {
    const defect = new TypeError('a defect');
    vi.spyOn(nodeFs, 'watch').mockImplementation(() => {
      throw defect;
    });
    await expect(looksAt()).rejects.toBe(defect);
  });

  it('ends, rejecting, when a look throws', async () => {
    const watches = capturedWatches();
    let looked = false;
    const looks = await looksAt(root, async () => {
      if (looked) throw new Error('the look failed');
      looked = true;
    });
    watches.send(realOf(root));
    await expect(looks.watch.ended).rejects.toThrow('the look failed');
  });

  it('closes every watch, and starts no look for an event still to come', async () => {
    mkdirSyncReal(at('sub'));
    let looks = 0;
    const watches = capturedWatches();
    const { watch, until } = await looksAt(root, async () => {
      looks += 1;
    });
    await until(() => looks === 2);
    await rested();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    watch.close();
    watches.send(realOf(root));
    await watch.ended;
    await watches.allClosed();
    expect(watches.paths()).toHaveLength(2);
    expect(timers).not.toHaveBeenCalled();
    expect(looks).toBe(2);
  });
});
