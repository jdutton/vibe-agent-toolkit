/**
 * Which files each map in `resources.maps` gets, decided by path alone, and the findings config and paths alone decide:
 * a glob that matches nothing or only files the map skips, a map or reduce no check reaches. What a map then says of a file is `map-stage.ts`'s.
 */

import { createRegistryIssue, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';

import type { MapKinds } from '../modules/declaration.js';
import type { ProjectConfig } from '../schemas/project-config.js';

import { reachOf } from './adopter-reach.js';
import { compileGlobs, IN_NODE_MODULES, mapKindFor, type PathMatcher } from './router.js';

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
  /** The `data` instance's list of files that are `jsonc`. */
  readonly jsonc: PathMatcher;
}

const named = (globs: readonly string[] | undefined): readonly NamedGlob[] => (globs ?? []).map((glob) => ({ glob, matches: compileGlobs([glob]) }));

export function mapsRoutingFor(config: ProjectConfig | undefined): MapsRouting {
  const maps = Object.entries(config?.resources?.maps ?? {}).map(([name, map]) => [name, {
    allowEmpty: map.allowEmpty === true,
    include: compileGlobs(map.include),
    includeGlobs: named(map.include),
    exclude: compileGlobs(map.exclude),
  }] as const);
  return { maps: new Map(maps), unmapped: compileGlobs(config?.resources?.unmapped), unmappedGlobs: named(config?.resources?.unmapped), jsonc: compileGlobs(config?.resources?.extractors?.data?.jsonc) };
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
  /** Its config chose the file, and its module takes no file of this kind: `takenAs` is the kind that would take it. */
  | { readonly became: 'dropped'; readonly takenAs: MapKind }
  /** A credential file, and the map keeps free text or takes it only parsed: the file gives no rows. */
  | { readonly became: 'withheld'; readonly kind: MapKind; readonly why: 'keeps text' | 'not raw' }
  | { readonly became: 'mapped'; readonly kind: MapKind };

/** A file a map may be given. */
export interface MapCandidate {
  readonly path: string;
  /** The type of its realization. */
  readonly mime: string | null;
  /** Whether it is on the list of credential files, as the router decided it. Asked only where that changes the answer. */
  readonly isListed: () => boolean;
}

/** A credential file reaches a map only as `raw`: `data` reads two of them through a list of keys, and a tree would hold all. */
export function routeForMap({ path, mime, isListed }: MapCandidate, map: string, { kinds, keepsText }: MapReads, routing: MapsRouting): MapRoute {
  const globs = routing.maps.get(map);
  if (globs === undefined || IN_NODE_MODULES(path) || routing.unmapped(path) || globs.exclude(path) || !globs.include(path)) return { became: 'not chosen' };
  const own = mapKindFor(path, mime, routing.jsonc);
  const parsed = own !== undefined && kinds[own] === true ? own : undefined;
  const kind = parsed ?? (kinds.raw === true ? 'raw' : undefined);
  if (kind === undefined) return { became: 'dropped', takenAs: own ?? 'raw' };
  if ((parsed === undefined && !keepsText) || !isListed()) return { became: 'mapped', kind };
  if (kinds.raw !== true) return { became: 'withheld', kind, why: 'not raw' };
  return keepsText ? { became: 'withheld', kind: 'raw', why: 'keeps text' } : { became: 'mapped', kind: 'raw' };
}

/**
 * One `MAP_GLOB_INERT` for each glob that matches no file: an `include` of a map in `reached`, unless none of the map's
 * globs matches one (that breaks what reaches the map) or it may be empty; and an `unmapped` when any map is reached.
 *
 * @param paths - Every git-content path of the run
 */
export function mapGlobInertFindings(paths: readonly string[], reached: readonly string[], routing: MapsRouting): ValidationIssue[] {
  if (reached.length === 0) return [];
  const inert = (globs: readonly NamedGlob[]): readonly NamedGlob[] => globs.filter(({ matches }) => !paths.some((path) => matches(path) && !IN_NODE_MODULES(path)));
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

/** The most alternatives a glob in braces is read as; one with more is read as it is written. */
const MOST_ALTERNATIVES = 64;
/** Braces that hold no others: a list, `{ts,tsx}`, when there is a comma in them, else a range, `{1..3}`. */
const INNER_BRACES = /\{[^{}]*\}/gu;

/** The globs a glob in braces stands for: `*.{ts,tsx}` is `*.ts` and `*.tsx`. */
function alternativesOf(glob: string): readonly string[] {
  let globs: readonly string[] = [glob];
  for (;;) {
    const next = globs.flatMap((each) => {
      const list = [...each.matchAll(INNER_BRACES)].find(([braces]) => braces.includes(','));
      if (list === undefined) return [each];
      const [before, after] = [each.slice(0, list.index), each.slice(list.index + list[0].length)];
      return list[0].slice(1, -1).split(',').map((item) => `${before}${item}${after}`);
    });
    if (next.length === globs.length) return [...new Set(globs)];
    if (next.length > MOST_ALTERNATIVES) return [glob];
    globs = next;
  }
}

/** The files the config of one map chose, by what its module makes of them. */
export interface ChosenFiles {
  readonly taken: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly takenAs: MapKind }[];
}

/**
 * One `MAP_GLOB_KIND_MISMATCH` for each `include` glob of `map` that finds files of which the map takes none. A glob in
 * braces is judged alternative by alternative, for each names files of its own. One the map takes a single file of says
 * nothing: a broad glob is meant to find more than the map reads. Nor does a map that takes no file at all, which breaks
 * what reaches it, or that may be empty.
 */
export function mapGlobKindFindings(map: string, { taken, skipped }: ChosenFiles, routing: MapsRouting): ValidationIssue[] {
  const globs = routing.maps.get(map);
  if (globs === undefined || globs.allowEmpty || taken.length === 0 || skipped.length === 0) return [];
  return globs.includeGlobs.flatMap(({ glob, matches }) => {
    if (!skipped.some(({ path }) => matches(path))) return [];
    const idle = named(alternativesOf(glob)).filter((each) => skipped.some(({ path }) => each.matches(path)) && !taken.some((path) => each.matches(path)));
    if (idle.length === 0) return [];
    const files = skipped.filter(({ path }) => idle.some((each) => each.matches(path)));
    const kinds = [...Map.groupBy(files, ({ takenAs }) => takenAs)].map(([kind, of]) => `${kind} (${String(of.length)})`).toSorted((a, b) => (a < b ? -1 : 1)).join(', ');
    const field = `resources.maps.${map}.include`;
    const own = idle.length === 1 && idle[0]?.glob === glob;
    const verb = idle.length === 1 ? 'matches' : 'match';
    const parts = idle.map((each) => `"${each.glob}"`).join(' and ');
    const which = own ? ' matches' : `: its ${parts} ${verb}`;
    return [createRegistryIssue(
      'MAP_GLOB_KIND_MISMATCH',
      `${field} glob "${glob}"${which} ${String(files.length)} ${files.length === 1 ? 'file' : 'files'}, and the map \`${map}\` takes none of them, for its module's \`input.kinds\` has no kind that would: ${kinds}. Add the kind to the module, or keep the files from the map: fix the glob, or use \`exclude\`.`,
      { field },
    )];
  });
}

/** One `MAP_UNUSED` for each map and reduce no declared check reaches. Config alone decides, so no module is loaded. */
export function mapUnusedFindings(config: ProjectConfig | undefined): ValidationIssue[] {
  const { maps = {}, reduces = {}, checks = {} } = config?.resources ?? {};
  const used = reachOf(Object.values(checks).flatMap(({ sql, examined }) => (examined === undefined ? [sql] : [sql, examined])), { maps, reduces });
  const unused = (kind: 'map' | 'reduce', declared: object, reached: readonly string[]): ValidationIssue[] => Object.keys(declared).filter((name) => !reached.includes(name)).map((name) => createRegistryIssue(
    'MAP_UNUSED',
    `No check names a table of the ${kind} \`${name}\`, nor of a reduce that reads one, so no check runs it. Name one of its \`${name}__\` tables in a check, or remove the ${kind}.`,
    { field: `resources.${kind}s.${name}` },
  ));
  return [...unused('map', maps, used.maps), ...unused('reduce', reduces, used.reduces)];
}
