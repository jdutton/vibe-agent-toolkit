/**
 * The data-claim decider: which collections declaring `validation.dataSchema` claim one path.
 *
 * ONE decider, asked by discovery, data routing and validation alike, so the three never disagree
 * about which files a collection's data schema covers. A path is claimed by a declaring collection
 * when it is inside the project root, claimable (a data or announced extension, or a credentials file the built-in rule reads
 * by name as `ini`), has no `node_modules` segment, is outside `resources.exclude`, and the
 * collection's own globs match it. `resources.include` plays no part.
 *
 * The decider takes the path RELATIVE TO THE PROJECT ROOT, never an absolute one, and anchors each
 * collection entry there (`claimPattern`): `src/**\/*.json` claims under `<root>/src` only, never a
 * `src` directory deeper in the project or one above it that the project is checked out under.
 *
 * A leaf: it imports nothing from the population, the crawl source or the registry.
 */

import { relativeEscapesRoot, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { crawlPathFilter } from '@vibe-agent-toolkit/utils/crawl';

import { compileCollectionMatcher } from '../collection-matcher.js';
import { isGlobPattern } from '../pattern-expander.js';
import { DEFAULT_RESOURCE_EXCLUDE } from '../resource-defaults.js';
import type { CollectionConfig, CollectionValidation, ResourcesConfig } from '../schemas/project-config.js';

import { credentialFileOf } from './data-credential-files.js';
import { dataExtensionOf } from './data-default-routes.js';

/** One collection's claim on a path: the collection, the schema it checks the file against, and its validation block. */
export interface DataClaim {
  readonly collection: string;
  readonly dataSchema: string;
  readonly validation: CollectionValidation;
}

/**
 * What the decider is compiled from, as plain data (it survives a JSON round trip, so it can key a
 * memo): the declaring collections in config order, and the exclude globs in force
 * (`resources.exclude`, else {@link DEFAULT_RESOURCE_EXCLUDE}).
 */
export interface DataClaimSpec {
  readonly collections: readonly (readonly [name: string, collection: CollectionConfig])[];
  readonly exclude: readonly string[];
}

/** The spec of a project whose collections declare no `dataSchema`: it claims nothing. */
export const NO_DATA_CLAIMS_SPEC: DataClaimSpec = Object.freeze({ collections: [], exclude: [] });

/** Which declaring collections claim a root-relative path, in config order. */
export type DataClaimDecider = (rootRelativePath: string) => readonly DataClaim[];

/** A project's claims: the declaring collections' names, in config order, and the decider. */
export interface DataClaims {
  readonly declared: readonly string[];
  readonly claimsOf: DataClaimDecider;
}

/** The decider of a spec that claims nothing. */
const CLAIMS_NOTHING: DataClaimDecider = () => [];

/** The claims of a project whose collections declare no `dataSchema`. */
export const NO_DATA_CLAIMS: DataClaims = Object.freeze({ declared: [], claimsOf: CLAIMS_NOTHING });

/**
 * The claim spec of a `resources` block: its collections declaring `validation.dataSchema`, in
 * config order. {@link NO_DATA_CLAIMS_SPEC} itself when none declares.
 */
export function dataClaimSpecFor(resources: ResourcesConfig | undefined): DataClaimSpec {
  const collections = Object.entries(resources?.collections ?? {})
    .filter(([, collection]) => collection.validation?.dataSchema !== undefined);
  if (collections.length === 0) return NO_DATA_CLAIMS_SPEC;
  return { collections, exclude: resources?.exclude ?? DEFAULT_RESOURCE_EXCLUDE };
}

/** Whether any path segment is `node_modules`: a dependency's files are never the project's. */
function inNodeModules(forwardSlashPath: string): boolean {
  return `/${forwardSlashPath}/`.includes('/node_modules/');
}

/**
 * Whether a path is a file a data schema can claim: by extension, or a credentials file read as
 * `ini` by name. A declaring collection's membership of such a file is its claim, never its globs
 * over another spelling of the path (`ResourceRegistry`).
 *
 * @param forwardSlashPath - The path, forward slashes
 * @returns Whether a declaring collection could claim it
 */
export function isClaimablePath(forwardSlashPath: string): boolean {
  return dataExtensionOf(forwardSlashPath) !== undefined || credentialFileOf(forwardSlashPath)?.stance === 'ini';
}

/**
 * A pattern as a claim reads it: a path inside the project root, anchored there, so `config/*.json`
 * claims `config/a.json` and never `packages/x/config/a.json`. A plain entry (no glob character)
 * names a directory, so `config` becomes `/config/**` and the decider's claimable-extension test
 * picks the data files from it (a collection's own expansion, `**\/config/**\/*.{md,json}`, lists
 * the document extensions only); a file named that way is claimed whole. Two globs already say where
 * they reach and are left as written: one opening with `**\/` (`**\/config/*.json`, any `config`
 * directory, the root's included), and one with no `/`, a file-name glob (`*.json`), which keeps its
 * collection meaning: the name at any depth. A leading `./` names the root, as a leading `/` does
 * (`./config` is `config`; `./*.json` is the root's JSON files only).
 * The decider matches `/<root-relative path>` against the anchored patterns.
 */
function claimPattern(written: string): string {
  const pattern = written.replace(LEADING_DOT_SLASH, '/');
  const glob = isGlobPattern(pattern);
  if (glob && (pattern.startsWith('**/') || !pattern.includes('/'))) return pattern;
  const anchored = pattern.startsWith('/') ? pattern : `/${pattern}`;
  return glob ? anchored : `${anchored.replace(/\/$/, '')}/**`;
}

/** One or more leading `./` segments. */
const LEADING_DOT_SLASH = /^(?:\.\/)+/;

/** A collection's matcher as a claim reads its patterns ({@link claimPattern}), over `/<root-relative path>`. */
function compileClaimMatcher(collection: CollectionConfig): (path: string) => boolean {
  const matches = compileCollectionMatcher({
    ...collection,
    include: collection.include.map(claimPattern),
    ...(collection.exclude !== undefined && { exclude: collection.exclude.map(claimPattern) }),
  });
  return (path) => matches(`/${path}`);
}

/**
 * Compile a spec into its decider, once: one collection matcher per declaring collection (none for
 * an empty spec), never another per call.
 */
export function compileDataClaims(spec: DataClaimSpec): DataClaimDecider {
  if (spec.collections.length === 0) return CLAIMS_NOTHING;
  const outsideExclude = crawlPathFilter(['**/*'], spec.exclude);
  const claimants = spec.collections.map(([name, collection]) => ({
    matches: compileClaimMatcher(collection),
    claim: { collection: name, dataSchema: collection.validation?.dataSchema ?? '', validation: collection.validation ?? {} } satisfies DataClaim,
  }));
  return (rootRelativePath) => {
    const path = toForwardSlash(rootRelativePath);
    if (relativeEscapesRoot(path) || !isClaimablePath(path) || inNodeModules(path) || !outsideExclude(path)) return [];
    return claimants.filter(({ matches }) => matches(path)).map(({ claim }) => claim);
  };
}

/** A `resources` block's claims, compiled once. {@link NO_DATA_CLAIMS} itself when no collection declares a `dataSchema`. */
export function dataClaimsFor(resources: ResourcesConfig | undefined): DataClaims {
  const spec = dataClaimSpecFor(resources);
  if (spec === NO_DATA_CLAIMS_SPEC) return NO_DATA_CLAIMS;
  return { declared: spec.collections.map(([name]) => name), claimsOf: compileDataClaims(spec) };
}
