/**
 * The file-level half of the tree-change primitive: the staging names every
 * change sits beside its destination under, the one rename (retried where Windows
 * makes a rename race a scanner), the one removal (a read-only tree included), a
 * whole-file replace that never truncates what it replaces, and a temp directory
 * that is always disposed of.
 */

import type { Dirent, Stats } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { isAccessRefusedError, isAlreadyExistsError, isPathAbsentError, isRenameContentionError } from '../../../errors/errno-table.js';
import { classifyFsFault, everywhere, isFsFaultError, withFsFault } from '../../../errors/fs-fault.js';
import { recordSuppressedFault } from '../../../errors/suppressed-faults.js';
import { mapWithConcurrency } from '../../../in-order.js';
import { safePath, toForwardSlash } from '../../../path-core.js';
import type { IoPurpose } from '../../place/purposes.js';
import { withGivenRoot } from '../../place/root-store.js';
import { requireConfirmedAbsent } from '../confirmed-absent.js';
import { realpathNative, requireFollowedStat } from '../link-following.js';
import { isUnderRoot } from '../path-containment.js';
import { normalizedTmpdir } from '../path-io.js';
import { chmod, type CountedFile, lstat, mkdir, openFile, outside, readdir, rename, rm, rmdir, unlink, writeFile } from '../primitives.js';

import { entryInTheWayFault, renameRetryDelay, tempDirRefusal } from './apply-decisions.js';
import { assertNoSnapshotCovers } from './host-chain.js';
import { stagingName } from './staging-names.js';

/** The owner's read, write and search bits: what a directory needs for its entries to be removed. */
const OWNER_RWX = 0o700;

export { TEMP_DIR_OUTSIDE_TMPDIR_CODE } from './apply-decisions.js';

function renameTrying(purpose: IoPurpose | null, from: string, to: string, attempt: number): Promise<void> {
  const renamed = purpose === null ? rename(from, to) : outside.rename(purpose, from, to);
  return renamed.catch(async (error: unknown) => {
    const wait = renameRetryDelay(process.platform, attempt, isRenameContentionError(error));
    if (wait === undefined) throw error;
    await delay(wait);
    return renameTrying(purpose, from, to, attempt + 1);
  });
}

/**
 * Rename `from` to `to` — a file or a whole tree — in one step. Under win32 a
 * rename the OS refuses with contention (`EPERM`, `EBUSY`, `EACCES`: a scanner,
 * an indexer, a handle still closing) is retried, up to 6 tries with a backoff of
 * 50·2ⁿ ms (1.55 s in all); any other errno, and any errno on another platform,
 * is final.
 *
 * @param from - The entry to move
 * @param to - Its new name, on the same filesystem
 * @throws the rename's raw errno, for the caller to classify on the side it knows
 */
export async function renameFileAtomic(from: string, to: string): Promise<void> {
  await renameAtomic(null, from, to);
}

/**
 * {@link renameFileAtomic} with its purpose stated: every try is an `outside` call for that purpose.
 * Each try counts one rename, at `to`.
 *
 * @param purpose - Why the rename may land outside the root
 * @param from - The entry to move
 * @param to - Its new name, on the same filesystem
 * @throws As {@link renameFileAtomic}
 */
export async function renameFileAtomicAs(purpose: IoPurpose, from: string, to: string): Promise<void> {
  await renameAtomic(purpose, from, to);
}

/** {@link renameFileAtomic} (`null`: an ordinary rename) and {@link renameFileAtomicAs}, as one. */
async function renameAtomic(purpose: IoPurpose | null, from: string, to: string): Promise<void> {
  assertNoSnapshotCovers(from);
  assertNoSnapshotCovers(to);
  await renameTrying(purpose, from, to, 0);
}

/**
 * The operations a removal goes through: the ordinary ones for an entry a verb names, or ones that
 * state VAT's own state as their purpose for a temporary directory (which is outside the root).
 */
interface RemovalFs {
  lstat(path: string): Promise<Stats>;
  chmod(path: string, mode: number): Promise<void>;
  list(dir: string): Promise<Dirent[]>;
  rm(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
}

/** The removal of an entry a verb names: ordinary operations. */
const ORDINARY_REMOVAL: RemovalFs = {
  lstat,
  chmod,
  list: (dir) => readdir(dir, { withFileTypes: true }),
  rm: (path) => rm(path, { recursive: true, force: true }),
  rmdir,
};

/** The removal of a temporary directory: VAT's own state, stated as the purpose. */
const TEMP_REMOVAL: RemovalFs = {
  lstat: (path) => outside.lstat('vatState', path),
  chmod: (path, mode) => outside.chmod('vatState', path, mode),
  list: (dir) => outside.readdir('vatState', dir, { withFileTypes: true }),
  rm: (path) => outside.rm('vatState', path, { recursive: true, force: true }),
  rmdir: (path) => outside.rmdir('vatState', path),
};

/**
 * Give `dir` the owner's rwx, then list the directories under it (links not followed). A
 * directory already gone is nothing to grant: `rm`'s recursion removes siblings concurrently and
 * goes on after it has rejected, so the walk can meet one it has just taken.
 */
async function grantOwner(fs: RemovalFs, dir: string): Promise<string[]> {
  try {
    await fs.chmod(dir, OWNER_RWX);
    const entries = await fs.list(dir);
    return entries.filter((entry) => !entry.isSymbolicLink() && entry.isDirectory()).map((entry) => safePath.join(dir, entry.name));
  } catch (error: unknown) {
    if (isPathAbsentError(error)) return [];
    throw error;
  }
}

/**
 * Give every directory of `level` and below the owner's rwx, each before it is listed: one
 * level at a time, at most `FS_CONCURRENCY` in flight however wide or deep the tree is.
 */
async function grantOwnerWalk(fs: RemovalFs, level: readonly string[]): Promise<void> {
  if (level.length === 0) return;
  const next = await mapWithConcurrency(level, (dir) => grantOwner(fs, dir));
  await grantOwnerWalk(fs, next.flat());
}

/**
 * Remove `entry` — a tree, a file or a link (never what it points at) — whatever
 * the modes under it: the root gets the owner's rwx first, and a removal still
 * refused (`EACCES` / `EPERM`: a read-only directory deeper down refuses the
 * removal of its entries) is retried once every directory under it has been given
 * them too. Nothing there is not a failure. A root the OS will not chmod is still
 * removed when the removal itself is allowed. Done means not there: a removal that
 * resolved with the entry still present (`rm`'s `force` reading its own listing's
 * ENOENT as "gone") is run once more, and a plain `rmdir` then throws why it stays.
 *
 * @throws the raw errno of the chmod, listing or removal that failed
 */
export async function removeEntry(entry: string): Promise<void> {
  await removeWith(ORDINARY_REMOVAL, entry);
}

/** {@link removeEntry} through `fs`. */
async function removeWith(fs: RemovalFs, entry: string): Promise<void> {
  assertNoSnapshotCovers(entry);
  if (!(await removeOnce(fs, entry))) return;
  // `rm` with `force` takes an ENOENT from its own listing for "already gone" and resolves with the entry
  // still there: done is what is not there. Once more; then the non-recursive removal names why it stays.
  if (!(await present(fs, entry))) return;
  await removeOnce(fs, entry);
  if (await present(fs, entry)) await fs.rmdir(entry);
}

/**
 * The `lstat` of `entry`, or `undefined` when nothing — a dangling link included — is there. "Nothing
 * there" is believed only when the parent's listing agrees: an `lstat` answering ENOTDIR for a parked
 * tree that WAS there read as "already gone", and the run exited 0 with the tree left behind.
 */
async function examined(fs: RemovalFs, entry: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(entry);
  } catch (error: unknown) {
    if (!isPathAbsentError(error)) throw error;
    requireConfirmedAbsent(entry, error, { action: 'remove the entry', path: entry }, { follows: false, sideOf: everywhere('destination') });
    return undefined;
  }
}

/** Whether anything is at `entry` (see {@link examined}); a refusal is thrown. */
async function present(fs: RemovalFs, entry: string): Promise<boolean> {
  return (await examined(fs, entry)) !== undefined;
}

/** One removal pass (see {@link removeEntry}); `false` when nothing was there to remove. */
async function removeOnce(fs: RemovalFs, entry: string): Promise<boolean> {
  const stats = await examined(fs, entry);
  if (stats === undefined) return false;
  const directory = stats.isDirectory();
  // Best effort: a root the OS will not chmod may still be removable, and the walk below asks again.
  if (directory) await fs.chmod(entry, OWNER_RWX).catch((error_: unknown) => error_);
  try {
    await fs.rm(entry);
  } catch (error: unknown) {
    if (!directory || !isAccessRefusedError(error)) throw error;
    await grantOwnerWalk(fs, [entry]);
    await fs.rm(entry);
  }
  return true;
}

/** Where a write to `dest` really lands: a link's target (so a dotfiles link stays a link), or `dest` itself. */
async function writeTarget(dest: string): Promise<{ path: string; mode: number | undefined }> {
  try {
    // The one native realpath rule (`realpathNative`): an unanswerable volume is asked again by the JS walk.
    // `dest` is the path the verb itself names — the operator's own, so its own link is the edge.
    const real = await realpathNative(dest, dest);
    return { path: real, mode: (await requireFollowedStat(real, real)).mode & 0o7777 };
  } catch (error: unknown) {
    if (isPathAbsentError(error)) return { path: dest, mode: undefined };
    throw error;
  }
}

/**
 * Prove an existing file writable as it is, by opening it for writing — no truncation, no
 * creation — and closing it. A rename over a file needs only its directory's permission, so
 * without this a file its owner made read-only (or Windows marked read-only) would be replaced
 * where a write in place is refused. An open, not `access`: on Windows `access` does not consult ACLs.
 */
async function proveWritable(file: string): Promise<void> {
  const opened = await openFile(file, 'r+');
  await opened.close();
}

/**
 * Replace the file `dest` with `contents` in one step: the bytes go to a temp
 * name beside it, which is then renamed over it ({@link renameFileAtomic}). A
 * write that fails — a full disk mid-write — leaves `dest` byte-equal and the
 * temp removed (a temp that will not go is recorded beside the thrown error:
 * `suppressedFaultsOf`). An existing file keeps its mode, and must be writable as it is: one
 * a write in place would be refused (a read-only file) is refused before anything is written,
 * never replaced by the rename. A link is written through, so it stays a link to the replaced file.
 *
 * @param dest - The file to replace or create
 * @param contents - Its new bytes
 * @throws the raw errno, for the caller to classify on the side it knows
 */
export async function replaceFile(dest: string, contents: string | Uint8Array): Promise<void> {
  assertNoSnapshotCovers(dest);
  const target = await writeTarget(dest);
  if (target.mode !== undefined) await proveWritable(target.path);
  const temp = stagingName(target.path);
  try {
    const staged = await openFile(temp, 'wx');
    try {
      await staged.write(contents);
    } finally {
      await staged.close();
    }
    if (target.mode !== undefined) await chmod(temp, target.mode);
    await renameFileAtomic(temp, target.path);
  } catch (error: unknown) {
    await rm(temp, { force: true }).catch((error_: unknown) => {
      recordSuppressedFault(error, classifyFsFault(error_, { side: 'destination', action: 'remove the temporary file', path: temp }));
    });
    throw error;
  }
}

/** What is at `path`, never following a link; `undefined` when nothing is. A refusal is thrown raw. */
export async function entryAt(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if (isPathAbsentError(error)) return undefined;
    throw error;
  }
}

/**
 * The directory `segments` name under `dir`, each component a REAL directory: made (a plain `mkdir`)
 * when absent, refused when a link or a file stands there. One component at a time — each must be a
 * directory before the next is looked at.
 */
async function plainDirectoryUnder(dir: string, segments: readonly string[], writing: string): Promise<string> {
  const [segment, ...rest] = segments;
  if (segment === undefined) return dir;
  const next = safePath.join(dir, segment);
  const there = await entryAt(next);
  if (there === undefined) await mkdir(next);
  else if (!there.isDirectory()) throw entryInTheWayFault(next, writing, undefined);
  return plainDirectoryUnder(next, rest, writing);
}

/** The components of `relative`, a path under a tree's root. A `..` would leave the tree: a defect in the caller. */
function segmentsUnderRoot(relative: string): string[] {
  const segments = toForwardSlash(relative).split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.includes('..')) throw new TypeError(`"${relative}" is not a path under the tree's root`);
  return segments;
}

/**
 * Make the directory `relative` under `root` — a tree VAT is building, which may hold whatever its
 * source shipped, links included — without ever going through a link: every component must be a real
 * directory (adopted when there, made by a plain `mkdir` when absent). What a recursive `mkdir`
 * would do instead is follow a link standing where a component goes, out of the tree.
 *
 * @param root - The tree's root, which the caller made
 * @param relative - The directory, relative to `root`, forward slashes
 * @param writing - What the directory is for, for a refusal's message
 * @returns The directory's path
 * @throws FsFaultError side `source`, origin `content`, class `occupied`, naming the link or file
 *   standing where a directory goes; any other failure is the raw errno
 */
export async function makeDirectoryUnder(root: string, relative: string, writing: string): Promise<string> {
  assertNoSnapshotCovers(safePath.join(root, relative));
  return await withGivenRoot(root, () => plainDirectoryUnder(root, segmentsUnderRoot(relative), writing));
}

/** What decides the entry already AT the name of a file VAT makes under a tree, and what a refusal calls the file. */
export interface FileUnderOptions {
  /**
   * - `refuse`: anything there refuses the file.
   * - `replace`: a regular file there is removed first (VAT's own earlier output, or a file the source
   *   shipped that VAT's supersedes); a link or a directory still refuses.
   */
  readonly existing: 'refuse' | 'replace';
  /** What the file is, for a refusal's message. */
  readonly writing: string;
}

/**
 * The ONE way VAT makes a file in a tree it is building — a staged tree that may hold whatever its
 * source shipped, links included — without ever writing over or through what is already there.
 *
 * Every directory of `relative` under `root` must be a real directory (a link standing where one goes
 * would carry the write outside the tree); a missing one is made by a plain `mkdir`. The file itself
 * is made by `create`, which must be an EXCLUSIVE create (`wx`), after a look at its name: Windows
 * makes the file a dangling link names, where every other system refuses the link. What stays possible
 * there is a link put at the name between the look and the create.
 *
 * @throws FsFaultError side `source`, origin `content`, class `occupied`, naming the entry in the
 *   way; any other failure is the raw errno, for the caller's boundary to classify
 */
async function createUnder<T>(root: string, relative: string, options: FileUnderOptions, create: (target: string) => Promise<T>): Promise<T> {
  const segments = segmentsUnderRoot(relative);
  const name = segments.at(-1);
  if (name === undefined) throw new TypeError(`"${relative}" names no file under the tree's root`);
  assertNoSnapshotCovers(safePath.join(root, relative));
  const target = safePath.join(await plainDirectoryUnder(root, segments.slice(0, -1), options.writing), name);
  const there = await entryAt(target);
  if (there !== undefined) {
    if (options.existing === 'refuse' || !there.isFile()) throw entryInTheWayFault(target, options.writing, undefined);
    await unlink(target);
  }
  try {
    return await create(target);
  } catch (error: unknown) {
    throw isAlreadyExistsError(error) ? entryInTheWayFault(target, options.writing, error) : error;
  }
}

/**
 * Write a file VAT makes into a tree it is building, never over or through what is already there
 * (see {@link createUnder}: real directories only, an exclusive create, `existing` deciding the
 * entry at the file's own name).
 *
 * @param root - The tree's root, which the caller made
 * @param relative - The file, relative to `root`, forward slashes
 * @param contents - Its bytes
 * @param options - `existing`, and `writing`: what the file is, for a refusal's message
 * @throws FsFaultError side `source`, origin `content`, class `occupied`, naming the entry in the
 *   way; any other failure is the raw errno, for the caller's boundary to classify
 */
export async function writeFileUnder(root: string, relative: string, contents: string | Uint8Array, options: FileUnderOptions): Promise<void> {
  await withGivenRoot(root, () => createUnder(root, relative, options, (target) => writeFile(target, contents, { flag: 'wx' })));
}

/**
 * The mode a file VAT creates is given: a fixed mode, or one decided from the mode the exclusive
 * create gave it (the process's umask decides that), asked of the file itself only then.
 */
type FileMode = number | ((created: number) => number);

/** The bytes a created file is filled with: all at once, or as they arrive. */
type FileBytes = string | Uint8Array | AsyncIterable<Uint8Array>;

/**
 * Fill `file`, one this verb has just created exclusively, with `bytes`, then give it `mode`, then
 * close it: bytes and mode both go to that very file, never to a path, so nothing swapped in after
 * the create (a link least of all) is written or chmod-ed through. A failure is the answer: the
 * file is still closed, and a close refused after it is not a second one.
 *
 * @param file - The created file, open for writing
 * @param bytes - Its bytes; an iterable is written one chunk at a time
 * @param mode - Its mode (see {@link FileMode})
 */
export async function fillCreatedFile(file: CountedFile, bytes: FileBytes, mode: FileMode): Promise<void> {
  try {
    if (typeof bytes === 'string' || bytes instanceof Uint8Array) await file.write(bytes);
    else for await (const chunk of bytes) await file.write(chunk);
    await file.chmod(typeof mode === 'number' ? mode : mode((await file.stat()).mode));
  } catch (error: unknown) {
    await file.close().catch(() => undefined);
    throw error;
  }
  await file.close();
}

/** What {@link createFileUnder} is told: as {@link writeFileUnder}, and the file's mode. */
interface CreateFileUnderOptions extends FileUnderOptions {
  readonly mode: FileMode;
}

/**
 * Create a file VAT makes into a tree it is building as {@link writeFileUnder} does (real
 * directories only, an exclusive create, `existing` deciding the entry at its name), fill it with
 * `bytes` and give it `options.mode`, all through the one file the create opened
 * ({@link fillCreatedFile}).
 *
 * @param root - The tree's root, which the caller made
 * @param relative - The file, relative to `root`, forward slashes
 * @param bytes - Its bytes, all at once or as they arrive
 * @param options - `mode`, `existing`, and `writing`: what the file is, for a refusal's message
 * @throws FsFaultError side `source`, origin `content`, class `occupied`, naming the entry in the
 *   way; whatever an iterable `bytes` throws; any other failure is the raw errno
 */
export async function createFileUnder(root: string, relative: string, bytes: FileBytes, options: CreateFileUnderOptions): Promise<void> {
  await withGivenRoot(root, async () => {
    const file = await createUnder(root, relative, options, (target) => openFile(target, 'wx'));
    await fillCreatedFile(file, bytes, options.mode);
  });
}

/** The classified fault disposing of `dir` raised, or `undefined` once it is gone. A non-filesystem error is a defect and propagates. */
async function disposalFault(dir: string): Promise<unknown> {
  try {
    await removeWith(TEMP_REMOVAL, dir);
    return undefined;
  } catch (error: unknown) {
    return classifiedDisposalFault(dir, error);
  }
}

/** What a failed disposal of `dir` threw, classified; a non-filesystem error is a defect and is rethrown. */
function classifiedDisposalFault(dir: string, error: unknown): unknown {
  // The action names the directory: what is left is all of it, while the errno may name an entry deep inside.
  const fault = classifyFsFault(error, { side: 'environment', action: `remove the temporary directory ${dir}`, path: dir });
  if (!isFsFaultError(fault)) throw error;
  return fault;
}

/**
 * Remove a temporary directory, its modes notwithstanding — only one strictly
 * under the temp directory (`normalizedTmpdir()`): this removal makes a read-only
 * tree writable before it deletes it, so a wrong argument (an empty string, a
 * project directory) must be refused before anything is touched. A directory
 * elsewhere that VAT owns goes through a `remove` plan.
 *
 * @param dir - The directory
 * @returns `undefined` when it is gone (or was never there); otherwise the leftover: the
 *   classified fault (an `FsFaultError`, side `environment`) whose message names the directory,
 *   for the caller to report as the one `TREE_CLEANUP_INCOMPLETE` warning beside its work
 * @throws VatError {@link TEMP_DIR_OUTSIDE_TMPDIR_CODE} — a defect in the caller — for a
 *   directory not strictly under the temp directory, with nothing removed
 */
export async function disposeTempDir(dir: string): Promise<unknown> {
  refuseOutsideTmpdir(dir);
  return await disposalFault(dir);
}

/** How many times {@link disposeTempDirSync} retries a transient refusal (`EBUSY`, `EPERM`, `ENOTEMPTY`, …). */
const SYNC_DISPOSAL_RETRIES = 4;
/** The first retry's delay; each further one waits this much longer (Node's linear backoff). */
const SYNC_DISPOSAL_RETRY_DELAY_MS = 40;

/**
 * {@link disposeTempDir}, synchronously — for a process on its way OUT, where no promise will ever
 * settle: a signal handler about to re-raise, an `exit` listener. Same refusal of any directory not
 * strictly under the temp directory, same answer.
 *
 * ⚠️ No mode repair: it is for a directory the process filled with its own ordinary files. A
 * SHORT bounded retry ({@link SYNC_DISPOSAL_RETRIES} × {@link SYNC_DISPOSAL_RETRY_DELAY_MS}, linear
 * backoff, at most ~0.4 s) covers the one transient refusal a dying process meets: on Windows a
 * child it has just terminated still holds a handle in the directory for a moment, and removal
 * answers `EBUSY`/`EPERM` until the OS lets go. Anything still there after it is answered as the
 * leftover fault.
 *
 * @param dir - The directory
 * @returns `undefined` when it is gone (or was never there); otherwise the leftover fault
 * @throws VatError {@link TEMP_DIR_OUTSIDE_TMPDIR_CODE} — a defect in the caller — for a
 *   directory not strictly under the temp directory, with nothing removed
 */
export function disposeTempDirSync(dir: string): unknown {
  refuseOutsideTmpdir(dir);
  try {
    outside.rmSync('vatState', dir, { recursive: true, force: true, maxRetries: SYNC_DISPOSAL_RETRIES, retryDelay: SYNC_DISPOSAL_RETRY_DELAY_MS });
    return undefined;
  } catch (error: unknown) {
    return classifiedDisposalFault(dir, error);
  }
}

/** Refuse (a defect in the caller) a directory to dispose of that is not strictly under the temp directory. */
function refuseOutsideTmpdir(dir: string): void {
  const tmp = normalizedTmpdir();
  const refusal = tempDirRefusal(dir, toForwardSlash(tmp), isUnderRoot(tmp, dir));
  if (refusal !== undefined) throw refusal;
}

/**
 * Dispose of a temporary directory because the work that owned it failed — for a directory
 * whose lifetime is not one call (one handed back to the caller on success, removed only on
 * failure), where {@link withTempDir} cannot hold it. The failure stays the answer: a
 * disposal fault is recorded beside it (`suppressedFaultsOf`), never thrown in its place.
 *
 * @param dir - The directory, strictly under the temp directory
 * @param failure - What the work threw; the caller rethrows it
 * @returns `undefined` when the directory went; otherwise the leftover fault, already recorded
 *   beside `failure` — for a caller that must also say so where no report will carry the failure
 * @throws VatError {@link TEMP_DIR_OUTSIDE_TMPDIR_CODE} — a defect in the caller — for a
 *   directory not strictly under the temp directory, with nothing removed
 */
export async function disposeTempDirAfterFailure(dir: string, failure: unknown): Promise<unknown> {
  refuseOutsideTmpdir(dir);
  const fault = await disposalFault(dir);
  if (fault !== undefined) recordSuppressedFault(failure, fault);
  return fault;
}

/** What {@link withTempDir} hands back once its work SUCCEEDED: the work's value, and what the disposal left. */
export interface TempDirOutcome<T> {
  /** What `work` returned. */
  readonly value: T;
  /**
   * `undefined` when the directory went; otherwise the classified fault (an `FsFaultError`, side
   * `environment`, its message naming the directory) of a directory the OS would not remove. The
   * work is DONE: this is never its refusal, but the one `TREE_CLEANUP_INCOMPLETE` warning a verb
   * reports beside the work it finished.
   */
  readonly leftover: unknown;
}

/**
 * Run `work` in a fresh directory under the temp dir (`normalizedTmpdir()`), and
 * dispose of it after, whatever happened.
 *
 * The work's error always wins: rethrown unchanged — never wrapped, never given a
 * cause, never mutated — with a disposal failure recorded beside it
 * (`suppressedFaultsOf`), so a report still names the directory left behind.
 * When the work succeeded, nothing is thrown: the value comes back with the
 * disposal's `leftover` (see {@link TempDirOutcome}), for the caller to report.
 *
 * @param prefix - `mkdtemp` prefix, so a leaked directory names its owner
 * @param work - Given the directory's forward-slash path
 */
export async function withTempDir<T>(prefix: string, work: (dir: string) => Promise<T>): Promise<TempDirOutcome<T>> {
  const tmp = normalizedTmpdir();
  const dir = toForwardSlash(await withFsFault({ side: 'environment', action: 'create a temporary directory', path: tmp }, () => outside.mkdtemp('vatState', safePath.join(tmp, prefix))));
  let value: T;
  try {
    value = await work(dir);
  } catch (error: unknown) {
    await disposeTempDirAfterFailure(dir, error);
    throw error;
  }
  return { value, leftover: await disposalFault(dir) };
}
