/**
 * Which files each map in `resources.maps` gets, decided by path alone, and the findings config and paths alone decide:
 * a glob that matches nothing, a map no check reaches. What a map then says of a file is `map-stage.ts`'s.
 */

import { createRegistryIssue, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';

import type { MapKinds } from '../modules/declaration.js';
import type { ProjectConfig } from '../schemas/project-config.js';

import { credentialFileOf } from './data-credential-files.js';
import type { PlacedPath } from './extent-roots.js';
import { compileGlobs, IN_NODE_MODULES, type PathMatcher } from './router.js';
import { mapsReachedBy } from './statement-relations.js';

interface NamedGlob { readonly glob: string; readonly matches: PathMatcher }

interface MapGlobs {
  readonly allowEmpty: boolean;
  readonly include: PathMatcher;
  readonly includeGlobs: readonly NamedGlob[];
  readonly exclude: PathMatcher;
}

/** The globs of every map, each compiled once. */
export interface MapsRouting {
  readonly maps: ReadonlyMap<string, MapGlobs>;
  readonly unmapped: PathMatcher;
  readonly unmappedGlobs: readonly NamedGlob[];
}

const named = (globs: readonly string[] | undefined): readonly NamedGlob[] => (globs ?? []).map((glob) => ({ glob, matches: compileGlobs([glob]) }));

export function mapsRoutingFor(config: ProjectConfig | undefined): MapsRouting {
  const maps = Object.entries(config?.resources?.maps ?? {}).map(([name, map]) => [name, {
    allowEmpty: map.allowEmpty === true,
    include: compileGlobs(map.include),
    includeGlobs: named(map.include),
    exclude: compileGlobs(map.exclude),
  }] as const);
  return { maps: new Map(maps), unmapped: compileGlobs(config?.resources?.unmapped), unmappedGlobs: named(config?.resources?.unmapped) };
}

/** What to look at when a glob matches nothing. */
export const GLOB_HINT = 'A glob starts at the project root: for a folder write `src/**`, not `src`.';

/** What a map's module says of the files it takes. */
interface MapReads {
  readonly kinds: MapKinds;
  /** Whether a column of any table holds text the module chooses, which could be the file's own. */
  readonly keepsText: boolean;
}

/** What becomes of one file for one map. */
type MapRoute =
  | { readonly became: 'not chosen' }
  /** Its config chose the file, and its module takes no file of this kind. */
  | { readonly became: 'dropped' }
  /** A credential file, and the map keeps free text: the file gives no rows. */
  | { readonly became: 'withheld'; readonly kind: MapKind }
  | { readonly became: 'mapped'; readonly kind: MapKind };

export function routeForMap(file: PlacedPath, map: string, reads: MapReads, routing: MapsRouting): MapRoute {
  const { path } = file;
  const globs = routing.maps.get(map);
  if (globs === undefined || IN_NODE_MODULES(path) || routing.unmapped(path) || globs.exclude(path) || !globs.include(path)) return { became: 'not chosen' };
  if (reads.kinds.raw !== true) return { became: 'dropped' };
  return { became: reads.keepsText && credentialFileOf(file) !== undefined ? 'withheld' : 'mapped', kind: 'raw' };
}

/**
 * One `MAP_GLOB_INERT` for each glob that matches no file: an `include` of a map in `reached`, unless none of the map's
 * globs matches one (that breaks what reaches the map) or it may be empty; and an `unmapped` when any map is reached.
 *
 * @param paths - Every git-content path of the run
 */
export function mapGlobInertFindings(paths: readonly string[], reached: readonly string[], routing: MapsRouting): ValidationIssue[] {
  if (reached.length === 0) return [];
  const candidates = paths.filter((path) => !IN_NODE_MODULES(path));
  const inert = (globs: readonly NamedGlob[]): readonly NamedGlob[] => globs.filter(({ matches }) => !candidates.some(matches));
  const issue = (field: string, glob: string, remedy: string): ValidationIssue => createRegistryIssue('MAP_GLOB_INERT', `${field} glob "${glob}" matches no git-content file. ${GLOB_HINT} ${remedy}`, { field });
  return [
    ...reached.flatMap((map) => {
      const globs = routing.maps.get(map);
      if (globs === undefined || globs.allowEmpty) return [];
      const unmatched = inert(globs.includeGlobs);
      if (unmatched.length === globs.includeGlobs.length) return [];
      return unmatched.map(({ glob }) => issue(`resources.maps.${map}.include`, glob, 'Fix or remove it, or set allowEmpty: true on the map.'));
    }),
    ...inert(routing.unmappedGlobs).map(({ glob }) => issue('resources.unmapped', glob, 'Fix or remove it.')),
  ];
}

/** One `MAP_UNUSED` for each map no declared check names a table of. Config alone decides, so no module is loaded. */
export function mapUnusedFindings(config: ProjectConfig | undefined): ValidationIssue[] {
  const maps = Object.keys(config?.resources?.maps ?? {});
  const statements = Object.values(config?.resources?.checks ?? {}).flatMap(({ sql, examined }) => (examined === undefined ? [sql] : [sql, examined]));
  const used = new Set(statements.flatMap((sql) => mapsReachedBy(sql, maps)));
  return maps.filter((map) => !used.has(map)).map((map) => createRegistryIssue(
    'MAP_UNUSED',
    `No check names a table of the map \`${map}\`, so no check runs it. Name one of its \`${map}__\` tables in a check, or remove the map.`,
    { field: `resources.maps.${map}` },
  ));
}
