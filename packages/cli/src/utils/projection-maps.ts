/**
 * The maps an adopter wrote (`resources.maps`), in one run of the query lane: which of them its statements reach, the row
 * sets they are asked for, which the row-set stage serves or has made, and what refuses a statement that reaches one with
 * no rows to give. A run whose statements reach none does nothing here.
 */

import {
  absentModule,
  dataStageContentOf,
  type filesOfModules,
  gitContentPathsOf,
  loadMaps,
  type MapRelations,
  type MapStage,
  type MapStore,
  mapsRoutingFor,
  mapUnusedFindings,
  ownerCtesOf,
  ownersNamedBy,
  type PathProjection,
  type PopulationRun,
  type ProjectConfig,
  type Reach,
  reachOf,
  type RoutedMaps,
  routeMaps,
  runRootOf,
  type StagedMap,
} from '@vibe-agent-toolkit/resources';
import { resolveFindings, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { z } from 'zod';

import { CommandRefusalError } from './command-refusal.js';
import { givenConfigFor, loadConfigCached, mapModulesDirFor } from './config-loader.js';
import type { LensRefusal } from './projection-lenses.js';

/** What one map read in a run. */
export const MapTallySchema = z.strictObject({
  /** The files it read, with rows or not. */
  files: z.int().nonnegative(),
  /** The files its config chose and its module takes no kind of, by extension. */
  dropped: z.record(z.string(), z.int().positive()),
});

/** Each map a run mapped files by, by name: empty when no statement reaches one. */
export type MapTallies = Readonly<Record<string, Readonly<z.infer<typeof MapTallySchema>>>>;

/** The tallies as a report or a progress line carries them: absent when there are none. */
export function mapsField(tallies: MapTallies): { maps?: Record<string, z.infer<typeof MapTallySchema>> } {
  const entries = Object.entries(tallies);
  return entries.length === 0 ? {} : { maps: Object.fromEntries(entries.map(([name, { files, dropped }]) => [name, { files, dropped: { ...dropped } }])) };
}

/** What a run's maps gave. */
interface RunMaps {
  readonly relations: readonly MapRelations[];
  readonly tallies: MapTallies;
  /** By map: why no statement that reaches it is answered. */
  readonly refusals: ReadonlyMap<string, LensRefusal>;
  /** One `MAP_FILE_NO_ROWS` error for each file and code. */
  readonly noRows: readonly ValidationIssue[];
  /** One `MAP_GLOB_INERT` for each glob that matches nothing, at the severity the project resolves. */
  readonly inertGlobs: readonly ValidationIssue[];
  /** Whether a map read a credential file, so that a row of it may hold part of one. */
  readonly readsCredentials: (map: string) => boolean;
}

const NO_MAPS: RunMaps = { relations: [], tallies: {}, refusals: new Map(), noRows: [], inertGlobs: [], readsCredentials: () => false };

/** Takes what the modules of a run print, a line each. */
export type PrintedSink = (lines: readonly string[]) => void;

/** The `resources` block of the project at `root`, empty when it has none. */
export const resourcesIn = (root: string): NonNullable<ProjectConfig['resources']> => loadConfigCached(root, 'source')?.resources ?? {};

/** The maps and reduces of the project at `root` these statements reach, and every statement a run of them asks. */
export const reachIn = (root: string, statements: readonly string[]): Reach => reachOf(statements, resourcesIn(root));

const moduleNamesIn = (root: string): readonly string[] => Object.values(resourcesOfModules(root)).flatMap((block) => Object.keys(block));

function resourcesOfModules(root: string): { readonly maps: object; readonly reduces: object } {
  const { maps = {}, reduces = {} } = resourcesIn(root);
  return { maps, reduces };
}

/** Whether a statement names a table of a map or reduce the project configures, which only its module says. */
export const namesModule = (root: string, sql: string): boolean => ownersNamedBy(sql, moduleNamesIn(root)).length > 0;

/** The relations of the project's maps and reduces that hold none of `held`, spelled as far as config alone says them. */
export function idleRelationsIn(root: string, held: readonly string[]): readonly string[] {
  const { maps, reduces } = resourcesOfModules(root);
  const idle = (names: object): string[] => Object.keys(names).filter((name) => !held.some((relation) => relation.startsWith(`${name}__`)));
  return [...idle(maps).flatMap((map) => [`${map}__routes`, `${map}__<table>`]), ...idle(reduces).map((reduce) => `${reduce}__<table>`)];
}

/** The root the modules of the project at `root` are found from: that of a config given from outside, when one was. */
export const modulesRootOf = (root: string, populationRun: PopulationRun): ReturnType<typeof runRootOf> =>
  (givenConfigFor(root) === undefined ? populationRun.content.rootOf(root) : runRootOf(mapModulesDirFor(root)));

/**
 * Refuses the run over a map or reduce whose module file is not there, whether a statement reaches it or not.
 *
 * @throws CommandRefusalError `CONFIG_INVALID`
 */
export function requireModules(root: string): void {
  const absent = absentModule(resourcesIn(root), mapModulesDirFor(root));
  if (absent !== undefined) throw new CommandRefusalError('CONFIG_INVALID', absent);
}

/** The maps and reduces no check of the project reaches, at the severity it resolves. */
export function unusedMapFindings(root: string): readonly ValidationIssue[] {
  const config = loadConfigCached(root, 'source');
  return resolveFindings(mapUnusedFindings(config), config?.resources?.validation ?? {});
}

/** What of a populated run its maps are run over. */
interface MapsRun {
  readonly root: string;
  /** The maps the run's statements reach. */
  readonly names: readonly string[];
  readonly projection: PathProjection;
  readonly populationRun: PopulationRun;
  /** Where what each map declares is kept, or undefined for a run that keeps nothing. Asked only by a run that reaches a map. */
  readonly store: () => Promise<MapStore | undefined>;
  /** The files the modules of the run are among. */
  readonly around: ReturnType<typeof filesOfModules>;
  /** The refusal of every map when git gives no answer; throws an error that is not git's. */
  readonly gitNoAnswer: (error: unknown) => LensRefusal;
  readonly modulesPrinted: PrintedSink | undefined;
}

/** The maps a run's statements reach, before any row is served or made. */
interface ReachedMaps {
  /** Those the row-set stage is to serve or make, or undefined when there are none. */
  readonly routed: RoutedMaps | undefined;
  readonly refusals: RunMaps['refusals'];
}

const NONE_REACHED: ReachedMaps = { routed: undefined, refusals: new Map() };

/** Finds what each of these maps declares, and its files. */
export async function reachMaps(run: MapsRun): Promise<ReachedMaps> {
  const { names } = run;
  if (names.length === 0) return NONE_REACHED;
  try {
    return await mapsOver(run);
  } catch (error) {
    const refused = run.gitNoAnswer(error);
    return { routed: undefined, refusals: new Map(names.map((name) => [name, refused])) };
  }
}

async function mapsOver({ root, names, projection, populationRun, around, store, modulesPrinted }: MapsRun): Promise<ReachedMaps> {
  const config = loadConfigCached(root, 'source');
  const runJob = populationRun.dispatcher.moduleJob;
  const settled = populationRun.content.rootOf(root);
  const { loaded, refused } = await loadMaps({ names, maps: resourcesIn(root).maps ?? {}, configDir: mapModulesDirFor(root), around, runJob, store: await store() });
  modulesPrinted?.([...refused.values()].flatMap(({ printed }) => printed));
  const routed = await routeMaps({
    projection: { ...projection, roots: [settled] },
    maps: loaded,
    routing: mapsRoutingFor(config),
    gitContentPaths: gitContentPathsOf,
    content: dataStageContentOf(populationRun.content),
    runJob,
    keepsPrinted: modulesPrinted !== undefined,
  });
  return { routed, refusals: lensRefusalsOf(refused) };
}

const lensRefusalsOf = (refused: ReadonlyMap<string, { readonly code: 'CONFIG_INVALID'; readonly message: string }>): RunMaps['refusals'] =>
  new Map([...refused].map(([name, { code, message }]) => [name, { refusal: code, refused: message }]));

/** What the run's maps gave, once the row-set stage is done with `stage`, over the store that holds their rows. */
export function mapsGiven(root: string, { refusals }: ReachedMaps, stage: MapStage | undefined, store: Parameters<MapStage['result']>[0], modulesPrinted: PrintedSink | undefined): RunMaps {
  if (stage === undefined) return { ...NO_MAPS, refusals };
  const { staged, refused, noRows, inertGlobs, printed } = stage.result(store);
  modulesPrinted?.(printed);
  return {
    relations: [...staged.values()].map(({ relations }) => relations),
    tallies: Object.fromEntries([...staged].map(([name, { examined, dropped }]: [string, StagedMap]) => [name, { files: examined, dropped }])),
    refusals: new Map([...refusals, ...lensRefusalsOf(refused)]),
    noRows,
    inertGlobs: resolveFindings(inertGlobs, resourcesIn(root).validation ?? {}),
    readsCredentials: (map) => staged.get(map)?.readsCredentials() === true,
  };
}

/** The CTE of a statement that has the name of a table of a map or reduce, if one has. */
export const moduleCteOf = (root: string, sql: string): string | undefined => ownerCtesOf(sql, moduleNamesIn(root))[0];

/** Why a statement that reaches a refused map or reduce is not run. */
export function refusalByModules(sql: string, refusals: ReadonlyMap<string, LensRefusal>): LensRefusal | undefined {
  const [refused] = ownersNamedBy(sql, refusals.keys());
  return refused === undefined ? undefined : refusals.get(refused);
}

/** How many files the maps a statement reaches read, through a reduce or not, each map's own: undefined when it reaches none. */
export function filesReadFor(root: string, sql: string, tallies: MapTallies): number | undefined {
  const reached = reachIn(root, [sql]).maps.filter((name) => Object.hasOwn(tallies, name));
  return reached.length === 0 ? undefined : reached.reduce((sum, name) => sum + (tallies[name]?.files ?? 0), 0);
}
