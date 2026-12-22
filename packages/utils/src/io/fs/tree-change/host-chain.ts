/**
 * The link-chain resolver ({@link walkLinkChain}) bound to this host's filesystem: `lstat` and
 * `readlink`, and nothing that follows a link. Every call VAT makes that FOLLOWS a link — a
 * `stat`, a `realpath` — reads the chain here first (`link-following.ts`, `assertLocalChain`), so
 * no lane — a write lane, a read lane, an untrusted tree or the user's own — hands the kernel a
 * chain whose every text has not been read.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { isInvalidArgumentError, isPathAbsentError } from '../../../errors/errno-table.js';
import { VatError } from '../../../errors/vat-error.js';
import { safePath, toForwardSlash } from '../../../path-core.js';
import { visibleText } from '../../../shown-text.js';
import { countWork } from '../../../work-counters.js';
import type { IoPurpose } from '../../place/purposes.js';
import { type RootSpellings, withPlaceRoot } from '../../place/root-store.js';
import { lstatSync, outsideFs, readlinkSync } from '../primitives.js';

import { type ChainProbe, type ChainRule, type LinkChain, type PlaceKind, walkLinkChain } from './link-chain.js';

/** The place kinds read inside one {@link withPlaceKindMemo} bracket, and the trees they may be kept for. */
interface PlaceKindMemo {
  /** Each tree root's `${root}/`, forward-slashed, precomputed once: a path kept is strictly beneath one. */
  readonly prefixes: readonly string[];
  /** What stood at each path when first read, `absent` included; never a refusal. */
  readonly kinds: Map<string, PlaceKind>;
  /**
   * Each walk's answer ({@link walkHostChain}), keyed by its rule and start, kept only for a walk
   * that read no link and every place it read is one {@link PlaceKindMemo.kinds} keeps: such an
   * answer is a function of kept kinds alone, so walking again could only answer the same. Not a
   * second memo of what stands where, the same one read whole.
   */
  readonly chains: Map<string, LinkChain>;
  /**
   * What stood at each path OUTSIDE the roots, kept only inside a {@link withWalkPlaceKindMemo}
   * bracket: a synchronous walk that writes nothing anywhere, so nothing can change under it
   * while it runs (a link target outside the project, walked whole from its own root, is read
   * once per walk however many links name it). `undefined` everywhere else: a run keeps nothing
   * outside its tree, where it writes (its cache, the temp directory).
   */
  readonly outside: Map<string, PlaceKind> | undefined;
}

/**
 * The memo of the bracket now open. `AsyncLocalStorage`, never a module-level `Map`, for the reason
 * `withGitSnapshotCache` gives: a process-wide memo would hand a stale kind to anything that changes
 * a tree and walks it again in one process (a vitest worker, a long-lived host). `null` is the
 * explicit "walk afresh" bracket ({@link withoutPlaceKindMemo}) a writer opens, which shadows any
 * memo of an enclosing reader; `undefined` is no bracket at all. Both ask the kernel every time.
 */
const placeKindsInBracket = new AsyncLocalStorage<PlaceKindMemo | null>();

/**
 * Run `run` with {@link hostPlaceKind} answering a path strictly beneath any of the root's
 * spellings from a memo after its first `lstat`, and with that root as the place root its io is
 * classified against (`withPlaceRoot`). Reached through `withPlaceKindSnapshot`
 * (`link-following.ts`), which hands the root's spellings as `resolvedRootSpellingsOf` made them.
 *
 * Inside an open memo that already keeps every path beneath the root, `run` uses that memo and the
 * enclosing place root: one run, one memo, however many brackets its work opens. Otherwise (no
 * bracket, a writer's {@link withoutPlaceKindMemo}, or a memo over other trees) it opens an empty
 * one and a place-root bracket over the root.
 *
 * @param root - The root's spellings, named first, each absolute and forward-slashed, exactly as the walk spells the paths beneath them
 * @param run - The work; its return value is passed straight through, so an async `run` keeps the memo for its whole promise
 */
export function withPlaceKindMemo<T>(root: RootSpellings, run: () => T): T {
  const prefixes = root.spellings.map((spelling) => (spelling.endsWith('/') ? spelling : `${spelling}/`));
  const open = placeKindsInBracket.getStore();
  if (open !== undefined && open !== null && prefixes.every((prefix) => isKeptBy(open, prefix) || open.prefixes.includes(prefix))) return run();
  return withPlaceRoot(root, () =>
    placeKindsInBracket.run({ prefixes, kinds: new Map<string, PlaceKind>(), chains: new Map<string, LinkChain>(), outside: undefined }, run));
}

/**
 * {@link withPlaceKindMemo} for a walk that is synchronous and writes nothing anywhere: inside it a
 * path OUTSIDE `roots` is also `lstat`ed once and its kind reused, for the walk's duration only
 * ({@link PlaceKindMemo.outside}); beneath `roots` it reads and keeps through the run's memo, as
 * any bracket does. Reached through `withWalkPlaceKindSnapshot` (`link-following.ts`).
 *
 * @param root - As {@link withPlaceKindMemo}
 * @param run - The walk: synchronous
 * @throws TypeError when `run` returns a promise (a defect: work that outlives the call could see a write)
 */
export function withWalkPlaceKindMemo<T>(root: RootSpellings, run: () => T): T {
  return withPlaceKindMemo(root, () => {
    const memo = placeKindsInBracket.getStore();
    if (memo === undefined || memo === null || memo.outside !== undefined) return run();
    return placeKindsInBracket.run({ ...memo, outside: new Map<string, PlaceKind>() }, () => {
      const walked = run();
      if (walked instanceof Promise) throw new TypeError('withWalkPlaceKindMemo: the walk returned a promise; it keeps kinds outside its roots only while it runs, so it must be synchronous');
      return walked;
    });
  });
}

/**
 * Run `run` with {@link hostPlaceKind} asking the kernel for every path, whatever memo an enclosing
 * {@link withPlaceKindMemo} bracket holds. Reached through `withoutPlaceKindSnapshot`
 * (`link-following.ts`).
 *
 * @param run - The work; its return value is passed straight through, so an async `run` walks afresh for its whole promise
 */
export function withoutPlaceKindMemo<T>(run: () => T): T {
  return placeKindsInBracket.run(null, run);
}

/**
 * What stands at `path`, a link there not followed. A probe the OS refuses is thrown raw, for the
 * caller to classify. Inside a {@link withPlaceKindMemo} bracket a path beneath its root is
 * `lstat`ed once and its kind reused, an `absent` answer included (the bracket is opened only
 * around work that creates nothing beneath its roots); a memo hit counts no `fs.lstat`.
 *
 * ⚠️ "Not followed" is `lstat`'s word, and on Windows libuv keeps it only for what it calls a
 * symbolic link: a junction to a volume (`\??\Volume{…}\`) and a reparse point of another tag
 * (cloud files, dedup, WCI) are retried as a link-FOLLOWING `stat` and reported as the directory
 * or file they lead to. Their targets are local — the kernel refuses a remote mount point — so no
 * credential leaves the host, but the walk reads such a place as a plain directory where the
 * kernel reparses it.
 */
export function hostPlaceKind(path: string): PlaceKind {
  return placeKindFor(path, null);
}

/** {@link hostPlaceKind}, its `lstat` stating `purpose` when one is given ({@link walkHostChain}). */
function placeKindFor(path: string, purpose: IoPurpose | null): PlaceKind {
  const snapshot = placeKindsInBracket.getStore();
  if (snapshot === undefined || snapshot === null) return lstatPlaceKind(path, purpose);
  // Compared and keyed in one spelling, so a path named either way is one entry.
  const spelled = toForwardSlash(path);
  const kept = keptKindsOf(snapshot, spelled);
  if (kept === undefined) return lstatPlaceKind(path, purpose);
  const known = kept.get(spelled);
  if (known !== undefined) return known;
  // A refusal throws here: never kept, asked again next time.
  const kind = lstatPlaceKind(path, purpose);
  kept.set(spelled, kind);
  return kind;
}

/**
 * The code of the refusal {@link assertNoSnapshotCovers} throws: a write beneath the tree of a run
 * that declared it writes nothing there. A defect in the verb, never an input's fault.
 */
export const WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE = 'WRITE_UNDER_PLACE_KIND_SNAPSHOT';

/**
 * Throw unless writing `path` leaves every answer the open place-kind memo keeps true: refused when
 * a {@link withPlaceKindMemo} bracket is open (no {@link withoutPlaceKindMemo} inside it) and `path`
 * is one of its roots or lies beneath one. Such a run declared it writes nothing under its tree,
 * and its walks would go on reading the kinds kept before the write. Called by every shared write
 * primitive (`writeFileUnder`, `makeDirectoryUnder`, `replaceFile`, `removeEntry`,
 * `renameFileAtomic`, `copyTree`, `applyTreePlan`, `extractArchive`, `mkdirSyncReal`), so a verb
 * whose run is mis-declared fails loudly at its first write. A write outside the roots (VAT's
 * cache, the temp directory) goes ahead.
 *
 * @param path - The path the primitive is about to create, replace or remove: absolute, or relative to cwd; either separator
 * @throws VatError {@link WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE} for a path the open memo covers, before anything is written
 */
export function assertNoSnapshotCovers(path: string): void {
  const memo = placeKindsInBracket.getStore();
  if (memo === undefined || memo === null) return;
  const spelled = `${toForwardSlash(safePath.resolve(path)).replace(/\/$/u, '')}/`;
  // A walk that keeps kinds outside its roots writes nothing anywhere.
  const root = memo.outside === undefined ? memo.prefixes.find((prefix) => spelled.startsWith(prefix)) : spelled;
  if (root === undefined) return;
  throw new VatError(
    WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE,
    `Refusing to write ${visibleText(path)}: this run declared it writes nothing under ${visibleText(root)}, so its walks reuse what they read there. A verb that writes under its tree opens its run with tree 'writes' (withoutPlaceKindSnapshot).`,
  );
}

/** The map `memo` keeps the kind at the forward-slashed `spelled` in: its tree's, its walk's outside the roots, or none. */
function keptKindsOf(memo: PlaceKindMemo, spelled: string): Map<string, PlaceKind> | undefined {
  return isKeptBy(memo, spelled) ? memo.kinds : memo.outside;
}

/** Whether `memo` keeps the kind at the forward-slashed `spelled`: strictly beneath one of its roots. */
function isKeptBy(memo: PlaceKindMemo, spelled: string): boolean {
  return memo.prefixes.some((prefix) => spelled.startsWith(prefix));
}

/**
 * Whether `error`, thrown by the `readlink` of `read` — the place the walk asked, never the
 * spelling Node reports on the error (on Windows it may be the namespaced `\\?\C:\...` form) — is
 * that place no longer being the link the open memo kept: replaced by something else (`EINVAL`,
 * "not a link") or deleted (`ENOENT`, `ENOTDIR`) by another process after the memo's one `lstat`.
 * The memo entry is then dropped, so a walk taken again reads what stands there now. Any other
 * error, or a place the memo did not keep as a link, is the walk's own.
 */
function forgotStaleLink(error: unknown, read: string): boolean {
  const snapshot = placeKindsInBracket.getStore();
  if (snapshot === undefined || snapshot === null) return false;
  if (!isInvalidArgumentError(error) && !isPathAbsentError(error)) return false;
  const spelled = toForwardSlash(read);
  const kept = keptKindsOf(snapshot, spelled);
  return kept?.get(spelled) === 'link' && kept.delete(spelled);
}

/** {@link hostPlaceKind}'s own `lstat`, no snapshot consulted, stating `purpose` when one is given. */
function lstatPlaceKind(path: string, purpose: IoPurpose | null): PlaceKind {
  try {
    // Counted at the call, refused or not: `fs.lstat` counts syscalls.
    countWork('fs.lstat', 1);
    const stats = purpose === null ? lstatSync(path) : outsideFs.lstatSync(purpose, path);
    if (stats.isSymbolicLink()) return 'link';
    return stats.isDirectory() ? 'directory' : 'file';
  } catch (error: unknown) {
    if (isPathAbsentError(error)) return 'absent';
    throw error;
  }
}

/** The `readlink` of this host's filesystem, stating `purpose` when one is given. */
function readlinkFor(path: string, purpose: IoPurpose | null): string {
  return purpose === null ? readlinkSync(path) : outsideFs.readlinkSync(purpose, path);
}

/** The probe of this host's filesystem: `lstat` and `readlink` alone, each stating `purpose` when one is given. */
function hostProbe(purpose: IoPurpose | null): ChainProbe {
  return { kindAt: (path) => placeKindFor(path, purpose), textAt: (path) => readlinkFor(path, purpose) };
}

/**
 * Where `path` leads on this host's filesystem, under `rule` ({@link walkLinkChain}).
 *
 * @param path - Absolute, or relative to cwd; either separator
 * @param rule - The flavor (bound from the host at the edge), the tree, and what the chain may do outside it
 * @param purpose - Why the walk reads outside the root when it does (a root-discovery climb's
 *   `projectRootSearch`, `gitMetadata`): its every `lstat` and `readlink` states it. `null` for an
 *   ordinary walk.
 * @throws The raw errno of an `lstat` or `readlink` the OS refused, for the caller to classify
 */
export function walkHostChain(path: string, rule: ChainRule, purpose: IoPurpose | null): LinkChain {
  const resolved = toForwardSlash(safePath.resolve(path));
  const snapshot = placeKindsInBracket.getStore();
  if (snapshot === undefined || snapshot === null) return walkAfresh(resolved, rule, hostProbe(purpose));
  const key = `${rule.flavor}\0${rule.outside}\0${rule.root}\0${resolved}`;
  const known = snapshot.chains.get(key);
  if (known !== undefined) return known;
  // Every place the walk reads is checked against the memo's roots, and any link text read: either
  // makes the answer more than a function of the kinds the memo keeps, so it is not kept.
  let keepable = true;
  const probe: ChainProbe = {
    kindAt: (at) => {
      keepable &&= isKeptBy(snapshot, toForwardSlash(at));
      return placeKindFor(at, purpose);
    },
    textAt: (at) => {
      keepable = false;
      return readlinkFor(at, purpose);
    },
  };
  const chain = walkAfresh(resolved, rule, probe);
  if (keepable) snapshot.chains.set(key, chain);
  return chain;
}

/** {@link walkLinkChain} on this host, taken once more when a link the memo kept was replaced or deleted mid-run. */
function walkAfresh(resolved: string, rule: ChainRule, probe: ChainProbe): LinkChain {
  // The place whose `readlink` failed, as the walk named it: the retry is keyed on what was
  // asked, never on the path text an error carries.
  let failedRead: string | undefined;
  const watched: ChainProbe = {
    kindAt: probe.kindAt,
    textAt: (at) => {
      try {
        return probe.textAt(at);
      } catch (error: unknown) {
        failedRead = at;
        throw error;
      }
    },
  };
  try {
    return walkLinkChain(resolved, rule, watched);
  } catch (error: unknown) {
    // A link the memo kept, replaced or deleted mid-run: the walk is taken once more, reading that
    // place afresh. Re-read rather than a coded error, so the walk answers what stands there now
    // and any refusal (a second one on the retry included) stays the raw errno every caller's
    // classifier reads.
    if (failedRead === undefined || !forgotStaleLink(error, failedRead)) throw error;
    return walkLinkChain(resolved, rule, probe);
  }
}
