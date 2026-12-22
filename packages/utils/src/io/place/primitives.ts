/**
 * The place half of every io primitive: {@link perform} classifies the path an operation acts on,
 * counts the operation and its place, and notes its intent. Every `io/<area>/primitives.ts` export
 * calls it once, BEFORE the node function, so an operation counts whether it succeeds or throws.
 * The one exception is a lookup (`whichSync`, `resolvePackage`): its path is the one it finds, so
 * it counts after, in a `finally`, through {@link performLookup}.
 *
 * Counting does NO I/O on a root it has not vetted. The root's spellings come from `root-store.ts`:
 * its named spelling, plus the real one once an answer path has resolved that root in this process
 * ({@link resolvedRootSpellingsOf}: a bracket over the operator's own root, a walk beneath a tree).
 * The only realpaths counting makes for itself are of VAT's own state roots, each kept per input, a
 * failure too:
 * - the temp root's spellings: kept on `os.tmpdir()`'s string;
 * - the cache root's: kept on the root {@link cacheRootIfDecided} decides.
 *
 * Counting reuses whatever is kept, so it asks no realpath twice: a failure (a root not made yet)
 * only mislabels a count. Those realpaths run in counting's own window (`counting-window.ts`), so a
 * fault harness never injects there. An answer's realpath is made outside the window. A root's
 * ({@link resolvedRootSpellingsOf}: a place-kind snapshot, a walk) is made once per process, only a
 * success kept; the temp root's ({@link resolvedTempRootSpellings}: `normalizedTmpdir`) is made
 * afresh on every call, and what it made replaces what counting kept. A changed input makes
 * counting's again, with no reset. `classifyPlace` itself is string work. The realpaths here call
 * the node function directly, never a classifying primitive, so they cannot recurse.
 */

import nodeFs from 'node:fs';
import nodeOs from 'node:os';

import { fsFaultOf, isPathAbsentError, nativeRealpathNeedsJsWalk } from '../../errors/errno-table.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { countIo, type IoCounter, noteIntent } from '../../work-counters.js';
import { readEnv, VAT_CACHE_DIR_ENV } from '../env.js';

import { classifyPlace, type IoPlaceCounter, type PlaceGiven, VAT_INSTALL_DIRECTORIES } from './classify.js';
import { asCountingsOwnIo } from './counting-window.js';
import { type IoPurpose, purposeReaches } from './purposes.js';
import { currentRootSpellings, keepResolvedRoot, namedSpellingOf, resolvedRoot, type RootSpellings } from './root-store.js';

/** The counters that count an operation, as opposed to the place it touched or its intent. */
export type IoOpCounter = Exclude<IoCounter, `io.place.${string}`>;

/** The directory name of the default cache root under the temp directory. */
const VAT_CACHE_DEFAULT_NAME = '.vat-cache';

/** The place VAT's own state roots' realpaths count at. */
const STATE_PLACE = 'io.place.vatState';

/**
 * The kernel's realpath of `path`, native first and the JS walk where the native call cannot answer
 * (the one fallback rule, {@link nativeRealpathNeedsJsWalk}, with the node functions called directly
 * so this module imports no fs module). Each node call counts `io.fs.realpath` and `place`.
 */
function countedRealpath(path: string, place: IoPlaceCounter): string {
  countIo('io.fs.realpath', 1);
  countIo(place, 1);
  try {
    return nodeFs.realpathSync.native(path);
  } catch (error: unknown) {
    if (!nativeRealpathNeedsJsWalk(error)) throw error;
    countIo('io.fs.realpath', 1);
    countIo(place, 1);
    return nodeFs.realpathSync(path);
  }
}

/** `named`'s spellings: named, then real when it resolves and differs. Never throws. */
function spellingsOf(named: string, place: IoPlaceCounter): RootSpellings {
  try {
    const real = toForwardSlash(countedRealpath(named, place));
    return { spellings: real === named ? [named] : [named, real], failure: null };
  } catch (error: unknown) {
    // Any failure keeps the named spelling alone: counting never fails an operation. The caller
    // that must refuse (a place-kind snapshot over a root the OS refused) rethrows `failure`.
    return { spellings: [named], failure: error };
  }
}

/**
 * A root's spellings for an ANSWER (a place-kind snapshot that refuses or walks by them, then
 * brackets its root with them; a walk that starts from the tree's real path): its named spelling
 * (absolute, forward-slashed) and, when it resolves, its real one. Resolved by the kernel ONCE per
 * process, not once per bracket or per path crawled beneath it: one realpath, counted
 * `io.fs.realpath` and `io.place.root` (the root itself is inside), kept in the one memo of resolved
 * roots (`root-store.ts`), which counting classifies the root by from then on. Only a success is
 * kept: a root the OS refused, or one not there yet, is asked again next time. Never throws.
 *
 * @param root - Absolute, or relative to cwd; either separator
 * @returns The spellings, named first, and the realpath's failure (`null` when it resolved)
 */
export function resolvedRootSpellingsOf(root: string): RootSpellings {
  const named = namedSpellingOf(root);
  const known = resolvedRoot(named);
  if (known !== undefined) return known;
  const made = spellingsOf(named, 'io.place.root');
  if (made.failure === null) keepResolvedRoot(named, made);
  return made;
}

/** A value kept for as long as the input it was made from is unchanged. */
interface Kept<T> {
  readonly key: string;
  readonly value: T;
}

/** The spellings `kept` holds for `key`, else made by `make` and kept, a failure too: counting reuses whatever is kept. */
function keptSpellings(kept: Kept<RootSpellings> | undefined, key: string, make: () => RootSpellings): Kept<RootSpellings> {
  return kept?.key === key ? kept : { key, value: make() };
}

/** The raw temp directory, as normalizedTmpdir() also starts from it (calling that would classify and recurse). */
function rawTemp(): string {
  return toForwardSlash(nodeOs.tmpdir());
}

let keptTemp: Kept<RootSpellings> | undefined;

/**
 * The temp root's spellings for COUNTING, kept per `os.tmpdir()` value whether they resolved or
 * failed; its realpath, made in counting's own window, counts `io.place.vatState`. Never throws.
 *
 * @returns The named spelling, then the real one when it resolved and differs; the realpath's failure, or `null`
 */
export function tempRootSpellings(): RootSpellings {
  const tmp = rawTemp();
  keptTemp = keptSpellings(keptTemp, tmp, () => asCountingsOwnIo(() => spellingsOf(namedSpellingOf(tmp), STATE_PLACE)));
  return keptTemp.value;
}

/**
 * The temp root's spellings for an ANSWER (`normalizedTmpdir`): made afresh on every call, never
 * from a memo, so a temp directory repointed mid-run is answered as it is now. What it made
 * replaces what counting kept. Never throws.
 *
 * @returns As {@link tempRootSpellings}
 */
export function resolvedTempRootSpellings(): RootSpellings {
  const tmp = rawTemp();
  keptTemp = { key: tmp, value: spellingsOf(namedSpellingOf(tmp), STATE_PLACE) };
  return keptTemp.value;
}

/**
 * `VAT_CACHE_DIR` resolved against the current directory, or `undefined` when it is unset or empty
 * (the default location applies). The one reading of the variable: `vatCacheRoot` decides by it too.
 *
 * @returns Absolute, forward-slashed
 */
export function configuredVatCacheRoot(): string | undefined {
  const configured = readEnv(VAT_CACHE_DIR_ENV);
  if (configured === undefined || configured === '') return undefined;
  return safePath.resolve(configured);
}

/**
 * THE default cache root under a temp directory: {@link VAT_CACHE_DEFAULT_NAME} beneath it. Shared
 * by `vatCacheRoot` (an answer, under `normalizedTmpdir()`) and counting ({@link cacheRootIfDecided},
 * under the temp root counting resolved), so the two can never decide two roots.
 *
 * @param temp - The temp directory: absolute, either separator
 * @returns Absolute, forward-slashed
 */
export function defaultCacheRootUnder(temp: string): string {
  return safePath.join(temp, VAT_CACHE_DEFAULT_NAME);
}

/**
 * The cache root `vatCacheRoot` decides, for counting: the same derivation
 * ({@link configuredVatCacheRoot}, else {@link defaultCacheRootUnder}) without its shared-temp-state
 * refusal (a test process's guard, not a fact about the place), and `null` where it would throw (a
 * temp directory the OS refuses to resolve, a current directory that is gone). Never throws.
 *
 * @returns Absolute, forward-slashed, or `null`
 */
export function cacheRootIfDecided(): string | null {
  let configured: string | undefined;
  try {
    configured = configuredVatCacheRoot();
  } catch (error: unknown) {
    // A relative value the current directory cannot resolve (gone, refused): vatCacheRoot meets the
    // same fault and reports it; counting has no answer. Anything else is a defect, and stays loud.
    if (fsFaultOf(error) === undefined) throw error;
    return null;
  }
  if (configured !== undefined) return configured;
  const temp = tempRootSpellings();
  if (temp.failure !== null && !isPathAbsentError(temp.failure)) return null;
  // The real spelling when it resolved, the named one when the directory is absent.
  return defaultCacheRootUnder(temp.spellings.at(-1) ?? rawTemp());
}

let keptCache: Kept<RootSpellings> | undefined;

/** The cache root's spellings, kept per decided root; its realpath, in counting's own window, counts `io.place.vatState`. */
function cacheRootSpellings(): readonly string[] {
  const root = cacheRootIfDecided();
  if (root === null) return [];
  keptCache = keptSpellings(keptCache, root, () => asCountingsOwnIo(() => spellingsOf(root, STATE_PLACE)));
  return keptCache.value.spellings;
}

let keptState: { readonly temp: readonly string[]; readonly cache: readonly string[]; readonly all: readonly string[] } | undefined;

/**
 * The spellings of VAT's state roots (temp and cache), asked only for a path outside the root.
 *
 * @returns Absolute, forward-slashed spellings
 */
export function vatStateSpellings(): readonly string[] {
  const temp = tempRootSpellings().spellings;
  const cache = cacheRootSpellings();
  if (keptState?.temp !== temp || keptState.cache !== cache) keptState = { temp, cache, all: [...temp, ...cache] };
  return keptState.all;
}

/** What the innermost frame classifies against. */
function currentGiven(): PlaceGiven {
  return {
    root: currentRootSpellings(),
    vatInstall: VAT_INSTALL_DIRECTORIES,
    vatState: vatStateSpellings,
  };
}

/** The path the guarded walk led a handed path to, while the one kernel call that follows it runs. */
let walkedTo: { readonly handed: string; readonly walked: string } | undefined;

/**
 * Run `call`, the ONE kernel call a guarded walk cleared (`link-following.ts`), classified by where
 * the walk led (design 2.1, the walked-path rule): an in-root link that points out is counted
 * outside, where the kernel actually went, not at the link's in-root name. Only an operation on
 * `handed` made while `call` runs synchronously is moved; an async primitive classifies before its
 * first `await`, so it is inside.
 *
 * @param handed - The path the primitive is handed
 * @param walked - Where the walk of its chain ended: absolute, forward-slashed
 * @param call - The primitive call
 * @returns Whatever `call` returned
 */
export function classifiedAtWalked<T>(handed: string, walked: string, call: () => T): T {
  const outer = walkedTo;
  walkedTo = { handed, walked };
  try {
    return call();
  } finally {
    walkedTo = outer;
  }
}

/**
 * Classify, count and note one io operation. Called by every primitive before its node function.
 *
 * - counts `op` and the place's counter, once each;
 * - an ordinary call (`purpose` null) outside the root notes `unintended`;
 * - a purpose call outside the root whose place is not among its purpose's places notes
 *   `purposeMismatch`, under the entry point `outside.<entryPoint>`; inside the root it is never one;
 * - an `unclassified` operation (no root) notes nothing: it is not known to be outside.
 *
 * @param entryPoint - The primitive's export name, as the dump lists it
 * @param op - The operation's counter
 * @param path - The path acted on (a two-path operation's written path; a spawn's cwd); inside
 *   {@link classifiedAtWalked}, the walk's end stands for it
 * @param purpose - The purpose an `io.outside.*` call states, or `null` for an ordinary call
 */
export function perform(entryPoint: string, op: IoOpCounter, path: string, purpose: IoPurpose | null): void {
  const at = walkedTo?.handed === path ? walkedTo.walked : path;
  const placed = classifyPlace(at, currentGiven());
  countIo(op, 1);
  countIo(`io.place.${placed.place}`, 1);
  if (placed.inside || placed.place === 'unclassified') return;
  if (purpose === null) noteIntent('unintended', entryPoint, at);
  else if (!purposeReaches(purpose, placed.place)) noteIntent('purposeMismatch', `outside.${entryPoint}`, at);
}

/**
 * Count one lookup (a PATH search, a module resolution), the exception to {@link perform}'s
 * count-first rule: the path a lookup acts on is the one it finds, known only after it, so its
 * primitive calls this in a `finally`. A lookup that found something is {@link perform} on that
 * path; one that found nothing acted on no known path and counts `op` once with `io.place.host`
 * inside a root (the host's search space), `io.place.unclassified` with no root (none open, or a
 * given root the process could not resolve), noting nothing.
 *
 * @param entryPoint - The primitive's export name
 * @param op - The lookup's counter
 * @param found - The path the lookup found, or `null` when it found nothing (it threw)
 * @param purpose - The purpose every lookup states
 */
export function performLookup(entryPoint: string, op: IoOpCounter, found: string | null, purpose: IoPurpose): void {
  if (found !== null) {
    perform(entryPoint, op, found, purpose);
    return;
  }
  countIo(op, 1);
  // A given root the process could not resolve is no root: its operations are unclassified.
  countIo(currentRootSpellings() === null ? 'io.place.unclassified' : 'io.place.host', 1);
}
