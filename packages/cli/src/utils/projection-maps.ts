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
  type LoadingOne,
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
  /** One `MAP_GLOB_INERT` for each glob that matches nothing, and one `MAP_GLOB_KIND_MISMATCH` for each whose files its map all skips, at the severity the project resolves. */
  readonly globFindings: readonly ValidationIssue[];
  /** Whether a map read a credential file, so that a row of it may hold part of one. */
  readonly readsCredentials: (map: string) => boolean;
}

const NO_MAPS: RunMaps = { relations: [], tallies: {}, refusals: new Map(), noRows: [], globFindings: [], readsCredentials: () => false };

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

/** Where the modules of the project at `root` are found from: the root of a config given from outside, when one was, which the run does not crawl. */
export const placeOfModules = (root: string, populationRun: PopulationRun): ReturnType<Parameters<typeof filesOfModules>[0]> =>
  (givenConfigFor(root) === undefined ? { root: populationRun.content.rootOf(root), isCrawled: true } : { root: runRootOf(mapModulesDirFor(root)), isCrawled: false });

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

interface MapsRun {
  readonly root: string;
  /** The maps the run's statements reach. */
  readonly names: readonly string[];
  readonly populationRun: PopulationRun;
  /** The refusal of every map when git gives no answer; throws an error that is not git's. */
  readonly gitNoAnswer: (error: unknown) => LensRefusal;
  readonly modulesPrinted: PrintedSink | undefined;
}

/** Told of each module of the adopter's as its load starts and once it ends: one after another, and never two at once. */
export interface ModulesWatch {
  readonly moduleStarts: (of: 'maps' | 'reduces', name: string) => void;
  /** Given why it cannot be used, or null. */
  readonly moduleEnds: (refused: string | null) => void;
}

/** What is told of the modules of a run as each loads. */
export interface ModulesTold {
  readonly watched: ModulesWatch | undefined;
  /** Takes why one cannot be used, as soon as that is known. */
  readonly refusedModule: (why: string) => void;
}

/** Loads a module of `of` as a unit of its own under the run's bound: its top level is code nothing here can hurry. */
export const loadingAsUnit = ({ watched, refusedModule }: ModulesTold, of: 'maps' | 'reduces'): LoadingOne => async (name, load) => {
  watched?.moduleStarts(of, name);
  let refused: string | null = null;
  try {
    const answer = await load();
    if (!answer.ok) refused = answer.refusal.message;
    return answer;
  } finally {
    watched?.moduleEnds(refused);
    if (refused !== null) refusedModule(refused);
  }
};

/** What of a run its maps are loaded by. */
interface MapsToLoad extends MapsRun, ModulesTold {
  /** Where what each map declares is kept, or undefined for a run that keeps nothing. Asked only by a run that reaches a map. */
  readonly store: () => Promise<MapStore | undefined>;
  /** The files the modules of the run are among. */
  readonly around: ReturnType<typeof filesOfModules>;
}

/** The maps a run's statements reach, loaded, before any file is known. */
export interface LoadedMaps {
  /** Undefined when there are none, or git gave no answer about any. */
  readonly loaded: Awaited<ReturnType<typeof loadMaps>>['loaded'] | undefined;
  /** By map: why it cannot be used. */
  readonly refusals: RunMaps['refusals'];
}

/** The maps a run's statements reach, before any row is served or made. */
interface ReachedMaps {
  /** Those the row-set stage is to serve or make, or undefined when there are none. */
  readonly routed: RoutedMaps | undefined;
  readonly refusals: RunMaps['refusals'];
}

/** What `work` gives, or the refusal of every map when git gives it no answer. */
async function unlessGitIsSilent<Answer>({ names, gitNoAnswer }: MapsRun, work: () => Promise<Answer>): Promise<Answer | { readonly refusals: RunMaps['refusals'] }> {
  try {
    return await work();
  } catch (error) {
    const refused = gitNoAnswer(error);
    return { refusals: new Map(names.map((name) => [name, refused])) };
  }
}

/** Finds what each of these maps declares. It asks nothing of the population, so it comes first: what is wrong with a module is known in seconds. */
export async function loadReachedMaps(run: MapsToLoad): Promise<LoadedMaps> {
  const { root, names, populationRun, around, store, modulesPrinted } = run;
  if (names.length === 0) return { loaded: undefined, refusals: new Map() };
  const load = await unlessGitIsSilent(run, async () => {
    const { loaded, refused } = await loadMaps({ names, maps: resourcesIn(root).maps ?? {}, configDir: mapModulesDirFor(root), around, runJob: populationRun.dispatcher.moduleJob, store: await store(), loading: loadingAsUnit(run, 'maps') });
    modulesPrinted?.([...refused.values()].flatMap(({ printed }) => printed));
    return { loaded, refusals: lensRefusalsOf(refused) };
  });
  return { loaded: undefined, ...load };
}

/** Finds the files of each loaded map, once the tree is populated. */
export async function routeReachedMaps(run: MapsRun & { readonly projection: PathProjection }, { loaded, refusals }: LoadedMaps): Promise<ReachedMaps> {
  if (loaded === undefined) return { routed: undefined, refusals };
  const { root, projection, populationRun, modulesPrinted } = run;
  const route = await unlessGitIsSilent(run, async () => ({
    refusals,
    routed: await routeMaps({
      projection: { ...projection, roots: [populationRun.content.rootOf(root)] },
      maps: loaded,
      routing: mapsRoutingFor(loadConfigCached(root, 'source')),
      gitContentPaths: gitContentPathsOf,
      content: dataStageContentOf(populationRun.content),
      runJob: populationRun.dispatcher.moduleJob,
      keepsPrinted: modulesPrinted !== undefined,
    }),
  }));
  return { routed: undefined, ...route };
}

const lensRefusalsOf = (refused: ReadonlyMap<string, { readonly code: 'CONFIG_INVALID'; readonly message: string }>): RunMaps['refusals'] =>
  new Map([...refused].map(([name, { code, message }]) => [name, { refusal: code, refused: message }]));

/** What the run's maps gave, once the row-set stage is done with `stage`, over the store that holds their rows. */
export function mapsGiven(root: string, { refusals }: ReachedMaps, stage: MapStage | undefined, store: Parameters<MapStage['result']>[0], modulesPrinted: PrintedSink | undefined): RunMaps {
  if (stage === undefined) return { ...NO_MAPS, refusals };
  const { staged, refused, noRows, globFindings, printed } = stage.result(store);
  modulesPrinted?.(printed);
  return {
    relations: [...staged.values()].map(({ relations }) => relations),
    tallies: Object.fromEntries([...staged].map(([name, { examined, dropped }]: [string, StagedMap]) => [name, { files: examined, dropped }])),
    refusals: new Map([...refusals, ...lensRefusalsOf(refused)]),
    noRows,
    globFindings: resolveFindings(globFindings, resourcesIn(root).validation ?? {}),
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
