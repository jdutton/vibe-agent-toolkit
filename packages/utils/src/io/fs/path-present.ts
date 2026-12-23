/**
 * The one presence predicate: is something at this path — asked so that "I could
 * not look" can never read as "nothing there".
 *
 * `existsSync` answers `false` for `ENOENT` and equally for `EACCES` (a parent the
 * process may not search), `ELOOP` and every other errno, so a refused path goes on
 * as an absent one. Here only the classifier's `absent` class can answer `false`;
 * anything else is thrown classified (`local/no-existssync` points every caller here).
 */

import { isPathAbsentError, isUnresolvableLinkError } from '../../errors/errno-table.js';
import { classifyFsFault, refusedPathOf, type SideOfPath } from '../../errors/fs-fault.js';
import { LinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { safePath } from '../../path-core.js';
import type { IoPurpose } from '../place/purposes.js';

import { requireConfirmedAbsent } from './confirmed-absent.js';
import { requireFollowedStatSync } from './link-following.js';
import { lstatSync, outside } from './primitives.js';
import { walkHostChain } from './tree-change/host-chain.js';
import { HOST_PATH_FLAVOR, type LinkChain } from './tree-change/link-chain.js';


/** How a presence probe treats a link: see {@link pathPresent}. */
export type PresenceMode = 'entry' | { readonly follow: string };

/**
 * Whether something is at `path`, asked the way the caller will USE the answer — so
 * neither choice is defaulted, and neither is inferred from `side`.
 *
 * `mode` — what counts as there:
 * - `'entry'` (`lstat`): is there a directory entry at all, a dangling link
 *   included? Right before writing there — `existsSync` calls a dangling link
 *   absent, and the copy then trips over it.
 * - `{ follow: within }` (`stat`): does it resolve to something that can be read? Right
 *   before reading or staging from it — a dangling link is absent, so the caller
 *   refuses it by its own "not there" message instead of failing later. `within` is the
 *   tree the path is crawled in (the operator's own input, or the path itself when it IS
 *   the operator's own): every link beneath it is read by its text before the kernel
 *   follows it (`link-following.ts`), and a chain VAT will not hand the kernel is a fault
 *   on `side`, of class `refused`.
 *
 * `absence` — how far a "nothing there" answer is believed:
 * - `'confirmed'`: only once the parent's listing agrees (`requireConfirmedAbsent`).
 *   Right when a wrong "absent" would silently do less or overwrite: a place about to
 *   be written, an output the run itself made, a part of a package whose absence
 *   means "install without it".
 * - `'probe'`: the probe's own word. Right when the caller refuses or skips an absent
 *   path by its own "not there" — a wrong answer is then loud or harmless — and the
 *   listing is not worth one more read of the parent per probe.
 *
 * A `stat`/`lstat` the OS refuses is a classified fault on the caller's side, never
 * "absent"; so is an absence the listing contradicts. Origin `content` is recorded
 * for every path, a typed one included (`vat claude plugin install`'s source): the
 * only fault raised here is about what is on disk at the path, and a typed path that
 * is simply absent answers `false` for the caller to refuse in its own words.
 *
 * @param sideOf - The caller's side of each path the probe may touch — `path` itself, each
 *   component a followed probe walks beneath `within`, and (`'confirmed'`) the parent it lists:
 *   `source` for one it reads or stages from, `destination` for one it is about to write or that
 *   the run itself wrote. A refusal is charged to the side of the path the OS refused.
 * @throws {FsFaultError} when the OS refuses the probe, or (`'confirmed'`) the parent lists what it called absent
 */
export function pathPresent(path: string, mode: PresenceMode, sideOf: SideOfPath, absence: 'confirmed' | 'probe'): boolean {
  const follows = mode !== 'entry';
  const missed = follows
    // Followed, a chain that leads to nothing — a dangle or a cycle — is absent, as a missing path is.
    ? absenceOf(path, sideOf, isUnresolvableLinkError, () => requireFollowedStatSync(path, mode.follow))
    : absenceOf(path, sideOf, isPathAbsentError, () => lstatSync(path));
  if (missed === null) return true;
  if (absence === 'confirmed') requireConfirmedAbsent(path, missed.error, examining(path), { follows, sideOf });
  return false;
}

/**
 * {@link pathPresent}'s `'entry'` mode, its absence the probe's own word, with its purpose stated:
 * whether VAT's own file is already where VAT keeps it, asked before an open that would create it.
 * One `lstat`, and a dangling link is there.
 *
 * @param purpose - Why the probe may look outside the root
 * @param path - The entry
 * @param sideOf - As {@link pathPresent}
 * @returns Whether a directory entry is at `path`
 * @throws {FsFaultError} when the OS refuses the probe
 */
export function entryPresentAs(purpose: IoPurpose, path: string, sideOf: SideOfPath): boolean {
  return absenceOf(path, sideOf, isPathAbsentError, () => outside.lstatSync(purpose, path)) === null;
}

/** What a presence probe of `path` is doing, for its fault. */
function examining(path: string): { readonly origin: 'content'; readonly action: string; readonly path: string } {
  return { origin: 'content', action: 'examine the path', path };
}

/** `null` when `look` finds something at `path`, else the absence it met. A refusal is thrown classified. */
function absenceOf(path: string, sideOf: SideOfPath, isAbsent: (error: unknown) => boolean, look: () => unknown): { readonly error: unknown } | null {
  try {
    look();
    return null;
  } catch (error) {
    if (!isAbsent(error)) throw classifyFsFault(error, { ...examining(path), side: sideOf(refusedPathOf(error, path)) });
    return { error };
  }
}

/** The NUL no filesystem name can hold. */
const NUL = String.fromCodePoint(0);

/**
 * Whether `name` is in the directory `dir`, its link followed — the probe of each level of a
 * root-discovery walk (`project-utils.ts`, `nearest-holding.ts`). Those walks climb from inside CRAWLED
 * trees (`vat audit` asks `findProjectRoot` of every skill directory it finds), so the entry can be
 * a link the tree's author planted.
 *
 * Answered by the link-chain walk ALONE — `lstat` and `readlink`, the kernel never asked to follow
 * anything: `dir` is taken as spelled (the walk is already standing in it), and the entry's chain
 * is read from there. A chain that ends at a file or a directory is present; one that leads to
 * nothing (absent, a dangle, a cycle) is not; one through a network or device path is a `refused`
 * fault on `source`, as a probe the OS refused is — never "absent". Neither `dir` nor its ancestors
 * are resolved by the kernel: a crawled directory's own chain is not this probe's to follow, and a
 * refused resolution of a corpus root stays the refusal of the lane that resolves it. A `dir` whose
 * spelling holds a NUL holds nothing (no filesystem has such a name), and the walk goes on to its
 * parent.
 *
 * @param dir - The directory the walk stands in
 * @param name - The entry's name in it
 * @param purpose - Why the probe may read outside the root (a root-discovery climb's
 *   `projectRootSearch` or `gitMetadata`): its every `lstat` and `readlink` states it. `null` for an
 *   ordinary probe. Required: a climb that forgets it counts every level above the root unintended.
 * @throws FsFaultError on `source` when the OS refuses a probe or the chain is one VAT will not follow
 */
export function entryPresentIn(dir: string, name: string, purpose: IoPurpose | null): boolean {
  if (dir.includes(NUL)) return false;
  const path = safePath.join(dir, name);
  const ctx = { side: 'source', origin: 'content', action: 'examine the path', path } as const;
  let chain: LinkChain;
  try {
    chain = walkHostChain(path, { flavor: HOST_PATH_FLAVOR, root: safePath.resolve(dir), outside: 'follow' }, purpose);
  } catch (error: unknown) {
    throw classifyFsFault(error, ctx);
  }
  if (chain.kind === 'refused') throw classifyFsFault(new LinkChainRefusedError(path, chain.refusal), ctx);
  return chain.kind === 'resolved';
}
