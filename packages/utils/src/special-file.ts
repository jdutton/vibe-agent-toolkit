/**
 * The one special-file policy: what a read does with an entry that is not a
 * regular file. Internal, and off the barrel: `openForReading`,
 * `openForReadingNoFollow` and the tree-change walk all judge by it, so a named pipe is refused the same way
 * whether one file is read or a whole tree is.
 */

import { isSocketOpenError } from './errors/errno-table.js';

/** An OS errno (BSD's "inappropriate file type"), not a VAT code: the shape every errno predicate reads. */
const NOT_A_REGULAR_FILE_ERRNO = 'EFTYPE';

/**
 * Refuse, before reading a byte, something that is not a regular file: a named
 * pipe, socket or device has no content to read, only a stream that may never
 * end. It is an `EFTYPE` errno ("inappropriate file type"), so every caller's
 * own environmental-refusal convention codes it. A directory is left to the
 * read, which raises the OS's own `EISDIR`.
 */
export function refuseSpecialFile(stats: { isFile(): boolean; isDirectory(): boolean }, filePath: string): void {
  if (stats.isFile() || stats.isDirectory()) return;
  throw specialFileRefused(filePath);
}

/** What a failed open says: of a socket, which the system itself refuses, the refusal of {@link refuseSpecialFile}. */
export function openRefused(filePath: string, error: unknown): unknown {
  return isSocketOpenError(error) ? specialFileRefused(filePath, error) : error;
}

function specialFileRefused(filePath: string, cause?: unknown): Error {
  return Object.assign(new Error(`${NOT_A_REGULAR_FILE_ERRNO}: not a regular file (a named pipe, socket or device), refused unread: ${filePath}`, { cause }), {
    code: NOT_A_REGULAR_FILE_ERRNO,
    path: filePath,
    syscall: 'open',
  });
}

/** Refuse a symbolic link, unread, as {@link refuseSpecialFile} refuses a pipe: the same errno, its own words. */
export function linkRefused(filePath: string, cause?: unknown): Error {
  return Object.assign(new Error(`${NOT_A_REGULAR_FILE_ERRNO}: a symbolic link, refused unread: ${filePath}`, { cause }), {
    code: NOT_A_REGULAR_FILE_ERRNO,
    path: filePath,
    syscall: 'open',
  });
}

/** The two halves of a file's identity, from a `bigint` stat: as plain numbers, two NTFS files can read as one. */
export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * One text per file on this machine. Only the low 32 bits of the device count: on Windows, Node's stat of a
 * PATH may answer the volume's whole 64-bit serial (libuv before 1.51, where the OS has the by-name
 * query) while its `fstat` of the same file, open, answers the low half.
 */
export function fileSystemId(stats: FileIdentity): string {
  return `${BigInt.asUintN(32, stats.dev)}:${stats.ino}`;
}

/**
 * Refuse an open file unless `filePath` names that very file, and not through a link. `named` is an
 * `lstat` made AFTER the open: the file was open throughout, so its id cannot have passed to another.
 * An `ino` of 0 is no id (FAT, some network volumes): where `named` has none, only a link can be told. That
 * `opened` has none proves nothing, as a link may have led to another volume.
 *
 * @throws an `EFTYPE` errno when a link stands there now, `EBUSY` when another file does
 */
export function refuseUnlessNamed(opened: FileIdentity, named: FileIdentity & { isSymbolicLink(): boolean }, filePath: string): void {
  if (named.isSymbolicLink()) throw linkRefused(filePath);
  if (named.ino === 0n || fileSystemId(opened) === fileSystemId(named)) return;
  throw Object.assign(new Error(`EBUSY: replaced while it was being opened, refused unread: ${filePath}`), { code: 'EBUSY', path: filePath, syscall: 'open' });
}
