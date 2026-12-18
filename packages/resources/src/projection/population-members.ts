/**
 * What one crawl asks of a population, and the ONE membership filter both population narrowings
 * apply to it: a listing's (`RootListing.narrowed`) and the registry's (`populationFrom`), which
 * re-filters a listing and a stored whole-tree population alike.
 *
 * Neither enumerator prunes by `include`, so admitting a file a collection's `dataSchema` claims
 * needs no second enumeration: it is one more answer of this filter. A claim cannot be written as an
 * `include` glob ("collection glob AND data extension" is an intersection no glob list expresses),
 * so the members carry the claim as plain data and the filter compiles it.
 *
 * A leaf: it imports the claim decider and the crawl glob filter, nothing from the population, the
 * crawl source or the registry.
 */

import { crawlPathFilter } from '@vibe-agent-toolkit/utils/crawl';

import { compileDataClaims, type DataClaimSpec, NO_DATA_CLAIMS_SPEC } from './data-claims.js';

/** Whether a crawl reports the directories it could not list inside ignored territory. */
export type IgnoredRefusals = 'record' | 'skip';

/**
 * What a crawl admits beyond its globs: the files the spec's collections claim. Every claim question
 * is asked of the path relative to the PROJECT ROOT, never of the path relative to the directory the
 * crawl enumerates: a crawl below the root prefixes its member paths with `crawlBase` first. Plain
 * data, so it keys the run's enumeration memo.
 */
export interface PopulationClaims {
  readonly spec: DataClaimSpec;
  /** The directory the crawl enumerates, relative to the project root, forward slashes; `''` at the root. */
  readonly crawlBase: string;
  /** The root-relative directory a claimed file must lie in, forward slashes; `''` for the whole project. */
  readonly subtree: string;
}

/** The claims of a crawl that admits no claimed file: every such crawl spells them identically, so they share a memo entry. */
export const NO_POPULATION_CLAIMS: PopulationClaims = Object.freeze({ spec: NO_DATA_CLAIMS_SPEC, crawlBase: '', subtree: '' });

/**
 * What one crawl asks of a population: its include and exclude globs, relative
 * to the root it enumerates (`ResourceRegistry.crawl`'s own `include`/`exclude`),
 * whether it reports refusals met in ignored territory, and the files it admits
 * because a collection's `dataSchema` claims them.
 */
export interface PopulationMembers {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /**
   * `record` for a crawl whose caller reports `EXTENT_DIRECTORY_UNLISTABLE` rows
   * for ignored territory; `skip` for one that drops them. A listing walks
   * ignored territory only for `record`: that walk exists for those rows alone,
   * and a gitignored `.venv` or `node_modules` makes it the largest cost a listing
   * has. A stored population walks it either way, because it is stored complete.
   */
  readonly ignoredRefusals: IgnoredRefusals;
  /** The claimed files this crawl admits; {@link NO_POPULATION_CLAIMS} for none. */
  readonly claims: PopulationClaims;
}

/** Why a path is a member: the crawl's globs include it, or a collection claims it. `undefined` when it is not one. */
export type MemberAdmission = 'included' | 'claimed' | undefined;

/**
 * The claimed-path predicate of `members`, over paths relative to the directory the crawl enumerates:
 * outside the crawl's excludes, inside the claimed subtree, and claimed by a declaring collection, the
 * last two asked of the root-relative path. `undefined` when they claim nothing (and nothing is
 * compiled).
 *
 * @param members - The crawl's members
 * @returns Whether a crawl-relative path is claimed, or `undefined`
 */
export function claimedMemberFilter(members: PopulationMembers): ((relativePath: string) => boolean) | undefined {
  const { spec, crawlBase, subtree } = members.claims;
  if (spec.collections.length === 0) return undefined;
  const outsideExclude = crawlPathFilter(['**'], [...members.exclude]);
  const inSubtree = subtree === '' ? undefined : crawlPathFilter([`${subtree}/**`], []);
  const claimsOf = compileDataClaims(spec);
  return (relativePath) => {
    if (!outsideExclude(relativePath)) return false;
    const rootRelative = crawlBase === '' ? relativePath : `${crawlBase}/${relativePath}`;
    return (inSubtree?.(rootRelative) ?? true) && claimsOf(rootRelative).length > 0;
  };
}

/**
 * The membership filter of one crawl, compiled once per call: `included` when the crawl's globs
 * admit a path relative to the directory the crawl enumerates, else `claimed` when
 * {@link claimedMemberFilter} claims it, else `undefined`. Counts nothing.
 *
 * @param members - The crawl's members
 * @returns Why each crawl-relative path is a member, or `undefined`
 */
export function populationMemberFilter(members: PopulationMembers): (relativePath: string) => MemberAdmission {
  const included = crawlPathFilter([...members.include], [...members.exclude]);
  const claimed = claimedMemberFilter(members);
  return (relativePath) => {
    if (included(relativePath)) return 'included';
    return claimed?.(relativePath) === true ? 'claimed' : undefined;
  };
}
