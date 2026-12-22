/**
 * The fs primitives: the one place VAT calls a `node:fs` member. Each export mirrors the node
 * member it wraps (`lstatSync`, `readdir`, `realpathSync.native`, ...), so moving a caller here is
 * a change of its import specifier; the narrow lint rules read an import of this module as the
 * node module it wraps (`fs-binding-scan.cjs`), so a caller is judged exactly as before.
 *
 * Every primitive calls `perform` (`io/place/primitives.ts`) BEFORE its node function: the
 * operation's counter and its place's counter each move once, whether the call succeeds or throws.
 * A read or write also counts the bytes it actually moved (`io.fs.readBytes`, `io.fs.writtenBytes`).
 *
 * Every node member is looked up AT CALL TIME on the default `node:fs` object (`nodeFs.lstatSync`,
 * `nodeFs.promises.readdir`, `nodeFs.realpathSync.native`), never captured at load: fault-fs, the
 * lab's io counter and the refusal doubles patch that object, and a captured reference is blind to
 * them.
 *
 * No raw handle leaves: {@link openFile} and {@link openForReading} return counted objects, never
 * a FileHandle, a file descriptor or a Dir.
 *
 * Each operation is written once, taking the purpose first (`null` for an ordinary call): the
 * exports here are the ordinary calls, and {@link outside} is the same operations with a REQUIRED
 * purpose.
 *
 * Uncounted by design: {@link homeDirectory}, {@link tempDirectoryName} and {@link currentDirectory}
 * read process state, as the environment does; a later primitive acting on a path built from them is
 * classified. Closing a file is not counted: it moves no bytes and touches no new place.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import nodeFs, { type BigIntStats, type Dirent, type MakeDirectoryOptions, type RmOptions, type Stats } from 'node:fs';
import nodeOs from 'node:os';

import { refuseSpecialFile } from '../../special-file.js';
import { countIo } from '../../work-counters.js';
import { type IoOpCounter, perform } from '../place/primitives.js';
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
} as const satisfies Readonly<Record<string, IoOpCounter>>;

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
  perform('lstatSync', OP.lstat, path, purpose);
  return nodeFs.lstatSync(path, options) as StatsFor<O>;
};

const statSyncAs = <const O extends StatOptions = PlainStat>(purpose: CalledWith, path: string, options?: O): StatsFor<O> => {
  perform('statSync', OP.stat, path, purpose);
  return nodeFs.statSync(path, options) as StatsFor<O>;
};

const lstatAs = async (purpose: CalledWith, path: string): Promise<Stats> => {
  perform('lstat', OP.lstat, path, purpose);
  return await nodeFs.promises.lstat(path);
};

const statAs = async (purpose: CalledWith, path: string): Promise<Stats> => {
  perform('stat', OP.stat, path, purpose);
  return await nodeFs.promises.stat(path);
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
  perform('readdirSync', OP.readdir, path, purpose);
  const listing = options?.withFileTypes === true ? nodeFs.readdirSync(path, { withFileTypes: true }) : nodeFs.readdirSync(path);
  return listing as ListingFor<O>;
};

const readdirAs = async <const O extends ListOptions = PlainList>(purpose: CalledWith, path: string, options?: O): Promise<ListingFor<O>> => {
  perform('readdir', OP.readdir, path, purpose);
  const listing = options?.withFileTypes === true ? await nodeFs.promises.readdir(path, { withFileTypes: true }) : await nodeFs.promises.readdir(path);
  return listing as ListingFor<O>;
};

/**
 * A directory's entry names, read one at a time (an opendir loop) so a caller may stop early; the
 * directory is closed when the iteration ends, however it ends. Counted once, as one listing, when
 * the iteration starts.
 */
function* opendirNamesSyncAs(purpose: CalledWith, path: string): Generator<string, void, undefined> {
  perform('opendirNamesSync', OP.readdir, path, purpose);
  const opened = nodeFs.opendirSync(path);
  try {
    for (let entry = opened.readSync(); entry !== null; entry = opened.readSync()) yield entry.name;
  } finally {
    opened.closeSync();
  }
}

// ---- realpath, readlink, exists -------------------------------------------------------------

const realpathSyncAs = (purpose: CalledWith, path: string): string => {
  perform('realpathSync', OP.realpath, path, purpose);
  return nodeFs.realpathSync(path);
};

const realpathSyncNativeAs = (purpose: CalledWith, path: string): string => {
  perform('realpathSync.native', OP.realpath, path, purpose);
  return nodeFs.realpathSync.native(path);
};

/** The JS walk (`fs.realpath`), as a promise: `fs.promises.realpath` is the native call. */
const realpathAs = async (purpose: CalledWith, path: string): Promise<string> => {
  perform('realpath', OP.realpath, path, purpose);
  return await promised<string>((done) => nodeFs.realpath(path, done));
};

const realpathNativeAs = async (purpose: CalledWith, path: string): Promise<string> => {
  perform('realpath.native', OP.realpath, path, purpose);
  return await promised<string>((done) => nodeFs.realpath.native(path, done));
};

const readlinkSyncAs = (purpose: CalledWith, path: string): string => {
  perform('readlinkSync', OP.readlink, path, purpose);
  return nodeFs.readlinkSync(path);
};

const readlinkAs = async (purpose: CalledWith, path: string): Promise<string> => {
  perform('readlink', OP.readlink, path, purpose);
  return await nodeFs.promises.readlink(path);
};

const existsSyncAs = (purpose: CalledWith, path: string): boolean => {
  perform('existsSync', OP.access, path, purpose);
  return nodeFs.existsSync(path);
};

// ---- whole-file read and write --------------------------------------------------------------

const readFileSyncAs = (purpose: CalledWith, path: string): Buffer => {
  perform('readFileSync', OP.reads, path, purpose);
  const bytes = nodeFs.readFileSync(path);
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
  perform('writeFileSync', OP.writes, path, purpose);
  nodeFs.writeFileSync(path, data, options);
  countWritten(byteLengthOf(data, options?.encoding));
};

const writeFileAs = async (purpose: CalledWith, path: string, data: string | Uint8Array, options?: WriteOptions): Promise<void> => {
  perform('writeFile', OP.writes, path, purpose);
  await nodeFs.promises.writeFile(path, data, options);
  countWritten(byteLengthOf(data, options?.encoding));
};

// ---- create, remove, rename, link, mode -----------------------------------------------------

const mkdirSyncAs = (purpose: CalledWith, path: string, options?: MakeDirectoryOptions): string | undefined => {
  perform('mkdirSync', OP.mkdir, path, purpose);
  return nodeFs.mkdirSync(path, options);
};

const mkdirAs = async (purpose: CalledWith, path: string, options?: MakeDirectoryOptions): Promise<string | undefined> => {
  perform('mkdir', OP.mkdir, path, purpose);
  return await nodeFs.promises.mkdir(path, options);
};

/** A new directory named `prefix` plus six random characters, classified by its prefix. */
const mkdtempAs = async (purpose: CalledWith, prefix: string): Promise<string> => {
  perform('mkdtemp', OP.mkdir, prefix, purpose);
  return await nodeFs.promises.mkdtemp(prefix);
};

/** One remove per call: a recursive remove is the library's edge, counted once. */
const rmSyncAs = (purpose: CalledWith, path: string, options?: RmOptions): void => {
  perform('rmSync', OP.remove, path, purpose);
  nodeFs.rmSync(path, options);
};

const rmAs = async (purpose: CalledWith, path: string, options?: RmOptions): Promise<void> => {
  perform('rm', OP.remove, path, purpose);
  await nodeFs.promises.rm(path, options);
};

const rmdirAs = async (purpose: CalledWith, path: string): Promise<void> => {
  perform('rmdir', OP.remove, path, purpose);
  await nodeFs.promises.rmdir(path);
};

const unlinkAs = async (purpose: CalledWith, path: string): Promise<void> => {
  perform('unlink', OP.remove, path, purpose);
  await nodeFs.promises.unlink(path);
};

/** Classified by the path written: the destination. */
const renameAs = async (purpose: CalledWith, from: string, to: string): Promise<void> => {
  perform('rename', OP.rename, to, purpose);
  await nodeFs.promises.rename(from, to);
};

/**
 * A link's type, required: with none, Node on Windows `stat`s the target to pick one, a follow of
 * the link's unread text (`local/no-link-following-fs`).
 */
export type SymlinkType = 'file' | 'dir' | 'junction';

/** Classified by the path written: the link. */
const symlinkSyncAs = (purpose: CalledWith, target: string, path: string, type: SymlinkType): void => {
  perform('symlinkSync', OP.symlink, path, purpose);
  nodeFs.symlinkSync(target, path, type);
};

const symlinkAs = async (purpose: CalledWith, target: string, path: string, type: SymlinkType): Promise<void> => {
  perform('symlink', OP.symlink, path, purpose);
  await nodeFs.promises.symlink(target, path, type);
};

const chmodAs = async (purpose: CalledWith, path: string, mode: number): Promise<void> => {
  perform('chmod', OP.chmod, path, purpose);
  await nodeFs.promises.chmod(path, mode);
};

// ---- open files -----------------------------------------------------------------------------

/** Count one later operation of an open file. */
type CountOpenFileOp = (op: IoOpCounter) => void;

/**
 * How an open file counts its later operations: against the path it was opened by, classified
 * against the root it was opened under (the async context of the open), wherever the operation is
 * later asked from. A copy reads its source inside the frame of the destination it writes; the
 * source's reads are still the source's.
 */
function openFileCounter(entryPoint: string, path: string, purpose: CalledWith): CountOpenFileOp {
  const inOpenContext = AsyncLocalStorage.snapshot();
  return (op) => {
    inOpenContext(perform, entryPoint, op, path, purpose);
  };
}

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
  perform(OPEN_FILE, OP.open, path, purpose);
  const counted = openFileCounter(OPEN_FILE, path, purpose);
  const handle = await nodeFs.promises.open(path, flags, mode);
  return {
    async read(buffer, position) {
      counted(OP.reads);
      return countRead((await handle.read(buffer, 0, buffer.byteLength, position)).bytesRead);
    },
    async write(bytes) {
      counted(OP.writes);
      await handle.writeFile(bytes);
      countWritten(byteLengthOf(bytes, undefined));
    },
    async stat() {
      counted(OP.stat);
      return await handle.stat();
    },
    async chmod(newMode) {
      counted(OP.chmod);
      await handle.chmod(newMode);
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

/** The entry point a reader's operations are listed under, async and sync. */
const OPEN_FOR_READING = 'openForReading';
const OPEN_FOR_READING_SYNC = 'openForReadingSync';

/**
 * Open `path` for reading without ever blocking on it: a named pipe, socket or device is refused
 * (`EFTYPE`) and closed, so only a regular file (or a directory, which a read refuses itself)
 * comes back. Counts the open and one `fstat`.
 *
 * @throws an `EFTYPE` errno for a special file, and whatever `open` or `fstat` throws otherwise
 */
const openForReadingAs = async (purpose: CalledWith, path: string): Promise<CountedReader> => {
  perform(OPEN_FOR_READING, OP.open, path, purpose);
  const handle = await nodeFs.promises.open(path, readWithoutBlocking());
  let stats: Stats;
  try {
    perform(OPEN_FOR_READING, OP.stat, path, purpose);
    stats = await handle.stat();
    refuseSpecialFile(stats, path);
  } catch (error: unknown) {
    await handle.close();
    throw error;
  }
  const counted = openFileCounter(OPEN_FOR_READING, path, purpose);
  const read: CountedReader['read'] = async (buffer, position) => {
    counted(OP.reads);
    return countRead((await handle.read(buffer, 0, buffer.byteLength, position)).bytesRead);
  };
  return {
    read,
    size: stats.size,
    mode: stats.mode,
    chunks: () => chunksOf(read, 0),
    readAll: () => bytesToEndOf(read, stats.size),
    close: () => handle.close(),
  };
};

/** {@link openForReadingAs}, synchronously. */
const openForReadingSyncAs = (purpose: CalledWith, path: string): CountedReaderSync => {
  perform(OPEN_FOR_READING_SYNC, OP.open, path, purpose);
  const fd = nodeFs.openSync(path, readWithoutBlocking());
  let stats: Stats;
  try {
    perform(OPEN_FOR_READING_SYNC, OP.stat, path, purpose);
    stats = nodeFs.fstatSync(fd);
    refuseSpecialFile(stats, path);
  } catch (error: unknown) {
    nodeFs.closeSync(fd);
    throw error;
  }
  const counted = openFileCounter(OPEN_FOR_READING_SYNC, path, purpose);
  const read: CountedReaderSync['read'] = (buffer, position) => {
    counted(OP.reads);
    return countRead(nodeFs.readSync(fd, buffer, 0, buffer.byteLength, position));
  };
  return {
    read,
    size: stats.size,
    mode: stats.mode,
    readAll: () => bytesToEndOfSync(read, stats.size),
    close: () => nodeFs.closeSync(fd),
  };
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
export const readFileSync = ordinary(readFileSyncAs);
export const writeFileSync = ordinary(writeFileSyncAs);
export const writeFile = ordinary(writeFileAs);
export const mkdirSync = ordinary(mkdirSyncAs);
export const mkdir = ordinary(mkdirAs);
export const mkdtemp = ordinary(mkdtempAs);
export const rmSync = ordinary(rmSyncAs);
export const rm = ordinary(rmAs);
export const rmdir = ordinary(rmdirAs);
export const unlink = ordinary(unlinkAs);
export const rename = ordinary(renameAs);
export const symlinkSync = ordinary(symlinkSyncAs);
export const symlink = ordinary(symlinkAs);
export const chmod = ordinary(chmodAs);
export const openFile = ordinary(openFileAs);
export const openForReading = ordinary(openForReadingAs);
export const openForReadingSync = ordinary(openForReadingSyncAs);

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
  readFileSync: purposed(readFileSyncAs),
  writeFileSync: purposed(writeFileSyncAs),
  writeFile: purposed(writeFileAs),
  mkdirSync: purposed(mkdirSyncAs),
  mkdir: purposed(mkdirAs),
  mkdtemp: purposed(mkdtempAs),
  rmSync: purposed(rmSyncAs),
  rm: purposed(rmAs),
  rmdir: purposed(rmdirAs),
  unlink: purposed(unlinkAs),
  rename: purposed(renameAs),
  symlinkSync: purposed(symlinkSyncAs),
  symlink: purposed(symlinkAs),
  chmod: purposed(chmodAs),
  openFile: purposed(openFileAs),
  openForReading: purposed(openForReadingAs),
  openForReadingSync: purposed(openForReadingSyncAs),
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
 * The current directory (`process.cwd()`), as Node spells it, read at call time. Counts nothing.
 *
 * @throws What `process.cwd()` throws, unchanged, when the current directory is gone
 */
export function currentDirectory(): string {
  return process.cwd();
}
