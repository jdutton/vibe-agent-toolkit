/**
 * `copyTree`: copy a directory tree by the same walk `proveTreeReadable` proves it
 * with, reading each file from the very handle the walk judged a regular file.
 */

import { isAlreadyExistsError } from '../../../errors/errno-table.js';
import { classifyFsFault, type FsSide } from '../../../errors/fs-fault.js';
import { safePath } from '../../../path-core.js';
import { withGivenRoot } from '../../place/root-store.js';
import { linkCopyType } from '../link-following.js';
import { chmod, type CountedFile, type CountedReader, lstat, mkdir, openFile, openForReading, readlink, symlink, unlink } from '../primitives.js';

import { aliasFault, type CopiedEntry, type CopyOnto, foldedNameIsTwin, mayTakeOver, nameOf, parentOf, sameNameWhereFolded } from './copy-decisions.js';
import { createFileUnder, entryAt, fillCreatedFile, type FileUnderOptions, makeDirectoryUnder } from './files.js';
import { assertNoSnapshotCovers } from './host-chain.js';
import { sameEntry } from './identity.js';
import type { ProveTreeReadableOptions } from './readable-tree.js';
import { readingTree, treeReadFault, type TreeVisitor, walkTree } from './tree-walk.js';

/** The owner's read, write and search bits, kept on every copied directory so its owner can always fill and remove it. */
const OWNER_RWX = 0o700;

/** How a refused read of the file being copied is classified: on its side, naming what was read. */
type ReadFault = (error: unknown) => unknown;

/** The bytes of an open file being copied; a read failure is `readFault`'s. A write failure never reaches this catch: the writer's loop ends the generator with `return()`, not `throw()`. */
async function* sourceBytes(source: CountedReader, readFault: ReadFault): AsyncGenerator<Buffer> {
  try {
    yield* source.chunks();
  } catch (error: unknown) {
    throw readFault(error);
  }
}

/** The permission bits a copy carries over: setuid, setgid and sticky never travel with a copy. */
const copiedMode = (source: CountedReader): number => source.mode & 0o777;

/**
 * Copy the bytes of an open file — one already judged a regular file on that very reader — into
 * `claimed`, a file this copy has just made exclusively (opened `wx`), and carry its permission bits
 * over ({@link copiedMode}), so a script stays executable. Bytes and mode both go to that very file,
 * never to a path ({@link fillCreatedFile}). Closes `claimed`.
 */
async function copyOpenFileInto(source: CountedReader, claimed: CountedFile, readFault: ReadFault): Promise<void> {
  await fillCreatedFile(claimed, sourceBytes(source, readFault), copiedMode(source));
}

/**
 * What the OS answers an exclusive create where something is. Raised from the look that found it: to
 * have the OS say so, the create would be tried on a link, and Windows may make what a dangling one names.
 */
function alreadyThere(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EEXIST: file already exists, '${path}'`), { code: 'EEXIST', path });
}

/**
 * Make the root of a copy: with its parents when nothing is there, adopted when a real directory
 * is. A link there — to a directory included — or a file is never adopted: `EEXIST`, raw, as for any
 * entry of a `fresh` destination.
 */
async function claimRoot(into: string): Promise<void> {
  const there = await entryAt(into);
  if (there === undefined) await mkdir(into, { recursive: true });
  else if (!there.isDirectory()) throw alreadyThere(into);
}

/**
 * Create the file a copied one goes into: exclusively, and through no link. Windows makes the file a
 * dangling link names, so over an earlier copy the name is looked at first. In a `fresh` tree a link is
 * this copy's own, and a file meets it only when a Windows source tells apart names that differ in case
 * alone.
 */
async function createCopied(into: string, onto: CopyOnto): Promise<CountedFile> {
  if (onto === 'merge' && (await entryAt(into))?.isSymbolicLink() === true) throw alreadyThere(into);
  return openFile(into, 'wx');
}

/** Where a tree copy goes: `relative` (forward slashes; `''` for the root itself) under `root`. */
interface CopyDestination {
  /**
   * A directory that is the CALLER's: one it made, or one its user named. Made with its parents
   * when absent — whatever stands above it is the caller's too, a link in the user's own layout
   * (`~/.claude` kept in a dotfiles repository) included — and adopted when a real directory. A link
   * or a file AT its name is never adopted ({@link claimRoot}).
   */
  readonly root: string;
  /**
   * Where under `root` the copy goes. Everything between the two is inside a tree that may hold
   * what an earlier copy kept — links included — so each component must be a real directory
   * (`makeDirectoryUnder`): a link or a file standing there refuses the copy, naming it.
   */
  readonly relative: string;
}

/**
 * Make the directory a copy goes into ({@link CopyDestination}): the root as the caller's, every
 * component under it as a real directory or not at all.
 *
 * @param copied - What is copied, for a refusal's message
 * @returns The directory's path
 */
async function claimDestination(into: CopyDestination, copied: string): Promise<string> {
  await claimRoot(into.root);
  return into.relative === '' ? into.root : await makeDirectoryUnder(into.root, into.relative, `the copy of ${copied}`);
}

/**
 * Make the directory a copy's own entry goes IN, for a source that is not a directory at all — a
 * root that is a link, kept as one (`links: 'preserve'`): the destination root's parents as the
 * caller's, every component under the root as a real directory or not at all.
 *
 * @param copied - What is copied, for a refusal's message
 */
async function claimParentOfDestination(into: CopyDestination, copied: string): Promise<void> {
  if (into.relative === '') {
    await mkdir(parentOf(into.root), { recursive: true });
    return;
  }
  await claimRoot(into.root);
  const parent = parentOf(into.relative);
  if (parent !== '') await makeDirectoryUnder(into.root, parent, `the copy of ${copied}`);
}

/** What {@link copyTree} is told: the walk, the side its reads are on, and what it does about what is already there. */
export interface CopyTreeOptions extends ProveTreeReadableOptions {
  /** Required: only the caller knows whether its destination is new ({@link CopyOnto}). */
  readonly onto: CopyOnto;
}

/**
 * The visitor that writes the copy of each entry the walk accepts under `dest`; every read of the
 * copied tree is on `side`.
 *
 * Every create below the root is EXCLUSIVE and never follows a link: a file is opened `wx`, a
 * directory made by a plain `mkdir`, a link made only where nothing is. So a create that finds
 * something answers `EEXIST`, and what happens then is decided in this order:
 *
 * 1. The entry there is one THIS copy made — the same entry by identity, or (where the OS will not
 *    say) a sibling whose name is the same once case and Unicode form are folded: two source names,
 *    one destination name. Refused as the source's layout (`aliasFault`), under either mode.
 * 2. `fresh`: refused as it is (`EEXIST`), for the caller's boundary to classify.
 * 3. `merge`: a real directory is adopted; a file or a link is removed (the link, never its target)
 *    and the entry made anew; anything else — a directory where a file goes, a link where a
 *    directory goes — is refused as it is (`mayTakeOver`).
 *
 * Where the copy goes is made by {@link claimDestination}: the root is the caller's (made with its
 * parents when absent, adopted when a real directory, refused `EEXIST` when a link or a file — a link
 * taken for it would put the whole copy where it points), and every directory from the root down to
 * the copy is a real one or is refused as the layout of the tree it is in.
 *
 * Exported for `copyTree` and for the suite that hands it two entries by name — a real alias needs
 * a case-sensitive source and a case-folding destination, which no one temp directory offers.
 */
export function copyVisitor(where: CopyDestination, copied: string, side: FsSide, onto: CopyOnto): TreeVisitor {
  const dest = where.relative === '' ? where.root : safePath.join(where.root, where.relative);
  const target = (relative: string): string => (relative === '' ? dest : safePath.join(dest, relative));
  /** What this copy made, by the directory (relative to the root) it made it in. */
  const made = new Map<string, CopiedEntry[]>();
  const madeIn = (parent: string): CopiedEntry[] => {
    const list = made.get(parent) ?? [];
    made.set(parent, list);
    return list;
  };
  const twinOf = async (entry: CopiedEntry, into: string): Promise<CopiedEntry | undefined> => {
    const siblings = madeIn(parentOf(entry.relative));
    const byIdentity = siblings.find((each) => sameEntry(target(each.relative), into) === 'same');
    if (byIdentity !== undefined) return byIdentity;
    const byName = siblings.find((each) => sameNameWhereFolded(nameOf(each.relative), nameOf(entry.relative)));
    if (byName === undefined) return undefined;
    // Absent or unexaminable alike: then the collision is all there is to go on, and the name decides.
    const present = await lstat(into).then(() => true, () => false);
    return foldedNameIsTwin(sameEntry(target(byName.relative), into), present) ? byName : undefined;
  };
  /**
   * Claim `entry`'s place by `claim` — an exclusive create, and nothing else, so it can be asked
   * twice — and hand back what it made (`undefined`: a directory a merge adopted).
   */
  const create = async <T>(entry: CopiedEntry, kind: 'directory' | 'leaf', claim: (into: string) => Promise<T>): Promise<T | undefined> => {
    const into = target(entry.relative);
    const claimed = await claim(into).catch(async (error: unknown): Promise<T | undefined> => {
      if (!isAlreadyExistsError(error)) throw error;
      const twin = await twinOf(entry, into);
      if (twin !== undefined) throw aliasFault(twin, entry, error);
      const takeOver = mayTakeOver(onto, kind, onto === 'merge' ? (await lstat(into)).isDirectory() : false);
      if (takeOver === 'refuse') throw error;
      if (takeOver === 'adopt') return undefined;
      await unlink(into);
      return claim(into);
    });
    madeIn(parentOf(entry.relative)).push(entry);
    return claimed;
  };
  return writingUnder(where.root, {
    async directory(entry, stats) {
      const into = target(entry.relative);
      if (entry.relative === '') await claimDestination(where, copied);
      else await create(entry, 'directory', (path) => mkdir(path));
      await chmod(into, (stats.mode & 0o7777) | OWNER_RWX);
    },
    async file(entry, source) {
      const claimed = await create(entry, 'leaf', (into) => createCopied(into, onto));
      if (claimed !== undefined) await copyOpenFileInto(source, claimed, (error) => treeReadFault(side, entry.path, error));
    },
    async link(entry) {
      // The link is the SOURCE's: read under the copied tree's root, not the copy's frame.
      const linkTarget = await readingTree(side, entry.path, () => withGivenRoot(copied, () => readlink(entry.path)));
      // Typed from the chain read by its text, before anything is made: an untyped `symlink` has
      // Node on Windows ask the kernel to follow the target to pick `file` or `dir`, so a network or
      // device text — at any hop — is refused here, on the copied tree's side, never handed on.
      const type = await readingTree(side, entry.path, () => Promise.resolve().then(() => linkCopyType(entry.path, copied)));
      // The source itself is a link: there is no copied directory to hold it, so its place is made first.
      if (entry.relative === '') await claimParentOfDestination(where, copied);
      // Verbatim. A host that cannot make the link (Windows without the privilege: EPERM; a
      // filesystem with none: ENOTSUP) raises the raw errno, a write like any other, for the
      // caller's boundary to classify.
      await create(entry, 'leaf', (into) => symlink(linkTarget, into, type));
    },
  });
}

/**
 * `visitor`, each visit run with `root` as the root it was given: a copy's writes are classified
 * against the copy's own root, while the walk's reads are classified against the tree it walks (an
 * open source file keeps the root it was opened under).
 */
function writingUnder(root: string, visitor: TreeVisitor): TreeVisitor {
  return {
    directory: (entry, stats) => withGivenRoot(root, () => visitor.directory(entry, stats)),
    file: (entry, source) => withGivenRoot(root, () => visitor.file(entry, source)),
    link: (entry) => withGivenRoot(root, () => visitor.link(entry)),
  };
}

/**
 * Copy the directory `source` to `relative` under `root` ({@link CopyDestination}).
 *
 * `root` is a directory the caller made or its user named: created, with its parents, when absent;
 * adopted when a real directory; refused, `EEXIST`, when a link or a file stands there. `relative`
 * is `''` for a copy onto `root` itself. A copy that goes INSIDE a tree — a pool skill into a staged
 * plugin that earlier copies filled, links kept — names that tree's root and where under it, and
 * every directory between the two must then be a real one (made when absent): a link or a file
 * there is a `source` fault (origin `content`, class `occupied`) naming it, never followed. So a
 * caller cannot reach through a link by how deep its destination is: the only directory taken on
 * trust is the one it declares as `root`.
 *
 * Entries are walked, and refused, exactly as `proveTreeReadable` proves them (see
 * `tree-walk.ts`): a `follow-contained` link is copied as what it points at, inside
 * the source only; a `preserve` link is copied as a link, its target string
 * verbatim and never followed — its chain is read by text alone to give the copy its `file`/`dir`
 * type, and one through a network or device path is refused (a `refused` fault on `options.side`)
 * before anything is made; an entry `filter` excludes is never touched; a named
 * pipe, socket or device is refused unopened. Each file is copied from the handle
 * `fstat` judged, with its mode. Each directory takes its source's mode with the
 * owner's rwx kept (`| 0o700`): a read-only source must not become a copy nothing
 * can fill or remove.
 *
 * Below the copy's own directory nothing already there is ever adopted or written through, and two source
 * entries that are one name there are refused as the source's layout (a `source` fault
 * naming both): see {@link copyVisitor} and `options.onto`.
 *
 * The copy names no side for what it WRITES: a failure writing the copy is the raw
 * errno, for the caller's boundary to classify — a link this host cannot create, and an
 * `EEXIST` for something already at a name of a `fresh` destination, included. What it READS is on the side the caller names, as the proof's reads
 * are: a refusal is a classified fault on `options.side` (origin `content`) naming
 * the entry. Only the caller knows whether the tree is an input (`source`), VAT's
 * staging (`environment`) or a copy already made into user state (`destination`).
 *
 * @param source - The directory to copy
 * @param root - The directory the caller made or owns, which the copy goes into or under
 * @param relative - Where under `root` the copy goes, forward slashes; `''` for `root` itself
 * @param options - `links`, `filter` and `side`, exactly as `proveTreeReadable` was given them, and `onto`
 */
export async function copyTree(source: string, root: string, relative: string, options: CopyTreeOptions): Promise<void> {
  assertNoSnapshotCovers(safePath.join(root, relative));
  await walkTree(source, options, options.side, copyVisitor({ root, relative }, source, options.side, options.onto));
}

/** What {@link copyRegularFile} is told: the file it reads, and (as `writeFileUnder` is) the entry already where the copy goes. */
export interface CopyRegularFileOptions extends FileUnderOptions {
  /** The side of the verb the file is on, as for {@link copyTree}. */
  readonly side: FsSide;
  /** What the file is, for a refused read's message: `read <reading>` (`linked file docs/a.md`). */
  readonly reading: string;
}

/**
 * Copy ONE regular file to `relative` under `root`, as {@link copyTree} copies a file: opened
 * without blocking and judged by `fstat` on that handle (a named pipe, socket or device is refused
 * before a byte is read, never waited on), its bytes copied from that very handle, its mode
 * carried over.
 *
 * The copy is made as `writeFileUnder` makes a file — it is the same primitive: every directory of
 * `relative` must be a real directory (made by a plain `mkdir` when absent), the file is created
 * exclusively, and its bytes and mode go to that handle. So it never writes through a link, at the
 * file's name or on the way to it; `options.existing` decides a regular file already there.
 *
 * Every read is a classified fault on `options.side` (origin `content`), naming what was read. An
 * entry in the copy's way is a `source` fault (origin `content`, class `occupied`) naming it; any
 * other failure writing is the raw errno, for the caller's boundary to classify.
 *
 * @param source - The file to copy
 * @param root - The root of the tree the copy goes into, which the caller made
 * @param relative - Where the copy goes, relative to `root`, forward slashes
 * @param options - The side `source` is on and what it is; `existing` and `writing`, for the copy
 */
export async function copyRegularFile(source: string, root: string, relative: string, options: CopyRegularFileOptions): Promise<void> {
  // Every read — the open, the `fstat`, the stream, the close — names what was read, on its side.
  const readFault: ReadFault = (error) => classifyFsFault(error, { side: options.side, origin: 'content', action: `read ${options.reading}`, path: source });
  const reading = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error: unknown) {
      throw readFault(error);
    }
  };
  // The open judges the source by `fstat` on that very reader.
  const opened = await reading(() => openForReading(source));
  try {
    // Only once the source is open and judged: a `replace` removes nothing for a copy that cannot be read.
    await createFileUnder(root, relative, sourceBytes(opened, readFault), { ...options, mode: copiedMode(opened) });
  } catch (error: unknown) {
    // The copy's own failure is the answer: a close refused after it is not a second one.
    await opened.close().catch(() => undefined);
    throw error;
  }
  // The close is a read of the source, too: a refusal of it is on the source's side.
  await reading(() => opened.close());
}
