/**
 * `direntKindFollowing` and its sync twin: a directory entry classified by what it resolves to.
 * The type-only half, {@link direntKind}, stays in `dirent-kind.ts`.
 */

import type { Dirent } from 'node:fs';

import type { FollowedKind } from '../../dirent-kind.js';
import { safePath } from '../../path-core.js';

import { type FollowedPathKind, followedKind, followedKindSync } from './link-following.js';

/** The kind a `stat` result reports. */
function kindOfStats(stats: { isFile(): boolean; isDirectory(): boolean }): FollowedKind {
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

/** A followed kind, a link that resolves to nothing named `dangling`. */
function followed(kind: FollowedPathKind): FollowedKind {
  return kind === 'absent' ? 'dangling' : kind;
}

/**
 * Classify an entry by what it resolves to, following a link only once its
 * chain is read beneath `within` (`link-following.ts`).
 *
 * A non-link entry costs no syscall. A link that resolves to nothing — absent,
 * a cycle — is `'dangling'`; a probe the OS refuses (`EACCES`) is a refusal, not
 * an absence, and stays loud, raw, for the caller's classifier.
 *
 * @param dir - The directory `entry` was listed from
 * @param entry - A `Dirent` from a `withFileTypes` listing of `dir`
 * @param within - The tree the walk is in: the operator's own input
 * @returns The target's kind, or `'dangling'`
 * @throws LinkChainRefusedError for a link to a network or device path
 */
export function direntKindFollowingSync(dir: string, entry: Dirent, within: string): FollowedKind {
  if (!entry.isSymbolicLink()) return kindOfStats(entry);
  return followed(followedKindSync(safePath.join(dir, entry.name), within));
}

/** The async counterpart of {@link direntKindFollowingSync}. */
export async function direntKindFollowing(dir: string, entry: Dirent, within: string): Promise<FollowedKind> {
  if (!entry.isSymbolicLink()) return kindOfStats(entry);
  return followed(await followedKind(safePath.join(dir, entry.name), within));
}
