/**
 * Where a path is on disk when the system, or VAT, will not say all of it: the canonical spelling of a path beneath a
 * refused one, which path a refusal is about, and where a refused chain of links is entered.
 */

import { fsFaultOf, isPathAbsentError } from '../../errors/errno-table.js';
import { relativeEscapesRoot, safePath } from '../../path-core.js';

import { canonicalPath } from './path-containment.js';
import { lstatSync, readlinkSync } from './primitives.js';

/**
 * Where a path is on disk, whatever links it is spelled through, so that one file under two spellings is one place.
 * What the system will not look at is placed by the directory it is in; beneath a path it will not look at, all is that path.
 * Each answer is kept, so the function is for one run over one tree.
 *
 * @param root - The tree the paths are read in, whose links are read before the kernel follows them
 */
export function placesUnder(root: string): (path: string) => string {
  const known = new Map<string, { readonly place: string; readonly isRefused: boolean }>();
  const find = (path: string): { place: string; isRefused: boolean } => {
    try {
      return { place: canonicalPath(path, root), isRefused: false };
    } catch (error) {
      const above = safePath.resolve(path, '..');
      if (above === path || fsFaultOf(error) === undefined) throw error;
      const { place, isRefused } = lookUp(above);
      return { place: isRefused ? place : safePath.join(place, safePath.relative(above, path)), isRefused: true };
    }
  };
  const lookUp = (path: string): { place: string; isRefused: boolean } => {
    const found = known.get(path) ?? find(path);
    known.set(path, found);
    return found;
  };
  return (path) => lookUp(path).place;
}

/**
 * The path in `part` that `error` was thrown for: the one the system names when that is in `part`, else `part`. A
 * directory that may not be entered refuses all that is asked about in it, there or not, so it is the directory that is named.
 *
 * @param part - What was asked for, absolute
 * @param placeOf - {@link placesUnder} of the run: the system may name the real path of what `part` links to
 */
export function refusedPathIn(part: string, error: unknown, placeOf: (path: string) => string): string {
  const named = fsFaultOf(error)?.path;
  const place = named === undefined ? undefined : relativeBeneath(part, named) ?? relativeBeneath(placeOf(part), named);
  let path = place === undefined ? part : safePath.join(part, place);
  while (path !== part && !isAnswered(path)) path = safePath.resolve(path, '..');
  return path;
}

/**
 * `placeOf`, where each of the `refused` paths that another of them links to is that other one: a chain of
 * links is refused at each of its links for one fault, and where it is entered is where it matters.
 */
export function entrancesOf(placeOf: (path: string) => string, refused: readonly string[]): (path: string) => string {
  const entrances = new Map(refused.map((path) => [linkedFrom(path), path]));
  return (path) => {
    const passed = new Set<string>();
    let place = placeOf(path);
    for (let from = entrances.get(place); from !== undefined && !passed.has(from); from = entrances.get(place)) {
      passed.add(from);
      place = placeOf(from);
    }
    return place;
  };
}

/** The path the link `path` names, itself not followed; `undefined` when `path` is no link, or may not be looked at. */
function linkedFrom(path: string): string | undefined {
  try {
    return safePath.resolve(path, '..', readlinkSync(path));
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    return undefined;
  }
}

/** `path` relative to `root`, when it is in it. */
function relativeBeneath(root: string, path: string): string | undefined {
  const relative = safePath.relative(root, path);
  return relativeEscapesRoot(relative) ? undefined : relative;
}

/** Whether the system says of `path` itself that it is there, or that it is not. */
function isAnswered(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return isPathAbsentError(error);
  }
}
