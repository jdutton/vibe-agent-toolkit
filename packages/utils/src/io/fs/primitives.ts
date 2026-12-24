/**
 * The fs primitives: the one place VAT calls a `node:fs` member. Each export mirrors the node
 * member it wraps (`lstatSync`, `readdir`, `realpathSync.native`, ...), so moving a caller here is
 * a change of its import specifier; the narrow lint rules read an import of this module as the
 * node module it wraps (`fs-binding-scan.cjs`), so a caller is judged exactly as before.
 *
 * Every primitive hands its node call to a `perform` form (`io/place/primitives.ts`), which counts it
 * first and times it: the operation's counter and its place's counter each move once, whether the
 * call succeeds or throws.
 * A read or write also counts the bytes it actually moved (`io.fs.readBytes`, `io.fs.writtenBytes`).
 *
 * Every node member is looked up AT CALL TIME on the default `node:fs` object (`nodeFs.lstatSync`,
 * `nodeFs.promises.readdir`, `nodeFs.realpathSync.native`), never captured at load: fault-fs, the
 * lab's io counter and the refusal doubles patch that object, and a captured reference is blind to
 * them.
 *
 * No raw handle leaves: {@link openFile}, {@link openForReading}, {@link openForReadingNoFollow} and the
 * synchronous forms return counted objects, never a FileHandle, a file descriptor or a Dir.
 *
 * Each operation is written once, taking the purpose first (`null` for an ordinary call): the
 * exports here are the ordinary calls, and {@link outside} is the same operations with a REQUIRED
 * purpose.
 *
 * Uncounted by design: {@link homeDirectory}, {@link tempDirectoryName}, {@link operatorUserName},
 * {@link currentDirectory} and {@link changeDirectory} act on process state, as the environment does; a later primitive acting on a path built from them is
 * classified. Closing a file is not counted, so not timed: it moves no bytes and touches no new place.
 */

import { constants } from 'node:buffer';
import nodeFs, { type BigIntStats, type Dirent, type MakeDirectoryOptions, type RmOptions, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import nodeOs from 'node:os';

import { isLinkLoopError } from '../../errors/errno-table.js';
import { linkRefused, openRefused, refuseSpecialFile, refuseUnlessNamed } from '../../special-file.js';
import { TextTooLargeError } from '../../text-content.js';
import { countIo } from '../../work-counters.js';
import { readEnv } from '../env.js';
import type { IoOperation } from '../place/io-timing.js';
import { performAsync, performLater, performSteps, performSync } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

/** Each operation's counter, named once. */
const OP = {
  stat: 'io.fs.stat',
  lstat: 'io.fs.lstat',
  readdir: 'io.fs.readdir',
  realpath: 'io.fs.realpath',
  readlink: 'io.fs.readlink',
  access: 'io.fs.access',
  open: 'io.fs.open',
  reads: 'io.fs.reads',
  writes: 'io.fs.writes',
  mkdir: 'io.fs.mkdir',
  remove: 'io.fs.remove',
  rename: 'io.fs.rename',
  symlink: 'io.fs.symlink',
  chmod: 'io.fs.chmod',
} as const satisfies Readonly<Record<string, IoOperation>>;

/** The purpose an operation was called with: `null` for an ordinary call. */
type CalledWith = IoPurpose | null;

/** An operation written once, purpose first. */
type Operation<A extends unknown[], R> = (purpose: CalledWith, ...args: A) => R;

/** The ordinary call of `operation`: no purpose. Keeps a generic operation generic. */
function ordinary<A extends unknown[], R>(operation: Operation<A, R>): (...args: A) => R {
  return (...args) => operation(null, ...args);
}

/** The purpose call of `operation`: a purpose is required, with no default. */
function purposed<A extends unknown[], R>(operation: Operation<A, R>): (purpose: IoPurpose, ...args: A) => R {
  return operation;
}

/** A node callback-style call, as a promise. */
function promised<T>(start: (done: (error: NodeJS.ErrnoException | null, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    start((error, value) => {
      if (error === null) resolve(value);
      else reject(error);
    });
  });
}

/** The bytes `data` occupies once written with `encoding`. */
function byteLengthOf(data: string | Uint8Array, encoding: BufferEncoding | undefined): number {
  return typeof data === 'string' ? Buffer.byteLength(data, encoding ?? 'utf8') : data.byteLength;
}

/** A read of up to `buffer.byteLength` bytes at `position` (`null`: the current position). */
export type ReadPosition = number | null;

/** Count the bytes one read moved, after the node call answered; returns them. */
function countRead(bytes: number): number {
  countIo('io.fs.readBytes', bytes);
  return bytes;
}

/** Count the bytes one write moved, after the node call answered. */
function countWritten(bytes: number): void {
  countIo('io.fs.writtenBytes', bytes);
}

// ---- stat, lstat ----------------------------------------------------------------------------

/** The options a stat accepts here: `bigint` only. */
export interface StatOptions {
  readonly bigint?: boolean;
}

/** Plain stats, unless `bigint: true` was asked. */
type StatsFor<O> = O extends { readonly bigint: true } ? BigIntStats : Stats;

/** No options: plain stats. */
export interface PlainStat {
  readonly bigint?: false;
}

const lstatSyncAs = <const O extends StatOptions = PlainStat>(purpose: CalledWith, path: string, options?: O): StatsFor<O> => {
  return performSync('lstatSync', OP.lstat, path, purpose, () => nodeFs.lstatSync(path, options)) as StatsFor<O>;
};

const statSyncAs = <const O extends StatOptions = PlainStat>(purpose: CalledWith, path: string, options?: O): StatsFor<O> => {
  return performSync('statSync', OP.stat, path, purpose, () => nodeFs.statSync(path, options)) as StatsFor<O>;
};

const lstatAs = async (purpose: CalledWith, path: string): Promise<Stats> => {
  return await performAsync('lstat', OP.lstat, path, purpose, () => nodeFs.promises.lstat(path));
};

const statAs = async (purpose: CalledWith, path: string): Promise<Stats> => {
  return await performAsync('stat', OP.stat, path, purpose, () => nodeFs.promises.stat(path));
};

// ---- readdir, opendir -----------------------------------------------------------------------

/** The options a listing accepts here: `withFileTypes` only. */
export interface ListOptions {
  readonly withFileTypes?: boolean;
}

/** Names, unless `withFileTypes: true` was asked. */
type ListingFor<O> = O extends { readonly withFileTypes: true } ? Dirent[] : string[];

/** No options: names. */
export interface PlainList {
  readonly withFileTypes?: false;
}

const readdirSyncAs = <const O extends ListOptions = PlainList>(purpose: CalledWith, path: string, options?: O): ListingFor<O> => {
  const listing = performSync<Dirent[] | string[]>('readdirSync', OP.readdir, path, purpose, () =>
    options?.withFileTypes === true ? nodeFs.readdirSync(path, { withFileTypes: true }) : nodeFs.readdirSync(path),
  );
  return listing as ListingFor<O>;
};

const readdirAs = async <const O extends ListOptions = PlainList>(purpose: CalledWith, path: string, options?: O): Promise<ListingFor<O>> => {
  const listing = await performAsync<Dirent[] | string[]>('readdir', OP.readdir, path, purpose, () =>
    options?.withFileTypes === true ? nodeFs.promises.readdir(path, { withFileTypes: true }) : nodeFs.promises.readdir(path),
  );
  return listing as ListingFor<O>;
};

/**
 * A directory's entry names, read one at a time (an opendir loop) so a caller may stop early; the
 * directory is closed when the iteration ends, however it ends. Counted once, as one listing, when
 * the iteration starts, and timed without what the caller does between two names.
 */
function* opendirNamesSyncAs(purpose: CalledWith, path: string): Generator<string, void, undefined> {
  const step = performSteps('opendirNamesSync', OP.readdir, path, purpose);
  const opened = step(() => nodeFs.opendirSync(path));
  const next = (): Dirent | null => step(() => opened.readSync());
  try {
    for (let entry = next(); entry !== null; entry = next()) yield entry.name;
  } finally {
    step(() => opened.closeSync());
  }
}

// ---- realpath, readlink, exists -------------------------------------------------------------

const realpathSyncAs = (purpose: CalledWith, path: string): string => {
  return performSync('realpathSync', OP.realpath, path, purpose, () => nodeFs.realpathSync(path));
};

const realpathSyncNativeAs = (purpose: CalledWith, path: string): string => {
  return performSync('realpathSync.native', OP.realpath, path, purpose, () => nodeFs.realpathSync.native(path));
};

/** The JS walk (`fs.realpath`), as a promise: `fs.promises.realpath` is the native call. */
const realpathAs = async (purpose: CalledWith, path: string): Promise<string> => {
  return await performAsync('realpath', OP.realpath, path, purpose, () => promised<string>((done) => nodeFs.realpath(path, done)));
};

const realpathNativeAs = async (purpose: CalledWith, path: string): Promise<string> => {
  return await performAsync('realpath.native', OP.realpath, path, purpose, () => promised<string>((done) => nodeFs.realpath.native(path, done)));
};

const readlinkSyncAs = (purpose: CalledWith, path: string): string => {
  return performSync('readlinkSync', OP.readlink, path, purpose, () => nodeFs.readlinkSync(path));
};

const readlinkAs = async (purpose: CalledWith, path: string): Promise<string> => {
  return await performAsync('readlink', OP.readlink, path, purpose, () => nodeFs.promises.readlink(path));
};

const existsSyncAs = (purpose: CalledWith, path: string): boolean => {
  return performSync('existsSync', OP.access, path, purpose, () => nodeFs.existsSync(path));
};

/** What a caller must be allowed to do with a path; `enter` is to run a file, or to reach what is in a directory. */
type PathNeed = 'read' | 'write' | 'enter';

/** Node's flag for each need. Read at the call, so a partial `node:fs` mock need not supply it. */
const NEED_FLAGS = {
  read: () => nodeFs.constants.R_OK,
  write: () => nodeFs.constants.W_OK,
  enter: () => nodeFs.constants.X_OK,
} as const satisfies Readonly<Record<PathNeed, () => number>>;

/**
 * Refuse a path this process may not use as `needs` say, all of them at once. A listing does not
 * answer this: a directory that can be read but not entered lists, and nothing in it opens.
 * Windows judges only that the path is there and, for `write` of a file, its read-only attribute.
 *
 * @throws What `access` throws: `EACCES` or `EPERM` when refused, `ENOENT` when nothing is there
 */
const accessSyncAs = (purpose: CalledWith, path: string, needs: readonly [PathNeed, ...PathNeed[]]): void => {
  const mode = needs.reduce((flags, need) => flags | NEED_FLAGS[need](), 0);
  performSync('accessSync', OP.access, path, purpose, () => nodeFs.accessSync(path, mode));
};

// ---- whole-file read and write --------------------------------------------------------------

const readFileSyncAs = (purpose: CalledWith, path: string): Buffer => {
  const bytes = performSync('readFileSync', OP.reads, path, purpose, () => nodeFs.readFileSync(path));
  countRead(bytes.byteLength);
  return bytes;
};

/** `readFile` itself, not an open and its reads: one node call, no `fstat`, no refusal of a special file. */
const readFileAs = async (purpose: CalledWith, path: string): Promise<Buffer> => {
  const bytes = await performAsync('readFile', OP.reads, path, purpose, () => nodeFs.promises.readFile(path));
  countRead(bytes.byteLength);
  return bytes;
};

/**
 * `readFile`, of a pipe too, given up at the most bytes one string can hold: a file that never ends does.
 *
 * @throws TextTooLargeError past that size
 */
const readFileForTextAs = async (purpose: CalledWith, path: string): Promise<Buffer> => {
  const bytes = await performAsync('readFile', OP.reads, path, purpose, async () => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of nodeFs.createReadStream(path) as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > constants.MAX_STRING_LENGTH) throw new TextTooLargeError(size);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  });
  countRead(bytes.byteLength);
  return bytes;
};

/** The options a whole-file write accepts here. */
export interface WriteOptions {
  readonly encoding?: BufferEncoding;
  /** The open flag: `'wx'` refuses an existing file. */
  readonly flag?: string;
  readonly mode?: number;
}

const writeFileSyncAs = (purpose: CalledWith, path: string, data: string | Uint8Array, options?: WriteOptions): void => {
  performSync('writeFileSync', OP.writes, path, purpose, () => nodeFs.writeFileSync(path, data, options));
  countWritten(byteLengthOf(data, options?.encoding));
};

const writeFileAs = async (purpose: CalledWith, path: string, data: string | Uint8Array, options?: WriteOptions): Promise<void> => {
  await performAsync('writeFile', OP.writes, path, purpose, () => nodeFs.promises.writeFile(path, data, options));
  countWritten(byteLengthOf(data, options?.encoding));
};

// ---- create, remove, rename, link, mode -----------------------------------------------------

const mkdirSyncAs = (purpose: CalledWith, path: string, options?: MakeDirectoryOptions): string | undefined => {
  return performSync('mkdirSync', OP.mkdir, path, purpose, () => nodeFs.mkdirSync(path, options));
};

const mkdirAs = async (purpose: CalledWith, path: string, options?: MakeDirectoryOptions): Promise<string | undefined> => {
  return await performAsync('mkdir', OP.mkdir, path, purpose, () => nodeFs.promises.mkdir(path, options));
};

/** A new directory named `prefix` plus six random characters, classified by its prefix. */
const mkdtempAs = async (purpose: CalledWith, prefix: string): Promise<string> => {
  return await performAsync('mkdtemp', OP.mkdir, prefix, purpose, () => nodeFs.promises.mkdtemp(prefix));
};

/** One remove per call: a recursive remove is the library's edge, counted once. */
const rmSyncAs = (purpose: CalledWith, path: string, options?: RmOptions): void => {
  performSync('rmSync', OP.remove, path, purpose, () => nodeFs.rmSync(path, options));
};

const rmAs = async (purpose: CalledWith, path: string, options?: RmOptions): Promise<void> => {
  await performAsync('rm', OP.remove, path, purpose, () => nodeFs.promises.rm(path, options));
};

const rmdirAs = async (purpose: CalledWith, path: string): Promise<void> => {
  await performAsync('rmdir', OP.remove, path, purpose, () => nodeFs.promises.rmdir(path));
};

const unlinkAs = async (purpose: CalledWith, path: string): Promise<void> => {
  await performAsync('unlink', OP.remove, path, purpose, () => nodeFs.promises.unlink(path));
};

/** One file or link; a directory is refused with the OS errno (`rmSync` refuses it with its own code). */
const unlinkSyncAs = (purpose: CalledWith, path: string): void => {
  performSync('unlinkSync', OP.remove, path, purpose, () => nodeFs.unlinkSync(path));
};

/** Classified by the path written: the destination. */
const renameAs = async (purpose: CalledWith, from: string, to: string): Promise<void> => {
  await performAsync('rename', OP.rename, to, purpose, () => nodeFs.promises.rename(from, to));
};

/**
 * A link's type, required: with none, Node on Windows `stat`s the target to pick one, a follow of
 * the link's unread text (`local/no-link-following-fs`).
 */
export type SymlinkType = 'file' | 'dir' | 'junction';

/** Classified by the path written: the link. */
const symlinkSyncAs = (purpose: CalledWith, target: string, path: string, type: SymlinkType): void => {
  performSync('symlinkSync', OP.symlink, path, purpose, () => nodeFs.symlinkSync(target, path, type));
};

const symlinkAs = async (purpose: CalledWith, target: string, path: string, type: SymlinkType): Promise<void> => {
  await performAsync('symlink', OP.symlink, path, purpose, () => nodeFs.promises.symlink(target, path, type));
};

const chmodAs = async (purpose: CalledWith, path: string, mode: number): Promise<void> => {
  await performAsync('chmod', OP.chmod, path, purpose, () => nodeFs.promises.chmod(path, mode));
};

// ---- open files -----------------------------------------------------------------------------

/**
 * An open file whose every operation is counted against the path it was opened by, and classified
 * against the root it was opened under. No handle leaves: this is the whole surface.
 */
export interface CountedFile {
  /** Read up to `buffer.byteLength` bytes into `buffer` at `position`; returns the bytes read. */
  read(buffer: Uint8Array, position: ReadPosition): Promise<number>;
  /** Write all of `bytes` at the current position. */
  write(bytes: string | Uint8Array): Promise<void>;
  stat(): Promise<Stats>;
  chmod(mode: number): Promise<void>;
  close(): Promise<void>;
}

/** The entry point an open file's operations are listed under. */
const OPEN_FILE = 'openFile';

const openFileAs = async (purpose: CalledWith, path: string, flags: string | number, mode?: number): Promise<CountedFile> => {
  const later = performLater(OPEN_FILE, path, purpose);
  const handle = await performAsync(OPEN_FILE, OP.open, path, purpose, () => nodeFs.promises.open(path, flags, mode));
  return {
    async read(buffer, position) {
      return countRead((await later.async(OP.reads, () => handle.read(buffer, 0, buffer.byteLength, position))).bytesRead);
    },
    async write(bytes) {
      await later.async(OP.writes, () => handle.writeFile(bytes));
      countWritten(byteLengthOf(bytes, undefined));
    },
    stat: async () => await later.async(OP.stat, () => handle.stat()),
    chmod: async (newMode) => {
      await later.async(OP.chmod, () => handle.chmod(newMode));
    },
    close: () => handle.close(),
  };
};

/**
 * A file opened for reading: its size and mode from the one `fstat` made at the open, and counted
 * reads. No handle leaves.
 */
export interface CountedReader {
  /** Read up to `buffer.byteLength` bytes into `buffer` at `position`; returns the bytes read. */
  read(buffer: Uint8Array, position: ReadPosition): Promise<number>;
  /** The file's size in bytes when it was opened. */
  readonly size: number;
  /** The file's mode (type and permission bits) when it was opened. */
  readonly mode: number;
  /**
   * The file's bytes from its start to its end, one counted read per chunk (the last read is the
   * one that finds the end). Each chunk is a buffer of its own.
   */
  chunks(): AsyncIterableIterator<Buffer>;
  /**
   * The file's bytes from offset 0 until a read answers 0, as `readFile` reads: the `size` the
   * open's `fstat` reported is only where the first read stops, so a file that reports 0 (procfs)
   * is still read, a directory still refuses (`EISDIR`), and bytes the file gained after the open
   * are read too. A caller's size cap (a parse cap, an archive cap) is a refusal of `size` before
   * this is called, never a stop inside it. A file past 2 GiB is refused as `readFile` refused it
   * (`ERR_FS_FILE_TOO_LARGE`), before its size is allocated.
   */
  readAll(): Promise<Buffer>;
  close(): Promise<void>;
}

/** {@link CountedReader}'s open, size, mode, reads and `readAll`, synchronously. */
export interface CountedReaderSync {
  read(buffer: Uint8Array, position: ReadPosition): number;
  readonly size: number;
  readonly mode: number;
  /** As {@link CountedReader.readAll}. */
  readAll(): Buffer;
  close(): void;
}

/**
 * The most bytes {@link CountedReader.readAll} reads into one buffer: Node's own `readFile` limit
 * (`kIoMaxLength`, 2 GiB - 1), which it refused past with `ERR_FS_FILE_TOO_LARGE` before reading.
 */
const READ_ALL_MAX_BYTES = 2 ** 31 - 1;

/**
 * Refuse a whole-file read of `size` bytes past {@link READ_ALL_MAX_BYTES}, with the error Node's
 * `readFile` gave for that file: same class, code and message.
 */
function refuseTooLarge(size: number): void {
  if (size <= READ_ALL_MAX_BYTES) return;
  throw Object.assign(new RangeError(`File size (${size}) is greater than 2 GiB`), { code: 'ERR_FS_FILE_TOO_LARGE' });
}

/** The most bytes one read of {@link CountedReader.chunks} asks for. */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Every chunk `read` hands back from `start` until a read finds the end: an iterator, so each
 * read waits on the one before it without an `await` in a loop.
 */
function chunksOf(read: CountedReader['read'], start: number): AsyncIterableIterator<Buffer> {
  let position = start;
  const chunks: AsyncIterableIterator<Buffer> = {
    async next(): Promise<IteratorResult<Buffer, undefined>> {
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const bytesRead = await read(buffer, position);
      if (bytesRead === 0) return { done: true, value: undefined };
      position += bytesRead;
      return { done: false, value: buffer.subarray(0, bytesRead) };
    },
    [Symbol.asyncIterator]: () => chunks,
  };
  return chunks;
}

/**
 * {@link CountedReader.readAll}: the first `size` bytes into one buffer, then chunks until a read
 * answers 0. A file that is still `size` bytes takes one read more than its bytes need, to find the end.
 */
async function bytesToEndOf(read: CountedReader['read'], size: number): Promise<Buffer> {
  refuseTooLarge(size);
  const sized = Buffer.allocUnsafe(size);
  const filled = await fillFrom(read, sized, 0);
  // fillFrom stops short only on a read that answered 0: the end is already found.
  if (filled < size) return sized.subarray(0, filled);
  const parts: Buffer[] = [sized];
  let total = size;
  for await (const chunk of chunksOf(read, size)) {
    total += chunk.byteLength;
    refuseTooLarge(total);
    parts.push(chunk);
  }
  return parts.length === 1 ? sized : Buffer.concat(parts);
}

/** Fill `bytes` from `filled` on, one read after another; returns how many bytes it holds. */
async function fillFrom(read: CountedReader['read'], bytes: Buffer, filled: number): Promise<number> {
  if (filled >= bytes.byteLength) return filled;
  const bytesRead = await read(bytes.subarray(filled), filled);
  return bytesRead === 0 ? filled : await fillFrom(read, bytes, filled + bytesRead);
}

/** {@link bytesToEndOf}, synchronously. */
function bytesToEndOfSync(read: CountedReaderSync['read'], size: number): Buffer {
  refuseTooLarge(size);
  const sized = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const bytesRead = read(sized.subarray(filled), filled);
    if (bytesRead === 0) return sized.subarray(0, filled);
    filled += bytesRead;
  }
  const parts: Buffer[] = [sized];
  for (;;) {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const bytesRead = read(chunk, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
    refuseTooLarge(filled);
    parts.push(chunk.subarray(0, bytesRead));
  }
  return parts.length === 1 ? sized : Buffer.concat(parts);
}

/**
 * The flags to open for reading without waiting on a writer: opening a named pipe blocks until one
 * appears, and `O_NONBLOCK` returns at once so the `fstat` can refuse it. Windows defines no
 * `O_NONBLOCK` (and no FIFOs). Read at the call, so a partial `node:fs` mock need not supply it.
 */
function readWithoutBlocking(): number {
  const nonBlocking: number | undefined = nodeFs.constants.O_NONBLOCK;
  return nodeFs.constants.O_RDONLY | (nonBlocking ?? 0);
}

/** The flag that has the OS refuse a link at the last name, or 0 where there is none (Windows). Read at the call, as above. */
function noFollowFlag(): number {
  const flag: number | undefined = nodeFs.constants.O_NOFOLLOW;
  return flag ?? 0;
}

/** The entry points a reader's operations are listed under. */
const OPEN_FOR_READING = 'openForReading';
const OPEN_FOR_READING_SYNC = 'openForReadingSync';
const OPEN_NO_FOLLOW = 'openForReadingNoFollow';
const OPEN_NO_FOLLOW_SYNC = 'openForReadingNoFollowSync';

/** What the one `fstat` of an open says of the file: all a {@link CountedReader} keeps of it. */
type OpenedFacts = Pick<CountedReader, 'size' | 'mode'>;

/** Open `path` with `flags`, have `judge` accept the open file or throw (it is closed then), and hand back its reader. */
async function openJudged(
  entryPoint: string,
  purpose: CalledWith,
  path: string,
  flags: number,
  judge: (handle: FileHandle) => Promise<OpenedFacts>,
): Promise<CountedReader> {
  const handle = await performAsync(entryPoint, OP.open, path, purpose, () => nodeFs.promises.open(path, flags)).catch((error: unknown) => {
    throw openRefused(path, error);
  });
  let facts: OpenedFacts;
  try {
    facts = await judge(handle);
  } catch (error: unknown) {
    await handle.close();
    throw error;
  }
  const { size, mode } = facts;
  const later = performLater(entryPoint, path, purpose);
  const read: CountedReader['read'] = async (buffer, position) =>
    countRead((await later.async(OP.reads, () => handle.read(buffer, 0, buffer.byteLength, position))).bytesRead);
  return {
    read,
    size,
    mode,
    chunks: () => chunksOf(read, 0),
    readAll: () => bytesToEndOf(read, size),
    close: () => handle.close(),
  };
}

/** The path as it stood before an open that would follow a link: a link or special file is refused, never opened. */
function refuseBeforeOpen(before: BigIntStats, path: string): void {
  if (before.isSymbolicLink()) throw linkRefused(path);
  refuseSpecialFile(before, path);
}

/** What a reader keeps of a `bigint` stat. */
function factsOf(opened: BigIntStats): OpenedFacts {
  return { size: Number(opened.size), mode: Number(opened.mode) };
}

/** `error` as an open with the flag means it: a loop is how the OS refuses a link, or one among the directories above, which is links as well. */
function asRefusedLink(error: unknown, noFollow: number, path: string): unknown {
  return noFollow !== 0 && isLinkLoopError(error) ? linkRefused(path, error) : error;
}

/**
 * Open `path` for reading without ever blocking on it: a named pipe, socket or device is refused
 * (`EFTYPE`) and closed, so only a regular file (or a directory, which a read refuses itself)
 * comes back. Counts the open and one `fstat`.
 *
 * @throws an `EFTYPE` errno for a special file, and whatever `open` or `fstat` throws otherwise
 */
const openForReadingAs = async (purpose: CalledWith, path: string): Promise<CountedReader> => {
  return await openJudged(OPEN_FOR_READING, purpose, path, readWithoutBlocking(), async (handle) => {
    const stats = await performAsync(OPEN_FOR_READING, OP.stat, path, purpose, () => handle.stat());
    refuseSpecialFile(stats, path);
    return stats;
  });
};

/**
 * {@link openForReadingAs}, never through a link at `path`: one there is refused (`EFTYPE`), however
 * late it was put there.
 *
 * `O_NOFOLLOW` has the OS refuse it. Windows has no such flag, and its open follows a link, so there:
 *
 * 1. `lstat`: a link or special file already there is refused and never opened.
 * 2. open, then `fstat` the open file.
 * 3. `lstat` again, and refuse unless the name is that very file and no link. So the bytes are those
 *    of the file that stood at `path` itself, at this moment. A link put there after step 1 is
 *    refused as a link; one also taken away again leaves another file, refused as `EBUSY`; one put
 *    there after step 3 changes nothing, as the file is already open.
 *
 * What stays possible:
 * - Everywhere: a DIRECTORY on the way to `path` swapped for a link. Only the last name is judged.
 * - On Windows: between steps 1 and 2 the open itself may follow a link, so its target (a network
 *   path, say) is contacted, though no byte of it is read. And on a volume that gives files no ids,
 *   a link put there after step 1 and gone by step 3 is not noticed.
 *
 * Counts the open and one `fstat`; without the flag, two `lstat`s more.
 *
 * @throws an `EFTYPE` errno for a link or a special file, `EBUSY` for a file replaced during the
 *   open, and whatever `open`, `fstat` or `lstat` throws otherwise
 */
const openForReadingNoFollowAs = async (purpose: CalledWith, path: string): Promise<CountedReader> => {
  const noFollow = noFollowFlag();
  const look = (): Promise<BigIntStats> => performAsync(OPEN_NO_FOLLOW, OP.lstat, path, purpose, () => nodeFs.promises.lstat(path, { bigint: true }));
  if (noFollow === 0) refuseBeforeOpen(await look(), path);
  try {
    return await openJudged(OPEN_NO_FOLLOW, purpose, path, readWithoutBlocking() | noFollow, async (handle) => {
      const opened = await performAsync(OPEN_NO_FOLLOW, OP.stat, path, purpose, () => handle.stat({ bigint: true }));
      refuseSpecialFile(opened, path);
      if (noFollow === 0) refuseUnlessNamed(opened, await look(), path);
      return factsOf(opened);
    });
  } catch (error: unknown) {
    throw asRefusedLink(error, noFollow, path);
  }
};

/** {@link openJudged}, synchronously. */
function openJudgedSync(entryPoint: string, purpose: CalledWith, path: string, flags: number, judge: (fd: number) => OpenedFacts): CountedReaderSync {
  let fd: number;
  try {
    fd = performSync(entryPoint, OP.open, path, purpose, () => nodeFs.openSync(path, flags));
  } catch (error: unknown) {
    throw openRefused(path, error);
  }
  let facts: OpenedFacts;
  try {
    facts = judge(fd);
  } catch (error: unknown) {
    nodeFs.closeSync(fd);
    throw error;
  }
  const { size, mode } = facts;
  const later = performLater(entryPoint, path, purpose);
  const read: CountedReaderSync['read'] = (buffer, position) =>
    countRead(later.sync(OP.reads, () => nodeFs.readSync(fd, buffer, 0, buffer.byteLength, position)));
  return { read, size, mode, readAll: () => bytesToEndOfSync(read, size), close: () => nodeFs.closeSync(fd) };
}

/** {@link openForReadingAs}, synchronously. */
const openForReadingSyncAs = (purpose: CalledWith, path: string): CountedReaderSync => {
  return openJudgedSync(OPEN_FOR_READING_SYNC, purpose, path, readWithoutBlocking(), (fd) => {
    const stats = performSync(OPEN_FOR_READING_SYNC, OP.stat, path, purpose, () => nodeFs.fstatSync(fd));
    refuseSpecialFile(stats, path);
    return stats;
  });
};

/**
 * Open `path` for reading and close it, reading nothing and asking nothing of the open file: whether
 * it can be opened now is the whole answer. Counts the one open. It never waits on a named pipe, and
 * follows a link as any open does.
 *
 * @throws Whatever `open` throws, unchanged
 */
const openOnceSyncAs = (purpose: CalledWith, path: string): void => {
  nodeFs.closeSync(performSync('openOnceSync', OP.open, path, purpose, () => nodeFs.openSync(path, readWithoutBlocking())));
};

/** {@link openForReadingNoFollowAs}, synchronously: the same steps, refusals and counts. */
const openForReadingNoFollowSyncAs = (purpose: CalledWith, path: string): CountedReaderSync => {
  const noFollow = noFollowFlag();
  const look = (): BigIntStats => performSync(OPEN_NO_FOLLOW_SYNC, OP.lstat, path, purpose, () => nodeFs.lstatSync(path, { bigint: true }));
  if (noFollow === 0) refuseBeforeOpen(look(), path);
  try {
    return openJudgedSync(OPEN_NO_FOLLOW_SYNC, purpose, path, readWithoutBlocking() | noFollow, (fd) => {
      const opened = performSync(OPEN_NO_FOLLOW_SYNC, OP.stat, path, purpose, () => nodeFs.fstatSync(fd, { bigint: true }));
      refuseSpecialFile(opened, path);
      if (noFollow === 0) refuseUnlessNamed(opened, look(), path);
      return factsOf(opened);
    });
  } catch (error: unknown) {
    throw asRefusedLink(error, noFollow, path);
  }
};

// ---- the ordinary calls ---------------------------------------------------------------------

export const lstatSync = ordinary(lstatSyncAs);
export const statSync = ordinary(statSyncAs);
export const lstat = ordinary(lstatAs);
export const stat = ordinary(statAs);
export const readdirSync = ordinary(readdirSyncAs);
export const readdir = ordinary(readdirAs);
export const opendirNamesSync = ordinary(opendirNamesSyncAs);
export const realpathSync = Object.assign(ordinary(realpathSyncAs), { native: ordinary(realpathSyncNativeAs) });
export const realpath = Object.assign(ordinary(realpathAs), { native: ordinary(realpathNativeAs) });
export const readlinkSync = ordinary(readlinkSyncAs);
export const readlink = ordinary(readlinkAs);
export const existsSync = ordinary(existsSyncAs);
export const accessSync = ordinary(accessSyncAs);
export const readFileSync = ordinary(readFileSyncAs);
export const readFile = ordinary(readFileAs);
export const readFileForText = ordinary(readFileForTextAs);
export const writeFileSync = ordinary(writeFileSyncAs);
export const writeFile = ordinary(writeFileAs);
export const mkdirSync = ordinary(mkdirSyncAs);
export const mkdir = ordinary(mkdirAs);
export const mkdtemp = ordinary(mkdtempAs);
export const rmSync = ordinary(rmSyncAs);
export const rm = ordinary(rmAs);
export const rmdir = ordinary(rmdirAs);
export const unlink = ordinary(unlinkAs);
export const unlinkSync = ordinary(unlinkSyncAs);
export const rename = ordinary(renameAs);
export const symlinkSync = ordinary(symlinkSyncAs);
export const symlink = ordinary(symlinkAs);
export const chmod = ordinary(chmodAs);
export const openFile = ordinary(openFileAs);
export const openForReading = ordinary(openForReadingAs);
export const openForReadingSync = ordinary(openForReadingSyncAs);
export const openOnceSync = ordinary(openOnceSyncAs);
export const openForReadingNoFollow = ordinary(openForReadingNoFollowAs);
export const openForReadingNoFollowSync = ordinary(openForReadingNoFollowSyncAs);

/**
 * The same operations with a REQUIRED first `purpose`, no default: the calls made outside the root
 * ON PURPOSE (`outside.readFileSync('vatState', path)`). Each is performed and counted exactly as
 * the ordinary call. A place outside the purpose's places counts `io.place.purposeMismatch`, never
 * `io.place.unintended`; a call that lands inside the root counts by its inside place. Counting
 * only: nothing is refused.
 */
export const outside = Object.freeze({
  lstatSync: purposed(lstatSyncAs),
  statSync: purposed(statSyncAs),
  lstat: purposed(lstatAs),
  stat: purposed(statAs),
  readdirSync: purposed(readdirSyncAs),
  readdir: purposed(readdirAs),
  opendirNamesSync: purposed(opendirNamesSyncAs),
  realpathSync: Object.assign(purposed(realpathSyncAs), { native: purposed(realpathSyncNativeAs) }),
  realpath: Object.assign(purposed(realpathAs), { native: purposed(realpathNativeAs) }),
  readlinkSync: purposed(readlinkSyncAs),
  readlink: purposed(readlinkAs),
  existsSync: purposed(existsSyncAs),
  accessSync: purposed(accessSyncAs),
  readFileSync: purposed(readFileSyncAs),
  readFile: purposed(readFileAs),
  readFileForText: purposed(readFileForTextAs),
  writeFileSync: purposed(writeFileSyncAs),
  writeFile: purposed(writeFileAs),
  mkdirSync: purposed(mkdirSyncAs),
  mkdir: purposed(mkdirAs),
  mkdtemp: purposed(mkdtempAs),
  rmSync: purposed(rmSyncAs),
  rm: purposed(rmAs),
  rmdir: purposed(rmdirAs),
  unlink: purposed(unlinkAs),
  unlinkSync: purposed(unlinkSyncAs),
  rename: purposed(renameAs),
  symlinkSync: purposed(symlinkSyncAs),
  symlink: purposed(symlinkAs),
  chmod: purposed(chmodAs),
  openFile: purposed(openFileAs),
  openForReading: purposed(openForReadingAs),
  openForReadingSync: purposed(openForReadingSyncAs),
  openOnceSync: purposed(openOnceSyncAs),
  openForReadingNoFollow: purposed(openForReadingNoFollowAs),
  openForReadingNoFollowSync: purposed(openForReadingNoFollowSyncAs),
});

// ---- process state, uncounted ---------------------------------------------------------------

/** The operator's home directory (`os.homedir()`), as Node spells it. Counts nothing. */
export function homeDirectory(): string {
  return nodeOs.homedir();
}

/** The temp directory's name (`os.tmpdir()`), as Node spells it, unresolved. Counts nothing. */
export function tempDirectoryName(): string {
  return nodeOs.tmpdir();
}

/**
 * The name of the user this process runs as: the account's (`os.userInfo()`), else `USER`, else
 * `USERNAME`. Counts nothing.
 *
 * @returns The name, or `undefined` when none of them has one
 * @throws What `os.userInfo()` throws, unless it is that the user has no account entry (common in a container)
 */
export function operatorUserName(): string | undefined {
  return [accountName, () => readEnv('USER'), () => readEnv('USERNAME')].map((name) => name()).find((name) => name !== undefined && name !== '');
}

/** The account's name, `undefined` when the user has no account entry. */
function accountName(): string | undefined {
  try {
    return nodeOs.userInfo().username;
  } catch (error: unknown) {
    if ((error as { readonly code?: unknown }).code !== 'ERR_SYSTEM_ERROR') throw error;
    return undefined;
  }
}

/**
 * The current directory (`process.cwd()`), as Node spells it, read at call time. Counts nothing.
 *
 * @throws What `process.cwd()` throws, unchanged, when the current directory is gone
 */
export function currentDirectory(): string {
  return process.cwd();
}

/**
 * Move this process to `path` (`process.chdir`); every later {@link currentDirectory} answers it. Counts nothing.
 *
 * @throws What `process.chdir` throws, unchanged
 */
export function changeDirectory(path: string): void {
  process.chdir(path);
}
