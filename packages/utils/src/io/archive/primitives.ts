/**
 * The archive primitives: the one place the two archive libraries (`tar`, `adm-zip`) are called.
 *
 * - In memory, counting nothing: {@link tarParser}, {@link zipFromBuffer} and {@link emptyZip}
 *   parse or build bytes they are handed. The libraries are I/O-set packages, but these calls make
 *   no syscall, so no io counter moves (`inMemory` in the primitive table).
 * - At the edge: {@link zipOfLocalFolder} is the one library call that reads the disk (`adm-zip`'s
 *   `addLocalFolder` lists and reads a whole tree). Its I/O is counted once per call, not per
 *   operation: one `io.fs.readdir` and one `io.fs.reads`, in the folder's place (debt "Library
 *   I/O inside the io module is counted and timed once at its edge").
 *
 * No zip object leaves this module with its disk methods typed: {@link InMemoryZip} names only the
 * in-memory ones, so a caller cannot reach an uncounted read or write through it.
 */

import AdmZip from 'adm-zip';
import { type EntryData, Parser } from 'tar';

import { countIo } from '../../work-counters.js';
import { performSync } from '../place/primitives.js';

/** A pull parser over a tar stream pushed to it in memory: `push`, `end`, then `next` until it ends. */
type TarParser = Parser;

/** What the tar parser reports for one entry's header. */
export type TarEntryData = EntryData;

/** The options a {@link tarParser} is made with (`onwarn` among them). */
type TarParserOptions = NonNullable<ConstructorParameters<typeof Parser>[0]>;

/** A ZIP held in memory: its entries, entries added from bytes, and its bytes. No disk method. */
export type InMemoryZip = Pick<AdmZip, 'getEntries' | 'addFile' | 'toBuffer'>;

/** One entry of an {@link InMemoryZip}. */
export type ZipEntry = ReturnType<AdmZip['getEntries']>[number];

/**
 * A tar parser over bytes in memory. The parser inflates and reads nothing itself. Counts nothing.
 *
 * @param options - The parser's options
 * @returns A parser the caller pushes the tar stream to
 */
export function tarParser(options: TarParserOptions): TarParser {
  return new Parser(options);
}

/**
 * The ZIP whose bytes are `bytes`, read in memory. Counts nothing.
 *
 * @param bytes - The archive's bytes; never a path, which the library would read from disk
 * @returns The ZIP; its central directory is parsed at the first read of its entries
 */
export function zipFromBuffer(bytes: Buffer): InMemoryZip {
  return new AdmZip(bytes);
}

/**
 * An empty ZIP to add entries to in memory. Counts nothing.
 *
 * @returns The ZIP
 */
export function emptyZip(): InMemoryZip {
  return new AdmZip();
}

/**
 * The ZIP of every file under `dir`, named relative to it, read from disk by the library. Counted
 * once at its edge, before the library runs, so a folder the OS refuses still counts: one
 * `io.fs.readdir` and its place, and one `io.fs.reads`. Timed once too: the listing's time holds the
 * reads', which the library does not tell apart.
 *
 * @param dir - The folder to archive
 * @returns The ZIP, in memory
 * @throws whatever the library throws for a listing or a read the OS refuses
 */
export function zipOfLocalFolder(dir: string): InMemoryZip {
  return performSync('zipOfLocalFolder', 'io.fs.readdir', dir, null, () => {
    countIo('io.fs.reads', 1);
    const zip = new AdmZip();
    zip.addLocalFolder(dir);
    return zip;
  });
}
