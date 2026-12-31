/**
 * Identity minting for the resource projection.
 *
 * One file has exactly one identity, however many names, extents or zones
 * observe it. That is the whole job of this module: turn any spelling of a path
 * into the single canonical spelling identity is derived from, and hash it.
 */

import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';


import { linkResolutionFault, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { type GitTracker } from '@vibe-agent-toolkit/utils/git';
import { realpathNativeSync, walkedPlaceSync } from '@vibe-agent-toolkit/utils/io';
import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';

/** Hex characters kept from a SHA-256 digest. 128 bits — collision-free at any corpus size. */
const ID_HEX_LENGTH = 32;

/**
 * A corpus root reduced to the one spelling everything else is derived from.
 *
 * Exported because {@link CanonicalPathContext.realRoot} *requires* this
 * spelling and a caller cannot produce it otherwise — `realpathSync` alone is
 * not equivalent, since it throws for a root that does not exist yet while this
 * falls back to the nearest resolvable ancestor.
 *
 * **This is a `realpath` syscall. Call it once per root, not once per path** —
 * re-deriving it inside a per-path helper was measured at ~10k wasted
 * `realpathSync.native` calls on one adopter tree, roughly one per enumerated
 * path, all of them recomputing a value fixed for the run.
 *
 * @param absoluteRootPath - Absolute path the corpus is crawled from
 * @returns Forward-slashed real root, with any unresolvable tail appended
 */
export function resolveRootPath(absoluteRootPath: string): string {
  const root = safePath.resolve(absoluteRootPath);
  // The root is the operator's own input: its own `within`.
  return realPathOrSelf(root, root);
}

/**
 * Where a file really lies: links followed, or as near to it as the filesystem says. Read off the run's one walk of the
 * tree, at a fifth of a `realpath`; that is asked when the walk fails, and of a spelling the disk may hold another way.
 */
export function realPlaceOf(absolutePath: string, root: RunRoot | undefined): string {
  const path = safePath.resolve(absolutePath);
  return walkOf(path, root) ?? realPathOrSelf(path, treeOf(path, root));
}

/** The tree a path's links are read beneath: its root, or its own folder outside that. */
function treeOf(path: string, root: RunRoot | undefined): string {
  return root === undefined || relativeEscapesRoot(safePath.relative(root.real, path)) ? safePath.resolve(path, '..') : root.real;
}

/** Where the walk of a path's links ends, unless it fails or only the disk can say what that place is called. */
function walkOf(absolutePath: string, root: RunRoot | undefined): string | undefined {
  const path = safePath.resolve(absolutePath);
  if (mayBeSpeltAnotherWay(path, root)) return undefined;
  const end = tryWalk(path, treeOf(path, root));
  return end === undefined || mayBeSpeltAnotherWay(end, root) ? undefined : end;
}

/**
 * Whether the disk may hold a path by another spelling than a change of case: a name Windows cut short (`ENV~1.MD`), or a
 * letter a Mac's disk takes for others (a sharp s for `ss`). The root is not looked at: its spelling is the disk's own.
 */
function mayBeSpeltAnotherWay(path: string, root: RunRoot | undefined): boolean {
  return /[~\u0080-\uFFFF]/.test(root === undefined ? path : safePath.relative(root.real, path));
}

/** Where one path really lies, as {@link lookUpPlace} found it: only that makes one, so holding one is having looked. */
class LookedUpPlace {
  readonly #absolutePath: string;
  readonly #real: string;
  /** Where the walk of its links ended, for a later call that would walk them again; nothing when it did not end at a file. */
  readonly walkedTo: string | undefined;

  constructor(absolutePath: string, root: RunRoot | undefined) {
    this.#absolutePath = absolutePath;
    this.walkedTo = walkOf(absolutePath, root);
    this.#real = this.walkedTo ?? realPlaceOf(absolutePath, root);
  }

  /** Where `absolutePath` really lies, or nothing when this is said of another path. */
  realPlaceOf(absolutePath: string): string | undefined {
    return absolutePath === this.#absolutePath ? this.#real : undefined;
  }
}
export type { LookedUpPlace };

/** {@link realPlaceOf}, kept: for a run that asks about one file more than once. */
export function lookUpPlace(absolutePath: string, root: RunRoot | undefined): LookedUpPlace {
  return new LookedUpPlace(absolutePath, root);
}

/**
 * Where one path really lies by the OS's own word, for a lane that reads the file there: making one is asking, so holding
 * one is having asked, and what is read is what was judged. A path that names nothing, or a link refused, throws.
 */
class ResolvedPlace {
  readonly path: string;
  readonly real: string;

  constructor(path: string, within: string) {
    this.path = path;
    this.real = realpathNativeSync(path, within);
  }

  /** Where `absolutePath` really lies, or nothing when this is said of another path. */
  realPlaceOf(absolutePath: string): string | undefined {
    return absolutePath === this.path ? this.real : undefined;
  }
}
export type { ResolvedPlace };

export function resolvePlace(path: string, within: string): ResolvedPlace {
  return new ResolvedPlace(path, within);
}

/** {@link walkedPlaceSync}, or nothing when the OS refuses: as {@link tryRealPath} has it. */
function tryWalk(path: string, within: string): string | undefined {
  try {
    return walkedPlaceSync(path, within);
  } catch (error) {
    linkResolutionFault(error);
    return undefined;
  }
}

declare const SETTLED: unique symbol;

/** A path as {@link resolveRootPath} gave it: links followed, one spelling whichever way it was reached. */
export type RealPath = string & { readonly [SETTLED]: true };

/**
 * A root as the run was asked for it, before `RunContentCache.rootOf` settles it. A {@link RealPath} is
 * refused: it has lost the path typed, which can be what makes a file under it a credentials file.
 */
export type AskedRoot = string & { readonly [SETTLED]?: never };

/**
 * A root as a run holds it. Files are found, keyed and read under {@link real}. {@link typed} is for what a user reads,
 * and for a rule that judges a file by the folders above it, which a link can hide in either spelling.
 */
export interface RunRoot {
  /** The id its projection rows carry. */
  readonly id: string;
  readonly real: RealPath;
  /** Absolute, as the caller spelled it. */
  readonly typed: string;
}

/** The one maker of a {@link RunRoot}. A `realpath`: a run asks through `RunContentCache.rootOf`, or before it has one through the CLI's `settledRoot`, and each asks once. */
export function runRootOf(typed: string): RunRoot {
  const real = resolveRootPath(typed) as RealPath;
  return { id: rootIdForReal(real), real, typed: safePath.resolve(typed) };
}

/** Whether the path at `start` to `end` is a whole one, and not part of a longer folder name or of a longer path. */
function isWholePath(text: string, start: number, end: number): boolean {
  return !/[\p{L}\p{N}._/-]$/u.test(text.slice(0, start)) && !/^\.*[\p{L}\p{N}_+~@-]/u.test(text.slice(end));
}

/** A message about the run's root with the path the user typed in place of the real one, whichever separator it uses. */
export function asTyped({ real, typed }: RunRoot, message: string): string {
  if (real === typed) return message;
  const text = toForwardSlashAnyPlatform(message);
  // The longer first: a link may lie inside the folder it leads to, and its own path is left as it is.
  const spellings = [real, typed].sort((a, b) => b.length - a.length);
  let told = '';
  for (let at = 0; at < message.length;) {
    const found = spellings.find((path) => text.startsWith(path, at) && isWholePath(text, at, at + path.length)) ?? '';
    const written = message.slice(at, at + Math.max(found.length, 1));
    if (found === real) told += written.includes('\\') ? typed.replaceAll('/', '\\') : typed;
    else told += written;
    at += written.length;
  }
  return told;
}

/** {@link asTyped} for what `work` throws: an error's words, never its code or class. */
export async function tellingTyped<T>(root: RunRoot, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toldTyped(root, error);
  }
}

/** `error` itself, its message in the words of {@link asTyped}. */
export function toldTyped(root: RunRoot, error: unknown): unknown {
  if (error instanceof Error) error.message = asTyped(root, error.message);
  return error;
}

/**
 * Root id from a root already reduced by {@link resolveRootPath}.
 *
 * @param realRoot - Output of {@link resolveRootPath}
 * @returns Opaque root id, `root-` prefixed
 */
function rootIdForReal(realRoot: string): string {
  return `root-${sha256Hex(realRoot).slice(0, ID_HEX_LENGTH)}`;
}

/** Everything {@link canonicalPathFor} needs to answer the casing question. */
export interface CanonicalPathContext {
  /**
   * Absolute corpus root, **already reduced by {@link resolveRootPath}**.
   *
   * Named `realRoot` rather than `root` so the requirement is unmissable at
   * every call site: this function runs once per path, and a field that merely
   * *accepted* an unresolved root would have to re-resolve it per call — which
   * is exactly the N+1 this spelling exists to make impossible. Passing an
   * unresolved path here does not error, it silently mints identities relative
   * to the wrong base wherever the root is a symlink (`/var` → `/private/var`
   * on macOS makes that the common case, not the corner one).
   */
  realRoot: string;
  /**
   * Supplies git's spelling for any path `git ls-files` lists — tracked or
   * untracked-but-unignored, not committed-only. Absent outside a repo.
   *
   * Must be rooted at the same `root`: `indexPathFor` answers relative to the
   * tracker's own project root, so a tracker rooted elsewhere would return a
   * path relative to the wrong base.
   */
  gitTracker?: GitTracker | undefined;
}

/**
 * The one spelling of a path that identity is minted from.
 *
 * **Git's own spelling wherever `git ls-files` lists the path — tracked *or*
 * untracked-but-unignored — otherwise the on-disk casing from
 * `realpathSync.native`, with symlinks resolved.** Not optional precision:
 * `pathLower`/`basenameLower` exist so case-insensitive matching is a column
 * rather than a function call, and hashing a raw path defeats them. On a
 * case-insensitive filesystem `docs/Readme.md` seen through the filesystem
 * extent and `docs/README.md` recorded in git's index would otherwise mint two
 * identities for one inode — and Node's two `realpath` implementations disagree
 * about which casing they return, so this is not hypothetical.
 *
 * ## 🪤 A symlink and its target do NOT reliably share one identity
 *
 * The obvious reading of the paragraph above — this resolves symlinks, therefore
 * a link and its target collapse onto one id — is false wherever git answers,
 * and git answers for far more paths than "committed". The order below is the
 * mechanism: `GitTracker.indexPathFor` is asked FIRST and returned from, so the
 * `realPathOrSelf` fallback is never reached for a path git listed. That map is
 * filled from `gitLsFiles({ includeUntracked: true })` — i.e.
 * `git ls-files --cached --others --exclude-standard`, see `initialize` in
 * `packages/utils/src/io/git/git-tracker.ts` — so it covers untracked-but-unignored
 * paths too. The link and its target therefore hash two different spellings and
 * mint two different ids **whether the link is committed or merely present**.
 * Pinned as `distinctResourceIds() === 3` by
 * `packages/resources/test/projection-git-extent-symlink.test.ts`.
 *
 * The collapse is real only where git does not answer — outside a repo, under an
 * ignored path, or with no usable tracker. There `realPathOrSelf` reduces both
 * spellings to the target's real path, and a symlinked directory loop mints one
 * identity per real file rather than one per traversal.
 *
 * For the shipped extents the question mostly does not arise, because no
 * enumerator offers a link's own path except the git one: `FilesystemCrawlSource`
 * walks with `followSymlinks: false`, and `GitCrawlSource` drops one at a single
 * seam that serves both the half git described and the half it walked
 * (`crawl-source.ts`, *"A SYMLINK IS NOT A MEMBER"*). Pinned per-enumerator, each
 * source injected rather than selected by `crawlSourceFor` and with a regular
 * file planted alongside as the positive control, by
 * `packages/resources/test/projection-filesystem-extent-symlink.test.ts`.
 *
 * 🪤 **That sentence was false for an UNTRACKED link until the seam was made
 * one.** The mode-`120000` drop lived in the tree-snapshot half alone, so a
 * committed link was excluded while `ls-files --others` re-offered an untracked
 * one — and this function then minted it its own id over its TARGET's
 * `contentKey`, which is one set of bytes charged twice by `vat claude context`.
 * Every fixture that could have caught it was committed, i.e. tracked.
 * `packages/resources/test/projection-untracked-symlink-extent.test.ts` plants
 * the untracked case in both lanes and asserts that no `contentKey` carries two
 * identities.
 *
 * ⚠️ **Open, and deliberately not settled here:** whether this function *should*
 * realpath a symlink instead of taking git's spelling. Answering it changes the
 * population, so it awaits a ruling rather than a comment. What the current
 * behaviour means for the tables downstream is written up under *"Identity
 * collapse"* in `contributors/agentic-convention.ts`, which is about
 * classification; this note is about identity, and the two must stay consistent.
 *
 * @param absolutePath - Path to canonicalize
 * @param context - Corpus root and optional git oracle
 * @returns Root-relative, forward-slashed canonical path
 */
export function canonicalPathFor(absolutePath: string, context: CanonicalPathContext): string {
  const resolved = safePath.resolve(absolutePath);
  const tracked = context.gitTracker?.isUsable() === true
    ? context.gitTracker.indexPathFor(resolved)
    : null;
  if (tracked !== null) {
    return toForwardSlash(tracked);
  }
  return relativeTo(context.realRoot, realPathOrSelf(resolved, context.realRoot));
}

/**
 * Mint the opaque identity for a canonical path under a root.
 *
 * **There is deliberately no zone parameter.** Hashing the originating zone
 * failed twice: a single file is simultaneously in `filesystem`, `git`,
 * `tree:source`, `package:X` and `skill:Y` with nothing defining which wins, and
 * `vat build` populates twice, so a stale artifact under `dist/` would mint two
 * ids inside one run — across exactly the two populations the survival lens
 * joins. Nothing ever read the zone back out of an opaque hash, so it was doing
 * no work while creating two failure modes. Origin is an attribute on
 * `resources.origin` instead.
 *
 * @param rootId - A {@link RunRoot}'s id
 * @param canonicalPath - From {@link canonicalPathFor}
 * @returns Opaque resource id, `res-` prefixed
 */
export function mintResourceId(rootId: string, canonicalPath: string): string {
  // The space is a separator, not decoration: without it ('ab' + 'c/d.md') and
  // ('a' + 'bc/d.md') would hash the same bytes.
  const material = `${rootId} ${canonicalPath}`;
  return `res-${sha256Hex(material).slice(0, ID_HEX_LENGTH)}`;
}

/**
 * Memoized identity minting for one root.
 *
 * Memoized because `canonicalPathFor` costs a `realpath` per call and the same
 * path is offered by several contributors — the filesystem extent, the git
 * extent and any package extent all observe most files.
 */
export class ResourceIdentityMap {
  readonly #rootId: string;
  readonly #context: CanonicalPathContext;
  readonly #byAbsolutePath = new Map<string, string>();
  readonly #canonicalById = new Map<string, string>();

  /**
   * @param root - Absolute corpus root
   * @param gitTracker - Optional git oracle supplying index casing
   */
  constructor(root: string, gitTracker?: GitTracker | undefined) {
    // ONE `realpath` for the whole map. Both the id and every canonical path
    // are derived from this single reduction rather than each redoing it.
    const realRoot = resolveRootPath(root);
    this.#rootId = rootIdForReal(realRoot);
    this.#context = { realRoot, ...(gitTracker !== undefined && { gitTracker }) };
  }

  /** The root id every identity in this map is scoped to. */
  get rootId(): string {
    return this.#rootId;
  }

  /** How many distinct identities have been minted. */
  get size(): number {
    return this.#canonicalById.size;
  }

  /**
   * The identity for an absolute path, minting it on first observation.
   *
   * @param absolutePath - Path to identify
   * @returns The resource id
   */
  idFor(absolutePath: string): string {
    const key = toForwardSlash(safePath.resolve(absolutePath));
    const cached = this.#byAbsolutePath.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const canonical = canonicalPathFor(absolutePath, this.#context);
    const id = mintResourceId(this.#rootId, canonical);
    this.#byAbsolutePath.set(key, id);
    this.#canonicalById.set(id, canonical);
    return id;
  }

  /**
   * The canonical path an id was minted from.
   *
   * @param resourceId - An id previously returned by {@link idFor}
   * @returns The canonical path, or undefined for an unknown id
   */
  canonicalPathOf(resourceId: string): string | undefined {
    return this.#canonicalById.get(resourceId);
  }
}

/**
 * Resolve a path, falling back to the nearest ancestor that does resolve.
 *
 * A path that does not exist yet is a legal input — a `files:` declared build
 * artifact is the motivating case — and must still get a stable identity, one
 * that will not move when the file appears. Resolving the deepest existing
 * ancestor and re-appending the tail is what makes that true: on macOS the temp
 * root is itself a symlink (`/var` → `/private/var`), so falling back to the
 * unresolved path would put an absent file "outside" the very root it is under.
 *
 * @param absolutePath - Absolute path to resolve
 * @param within - The tree it is crawled in (the corpus root), for `link-following.ts`
 * @returns Forward-slashed real path, with any unresolvable tail appended
 */
function realPathOrSelf(absolutePath: string, within: string): string {
  const forward = toForwardSlash(absolutePath);
  const direct = tryRealPath(forward, within);
  if (direct !== null) {
    return direct;
  }

  // `dirname`, as a drive cut at its slash (`D:`) names that drive's current folder.
  const parent = toForwardSlash(dirname(forward));
  return parent === forward ? forward : safePath.join(realPathOrSelf(parent, within), basename(forward));
}

/**
 * The real path, or null when the filesystem will not resolve it.
 *
 * A read lane, and a SPELLING, never a link verdict: nothing downstream reads
 * "unresolved" from this, so whatever {@link linkResolutionFault} says — the
 * path resolves to nothing (`ENOENT`, `ELOOP` …) or the OS declined
 * or failed (`EACCES`, `EIO`, `UNKNOWN` …), or VAT declined to hand the kernel a
 * chain through a network path (`LINK_CHAIN_REFUSED`) — the caller takes the ancestor's namespace, the
 * ruling `FsLookupCache.realpath` documents. Nothing is thrown for a
 * filesystem errno, so no side is picked: identity is minted before any crawl
 * source and its `outputs` exist, and the path's own crawl reports a refusal on
 * the side `crawlSideOf` charges it to. A bug (no errno) stays loud.
 */
function tryRealPath(absolutePath: string, within: string): string | null {
  try {
    return realpathNativeSync(absolutePath, within);
  } catch (error) {
    linkResolutionFault(error);
    return null;
  }
}

/**
 * Root-relative, forward-slashed. Falls back to the absolute path when outside
 * the root.
 *
 * Takes the ALREADY-resolved root and does no `realpath` of its own — see
 * {@link CanonicalPathContext.realRoot}. This function runs once per enumerated
 * path, so a resolve here is a syscall per path.
 */
function relativeTo(realRoot: string, absolutePath: string): string {
  const rel = safePath.relative(realRoot, absolutePath);
  if (rel === '' || relativeEscapesRoot(rel)) {
    return toForwardSlash(absolutePath);
  }
  return toForwardSlash(rel);
}

/** Hex SHA-256 of a UTF-8 string. */
function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
