/**
 * The one case probe: whether the disk holding a root folds case. VAT has this one probe and this
 * one default; `git-changed-files.ts` and the stored reduces' recorded `caseRule` call both use it.
 */

import { lstatSync } from 'node:fs';

import { fsFaultOf, isPathAbsentError } from './errors/errno-table.js';
import { toForwardSlash } from './path-core.js';

/** The identity of what `path` names, or undefined when it names nothing; a stat the OS refuses throws. */
function entryIdentity(path: string): { dev: bigint; ino: bigint } | undefined {
  try {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return { dev, ino };
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    throw error;
  }
}

/**
 * The segment spelled in the other case, or undefined when no such spelling is the same name in another
 * case: it must keep its length and map back to the same name under both case mappings (`ı` upper-cases to `I`,
 * which lower-cases to `i`, and `ß` to the two letters `SS`: flipping either would ask about a name nothing holds).
 */
function flippedCase(segment: string): string | undefined {
  const upper = segment.toUpperCase();
  const lower = segment.toLowerCase();
  if (upper === lower) return undefined;
  const flipped = segment === upper ? lower : upper;
  return flipped.length === segment.length && flipped.toUpperCase() === upper && flipped.toLowerCase() === lower ? flipped : undefined;
}

/**
 * Whether the filesystem holding `root` folds case — PROBED, never assumed from the platform or
 * from `core.ignorecase`: the root's path with its last flippable segment spelled in the other case is
 * looked up, and it folds when that names the same entry (`dev` and `ino`). A probe that cannot
 * decide — no segment with another spelling in the other case, an `ino` of 0, a stat the OS refuses —
 * answers true, which only ever turns on checks that refuse.
 *
 * @param root - The absolute root
 * @returns Whether two spellings differing only in case name one entry there
 */
export function foldsCase(root: string): boolean {
  const segments = toForwardSlash(root).split('/');
  const at = segments.findLastIndex((segment) => flippedCase(segment) !== undefined);
  const flipped = segments[at] === undefined ? undefined : flippedCase(segments[at]);
  if (flipped === undefined) return true;
  try {
    const own = entryIdentity(root);
    const other = entryIdentity([...segments.slice(0, at), flipped, ...segments.slice(at + 1)].join('/'));
    if (other === undefined) return false;
    if (own === undefined || own.ino === 0n) return true;
    return own.dev === other.dev && own.ino === other.ino;
  } catch (error) {
    // A stat the OS refused cannot decide; anything else is a bug and propagates.
    if (fsFaultOf(error) !== undefined) return true;
    throw error;
  }
}
