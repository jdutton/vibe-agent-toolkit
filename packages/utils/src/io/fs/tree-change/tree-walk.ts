/**
 * The one walk over a tree that is about to be read whole: `proveTreeReadable`
 * runs it to prove a source before anything is written, and `copyTree` runs it to
 * copy that source. One walk, so the proof and the copy can never disagree about
 * which entries exist, which links are followed, or which entries are refused.
 *
 * Every entry is judged by one special-file policy, in this order:
 *
 * - A name the caller's `filter` excludes is skipped before anything touches it:
 *   no `stat`, no `open`, and a directory's subtree is never listed.
 * - A link under `links: 'preserve'` is handed over as a link; its target is never
 *   examined.
 * - A link under `links: 'refuse'` refuses the walk, naming it ({@link linkRefused}): the policy
 *   of a tree that holds none by construction, so one found there is never followed or copied.
 * - A link under `links: 'follow-contained'` is answered by its target (`stat`, so
 *   a dangling link is an absent source). A directory target is entered first, so a
 *   link back into the walk is named as the loop it is
 *   ({@link DirectoryWalkRevisitedError}); then a target outside the root is refused
 *   ({@link CopyLinkEscapesSourceError}).
 * - A named pipe, socket or device (or a link to one) is refused unopened, as the
 *   `EFTYPE` errno `refuseSpecialFile` raises.
 * - A regular file is opened without blocking and judged again by `fstat` on that
 *   open file, which is the reader the visitor reads: a pipe swapped in after the listing
 *   is refused there, never waited on. So is a link, unless the walk follows links: under
 *   `preserve` and `refuse` the open never goes through one (`openForReadingNoFollow`).
 *
 * The ROOT is an entry like any other: it is `lstat`-ed, and a root that is a link is handed over
 * (`preserve`) or refused (`refuse`) exactly as a link under it would be. Only `follow-contained`
 * takes a root link for the directory it points at — the root is what containment is judged
 * against, so it cannot be outside itself.
 *
 * Every READ the walk makes (list, `stat`, `open`, `fstat`, `realpath`) that the OS
 * refuses is a classified fault on the caller's `side`, origin `content`, naming the
 * entry. What a visitor WRITES is the visitor's: the walk never classifies it.
 *
 * The walk's own io is classified against the root it walks, the root it was given.
 */

import type { Dirent, Stats } from 'node:fs';

import { classifyFsFault, FsFaultError, type FsSide } from '../../../errors/fs-fault.js';
import { forEachInOrder } from '../../../in-order.js';
import { safePath } from '../../../path-core.js';
import { refuseSpecialFile } from '../../../special-file.js';
import { withGivenRoot } from '../../place/root-store.js';
import { requireFollowedStat } from '../link-following.js';
import { isUnderRoot } from '../path-containment.js';
import { type CountedReader, lstat, openForReading, openForReadingNoFollow, readdir } from '../primitives.js';

import { CopyLinkEscapesSourceError, FollowedWalk } from './followed-walk.js';

/** How a walk treats a symlink: follow it, contained to the root; keep it as a link; or refuse the tree that holds it. */
export type LinkPolicy = 'follow-contained' | 'preserve' | 'refuse';

/** What every walk over a tree is told. */
export interface TreeWalkOptions {
  /** `follow-contained`: a link is what it points at, inside the root only. `preserve`: a link is a link. `refuse`: a link refuses the walk. */
  readonly links: LinkPolicy;
  /** Keep the entry at this forward-slash path relative to the root; an excluded one is never touched. Omitted: keep everything. */
  readonly filter?: (relative: string) => boolean;
}

/** One entry the walk accepted: where it is, and where it is relative to the root (`''` for the root). */
interface WalkedEntry {
  readonly path: string;
  readonly relative: string;
}

/** What the walk hands each accepted entry to. */
export interface TreeVisitor {
  /** A directory, before any of its entries. */
  directory(entry: WalkedEntry, stats: Stats): Promise<void>;
  /** A regular file, through the reader `fstat` judged (its `mode` that `fstat`'s); the walk closes it. */
  file(entry: WalkedEntry, source: CountedReader): Promise<void>;
  /** A link under `links: 'preserve'`, never followed by the walk: the visitor decides what to read of it. */
  link(entry: WalkedEntry): Promise<void>;
}

/**
 * A refusal by the OS while reading the tree, as a fault on `side` (origin
 * `content`) naming `entry` when the OS named no path. A coded refusal and a defect
 * come back as they are. The one classification every read of the tree goes through.
 */
export function treeReadFault(side: FsSide, entry: string, error: unknown): unknown {
  return classifyFsFault(error, { side, origin: 'content', action: `read ${entry}`, path: entry });
}

/**
 * The refusal of a link in a tree walked with `links: 'refuse'`: a `wrong-type` fault on `side`
 * (origin `content`) naming the link, under the errno a special file is refused with — an entry
 * of a kind the read does not take — so the one refusal table decides what the caller publishes.
 */
function linkRefused(side: FsSide, link: string): FsFaultError {
  return new FsFaultError({
    side,
    faultClass: 'wrong-type',
    errno: 'EFTYPE',
    path: link,
    origin: 'content',
    action: `read ${link}: it is a symbolic link, and this tree may hold none`,
    cause: undefined,
  });
}

/** Run one read of the tree; a refusal is rethrown by {@link treeReadFault}. */
export async function readingTree<T>(side: FsSide, entry: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error: unknown) {
    throw treeReadFault(side, entry, error);
  }
}

/** {@link readingTree}, synchronously: the walk guard and the containment check resolve real paths. */
function readingTreeSync<T>(side: FsSide, entry: string, read: () => T): T {
  try {
    return read();
  } catch (error: unknown) {
    throw treeReadFault(side, entry, error);
  }
}

/**
 * Open `path` by `open`, which never blocks and judges it by `fstat` on that open file; hand the reader to `use` and close it after. A special file is refused (`EFTYPE`) and closed before
 * `use` runs. When `use` fails, ITS error is the one reported: the file is still closed, but a
 * close that also fails must not replace a write the visitor failed (a source fault hiding a
 * destination one).
 */
async function withRegularFile(side: FsSide, path: string, open: (path: string) => Promise<CountedReader>, use: (source: CountedReader) => Promise<void>): Promise<void> {
  const source = await readingTree(side, path, () => open(path));
  try {
    await use(source);
  } catch (error: unknown) {
    await Promise.allSettled([source.close()]);
    throw error;
  }
  // Closing the source is a read of the source: a refused close is the source's fault too.
  await readingTree(side, path, () => source.close());
}

/** One walk: its root, its policy, the guard a following walk holds, and the visitor. */
class TreeWalk {
  readonly #root: string;
  readonly #options: TreeWalkOptions;
  readonly #side: FsSide;
  readonly #visitor: TreeVisitor;
  readonly #guard: FollowedWalk | undefined;

  constructor(root: string, options: TreeWalkOptions, side: FsSide, visitor: TreeVisitor) {
    this.#root = root;
    this.#options = options;
    this.#side = side;
    this.#visitor = visitor;
    this.#guard = options.links === 'follow-contained' ? new FollowedWalk(side, root) : undefined;
  }

  /**
   * Walk from the root: judged by `lstat`, as every entry under it is by its listing. A root that is
   * a link is the policy's to decide — except under `follow-contained`, where the root is the
   * directory it points at.
   */
  async root(entry: WalkedEntry): Promise<void> {
    if (this.#options.links !== 'follow-contained') {
      const stats = await readingTree(this.#side, entry.path, () => lstat(entry.path));
      if (stats.isSymbolicLink()) {
        await this.#link(entry);
        return;
      }
    }
    await this.directory(entry);
  }

  /** Enter the directory `entry` and visit it and everything under it, in listing order. */
  async directory(entry: WalkedEntry): Promise<void> {
    // Listed first: a root that is not a directory is refused by the listing (`ENOTDIR`), never opened.
    const listing = await this.#list(entry.path);
    const stats = await readingTree(this.#side, entry.path, () => requireFollowedStat(entry.path, this.#root));
    this.#enter(entry.path);
    await this.#visitDirectory(entry, listing, stats);
  }

  #list(dir: string): Promise<Dirent[]> {
    return readingTree(this.#side, dir, () => readdir(dir, { withFileTypes: true }));
  }

  /** Visit an entered directory, then its entries in order: the guard must see each directory entered before the walk recurses, and the first refusal names the first offending entry in listing order. */
  async #visitDirectory(entry: WalkedEntry, listing: readonly Dirent[], stats: Stats): Promise<void> {
    await this.#visitor.directory(entry, stats);
    await forEachInOrder(listing, (dirent) => this.#entry(entry, dirent));
  }

  async #entry(parent: WalkedEntry, dirent: Dirent): Promise<void> {
    const entry: WalkedEntry = {
      path: safePath.join(parent.path, dirent.name),
      relative: parent.relative === '' ? dirent.name : `${parent.relative}/${dirent.name}`,
    };
    if (this.#options.filter !== undefined && !this.#options.filter(entry.relative)) return;
    if (dirent.isSymbolicLink()) {
      await this.#link(entry);
      return;
    }
    if (dirent.isDirectory()) {
      await this.directory(entry);
      return;
    }
    await this.#nonDirectory(entry, dirent);
  }

  async #link(entry: WalkedEntry): Promise<void> {
    if (this.#options.links === 'preserve') {
      await this.#visitor.link(entry);
      return;
    }
    if (this.#options.links === 'refuse') throw linkRefused(this.#side, entry.path);
    const target = await readingTree(this.#side, entry.path, () => requireFollowedStat(entry.path, this.#root));
    // Revisit first, so a link back into the tree is named as the loop it is; then
    // containment, so a link out is named as the escape it is.
    if (target.isDirectory()) this.#enter(entry.path);
    const contained = readingTreeSync(this.#side, entry.path, () => isUnderRoot(this.#root, entry.path));
    if (contained !== 'inside') throw new CopyLinkEscapesSourceError(entry.path, this.#root);
    if (target.isDirectory()) {
      await this.#visitDirectory(entry, await this.#list(entry.path), target);
      return;
    }
    await this.#nonDirectory(entry, target);
  }

  /** A file by its listing or its link's target: a special one is refused unopened, a regular one opened. */
  async #nonDirectory(entry: WalkedEntry, kind: { isFile(): boolean; isDirectory(): boolean }): Promise<void> {
    readingTreeSync(this.#side, entry.path, () => refuseSpecialFile(kind, entry.path));
    // Only a walk that follows links holds a guard.
    const open = this.#guard === undefined ? openForReadingNoFollow : openForReading;
    await withRegularFile(this.#side, entry.path, open, (source) => this.#visitor.file(entry, source));
  }

  #enter(dir: string): void {
    const guard = this.#guard;
    guard?.enter(dir);
  }
}

/**
 * Walk the directory `root` under `options`, handing each accepted entry to
 * `visitor` in listing order, the root first (relative `''`).
 *
 * @param root - The directory to walk; one that is not a directory is refused by its listing, and one
 *   that is a link is judged by `options.links` like any link under it
 * @param options - The link policy and the filter
 * @param side - The side every read of the walk is classified on
 * @param visitor - What to do with each entry
 */
export async function walkTree(root: string, options: TreeWalkOptions, side: FsSide, visitor: TreeVisitor): Promise<void> {
  await withGivenRoot(root, () => new TreeWalk(root, options, side, visitor).root({ path: root, relative: '' }));
}
