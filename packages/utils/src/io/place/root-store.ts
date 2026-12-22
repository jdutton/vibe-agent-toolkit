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
 * Each frame carries the spellings its root is classified by. Counting does NO I/O on a root it has
 * not vetted: a bracket's root comes with the spellings the answer path already made
 * (`resolvedRootSpellingsOf`, the operator's own root); a given root is classified by its named
 * spelling alone, plus a real spelling the enclosing bracket already resolved for the same root, or
 * one an answer path hands over once it has resolved the root itself ({@link handOverRealSpelling}:
 * the walk's own realpath of the tree it walks). A given root is never realpathed to classify it: on
 * Windows a link to `\\host\share` would offer the operator's credentials to that host before the
 * walk's chain check refused it. A bracket opens a fresh memo of resolved spellings; a given root
 * shares the enclosing frame's. This module does no I/O.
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
  /** The spellings the root is classified by, named first; a real one is added when an answer path hands it over. */
  spellings: readonly string[];
  /** Spellings an answer path resolved in this frame's scope, keyed by named spelling. */
  readonly memo: Map<string, RootSpellings>;
}

const frames = new AsyncLocalStorage<PlaceRootFrame>();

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
  const memo = new Map<string, RootSpellings>([[named, spellings]]);
  return frames.run({ root: named, spellings: spellings.spellings, memo }, run);
}

/**
 * Run `run` with `root` as the root its io operations are classified against: the root a call was
 * given wins over any bracket. Classified by its named spelling, plus the real one the enclosing
 * bracket already resolved for it; never realpathed here. Opened once per entry function, never per
 * operation.
 *
 * @param root - The given root: absolute, or relative to cwd; either separator
 * @param run - The work; an async `run` keeps the root for its whole promise
 * @returns Whatever `run` returned
 */
export function withGivenRoot<T>(root: string, run: () => T): T {
  const memo = frames.getStore()?.memo ?? new Map<string, RootSpellings>();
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
  return frames.run({ root: named, spellings: named === null ? [] : givenSpellings(named, memo), memo }, run);
}

/** A given root's spellings: the ones an answer path resolved for it in this bracket, else its named spelling alone. */
function givenSpellings(named: string, memo: ReadonlyMap<string, RootSpellings>): readonly string[] {
  const resolved = memo.get(named);
  return resolved?.failure === null ? resolved.spellings : [named];
}

/**
 * Hand counting the real spelling of `root`, which an answer path has just resolved for itself (a
 * walk beneath a tree starts from the tree's real path): the innermost frame whose root `root` is
 * classifies by it from now on, and so does a later given root of the same tree in this bracket.
 * Counting gains a spelling and makes no I/O for it. Nothing when no such frame is open.
 *
 * @param root - The root as the caller named it: absolute, or relative to cwd; either separator
 * @param real - Its real path, as the answer path resolved it: absolute, forward-slashed
 */
export function handOverRealSpelling(root: string, real: string): void {
  const frame = frames.getStore();
  if (frame?.root !== namedSpellingOf(root)) return;
  const named = frame.root;
  if (frame.spellings.includes(real)) return;
  frame.spellings = [...frame.spellings, real];
  frame.memo.set(named, { spellings: real === named ? [named] : [named, real], failure: null });
}

/** The innermost place-root frame, or `undefined` when none is open. */
export function currentPlaceRoot(): PlaceRootFrame | undefined {
  return frames.getStore();
}
