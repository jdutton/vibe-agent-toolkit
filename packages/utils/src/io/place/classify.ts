/**
 * The place a path acted on belongs to, for COUNTING only: which `io.place.*` counter an operation
 * moves, and whether it is inside the root (so an ordinary call outside it counts
 * `io.place.unintended`). It decides nothing and refuses nothing; sinks keep their own containment
 * question (`isUnderRoot`).
 *
 * Pure string work, by design: it runs on every io operation, so it never touches the filesystem.
 * The root's spellings, VAT's state roots and VAT's install directories are handed in by
 * `io/place/primitives.ts`, which resolves the bracketed and state roots once (`resolvedRootSpellingsOf` and its memos) and
 * spells a given root lexically.
 *
 * ## The rule
 *
 * A path is inside when it is inside ANY spelling of the root (its named spelling, and its real
 * spelling when it resolves); the root itself is inside. The path is the one acted on, absolute and
 * forward-slashed, never canonicalized.
 *
 * - Inside: `vatInstall` under `node_modules/@vibe-agent-toolkit/` or
 *   `node_modules/vibe-agent-toolkit/`; else `package` when the path below the root has a
 *   `node_modules` segment; else `root`.
 * - Outside: `vatInstall` under VAT's install directories; `vatState` under the temp or cache root;
 *   `package` when the path has a `node_modules` segment; else `host`.
 * - No root at all: `unclassified`.
 *
 * Known gaps (they skew counters, never answers): an unwalked read through a link in the root that
 * leads out counts as inside; a path spelled in neither of the root's spellings (case, 8.3 short
 * names, a third link path) counts as outside; git-tracked files read from disk count as root; VAT
 * packages in other `node_modules` count as `package` or host, and other programs' temp files count
 * as `vatState`.
 */

import { fileURLToPath } from 'node:url';

import { fsFaultOf } from '../../errors/errno-table.js';
import { relativeEscapesRoot, safePath, toForwardSlash } from '../../path-core.js';

/** Where an io operation's path is. `git` and `network` are set by construction (git objects, fetches), never by a path. */
export type IoPlace = 'git' | 'root' | 'package' | 'vatInstall' | 'vatState' | 'host' | 'network';

/** The counter each place moves. */
export type IoPlaceCounter = `io.place.${IoPlace | 'unclassified'}`;

/** What {@link classifyPlace} hands the io module. */
interface PlaceClass {
  readonly place: IoPlace | 'unclassified';
  /** Inside the root: an ordinary call here is intended. */
  readonly inside: boolean;
}

/** The strings a classification is made against: every one absolute and forward-slashed. */
export interface PlaceGiven {
  /** The root's spellings, named first; `null` when no root is given and no bracket is open. */
  readonly root: readonly string[] | null;
  /** VAT's install directories outside any root ({@link vatInstallDirectoriesOf}). */
  readonly vatInstall: readonly string[];
  /**
   * The temp and cache roots' spellings. Asked only for a path outside the root, so an operation
   * inside the root (the warm hot path) never pays for them.
   */
  readonly vatState: () => readonly string[];
}

/** A classification that could not be made (a path the process cannot even resolve). */
const UNCLASSIFIED: PlaceClass = { place: 'unclassified', inside: false };

/**
 * The place `path` belongs to against `given`. Never throws.
 *
 * @param path - The path acted on: absolute, or relative to cwd; either separator on Windows
 * @param given - The root's spellings and VAT's own directories
 * @returns The place, and whether it is inside the root
 */
export function classifyPlace(path: string, given: PlaceGiven): PlaceClass {
  if (given.root === null) return UNCLASSIFIED;
  let absolute: string;
  try {
    absolute = safePath.resolve(path);
  } catch (error: unknown) {
    // A relative path the current directory cannot resolve (`process.cwd()` throws: gone, refused):
    // counting has no answer for it, and the operation that follows meets the same fault and reports
    // it. Anything else is a defect, and stays loud.
    if (fsFaultOf(error) === undefined) throw error;
    return UNCLASSIFIED;
  }
  const below = belowAny(given.root, absolute);
  if (below !== undefined) return { place: insidePlaceOf(below), inside: true };
  return { place: outsidePlaceOf(absolute, given), inside: false };
}

/** The path below the first spelling that contains it (`''` for the root itself), or `undefined`. */
function belowAny(spellings: readonly string[], absolute: string): string | undefined {
  for (const spelling of spellings) {
    const below = safePath.relative(spelling, absolute);
    if (!relativeEscapesRoot(below)) return below;
  }
  return undefined;
}

function isUnderAny(spellings: readonly string[], absolute: string): boolean {
  return belowAny(spellings, absolute) !== undefined;
}

/** `path` with a slash at each end, so a segment test is one `includes`. */
function bracketed(path: string): string {
  return `/${path}/`;
}

function insidePlaceOf(below: string): IoPlace {
  const segments = bracketed(below);
  if (segments.includes('/node_modules/@vibe-agent-toolkit/') || segments.includes('/node_modules/vibe-agent-toolkit/')) return 'vatInstall';
  if (segments.includes('/node_modules/')) return 'package';
  return 'root';
}

function outsidePlaceOf(absolute: string, given: PlaceGiven): IoPlace {
  if (isUnderAny(given.vatInstall, absolute)) return 'vatInstall';
  if (isUnderAny(given.vatState(), absolute)) return 'vatState';
  if (bracketed(absolute).includes('/node_modules/')) return 'package';
  return 'host';
}

/** The last segment of a forward-slashed path. */
function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * VAT's install directories, read lexically from the URL of a module of this package (no I/O):
 * - installed: the `node_modules/@vibe-agent-toolkit` scope directory utils sits in, plus the
 *   umbrella `node_modules/vibe-agent-toolkit` package when the scope is nested under it;
 * - a development checkout: the workspace `packages/` directory;
 * - any other layout (a bundle): none.
 *
 * @param moduleUrl - The `import.meta.url` of a module at `<package>/(src|dist)/io/place/`
 * @returns Absolute forward-slashed directories
 */
export function vatInstallDirectoriesOf(moduleUrl: string): readonly string[] {
  const packageDir = safePath.resolve(toForwardSlash(fileURLToPath(moduleUrl)), '../../../..');
  const parent = safePath.resolve(packageDir, '..');
  const grandparent = safePath.resolve(parent, '..');
  if (lastSegment(parent) === '@vibe-agent-toolkit' && lastSegment(grandparent) === 'node_modules') {
    const umbrella = safePath.resolve(grandparent, '..');
    const umbrellaParent = safePath.resolve(umbrella, '..');
    if (lastSegment(umbrella) === 'vibe-agent-toolkit' && lastSegment(umbrellaParent) === 'node_modules') return [parent, umbrella];
    return [parent];
  }
  if (lastSegment(parent) === 'packages') return [parent];
  return [];
}

/** VAT's install directories for the utils package running now. */
export const VAT_INSTALL_DIRECTORIES: readonly string[] = vatInstallDirectoriesOf(import.meta.url);
