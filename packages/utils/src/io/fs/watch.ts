/**
 * Watching a directory tree: "something under here may have changed, look again".
 *
 * One plain watch per real directory, each telling only that it changed. What changed, and the name,
 * differ by system and are sometimes missing, so neither is passed on: the caller looks, and compares
 * with its last look. A burst of events is one look, and looks never overlap.
 *
 * ## What is not promised
 *
 * - Any system: a change made and undone between two looks is never seen. A linked directory is not
 *   entered, and a change to what a link leads to is not seen when it lies outside the tree. A network
 *   drive or a container mount may deliver no event at all.
 * - macOS: a watch begins a moment after it is asked for, and events are delivered late. The extra look
 *   after a new watch covers a beginning shorter than the settling time; on a machine too busy for that,
 *   a change in between is seen at the next one.
 * - Linux: every directory takes one of the user's inotify watches (`fs.inotify.max_user_watches`).
 *   A directory past the limit is reported (`ENOSPC`), not watched.
 * - Windows: each watched directory is held open, so deleting or renaming a parent of one may be
 *   refused, or finish only once the watch has let go of it.
 */

import { AsyncResource } from 'node:async_hooks';
import { dirname } from 'node:path';

import { fsFaultOf, isPathAbsentError } from '../../errors/errno-table.js';
import { isLinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { safePath } from '../../path-core.js';
import { withGivenRoot } from '../place/root-store.js';

import { realpathNativeSync } from './link-following.js';
import { lstatSync, readdirSync, type WatchedDirectory, watchDirectory } from './primitives.js';

/** How long a burst of events is gathered into one look. */
const SETTLE_MS = 100;

/** What {@link watchDirectories} tells its caller. */
export interface WatchDirectoriesOptions {
  /** How long to gather events before a look, counted from the first of them. */
  readonly settleMs?: number;
  /**
   * Look at the tree. Called at the start, and again whenever something may have changed since the last
   * call began, or a directory was new to that call; never while a call is still running. A throw ends
   * the watch.
   */
  readonly onChange: () => Promise<void>;
  /**
   * `directory` cannot be listed or watched: a change in it goes unseen until it can be. Told once
   * while that lasts, before the look it is missing from. The rest of the tree is still watched.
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

/**
 * Which directory is at `path`: one deleted and made again is another directory, and the watch on
 * the first tells nothing about the second. The creation time tells them apart where an inode
 * number is reused.
 */
function identityOf(path: string): string {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return [dev, ino, birthtimeNs].join(':');
}

class DirectoriesWatcher {
  readonly ended = Promise.withResolvers<void>();
  private readonly watched = new Map<string, Watched>();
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

  /** One look: the directories first, so nothing that changes after the caller read it goes unseen. */
  async turn(): Promise<void> {
    this.looking = true;
    this.again = false;
    const added = this.watchWhatIsThere();
    await this.look();
    this.looking = false;
    // A new watch misses what changed before it began: at once on Linux, a moment later on macOS, where
    // adding one also restarts the others. One more look covers that.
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
    }, this.options.settleMs ?? SETTLE_MS);
  }

  /** Watch every directory there is, and no other. Whether a watch was added. */
  private watchWhatIsThere(): boolean {
    const failures = new Map<string, unknown>();
    const there = this.directoriesThere(failures);
    this.dropAllBut(there);
    const added = this.watchEach(there, failures);
    for (const [directory, error] of failures) {
      if (!this.unwatched.has(directory)) this.options.onUnwatched(directory, error);
    }
    this.unwatched = failures;
    if (this.watched.size === 0) {
      throw new Error(`Nothing can be watched: neither ${this.root} nor a directory above it`, { cause: [...failures.values()].at(-1) });
    }
    return added;
  }

  /**
   * The tree's directories; or, while its root is missing or refused, the nearest directory above it,
   * which tells when that changes.
   */
  private directoriesThere(failures: Map<string, unknown>): Map<string, string> {
    // The real spelling, which Windows needs: events come in long names, never `RUNNER~1`.
    const root = unlessFailing(this.root, failures, () => realpathNativeSync(this.root, this.root));
    const there = root === undefined ? new Map<string, string>() : withGivenRoot(root, () => directoriesIn(root, failures));
    if (there.size > 0) return there;
    return directoryAbove(root ?? safePath.resolve(this.root), failures);
  }

  private dropAllBut(there: ReadonlyMap<string, string>): void {
    for (const [path, { identity, watch }] of this.watched) {
      if (there.get(path) === identity) continue;
      watch.close();
      this.watched.delete(path);
    }
  }

  private watchEach(there: ReadonlyMap<string, string>, failures: Map<string, unknown>): boolean {
    let added = false;
    for (const [path, identity] of there) {
      if (this.watched.has(path)) continue;
      const watch = unlessFailing(path, failures, () => withGivenRoot(path, () => this.watchOne(path)));
      if (watch === undefined) continue;
      this.watched.set(path, { identity, watch });
      added = true;
    }
    return added;
  }

  private watchOne(path: string): WatchedDirectory {
    const watch = watchDirectory(path, {
      changed: () => this.changed(),
      // Windows ends a watch this way when its directory is deleted. The next look watches what is there.
      failed: () => {
        if (this.watched.get(path)?.watch === watch) this.watched.delete(path);
        this.changed();
      },
    });
    return watch;
  }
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

/** `root` and every real directory below it that can be listed, with its identity. */
function directoriesIn(root: string, failures: Map<string, unknown>): Map<string, string> {
  const there = new Map<string, string>();
  const pending = [root];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const at = path;
    unlessFailing(at, failures, () => {
      const identity = identityOf(at);
      const below = readdirSync(at, { withFileTypes: true }).filter((entry) => !entry.isSymbolicLink() && entry.isDirectory());
      there.set(at, identity);
      for (const entry of below) pending.push(safePath.join(at, entry.name));
    });
  }
  return there;
}

/** The nearest directory above `path` that is there, with its identity. */
function directoryAbove(path: string, failures: Map<string, unknown>): Map<string, string> {
  const above = dirname(path);
  const identity = unlessFailing(above, failures, () => withGivenRoot(above, () => identityOf(above)));
  if (identity !== undefined) return new Map([[above, identity]]);
  return above === path ? new Map() : directoryAbove(above, failures);
}

/**
 * Watch `root` and every directory below it, whatever appears or goes, calling `onChange` at the start
 * and whenever something may have changed. A root that is not there is waited for. The module header
 * says what no system promises.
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
