/**
 * Why an `io.outside.*` call (or a network call) goes where it goes: the purpose it states, and the
 * places that purpose is expected to reach. A purpose call whose place is outside the root and not
 * among its purpose's places counts `io.place.purposeMismatch`; one inside the root counts by its
 * inside place and is never a mismatch. Counting only: nothing is refused here.
 */

import type { IoPlace } from './classify.js';

/** Every place a path on disk can be (everything but the network). */
const DISK_PLACES: readonly IoPlace[] = ['git', 'root', 'package', 'vatInstall', 'vatState', 'host'];

/** The purposes an io call outside the root may state, each with the places it is expected to reach. */
export const PURPOSE_PLACES = {
  /** VAT's own shipped files: help text, package.json, bundled schemas, macros. */
  vatAsset: ['vatInstall'],
  /** VAT's own state: cache root, parse and link caches, temp, staging and lock directories, dumps, model files. */
  vatState: ['vatState'],
  /** Claude's settings, installs and org config in the operator's home. */
  claudeSettings: ['host'],
  /**
   * The git metadata a repository probe climbs to: `.git` above the root, a linked worktree's gitdir. A
   * repository VAT stages under its temp or cache root (a clone, a test fixture) is climbed through vatState.
   */
  gitMetadata: ['host', 'root', 'vatState'],
  /** Node module resolution and the packages it finds. */
  packageResolution: ['package', 'vatInstall', 'host'],
  /** A path the operator named outside the root. */
  operatorPath: ['host', 'package'],
  /** The search upward for a project root, a config file or a workspace root: any place on disk. */
  projectRootSearch: DISK_PLACES,
  /** An external link's liveness check. */
  webCheck: ['network'],
  /** Content fetched from the web (link-auth, url sources). */
  webContent: ['network'],
  /** A service API (the org API). */
  serviceApi: ['network'],
  /** Text sent to a service that answers its embeddings. */
  embeddings: ['network'],
  /** A model download; the files it writes are vatState. */
  modelDownload: ['network'],
} as const satisfies Readonly<Record<string, readonly IoPlace[]>>;

/** A purpose an io call outside the root states. Required where accepted: there is no default. */
export type IoPurpose = keyof typeof PURPOSE_PLACES;

/**
 * Whether `place` is one `purpose` is expected to reach.
 *
 * @param purpose - The purpose the call stated
 * @param place - The place the call's path classified as
 * @returns True when the place is among the purpose's places
 */
export function purposeReaches(purpose: IoPurpose, place: IoPlace): boolean {
  return (PURPOSE_PLACES[purpose] as readonly IoPlace[]).includes(place);
}
