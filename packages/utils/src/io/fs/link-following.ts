/**
 * The ONE module that asks the kernel to FOLLOW a link — `stat`, `realpath` — and the only place
 * `local/no-link-following-fs` lets such a call stand (every other `packages/*\/src` file asks
 * here; the allowlist of operator's-own-path files is the rule's option, asserted both ways).
 *
 * The order is the guarantee. A Windows kernel asked to follow a link to `\\host\share` opens an
 * SMB session and offers the operator's NTLM credentials to that host before any answer comes
 * back, so every following call here first reads the chain of links to its path hop by hop, by
 * `lstat` and `readlink` alone ({@link assertLocalChain}), and asks the kernel only once the chain
 * is read and local. On every host: the walk is the same rule everywhere, its flavor bound from
 * `process.platform` here, at the edge.
 *
 * Each call names the tree its path is crawled in, `within` — the operator's own input (a project
 * root, a directory the operator named, VAT's own scratch). That root is resolved by the kernel
 * once, as the operator's input always was, and the walk reads only what lies beneath it: the
 * root's ancestors are the operator's, never probed and never blamed for a fault. A path that IS
 * the operator's own input passes itself as `within`, and the kernel answers it directly.
 *
 * A probe the OS refuses is never a pass: it is thrown, raw, for the caller's classifier — a read
 * lane records it as that one path's fault, a write lane stops on its own side.
 */

// Every kernel call is a primitive (`./primitives.js`), which reaches it through the DEFAULT
// `node:fs` object at call time, never a named binding: Node snapshots a builtin's named ESM exports
// at import time, so a `vi.spyOn(fs, 'statSync')` cannot see a call made through one — it attaches,
// counts zero, and reads exactly like "no I/O here" (the guards on `pathSpellingFrom`/
// `realpathRowFrom` and the fault matrix are assertions of exactly that).
import type { BigIntStats, Stats } from 'node:fs';

import { isPathAbsentError, isUnresolvableLinkError, nativeRealpathNeedsJsWalk } from '../../errors/errno-table.js';
import { linkResolutionFault } from '../../errors/fs-fault.js';
import { LinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { relativeEscapesRoot, safePath, toForwardSlash } from '../../path-core.js';
import { classifiedAtWalked, resolvedRootSpellingsOf } from '../place/primitives.js';
import { type RootSpellings, withGivenRoot } from '../place/root-store.js';

import { lstatSync, realpath, realpathSync, stat, statSync } from './primitives.js';
import { walkHostChain, withoutPlaceKindMemo, withPlaceKindMemo, withWalkPlaceKindMemo } from './tree-change/host-chain.js';
import { HOST_PATH_FLAVOR, type LinkChain, namedPathRoot, type PathFlavor } from './tree-change/link-chain.js';

/**
 * The kernel's realpath of the operator's OWN path (an edge: a path that is its own `within`, VAT's
 * own scratch), in the host's separators. The kernel follows a link no walk read only here and in
 * `io/place/primitives.ts` (a tree root's, {@link resolvedRootSpellingsOf}; VAT's own temp and cache
 * roots').
 *
 * @throws The resolution's own error: the caller classifies it
 */
function edgeRealpathSync(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error: unknown) {
    if (!nativeRealpathNeedsJsWalk(error)) throw error;
    return realpathSync(path);
  }
}

/**
 * Run a read of a path crawled beneath `within` with `within` as its given root: its operations are
 * classified against the tree the operator named. Opened once per entry function, never per call.
 */
function crawledIn<T>(within: string, run: () => T): T {
  return withGivenRoot(within, run);
}

/**
 * Run work that walks many paths under one tree, and `lstat` each component beneath it ONCE.
 *
 * Every following call here walks its path's chain component by component first, and the lanes of
 * one run (registry admission, the skills link graph's `FsLookupCache.probe`,
 * `FsLookupCache.realpath`, `isWithinProject`) walk the same files, each re-reading the shared
 * ancestor directories: on a ~25k-file tree a warm `vat validate` made 66,289 such `lstat`s over
 * 6,298 distinct paths. Inside this bracket a component strictly beneath `root` is read once and its
 * kind (directory, file, link, absent) reused; outside it, or for a path not beneath `root`, every
 * walk asks the kernel as before. It is the run's ONE memo of what stands where: no lane keeps its
 * own copy of a place's kind (`FsLookupCache.probe` answers from the walk, {@link walkedKindSync}).
 *
 * `root` is kept in both spellings a walk beneath it can take: as named, and as its real path (a
 * walk beneath a tree starts from the tree's real path, {@link walkWithin}). A root not there is
 * kept as named only; the OS refusing the root's realpath is thrown raw, as the first walk would.
 *
 * @throws The raw errno of the root's realpath the OS refused (not an absent root)
 *
 * ## What it deliberately does NOT do
 *
 * - A component another process changes mid-run (a directory replaced by a link, a file by a
 *   directory) is not read again: the first answer stands for the bracket, the contract
 *   `withGitSnapshotCache` states for its snapshot. A link's TEXT is still read on every walk, and
 *   a kept link that is no longer one when its text is read (`readlink`'s `EINVAL`), or is gone
 *   (`ENOENT`), is dropped from the memo and the walk taken once more.
 * - Nothing may be written beneath `root` inside it: every shared write primitive refuses such a
 *   write (`WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE`), so a run mis-declared as read-only fails at
 *   its first write instead of reading stale kinds.
 * - A refused `lstat` is never kept (thrown, for the caller to classify, and asked again next time).
 *   An `absent` answer is kept like any other: a path another process creates mid-run stays absent
 *   for the bracket, as a path it deletes stays present.
 * - It is opened only around a run that writes nothing under its tree: a run that writes would
 *   replace what it already read, or create what it found absent, and must see its own writes, so
 *   it opens {@link withoutPlaceKindSnapshot}, which shadows this bracket for everything inside it.
 *
 * Async-scoped (`AsyncLocalStorage`), so it spans the run's `await`s and two runs open at once in one
 * process keep their own. A bracket opened inside one that already keeps every path beneath `root`
 * uses that one (one run, one memo, however many brackets its work opens: a skill's link walk opens
 * its own); anywhere else, inside {@link withoutPlaceKindSnapshot} included, it starts an empty memo,
 * which is how work that writes nothing while it runs (a synchronous walk) reads each component
 * once inside a run that writes.
 *
 * Beside each component's kind the memo keeps each walk's answer, when the walk read no link and
 * nothing outside the bracket's roots: a function of kept kinds, so a path walked again in the
 * bracket is answered without walking.
 *
 * @param root - The tree the run walks: absolute, or relative to cwd; either separator
 * @param run - The work; its return value is passed straight through, so an async `run` keeps the
 *   snapshot for its whole promise
 * @returns Whatever `run` returned
 */
export function withPlaceKindSnapshot<T>(root: string, run: () => T): T {
  return withPlaceKindMemo(spellingsOrRefusal(root), run);
}

/**
 * {@link withPlaceKindSnapshot} for a walk that is synchronous and writes nothing anywhere (a
 * skill's link walk): it also reads each component OUTSIDE `root` once — a link target outside the
 * project, walked whole from its own root, however many links name it — kept for the walk alone,
 * never for the run. Every write inside it is refused, outside `root` too.
 *
 * @param root - As {@link withPlaceKindSnapshot}
 * @param run - The walk: synchronous
 * @returns Whatever `run` returned
 * @throws TypeError when `run` returns a promise; as {@link withPlaceKindSnapshot} for the root
 */
export function withWalkPlaceKindSnapshot<T>(root: string, run: () => T): T {
  return withWalkPlaceKindMemo(spellingsOrRefusal(root), run);
}

/**
 * A snapshot root's spellings ({@link resolvedRootSpellingsOf}: resolved once per process, never a
 * kept failure): as named, and as its real path. A root not there (yet) keeps the named spelling
 * alone, since nothing is walked beneath it; any other refusal is the run's own, thrown as its
 * first walk would have thrown it.
 */
function spellingsOrRefusal(root: string): RootSpellings {
  const made = resolvedRootSpellingsOf(root);
  if (made.failure !== null && !isPathAbsentError(made.failure)) throw made.failure;
  return made;
}

/**
 * Run work that writes under the tree it walks: every walk inside it `lstat`s every component, so it
 * sees its own writes, even when an enclosing {@link withPlaceKindSnapshot} holds a memo (the
 * bracket shadows it; that memo is used again once this one closes). The bracket a run that writes
 * opens, where a reading run opens {@link withPlaceKindSnapshot}.
 *
 * @param run - The work; its return value is passed straight through, so an async `run` walks afresh
 *   for its whole promise
 * @returns Whatever `run` returned
 */
export function withoutPlaceKindSnapshot<T>(run: () => T): T {
  return withoutPlaceKindMemo(run);
}

/** Where the walk of `path` begins: beneath `within`'s real path, or — for a path outside it — from its own root. */
type Walked = { readonly kind: 'edge' } | LinkChain;

/**
 * Read the chain to `path`, hop by hop, beneath the tree `within`.
 *
 * - `path` is `within` itself: the operator's own input, answered by the kernel (`edge`).
 * - `path` lies beneath `within`: the walk starts at `within`'s real path and reads only the
 *   components below it — never the root's own ancestors.
 * - `path` lies outside `within` (a link target named by content, a path a caller built): the whole
 *   of it is walked from its own root, ancestors included, as any link target is.
 */
function walkWithin(path: string, within: string, flavor: PathFlavor): Walked {
  const start = toForwardSlash(safePath.resolve(path));
  const root = toForwardSlash(safePath.resolve(within));
  const below = safePath.relative(root, start);
  if (below === '') return { kind: 'edge' };
  if (relativeEscapesRoot(below)) return walkWhole(start, flavor);
  // Asked of the kernel once per process, shared with the brackets over the same root.
  const { spellings, failure } = resolvedRootSpellingsOf(root);
  if (failure !== null) {
    // Nothing is beneath a root that is not there.
    if (isPathAbsentError(failure)) return { kind: 'nothing', at: root, cause: 'absent' };
    throw failure;
  }
  const real = spellings.at(-1) ?? root;
  return walkHostChain(safePath.join(real, below), { flavor, root: real, outside: 'follow' }, null);
}

/** The whole chain to `start` (forward-slashed, absolute), ancestors included, from the root it hangs from. */
function walkWhole(start: string, flavor: PathFlavor): LinkChain {
  return walkHostChain(start, { flavor, root: namedPathRoot(start, flavor), outside: 'follow' }, null);
}

/** Whether what is at a path is itself a link. Nothing there, or nothing the system will show, is none: who reads it says so. */
export function isLinkAt(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    // Throws what is no answer of the system's.
    linkResolutionFault(error);
    return false;
  }
}

/** The links on the way to a path, where each really stands, and the file or folder it ends at. */
interface LinksOnTheWay {
  readonly links: readonly string[];
  readonly end: string;
  readonly isFolder: boolean;
}

/**
 * Every link met on the way to `path` beneath the tree `within`, each `..` of a link's text applied to the folder reached.
 *
 * @param within - A folder: the tree `path` is read in, or `path` itself
 * @returns undefined for a path that leads to nothing
 * @throws LinkChainRefusedError for a chain VAT will not hand the kernel; the raw errno of an `lstat`/`readlink` the OS refused
 */
export function linksOnTheWay(path: string, within: string): LinksOnTheWay | undefined {
  return crawledIn(within, () => {
    const walked = walkWithin(path, within, HOST_PATH_FLAVOR);
    if (walked.kind === 'refused') throw new LinkChainRefusedError(path, walked.refusal);
    if (walked.kind === 'edge') return { links: [], end: realpathNativeSync(path, within), isFolder: true };
    return walked.kind === 'resolved' ? { links: walked.links, end: walked.path, isFolder: walked.final === 'directory' } : undefined;
  });
}

/**
 * Throw unless every link on the way to `path` beneath `within` has been read and leads somewhere
 * local — the check the kernel's following call is the SECOND lock behind. The user's own paths:
 * an absolute local text is followed and walked by the same rules, so a later hop's network text
 * is still caught. A chain that leads to nothing (a dangle, a cycle) is answered so — the kernel is
 * not asked about it.
 *
 * @param path - Absolute, or relative to cwd; either separator
 * @param within - The tree `path` is crawled in: the operator's own input (or `path` itself, for the operator's own path)
 * @param flavor - Whose kernel is about to be asked: bound from `process.platform` at the edge
 * @returns `'local'` when the kernel may now be asked; `'nothing'` when the chain leads to nothing
 * @throws LinkChainRefusedError when a link on the way names a network or device path, or the chain
 *   never ends; the raw errno of an `lstat`/`readlink` (or the root's realpath) the OS refused
 */
export function assertLocalChain(path: string, within: string, flavor: PathFlavor): 'local' | 'nothing' {
  return crawledIn(within, () => (walkedEnd(path, within, flavor).kind === 'at' ? 'local' : 'nothing'));
}

/** Where a read, local chain ends (`at`, absolute and forward-slashed), or why it leads to nothing. */
type WalkedEnd = { readonly kind: 'at'; readonly at: string } | { readonly kind: 'nothing'; readonly cause: 'absent' | 'cycle' };

/**
 * {@link assertLocalChain}, naming where the chain ends (the operator's own path, `within` itself,
 * ends where it is named) or why it leads to nothing.
 */
function walkedEnd(path: string, within: string, flavor: PathFlavor): WalkedEnd {
  const walked = walkWithin(path, within, flavor);
  if (walked.kind === 'refused') throw new LinkChainRefusedError(path, walked.refusal);
  if (walked.kind === 'nothing') return { kind: 'nothing', cause: walked.cause };
  return { kind: 'at', at: walked.kind === 'edge' ? toForwardSlash(safePath.resolve(path)) : walked.path };
}

/**
 * Throw what the kernel's own `syscall` would have thrown for a chain that leads to nothing — `ENOENT`
 * for a dangle, `ELOOP` for a cycle — so the caller's classifier reads it as it always did; return
 * where the chain ends when it is read, local, and the kernel may be asked.
 *
 * @returns Where the walk led: absolute, forward-slashed (the kernel's call is classified by it, {@link followedCall})
 */
function requireSomethingAt(path: string, within: string, syscall: string): string {
  const end = walkedEnd(path, within, HOST_PATH_FLAVOR);
  if (end.kind === 'at') return end.at;
  const [code, words] = end.cause === 'cycle' ? ['ELOOP', 'too many symbolic links encountered'] : ['ENOENT', 'no such file or directory'];
  throw Object.assign(new Error(`${code}: ${words}, ${syscall} '${path}'`), { code, syscall, path });
}

/**
 * The kernel's following `call` on `path`, once the walk read its chain to `at`: counted where the
 * walk led (design 2.1), so a link in the tree that leads out is counted outside.
 */
function followedCall<T>(path: string, at: string, call: () => T): T {
  return classifiedAtWalked(path, at, call);
}

/**
 * The native realpath of a path crawled beneath `within` — the canonical ON-DISK spelling,
 * forward-slashed — asked of the kernel only once the chain is read and local.
 *
 * @throws LinkChainRefusedError for a chain through a network path, or one that never ends; the
 *   `ENOENT` of a chain that leads to nothing; else the resolution's own error — the caller classifies it
 */
export function realpathNativeSync(path: string, within: string): string {
  return toForwardSlash(walkedRealpathSync(path, within));
}

/**
 * {@link realpathNativeSync} in the host's separators (`normalizePath`'s answer): the kernel's
 * realpath, asked only once the chain beneath `within` is read and local, and counted where the
 * walk led.
 *
 * @throws as {@link realpathNativeSync}
 */
export function walkedRealpathSync(path: string, within: string): string {
  return crawledIn(within, () => {
    const at = requireSomethingAt(path, within, 'realpath');
    return followedCall(path, at, () => edgeRealpathSync(path));
  });
}

/** The asynchronous {@link realpathNativeSync}. */
export async function realpathNative(path: string, within: string): Promise<string> {
  return await crawledIn(within, async () => {
    const at = requireSomethingAt(path, within, 'realpath');
    try {
      return toForwardSlash(await followedCall(path, at, () => realpath.native(path)));
    } catch (error: unknown) {
      if (!nativeRealpathNeedsJsWalk(error)) throw error;
      return toForwardSlash(await followedCall(path, at, () => realpath(path)));
    }
  });
}

/**
 * Node's JS realpath (`fs.realpath`, not `.native`: the spelling the caller wrote is kept, so it
 * stays in the namespace of a lexical fallback) of a path crawled beneath `within`, asked only once
 * the chain is read and local. The primitive reads it off the `node:fs` default object per call, so a
 * spy installed after import still sees it.
 *
 * @throws as {@link realpathNativeSync}
 */
export async function followedRealpath(path: string, within: string): Promise<string> {
  return await crawledIn(within, async () => {
    const at = requireSomethingAt(path, within, 'realpath');
    return await followedCall(path, at, () => realpath(path));
  });
}

/** The synchronous {@link followedRealpath} (`fs.realpathSync`, the JS walk). */
export function followedRealpathSync(path: string, within: string): string {
  return crawledIn(within, () => {
    const at = requireSomethingAt(path, within, 'realpath');
    return followedCall(path, at, () => realpathSync(path));
  });
}

/**
 * The kernel's `stat` of the operator's OWN path (an edge: the base a crawl was asked to start
 * from), raw: the caller classifies its error.
 */
export function edgeStatSync(path: string): Stats {
  return statSync(path);
}

/** {@link edgeStatSync} with `bigint` fields — the `dev`/`ino` an entry identity is built from. */
export function edgeBigintStatSync(path: string): BigIntStats {
  return statSync(path, { bigint: true });
}

/**
 * Where `path` (crawled beneath `within`) really lies, read off the walk alone, so a component a run
 * has read costs nothing again and the kernel's realpath is never asked: a name keeps the spelling
 * the path or a link gave it. `undefined` when the path leads to nothing.
 *
 * @throws as {@link followedStatSync}
 */
export function walkedPlaceSync(path: string, within: string): string | undefined {
  return crawledIn(within, () => {
    const end = walkedEnd(path, within, HOST_PATH_FLAVOR);
    return end.kind === 'at' ? end.at : undefined;
  });
}

/**
 * What `path` (crawled beneath `within`) resolves to, its links followed — `undefined` when it
 * resolves to nothing: absent, a dangling link, a cycle, or a chain the kernel itself calls a loop.
 *
 * @throws LinkChainRefusedError for a chain VAT will not hand the kernel; the raw errno of any probe
 *   the OS refused (never folded into "absent")
 */
export function followedStatSync(path: string, within: string): Stats | undefined {
  return crawledIn(within, () => {
    const end = walkedEnd(path, within, HOST_PATH_FLAVOR);
    if (end.kind === 'nothing') return undefined;
    try {
      return followedCall(path, end.at, () => statSync(path));
    } catch (error: unknown) {
      if (isUnresolvableLinkError(error)) return undefined;
      throw error;
    }
  });
}

/** The asynchronous {@link followedStatSync}. */
export async function followedStat(path: string, within: string): Promise<Stats | undefined> {
  return await crawledIn(within, async () => {
    const end = walkedEnd(path, within, HOST_PATH_FLAVOR);
    if (end.kind === 'nothing') return undefined;
    try {
      return await followedCall(path, end.at, () => stat(path));
    } catch (error: unknown) {
      if (isUnresolvableLinkError(error)) return undefined;
      throw error;
    }
  });
}

/**
 * {@link followedStatSync} for a caller that cannot go on without an answer: a path that resolves
 * to nothing is the `ENOENT` (or, for a cycle, `ELOOP`) the kernel's own `stat` would have thrown,
 * for the caller's classifier.
 */
export function requireFollowedStatSync(path: string, within: string): Stats {
  return crawledIn(within, () => {
    const at = requireSomethingAt(path, within, 'stat');
    return followedCall(path, at, () => statSync(path));
  });
}

/** The asynchronous {@link requireFollowedStatSync}. */
export async function requireFollowedStat(path: string, within: string): Promise<Stats> {
  return await crawledIn(within, async () => {
    return await statAt(path, requireSomethingAt(path, within, 'stat'));
  });
}

/** The kernel's `stat` of a path whose links were read, and led to `at`. */
async function statAt(path: string, at: string): Promise<Stats> {
  return await followedCall(path, at, () => stat(path));
}

/**
 * {@link requireFollowedStat} of a path whose links {@link walkedPlaceSync} has read already, so they are not read again.
 *
 * @param at - What that walk answered for `path`
 */
export async function statWalkedTo(path: string, at: string, within: string): Promise<Stats> {
  return await crawledIn(within, async () => await statAt(path, at));
}

/**
 * The `type` a link made to copy the link at `path` (crawled beneath `within`) is created with —
 * `'dir'` when its chain, read by text, ends at a directory; `'file'` otherwise, a dangle or a cycle
 * included (what Node itself picks for a target it cannot `stat`). Read by `lstat` and `readlink`
 * alone: a `symlink` with no type has Node on Windows ask the KERNEL to follow the target to pick
 * one, and a link text no walk read must never reach the kernel.
 *
 * @throws LinkChainRefusedError for a chain through a network or device path, or one that never
 *   ends; the raw errno of an `lstat`/`readlink` the OS refused
 */
export function linkCopyType(path: string, within: string): 'dir' | 'file' {
  return crawledIn(within, () => {
    const walked = walkWithin(path, within, HOST_PATH_FLAVOR);
    // The link IS the tree's root: its chain is walked whole, from its own root, as any link target is.
    const chain = walked.kind === 'edge' ? walkWhole(toForwardSlash(safePath.resolve(path)), HOST_PATH_FLAVOR) : walked;
    if (chain.kind === 'refused') throw new LinkChainRefusedError(path, chain.refusal);
    return chain.kind === 'resolved' && chain.final === 'directory' ? 'dir' : 'file';
  });
}

/**
 * What `path` (crawled beneath `within`) leads to, answered by the walk of its chain alone: the
 * kind `lstat` read where the chain ends, the kernel never asked to follow it. The operator's own
 * path (`path` is `within`) is the edge, answered by the kernel's `stat` as every edge is (a kind
 * that is neither a file nor a directory reads as `file`).
 *
 * Inside {@link withPlaceKindSnapshot} every component comes from the run's snapshot, so a path
 * any lane already walked costs no syscall at all — the reason a lane that needs only "is anything
 * there, and is it a directory" asks this rather than {@link followedKindSync}, whose `stat` would
 * be paid on every ask.
 *
 * ⚠️ It answers where the chain leads as VAT reads it, which is where the kernel's `stat` lands
 * with two exceptions: a chain of more links than the host kernel follows (32 on macOS, 40 on
 * Linux) but no more than the walk's 63 (`MAX_LINK_HOPS`) is answered by where it ends, where the
 * kernel says `ELOOP`; and the walk's place kinds are `lstat`'s, so on Windows a junction to a
 * volume and a reparse point of another tag read as the directory or file libuv reports for them
 * (`hostPlaceKind`), as the kernel's `stat` also reports them.
 *
 * @returns `absent` for a chain that leads to nothing: absent, dangling, a cycle
 * @throws LinkChainRefusedError for a chain VAT will not hand the kernel; the raw errno of an
 *   `lstat`/`readlink` (or the root's realpath) the OS refused
 */
export function walkedKindSync(path: string, within: string): 'directory' | 'file' | 'absent' {
  return crawledIn(within, () => {
    const walked = walkWithin(path, within, HOST_PATH_FLAVOR);
    if (walked.kind === 'edge') {
      const kind = followedKindSync(path, within);
      return kind === 'other' ? 'file' : kind;
    }
    if (walked.kind === 'refused') throw new LinkChainRefusedError(path, walked.refusal);
    return walked.kind === 'resolved' ? walked.final : 'absent';
  });
}

/** What a followed path resolves to. */
export type FollowedPathKind = 'directory' | 'file' | 'other' | 'absent';

function kindOf(stats: Stats | undefined): FollowedPathKind {
  if (stats === undefined) return 'absent';
  if (stats.isDirectory()) return 'directory';
  return stats.isFile() ? 'file' : 'other';
}

/** What `path` beneath `within` resolves to ({@link followedStatSync}): `absent` for nothing. */
export function followedKindSync(path: string, within: string): FollowedPathKind {
  return kindOf(followedStatSync(path, within));
}

/** The asynchronous {@link followedKindSync}. */
export async function followedKind(path: string, within: string): Promise<FollowedPathKind> {
  return kindOf(await followedStat(path, within));
}
