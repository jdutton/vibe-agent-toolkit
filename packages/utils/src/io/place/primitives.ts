/**
 * The place half of every io primitive: {@link performSync} and {@link performAsync} classify the
 * path an operation acts on, count the operation and its place, note its intent, and then make the
 * node call they are handed, timed (`io-timing.ts`). That nothing is counted and left untimed is held by
 * `io-primitives-count.integration.test.ts`, which runs every primitive and compares its timed calls
 * with its counts. Every `io/<area>/primitives.ts` export goes through one of the
 * forms here, which count BEFORE the node call, so an operation counts whether it succeeds or throws.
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

import { AsyncLocalStorage } from 'node:async_hooks';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';

import { fsFaultOf, isPathAbsentError, nativeRealpathNeedsJsWalk } from '../../errors/errno-table.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { countIo, noteIntent } from '../../work-counters.js';
import { readEnv, VAT_CACHE_DIR_ENV } from '../env.js';
import type { HostClass } from '../net/policy.js';

import { classifyPlace, type PlaceGiven, VAT_INSTALL_DIRECTORIES } from './classify.js';
import { asCountingsOwnIo } from './counting-window.js';
import { type CountedPlace, type IoOperation, ioTimer, type TimedPlace } from './io-timing.js';
import { type IoPurpose, purposeReaches } from './purposes.js';
import { currentRootSpellings, keepResolvedRoot, namedSpellingOf, resolvedRoot, type RootSpellings } from './root-store.js';

/** The directory name of the default cache root under the temp directory. */
const VAT_CACHE_DEFAULT_NAME = '.vat-cache';

/** The place VAT's own state roots' realpaths count at. */
const STATE_PLACE = 'vatState';

/** The operation counting's own realpaths count as. */
const REALPATH = 'io.fs.realpath';

/** Count one operation at a place that is known without classifying a path. */
function countAt(op: IoOperation, place: CountedPlace): CountedPlace {
  countIo(op, 1);
  countIo(`io.place.${place}`, 1);
  return place;
}

/**
 * The kernel's realpath of `path`, native first and the JS walk where the native call cannot answer
 * (the one fallback rule, {@link nativeRealpathNeedsJsWalk}, with the node functions called directly
 * so this module imports no fs module). Each node call counts `io.fs.realpath` and `place`, and is timed there.
 */
function countedRealpath(path: string, place: CountedPlace): string {
  try {
    return ioTimer.sync(REALPATH, countAt(REALPATH, place), () => nodeFs.realpathSync.native(path));
  } catch (error: unknown) {
    if (!nativeRealpathNeedsJsWalk(error)) throw error;
    return ioTimer.sync(REALPATH, countAt(REALPATH, place), () => nodeFs.realpathSync(path));
  }
}

/** `named`'s spellings: named, then real when it resolves and differs. Never throws. */
function spellingsOf(named: string, place: CountedPlace): RootSpellings {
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
  const made = spellingsOf(named, 'root');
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

/**
 * The directory VAT keeps the model files it downloads in: under the home directory and not VAT's cache
 * root, which is cleared, and by default lies in a temp directory.
 *
 * @returns Absolute, forward-slashed; it may not exist
 */
export function modelCacheDirectory(): string {
  return safePath.join(nodeOs.homedir(), '.cache', 'vat-onnx-models');
}

/** {@link modelCacheDirectory}, for counting: as it is named, which is how every model file is, so with no realpath. */
function modelDirectorySpellings(): readonly string[] {
  try {
    return [modelCacheDirectory()];
  } catch (error) {
    // Only a user with no home directory, as in some containers: no model file is under it, and counting fails no operation.
    if ((error as NodeJS.ErrnoException).code !== 'ERR_SYSTEM_ERROR') throw error;
    return [];
  }
}

let keptState: { readonly temp: readonly string[]; readonly cache: readonly string[]; readonly model: string | undefined; readonly all: readonly string[] } | undefined;

/**
 * The spellings of VAT's state roots (temp, cache and the model directory), asked only for a path outside the root.
 *
 * @returns Absolute, forward-slashed spellings
 */
export function vatStateSpellings(): readonly string[] {
  const temp = tempRootSpellings().spellings;
  const cache = cacheRootSpellings();
  const models = modelDirectorySpellings();
  if (keptState?.temp !== temp || keptState.cache !== cache || keptState.model !== models[0]) {
    keptState = { temp, cache, model: models[0], all: [...temp, ...cache, ...models] };
  }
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
 * Classify, count and note one io operation:
 * - counts `op` and the place's counter, once each;
 * - an ordinary call (`purpose` null) outside the root notes `unintended`;
 * - a purpose call outside the root whose place is not among its purpose's places notes
 *   `purposeMismatch`, under the entry point `outside.<entryPoint>`; inside the root it is never one;
 * - an `unclassified` operation (no root) notes nothing: it is not known to be outside.
 *
 * Kept in this module: every exported form makes the call it counts.
 */
function countPlaced(entryPoint: string, op: IoOperation, path: string, purpose: IoPurpose | null): CountedPlace {
  const at = walkedTo?.handed === path ? walkedTo.walked : path;
  const { place, inside } = classifyPlace(at, currentGiven());
  countAt(op, place);
  if (inside || place === 'unclassified') return place;
  if (purpose === null) noteIntent('unintended', entryPoint, at);
  else if (!purposeReaches(purpose, place)) noteIntent('purposeMismatch', `outside.${entryPoint}`, at);
  return place;
}

/**
 * Count one io operation, then make its blocking node call, timed. The count, and the realpaths
 * classifying may need, come first and are never in the time.
 *
 * @param entryPoint - The primitive's export name, as the dump lists it
 * @param op - The operation's counter
 * @param path - The path acted on (a two-path operation's written path; a spawn's cwd); inside
 *   {@link classifiedAtWalked}, the walk's end stands for it
 * @param purpose - The purpose an `io.outside.*` call states, or `null` for an ordinary call
 * @param call - The node call, and nothing else; it is handed the place it counted at
 * @returns What `call` returned; what it throws is thrown
 */
export function performSync<T>(entryPoint: string, op: IoOperation, path: string, purpose: IoPurpose | null, call: (place: TimedPlace) => T): T {
  return ioTimer.sync(op, countPlaced(entryPoint, op, path, purpose), call);
}

/** {@link performSync} for a node call that answers a promise: its time is waiting, not blocking. */
export function performAsync<T>(entryPoint: string, op: IoOperation, path: string, purpose: IoPurpose | null, call: () => Promise<T>): Promise<T> {
  return ioTimer.async(op, countPlaced(entryPoint, op, path, purpose), call);
}

/**
 * {@link performSync} for one operation made in several blocking node calls with its caller running
 * between them (a listing read name by name): counted once, here, and timed call by call.
 *
 * @returns What makes each node call
 */
export function performSteps(entryPoint: string, op: IoOperation, path: string, purpose: IoPurpose | null): <T>(call: () => T) => T {
  return ioTimer.steps(op, countPlaced(entryPoint, op, path, purpose));
}

/** Makes the later operations of an open file, each counted and timed. */
interface LaterOperations {
  sync<T>(op: IoOperation, call: () => T): T;
  async<T>(op: IoOperation, call: () => Promise<T>): Promise<T>;
}

/**
 * How an open file makes its later operations: counted against the path it was opened by, classified
 * against the root it was opened under (the async context of the open), wherever the operation is
 * later asked from. A copy reads its source inside the frame of the destination it writes; the
 * source's reads are still the source's. Only the count runs in the open's context: the node call
 * runs in its caller's.
 */
export function performLater(entryPoint: string, path: string, purpose: IoPurpose | null): LaterOperations {
  const inOpenContext = AsyncLocalStorage.snapshot();
  const placed = (op: IoOperation): TimedPlace => inOpenContext(countPlaced, entryPoint, op, path, purpose);
  return {
    sync: (op, call) => ioTimer.sync(op, placed(op), call),
    async: (op, call) => ioTimer.async(op, placed(op), call),
  };
}

/** {@link performSync} for a git process, at place git by construction: its cwd is never classified. */
export function performAtGit<T>(op: IoOperation, call: () => T): T {
  return ioTimer.sync(op, countAt(op, 'git'), call);
}

/** {@link performSync} for the operations that touch no place: counts `op` alone, and is timed at place `none`. */
export function performNowhere<T>(op: 'io.process.threads' | 'io.process.outputs' | 'io.sqlite.opens', call: () => T): T {
  countIo(op, 1);
  return ioTimer.sync(op, 'none', call);
}

/** Where every request acts. */
const NETWORK = 'network';

/**
 * {@link performAsync} for one request, at place network by construction. It is told which class of
 * host is asked and nothing else: a URL can hold a login, and counts and times are written to disk.
 *
 * @param entryPoint - The export's name on the `net` entry, noted as `net.<name>`
 * @param purpose - Why the request is made; one not expected to reach the network notes `purposeMismatch`
 * @param host - The class of the host asked
 * @param call - The request, to the end of whatever is read of its answer
 */
export function performAtNetwork<T>(entryPoint: string, purpose: IoPurpose, host: HostClass, call: () => Promise<T>): Promise<T> {
  const place = countAt('io.net.requests', NETWORK);
  countIo(`io.net.requests.${host}`, 1);
  if (!purposeReaches(purpose, NETWORK)) noteIntent('purposeMismatch', `net.${entryPoint}`, NETWORK);
  return ioTimer.async('io.net.requests', place, call);
}

/**
 * Make one lookup (a PATH search, a module resolution) and count it, the exception to the count-first
 * rule: the path a lookup acts on is the one it finds, known only after it. One that found something
 * counts and notes as {@link performSync} does on that path; one that found nothing (it threw) acted
 * on no known path and counts `op` once with `io.place.host` inside a root (the host's search space),
 * `io.place.unclassified` with no root (none open, or a given root the process could not resolve),
 * noting nothing.
 *
 * @param entryPoint - The primitive's export name
 * @param op - The lookup's counter
 * @param purpose - The purpose every lookup states
 * @param find - The lookup's node call, and nothing else
 * @returns The path `find` answered; what it throws is thrown
 */
export function performLookup(entryPoint: string, op: IoOperation, purpose: IoPurpose, find: () => string): string {
  let found: string | null = null;
  const place = (): TimedPlace => {
    if (found !== null) return countPlaced(entryPoint, op, found, purpose);
    // A given root the process could not resolve is no root: its operations are unclassified.
    return countAt(op, currentRootSpellings() === null ? 'unclassified' : 'host');
  };
  return ioTimer.syncPlacedAfter(op, place, () => (found = find()));
}
