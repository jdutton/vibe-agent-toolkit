/**
 * Watching a directory tree: "something you care about may have changed, look again".
 *
 * macOS and Windows watch a whole tree in one watch. Linux has only a watch per directory, so one is
 * made for each directory that can hold what the caller cares about. An event about anything else is
 * dropped; of the rest the caller hears only that there was one, since what an event says of a change
 * differs by system: the caller looks, and compares with its last look. A burst of events is one look,
 * and looks never overlap.
 *
 * ## What is not promised
 *
 * - Any system: a change made and undone between two looks is never seen. A linked directory is not
 *   entered, and a change to what a link leads to is not seen when it lies outside the tree. A root
 *   reached through a link is watched where the link led at the last look: the link pointed elsewhere
 *   goes unseen until something changes there. So may the tree moved away and another put in its place,
 *   by renaming it or a directory above it. A network drive or a container mount may deliver no event at all.
 * - macOS: a watch begins a moment after it is asked for, and events are delivered late. The extra look
 *   after a new watch covers a beginning shorter than the settling time; on a machine too busy for that,
 *   a change in between is seen at the next one. A directory above the root deleted, root and all, is
 *   seen only when the tree is made again.
 * - Linux: a rename of a directory above the tree is never seen. Every directory takes one of the user's
 *   inotify watches (`fs.inotify.max_user_watches`); one past the limit is reported (`ENOSPC`), not
 *   watched. Each look lists every watched directory again, since an event does not say whether a
 *   directory came: about a third of a second at 10,000 of them.
 * - Windows: the tree's root is held open, so deleting it, or renaming a directory above it, may be
 *   refused, or finish only once the watch has let go of it.
 */

import { AsyncResource } from 'node:async_hooks';
import { basename, dirname } from 'node:path';

import { fsFaultOf, isPathAbsentError } from '../../errors/errno-table.js';
import { isLinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { withGivenRoot } from '../place/root-store.js';

import { realpathNativeSync } from './link-following.js';
import { lstatSync, readdirSync, readlinkSync, type WatchedDirectory, watchDirectory } from './primitives.js';

/** How long a burst of events is gathered into one look, counted from the first of them. */
const SETTLE_MS = 100;

/** Whether the system watches a whole tree in one watch. */
const watchesTrees = (): boolean => process.platform === 'darwin' || process.platform === 'win32';

/** What {@link watchDirectories} tells its caller. */
export interface WatchDirectoriesOptions {
  /**
   * Whether anything at `path`, or beneath it, matters: relative to the root, forward-slashed. Of a
   * pattern's files, `filePatternReach` (`./expand`) answers it.
   */
  readonly concerns: (path: string) => boolean;
  /**
   * Look at the tree. Called at the start, and again whenever something that matters may have changed
   * since the last call began, or a watch was new to that call; never while a call is still running. A
   * throw ends the watch.
   */
  readonly onChange: () => Promise<void>;
  /**
   * `directory` cannot be listed or watched: a change in it goes unseen. Told once while that lasts,
   * before the look it is missing from. The rest of the tree is still watched. A directory the system
   * refused outright is tried again at each look; one it stopped watching, only once it is another one.
   */
  readonly onUnwatched: (directory: string, error: unknown) => void;
}

/** A running watch. It keeps the process alive until it is closed. */
export interface DirectoriesWatch {
  /** Stop watching. No call is started after this; one already running finishes. */
  close(): void;
  /** Resolves once the watch is closed; rejects when it cannot go on. */
  readonly ended: Promise<void>;
}

/** One directory being watched, and which directory of that name it was. */
interface Watched {
  readonly identity: string;
  readonly watch: WatchedDirectory;
}

/** Directories to watch. */
interface Places {
  /** Each directory, with its {@link identityOf}. */
  readonly there: ReadonlyMap<string, string>;
  readonly recursive: boolean;
  /** Whether an event at `name` in `directory` matters. */
  readonly matters: (directory: string, name: string) => boolean;
}

/**
 * Which directory is at `path`: one deleted and made again is another directory, and the watch on
 * the first tells nothing about the second. The creation time tells them apart where an inode
 * number is reused. `undefined` when no directory is there.
 */
function identityOf(path: string): string | undefined {
  const stats = lstatSync(path, { bigint: true });
  return stats.isDirectory() ? [stats.dev, stats.ino, stats.birthtimeNs].join(':') : undefined;
}

class DirectoriesWatcher {
  readonly ended = Promise.withResolvers<void>();
  private watched = new Map<string, Watched>();
  /** Directories whose watch the system ended: which each was, and why. */
  private readonly lost = new Map<string, { readonly identity: string; readonly error: Error }>();
  /** What could not be watched at the last look, already told. */
  private unwatched: ReadonlyMap<string, unknown> = new Map();
  private readonly look: () => Promise<void>;
  private timer: NodeJS.Timeout | undefined;
  private looking = false;
  private again = false;
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly options: WatchDirectoriesOptions,
  ) {
    // Events arrive in the watch's own context; the caller's look belongs in the caller's.
    this.look = AsyncResource.bind(options.onChange);
  }

  /** One look: the watches first, so nothing that changes after the caller read it goes unseen. */
  async turn(): Promise<void> {
    this.looking = true;
    this.again = false;
    const added = this.watchWhatIsThere();
    await this.look();
    this.looking = false;
    // A new watch misses what changed before it began: at once on Linux, a moment later on macOS. One
    // more look covers that.
    if (this.again || added) this.schedule();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const { watch } of this.watched.values()) watch.close();
    this.watched.clear();
    this.ended.resolve();
  }

  private changed(): void {
    if (this.looking) this.again = true;
    else this.schedule();
  }

  /** Counted from the first event, so a tree that never rests is still looked at. */
  private schedule(): void {
    if (this.closed) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.turn().catch((error: unknown) => {
        this.ended.reject(error);
        this.close();
      });
    }, SETTLE_MS);
  }

  /** Watch the tree, and nothing else; whether a watch was added. */
  private watchWhatIsThere(): boolean {
    const failures = new Map<string, unknown>();
    try {
      const root = realPlaceOf(this.root, failures);
      const tree = this.treeAt(root, failures);
      const added = this.watchOnly(tree, failures);
      if (added !== undefined) return added;
      // The directory above would tell nothing of what is in a root that is there.
      if (tree.there.has(root) && this.lost.get(root)?.identity === tree.there.get(root)) throw cannotWatch(root, failures);
      return this.watchAbove(root, failures);
    } finally {
      for (const [directory, error] of failures) {
        if (!this.unwatched.has(directory)) this.options.onUnwatched(directory, error);
      }
      this.unwatched = failures;
    }
  }

  /** What to watch of the tree at `root`: nothing, when it is not there or cannot be listed. */
  private treeAt(root: string, failures: Map<string, unknown>): Places {
    const recursive = watchesTrees();
    const { concerns } = this.options;
    const matters = (directory: string, name: string): boolean => {
      const below = safePath.relative(root, directory);
      return concerns(below === '' ? name : `${below}/${name}`);
    };
    const there = withGivenRoot(root, () => directoriesIn(root, failures, recursive ? null : (path) => concerns(safePath.relative(root, path))));
    return { there, recursive, matters };
  }

  /**
   * Nothing of the tree could be watched: its root is missing, gone since it was looked at, or refused.
   * The nearest directory above it tells when that changes.
   *
   * @throws When no directory can be watched
   */
  private watchAbove(root: string, failures: Map<string, unknown>): boolean {
    let below = root;
    for (let above = dirname(root); above !== below; above = dirname(above)) {
      const directory = above;
      const isNext = sameNameAs(basename(below));
      const identity = unlessFailing(directory, failures, () => withGivenRoot(directory, () => identityOf(directory)));
      const there = new Map(identity === undefined ? [] : [[directory, identity]]);
      const added = this.watchOnly({ there, recursive: false, matters: (_directory, name) => isNext(name) }, failures);
      if (added !== undefined) return added;
      below = above;
    }
    throw cannotWatch(root, failures);
  }

  /**
   * Watch each of these directories, and no other: whether a watch was added. `undefined`, and what was
   * watched still is, when none of them can be.
   */
  private watchOnly(places: Places, failures: Map<string, unknown>): boolean | undefined {
    const watching = new Map<string, Watched>();
    let added = false;
    for (const [path, identity] of places.there) {
      const now = this.watched.get(path);
      const watched = now?.identity === identity ? now : this.watchNew(path, identity, places, failures);
      if (watched === undefined) continue;
      watching.set(path, watched);
      added ||= watched !== now;
    }
    if (watching.size === 0) return undefined;
    for (const [path, watched] of this.watched) {
      if (watching.get(path) !== watched) watched.watch.close();
    }
    this.watched = watching;
    return added;
  }

  private watchNew(path: string, identity: string, places: Places, failures: Map<string, unknown>): Watched | undefined {
    const lost = this.lost.get(path);
    if (lost?.identity === identity) {
      // Tried again it would most likely end again, a look each time.
      failures.set(path, lost.error);
      return undefined;
    }
    const watch = unlessFailing(path, failures, () => withGivenRoot(path, () => this.watchOne(path, identity, places)));
    return watch === undefined ? undefined : { identity, watch };
  }

  private watchOne(path: string, identity: string, { recursive, matters }: Places): WatchedDirectory {
    const itself = basename(path);
    const watch = watchDirectory(path, recursive, {
      changed: (name) => {
        // Of a directory that was itself deleted or moved, Linux gives its own name.
        if (name === null || name === itself || matters(path, toForwardSlash(name))) this.changed();
      },
      // Windows ends a watch this way when its directory is deleted; macOS, when it has too many.
      failed: (error) => {
        if (this.watched.get(path)?.watch !== watch) return;
        this.watched.delete(path);
        this.lost.set(path, { identity, error });
        this.changed();
      },
    });
    return watch;
  }
}

function cannotWatch(root: string, failures: ReadonlyMap<string, unknown>): Error {
  const cause = [...failures.values()].at(-1);
  const why = cause instanceof Error ? `: ${cause.message}` : '';
  return new Error(`${root} cannot be watched${why}`, { cause });
}

/** `act`'s answer; `undefined` when `path` is gone, or when it fails, which `failures` then says. */
function unlessFailing<T>(path: string, failures: Map<string, unknown>, act: () => T): T | undefined {
  try {
    return act();
  } catch (error: unknown) {
    if (isPathAbsentError(error)) return undefined;
    // Anything the filesystem did not answer is a defect, and stays loud.
    if (fsFaultOf(error) === undefined && !isLinkChainRefusedError(error)) throw error;
    failures.set(path, error);
    return undefined;
  }
}

/**
 * Where `path` really is, or will be once it is made: the names that are missing, in the nearest
 * directory above them that is there, and through a link that leads to nothing. The real spelling: a
 * directory reached through a link is watched where it lies, and Windows tells of long names, never of
 * `RUNNER~1`. A name the system will not resolve stays as given, and `failures` says why.
 */
function realPlaceOf(path: string, failures: Map<string, unknown>): string {
  const refused = new Map<string, unknown>();
  let missing = '';
  let at = safePath.resolve(path);
  for (;;) {
    const here = at;
    const real = unlessFailing(here, refused, () => realpathNativeSync(here, here));
    if (real !== undefined || dirname(here) === here) {
      // A refusal above is the reason for each one below it: the first is enough.
      const [first] = refused;
      if (first !== undefined) failures.set(...first);
      return safePath.join(real ?? here, missing);
    }
    const target = refused.has(here) ? undefined : unlessFailing(here, refused, () => withGivenRoot(here, () => linkTextAt(here)));
    at = safePath.resolve(dirname(here), target ?? '');
    if (target === undefined) missing = safePath.join(basename(here), missing);
  }
}

/** What the link at `path` says; `undefined` for anything but a link. */
function linkTextAt(path: string): string | undefined {
  return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
}

/**
 * `root`, and every real directory below it that `enter` admits (`null`: none, and nothing is listed),
 * each with its identity. One that cannot be listed is left out, and `failures` says so.
 */
function directoriesIn(root: string, failures: Map<string, unknown>, enter: ((path: string) => boolean) | null): Map<string, string> {
  const there = new Map<string, string>();
  const pending = [root];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const at = path;
    unlessFailing(at, failures, () => {
      const identity = identityOf(at);
      if (identity === undefined) return;
      const entries = enter === null ? [] : readdirSync(at, { withFileTypes: true });
      there.set(at, identity);
      for (const entry of entries) {
        const path = safePath.join(at, entry.name);
        if (!entry.isSymbolicLink() && entry.isDirectory() && enter?.(path) === true) pending.push(path);
      }
    });
  }
  return there;
}

/** Whether another name is `name`, for a system that may ignore case or spell letters its own way: when in doubt, yes. */
function sameNameAs(name: string): (other: string) => boolean {
  const spelled = (one: string): string => one.normalize('NFC').toLowerCase();
  const wanted = spelled(name);
  return (other) => spelled(other) === wanted;
}

/**
 * Watch `root` for what {@link WatchDirectoriesOptions.concerns} says matters, whatever directory
 * appears or goes, calling `onChange` at the start and whenever something may have changed. A root that
 * is not there is waited for. The module header says what no system promises.
 *
 * @param root - The directory: absolute, or relative to cwd
 * @returns The running watch, once the first `onChange` is done
 * @throws When nothing can be watched, and whatever the first `onChange` threw; a later one rejects `ended`
 */
export async function watchDirectories(root: string, options: WatchDirectoriesOptions): Promise<DirectoriesWatch> {
  const watcher = new DirectoriesWatcher(root, options);
  try {
    await watcher.turn();
  } catch (error: unknown) {
    watcher.close();
    throw error;
  }
  return { close: () => watcher.close(), ended: watcher.ended.promise };
}
