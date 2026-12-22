/**
 * The root an io operation is classified against (`classifyPlace`), carried by an
 * `AsyncLocalStorage` of place-root frames. Its own store, never the place-kind memo's
 * (`tree-change/host-chain.ts`): a writer's `withoutPlaceKindMemo` shadows the memo and leaves the
 * root alone, so the memo's invariant (a writer's bracket reads and keeps no place kind) holds by
 * construction.
 *
 * Where the root comes from, innermost first:
 * 1. a root the call was given ({@link withGivenRoot}: crawlDirectory's baseDir, tree-change
 *    `*Under(root)`, followed reads `within`, fsBoundary's roots);
 * 2. else the innermost place-root bracket ({@link withPlaceRoot}, opened by the place-kind brackets);
 * 3. else none: the operation is `unclassified`.
 *
 * Counting does NO I/O on a root it has not vetted: a root is classified by its named spelling, plus
 * its real one once an answer path has resolved it for itself (`resolvedRootSpellingsOf`: a bracket
 * over the operator's own root, a walk beneath a tree). A given root is never realpathed to classify
 * it: on Windows a link to `\\host\share` would offer the operator's credentials to that host before
 * the walk's chain check refused it. What an answer resolved is kept here for the process, the one
 * memo of tree roots' real paths ({@link keepResolvedRoot}); VAT's own temp and cache roots are kept
 * in `primitives.ts`. This module does no I/O.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { fsFaultOf } from '../../errors/errno-table.js';
import { safePath, toForwardSlash } from '../../path-core.js';

/** A root's spellings, as `resolvedRootSpellingsOf` made them: never thrown, a failure carried. */
export interface RootSpellings {
  /** The named spelling first (absolute, forward-slashed), then the real one when it resolved and differs. */
  readonly spellings: readonly string[];
  /** Why the real spelling is missing (the realpath's own error), or `null` when it resolved. */
  readonly failure: unknown;
}

/** One place-root frame. */
interface PlaceRootFrame {
  /** The root's named spelling: absolute, forward-slashed; `null` for a given root the process could not resolve (its operations are unclassified). */
  readonly root: string | null;
  /** The spellings the root was opened with, named first: what it is classified by until an answer resolves it. */
  readonly spellings: readonly string[];
}

const frames = new AsyncLocalStorage<PlaceRootFrame>();

/** Each root an answer path resolved in this process, keyed by its named spelling. Never a failure. */
const RESOLVED_ROOTS = new Map<string, RootSpellings>();

/** The spellings an answer path resolved for the root `named` ({@link namedSpellingOf}), or `undefined`. */
export function resolvedRoot(named: string): RootSpellings | undefined {
  return RESOLVED_ROOTS.get(named);
}

/**
 * Keep the spellings an answer path has just resolved for a root, for the rest of the process.
 *
 * @param named - The root's named spelling ({@link namedSpellingOf})
 * @param made - Its spellings, resolved: the caller never keeps a failure
 */
export function keepResolvedRoot(named: string, made: RootSpellings): void {
  RESOLVED_ROOTS.set(named, made);
}

/** The one spelling a root is keyed and compared by. */
export function namedSpellingOf(root: string): string {
  return toForwardSlash(safePath.resolve(root));
}

/**
 * Run `run` inside a place-root bracket over a root whose spellings are already made.
 *
 * @param spellings - The root's spellings, named first (as `resolvedRootSpellingsOf` returns them)
 * @param run - The work; an async `run` keeps the bracket for its whole promise
 * @returns Whatever `run` returned
 * @throws RangeError when `spellings` is empty (a defect: there is no root to bracket)
 */
export function withPlaceRoot<T>(spellings: RootSpellings, run: () => T): T {
  const [named] = spellings.spellings;
  if (named === undefined) throw new RangeError('withPlaceRoot: a root needs at least its named spelling');
  return frames.run({ root: named, spellings: spellings.spellings }, run);
}

/**
 * Run `run` with `root` as the root its io operations are classified against: the root a call was
 * given wins over any bracket. Classified by its named spelling, plus the real one once an answer
 * path has resolved it; never realpathed here. Opened once per entry function, never per operation.
 *
 * @param root - The given root: absolute, or relative to cwd; either separator
 * @param run - The work; an async `run` keeps the root for its whole promise
 * @returns Whatever `run` returned
 */
export function withGivenRoot<T>(root: string, run: () => T): T {
  let named: string | null;
  try {
    named = namedSpellingOf(root);
  } catch (error: unknown) {
    // A relative root the current directory cannot resolve (gone, refused): counting never fails
    // the call, so its operations are unclassified and the callee meets the fault itself. Anything
    // else is a defect, and stays loud.
    if (fsFaultOf(error) === undefined) throw error;
    named = null;
  }
  return frames.run({ root: named, spellings: named === null ? [] : [named] }, run);
}

/**
 * The spellings the innermost frame's root is classified by, named first, or `null` when there is no
 * root: no frame is open, or the process could not resolve the given one.
 */
export function currentRootSpellings(): readonly string[] | null {
  const frame = frames.getStore();
  const named = frame?.root ?? null;
  if (frame === undefined || named === null) return null;
  return resolvedRoot(named)?.spellings ?? frame.spellings;
}
