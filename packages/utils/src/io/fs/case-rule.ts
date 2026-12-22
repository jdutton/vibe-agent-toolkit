/**
 * The one case probe: whether the disk holding a root folds case. VAT has this one probe and this
 * one default; `git-changed-files.ts` and the stored reduces' recorded `caseRule` call both use it.
 *
 * The probe asks the root's own tree, never its parent: it stats an entry inside the root in the
 * other case. A parent directory can fold while the root does not (a case-sensitive volume mounted
 * in a case-folding folder, Windows per-directory case sensitivity), and the reverse.
 *
 * An entry on another device than the root (a volume mounted over `node_modules` in a dev container)
 * says nothing about the root's disk, since its inode is another disk's: it is skipped.
 *
 * Limits: a root holding no entry with a flippable cased letter on its own device, an entry whose
 * `ino` is 0, or a stat the OS refuses is undecided. {@link probeCaseFolding} says so (`undefined`); {@link foldsCase}
 * then answers the platform default (`win32` and `darwin` fold, others do not), which is what
 * TypeScript's `ts.sys` assumes; a caller that must refuse when unsure chooses its own answer.
 */

import { fsFaultOf, isPathAbsentError } from '../../errors/errno-table.js';
import { withGivenRoot } from '../place/root-store.js';

import { lstatSync, opendirNamesSync } from './primitives.js';

/** The identity of an entry on disk. */
interface EntryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** What the probe reads of a disk: a root's entry names, and the identity of a path (undefined when it names nothing). */
export interface CaseProbeDisk {
  entries(directory: string): Iterable<string>;
  identity(path: string): EntryIdentity | undefined;
}

/** The real disk. A stat the OS refuses throws. */
const REAL_DISK: CaseProbeDisk = {
  entries: (directory) => opendirNamesSync(directory),
  identity(path) {
    try {
      const { dev, ino } = lstatSync(path, { bigint: true });
      return { dev, ino };
    } catch (error) {
      if (isPathAbsentError(error)) return undefined;
      throw error;
    }
  },
};

/**
 * The name spelled in the other case, or undefined when no such spelling is the same name in another
 * case: it must keep its length and map back to the same name under both case mappings (`ı` upper-cases to `I`,
 * which lower-cases to `i`, and `ß` to the two letters `SS`: flipping either would ask about a name nothing holds).
 */
function flippedCase(name: string): string | undefined {
  const upper = name.toUpperCase();
  const lower = name.toLowerCase();
  if (upper === lower) return undefined;
  const flipped = name === upper ? lower : upper;
  return flipped.length === name.length && flipped.toUpperCase() === upper && flipped.toLowerCase() === lower ? flipped : undefined;
}

/**
 * Whether the filesystem holding `root` folds case, PROBED inside the root, never assumed from the
 * platform or from `core.ignorecase`: the first entry of the root, on the root's own device, with a flippable cased letter is
 * looked up in the other case, and the disk folds when that names the same entry (`dev` and `ino`).
 *
 * @param root - The absolute root: the root the probe's io is classified against
 * @param disk - The disk to ask; the real one by default
 * @returns True or false when decided (a root that does not exist is false); undefined when the probe cannot decide
 */
export function probeCaseFolding(root: string, disk: CaseProbeDisk = REAL_DISK): boolean | undefined {
  return withGivenRoot(root, () => probedInside(root, disk));
}

/** {@link probeCaseFolding}, inside its root. */
function probedInside(root: string, disk: CaseProbeDisk): boolean | undefined {
  const base = root.endsWith('/') || root.endsWith('\\') ? root : `${root}/`;
  try {
    const rootDevice = disk.identity(root)?.dev;
    for (const name of disk.entries(root)) {
      const decided = foldsAt(base, name, rootDevice, disk);
      if (decided !== 'skip') return decided;
    }
    return undefined;
  } catch (error) {
    if (isPathAbsentError(error)) return false;
    // A stat the OS refused cannot decide; anything else is a bug and propagates.
    if (fsFaultOf(error) !== undefined) return undefined;
    throw error;
  }
}

/** @returns What one entry of the root says: true or false when it decides, undefined when it cannot ever (inode 0), 'skip' when it cannot be flipped, has vanished or is on another device than the root */
function foldsAt(base: string, name: string, rootDevice: bigint | undefined, disk: CaseProbeDisk): boolean | undefined | 'skip' {
  const flipped = flippedCase(name);
  if (flipped === undefined) return 'skip';
  const own = disk.identity(`${base}${name}`);
  if (own === undefined || (rootDevice !== undefined && own.dev !== rootDevice)) return 'skip';
  if (own.ino === 0n) return undefined;
  const other = disk.identity(`${base}${flipped}`);
  return other === undefined ? false : own.dev === other.dev && own.ino === other.ino;
}

/** @returns What `ts.sys` assumes when nothing is probed: Windows and macOS fold case, other platforms do not */
function platformFoldsCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

/**
 * Whether the filesystem holding `root` folds case: the probe's answer, or the platform default when
 * the probe cannot decide.
 *
 * @param root - The absolute root
 * @param disk - The disk to ask; the real one by default
 * @returns Whether two spellings differing only in case name one entry there
 */
export function foldsCase(root: string, disk: CaseProbeDisk = REAL_DISK): boolean {
  return probeCaseFolding(root, disk) ?? platformFoldsCase();
}
