/**
 * The tar reader: every entry of a tar stream (gzipped or plain), parsed in memory and bounded
 * while it is parsed. The tar library is reached through the archive primitives ({@link tarParser}).
 */

import { constants as zlibConstants, gunzipSync } from 'node:zlib';

import { ARCHIVE_REFUSED_CODE, type ArchiveEntryKind, type ArchiveLimits, entryNameOf } from '../../archive/entries.js';
import { archiveBytesCap, tooLarge, tooManyEntries, unreadableArchive, unsupportedEntry } from '../../archive/limits.js';
import type { ArchiveRecord } from '../../archive/records.js';
import { isVatError } from '../../errors/vat-error.js';

import { type TarEntryData, tarParser } from './primitives.js';

/** The tar entry types that are a regular file, and the ones that are a directory. */
const FILE_TYPES: ReadonlySet<string> = new Set(['File', 'OldFile', 'ContiguousFile']);
const DIRECTORY_TYPES: ReadonlySet<string> = new Set(['Directory', 'GNUDumpDir']);

/**
 * What an entry is. One the tar library would SKIP — a sparse file, a continuation, a tape volume
 * header, a type byte no tar defines — is `other`: dropping
 * it silently would install the archive without one of its entries, where `tar xf` writes a file.
 */
function kindOf(entry: TarEntryData): ArchiveEntryKind {
  if (entry.ignore) return 'other';
  const type: string = entry.type;
  if (FILE_TYPES.has(type)) return 'file';
  if (DIRECTORY_TYPES.has(type)) return 'directory';
  if (type === 'SymbolicLink') return 'link';
  if (type === 'Link') return 'hardlink';
  return 'other';
}

/** Any of the owner, group or other execute bits. */
const EXECUTE_BITS = 0o111;

/** Whether zlib refused to inflate past the cap it was given. */
function exceededOutputCap(error: unknown): boolean {
  return (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE';
}

/** Whether zlib ran out of input before the stream ended: a gzip stream cut short. */
function endedEarly(error: unknown): boolean {
  return (error as { code?: unknown }).code === 'Z_BUF_ERROR';
}

/** The tar stream {@link tarStream} hands the parser, and whether its gzip layer was cut short. */
interface TarStream {
  readonly stream: Buffer;
  /** True when the gzip stream ended early: `stream` is what inflated before the cut. */
  readonly truncated: boolean;
}

/**
 * Inflate `bytes` bounded by `limits`; a stream cut short inflates as far as it goes (a sync
 * flush), so the tar layer can name the entry the cut fell in — the answer a plain tarball cut
 * inside an entry gets. A gzip stream cut on an entry boundary is still refused, naming the last
 * entry: gzip records where it ends. A PLAIN tar cut on an entry boundary is not — the reader does
 * not require tar's end-of-archive blocks, so nothing marks it incomplete (documented under
 * `INPUT_UNREADABLE` in `docs/validation-codes.md`).
 */
function inflated(bytes: Buffer, archive: string, limits: ArchiveLimits): TarStream {
  const maxOutputLength = archiveBytesCap(limits);
  try {
    return { stream: gunzipSync(bytes, { maxOutputLength }), truncated: false };
  } catch (error: unknown) {
    if (exceededOutputCap(error)) throw tooLarge(archive, limits, error);
    if (!endedEarly(error)) throw unreadableArchive(archive, `it is not a gzip stream that inflates (${String(error)})`, error);
  }
  try {
    return { stream: gunzipSync(bytes, { maxOutputLength, finishFlush: zlibConstants.Z_SYNC_FLUSH }), truncated: true };
  } catch (error: unknown) {
    throw exceededOutputCap(error) ? tooLarge(archive, limits, error) : unreadableArchive(archive, `it is not a gzip stream that inflates (${String(error)})`, error);
  }
}

/** The magic numbers a compressed stream begins with. */
const GZIP_MAGIC = [0x1f, 0x8b] as const;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

const beginsWith = (bytes: Buffer, magic: readonly number[]): boolean => magic.every((byte, index) => bytes[index] === byte);

/**
 * The tar stream itself: `bytes` inflated when they are gzip (by their magic number), bounded by
 * what an archive within `limits` can be — so a stream that inflates without end is refused at
 * the bound, never held.
 *
 * ONE layer, and it is this one: the tar parser does not decompress. A stream that is still
 * compressed here — a tarball gzipped twice, a zstd stream — is refused by what it is, rather than
 * passed on to fail as a malformed tar header.
 */
function tarStream(bytes: Buffer, archive: string, limits: ArchiveLimits): TarStream {
  let read: TarStream = { stream: bytes, truncated: false };
  if (beginsWith(bytes, GZIP_MAGIC)) {
    read = inflated(bytes, archive, limits);
    if (beginsWith(read.stream, GZIP_MAGIC)) throw unreadableArchive(archive, 'it is compressed more than once (a gzip stream inside a gzip stream), and VAT inflates one layer');
  }
  if (beginsWith(read.stream, ZSTD_MAGIC)) throw unreadableArchive(archive, 'it is a zstd stream, and VAT reads a tar archive plain or gzipped');
  return read;
}

/** One parse of a tar stream, holding the entries and the bounds they are held to. */
class TarListing {
  readonly records: ArchiveRecord[] = [];
  /** The first thing the parser said is wrong with the stream. */
  problem: string | undefined;
  #bytes = 0;
  readonly #archive: string;
  readonly #limits: ArchiveLimits;

  constructor(archive: string, limits: ArchiveLimits) {
    this.#archive = archive;
    this.#limits = limits;
  }

  /** The body chunks of the entry the parser is inside, when it is one this reader keeps. */
  #chunks: Buffer[] | undefined;

  /** Take one entry at its header — bounded there, before its body is read. */
  readonly take = (entry: TarEntryData): void => {
    const kind = kindOf(entry);
    const size = kind === 'file' ? entry.size : 0;
    this.#bytes += size;
    if (this.records.length >= this.#limits.maxEntries) throw tooManyEntries(this.#archive, this.#limits);
    if (this.#bytes > this.#limits.maxBytes) throw tooLarge(this.#archive, this.#limits);
    // The body arrives as views into the stream this module holds: kept, not copied. A skipped entry has no body events.
    const chunks: Buffer[] = [];
    this.#chunks = entry.ignore ? undefined : chunks;
    this.records.push({
      name: entryNameOf(entry.path),
      kind,
      size,
      executable: ((entry.mode ?? 0) & EXECUTE_BITS) !== 0,
      read: () => (chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks)),
    });
  };

  /** Keep one body part of the entry the parser is inside. */
  readonly body = (data: Uint8Array): void => {
    this.#chunks?.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  };

  readonly warn = (_code: string, message: string): void => {
    this.problem ??= message;
  };
}

const BLOCK = 512;

/**
 * What follows the point the parser stopped at, when it stopped at an empty block that is not the
 * first of two. The parser ends the archive at the FIRST empty block and drops everything after
 * it without a word, and readers disagree on whether a lone one ends an archive: entries (a file,
 * a symlink) behind it would be missing from what VAT installs at exit 0. A full end marker (two empty blocks, then anything)
 * and trailing zero padding keep their verdict: only a non-zero byte in the block right after the
 * lone one is refused.
 *
 * `offset` is how many bytes the parser consumed. It stopped on an empty block when a whole block
 * of input remains unparsed (nothing else leaves one), or when a shorter tail follows a block of
 * zeros: a header cut short inside its 512 bytes after an entry ending in a zero block would read
 * the same, and is refused the same way, as unreadable.
 *
 * @throws ArchiveRefusedError `unreadable`, naming where the first such byte is
 */
function refuseBytesAfterEmptyBlock(stream: Buffer, offset: number, archive: string): void {
  const rest = stream.subarray(offset);
  const stoppedOnEmptyBlock = rest.length >= BLOCK || (rest.length > 0 && offset >= BLOCK && stream.subarray(offset - BLOCK, offset).every((byte) => byte === 0));
  const at = stoppedOnEmptyBlock ? rest.subarray(0, BLOCK).findIndex((byte) => byte !== 0) : -1;
  if (at === -1) return;
  throw unreadableArchive(archive, `it has bytes after a lone empty block, where tar readers disagree on whether the archive has ended (a non-zero byte ${offset + at} bytes into the tar stream)`);
}

/**
 * Every entry of the tar archive `bytes`, in archive order, each as the archive spells it ({@link entryNameOf}) — links,
 * devices and unsafe names included: listing judges nothing. Synchronous and in memory.
 *
 * @param bytes - The archive, gzipped or plain
 * @param archive - What the operator named, for a refusal's message
 * @param limits - The bounds the archive is held to as it is parsed
 * @throws ArchiveRefusedError `unreadable` for bytes that are no tar archive; `unsupported`, naming
 *   the entry, for one whose entry is cut short; `too-many-entries` or `too-large` for one past `limits`
 */
export function readTar(bytes: Buffer, archive: string, limits: ArchiveLimits): ArchiveRecord[] {
  const listing = new TarListing(archive, limits);
  const { stream, truncated } = tarStream(bytes, archive, limits);
  // The parser inflates nothing, whatever it is handed: `tarStream` has already inflated the one layer VAT reads.
  const parser = tarParser({ onwarn: listing.warn });
  try {
    // In memory the parse is synchronous: the whole stream is pushed, and every entry has been taken, whole, when the last event is read.
    parser.push(stream);
    parser.end();
    for (let event = parser.next(); event !== undefined; event = parser.next()) {
      if (event.type === 'entry') listing.take(event.entry);
      else if (event.type === 'body') listing.body(event.data);
    }
  } catch (error: unknown) {
    // A bound `take` raised is the refusal; anything else is the library giving up on the bytes.
    if (isVatError(error, ARCHIVE_REFUSED_CODE)) throw error;
    throw unreadableArchive(archive, `it is not a tar archive VAT can read (${String(error)})`, error);
  }
  // Before the parser's own complaint, which a cut-short body also raises: an entry whose header
  // parsed is in a tarball, one that does not hold what it declares — `unsupported`, not `unreadable`.
  for (const record of listing.records) {
    if (record.kind === 'file' && record.read().length !== record.size) {
      throw unsupportedEntry(archive, record.name, `declares ${record.size} bytes and is cut short at ${record.read().length}`);
    }
  }
  refuseBytesAfterEmptyBlock(stream, parser.offset, archive);
  // Cut short in the gzip layer on an entry boundary: every entry parsed whole, and the stream
  // still ended early — the tarball is cut short after its last entry.
  const last = listing.records.at(-1);
  if (truncated && last !== undefined) throw unsupportedEntry(archive, last.name, 'is the last entry before the gzip stream is cut short');
  if (truncated) throw unreadableArchive(archive, 'it is a gzip stream cut short before any tar entry');
  if (listing.problem !== undefined) throw unreadableArchive(archive, `it is not a tar archive VAT can read (${listing.problem})`);
  return listing.records;
}
