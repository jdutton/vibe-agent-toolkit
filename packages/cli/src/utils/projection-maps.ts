/**
 * The maps an adopter wrote (`resources.maps`), in one run of the query lane: which of them its statements reach, those
 * loaded and run over their files, and what refuses a statement that reaches one with no rows to give. A run whose
 * statements reach none does nothing here.
 */

import {
  absentMapModule,
  dataStageContentOf,
  gitContentPathsOf,
  loadMaps,
  MAP_ROWS_HELD_BYTES,
  mapCtesOf,
  type MapRelation,
  mapsReachedBy,
  mapsRoutingFor,
  mapUnusedFindings,
  type PathProjection,
  type PopulationRun,
  type ProjectConfig,
  runMapStage,
  type StagedMap,
} from '@vibe-agent-toolkit/resources';
import { resolveFindings, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { z } from 'zod';

import { CommandRefusalError } from './command-refusal.js';
import { configPathFor, getConfigDir, loadConfigCached } from './config-loader.js';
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
export interface RunMaps {
  readonly relations: readonly MapRelation[];
  readonly tallies: MapTallies;
  /** By map: why no statement that reaches it is answered. */
  readonly refusals: ReadonlyMap<string, LensRefusal>;
  /** One `MAP_FILE_NO_ROWS` error for each file and code. */
  readonly noRows: readonly ValidationIssue[];
  /** One `MAP_GLOB_INERT` for each glob that matches nothing, at the severity the project resolves. */
  readonly inertGlobs: readonly ValidationIssue[];
}

const NO_MAPS: RunMaps = { relations: [], tallies: {}, refusals: new Map(), noRows: [], inertGlobs: [] };

const configuredMaps = (config: ProjectConfig | undefined): NonNullable<NonNullable<ProjectConfig['resources']>['maps']> => config?.resources?.maps ?? {};

/** Every map the project at `root` configures. */
export const mapNamesIn = (root: string): readonly string[] => Object.keys(configuredMaps(loadConfigCached(root, 'source')));

/** The maps the project at `root` configures that these statements reach. */
export function mapsReachedIn(root: string, statements: readonly string[]): readonly string[] {
  const names = mapNamesIn(root);
  return [...new Set(statements.flatMap((sql) => mapsReachedBy(sql, names)))];
}

/**
 * Refuses the run over a map whose module file is not there, whether a statement reaches the map or not.
 *
 * @throws CommandRefusalError `CONFIG_INVALID`
 */
export function requireMapModules(root: string): void {
  const absent = absentMapModule(configuredMaps(loadConfigCached(root, 'source')), getConfigDir(configPathFor(root)));
  if (absent !== undefined) throw new CommandRefusalError('CONFIG_INVALID', absent);
}

/** The maps no check of the project reaches, at the severity it resolves. */
export function unusedMapFindings(root: string): readonly ValidationIssue[] {
  const config = loadConfigCached(root, 'source');
  return resolveFindings(mapUnusedFindings(config), config?.resources?.validation ?? {});
}

/** What of a populated run its maps are run over. */
interface MapsRun {
  readonly root: string;
  readonly statements: readonly string[];
  readonly projection: PathProjection;
  readonly populationRun: PopulationRun;
  /** The refusal of every map when git gives no answer; throws an error that is not git's. */
  readonly gitNoAnswer: (error: unknown) => LensRefusal;
}

/** Loads and runs every map the run's statements reach. */
export async function runMaps(run: MapsRun): Promise<RunMaps> {
  const names = mapsReachedIn(run.root, run.statements);
  if (names.length === 0) return NO_MAPS;
  try {
    return await mapsOver(run, names);
  } catch (error) {
    const refused = run.gitNoAnswer(error);
    return { ...NO_MAPS, refusals: new Map(names.map((name) => [name, refused])) };
  }
}

async function mapsOver({ root, projection, populationRun }: MapsRun, names: readonly string[]): Promise<RunMaps> {
  const config = loadConfigCached(root, 'source');
  const runJob = populationRun.dispatcher.moduleJob;
  const settled = populationRun.content.rootOf(root);
  const { loaded, refused } = await loadMaps({ names, maps: configuredMaps(config), configDir: getConfigDir(configPathFor(root)), root: settled, runJob });
  const stage = await runMapStage({
    projection: { ...projection, roots: [settled] },
    maps: loaded,
    routing: mapsRoutingFor(config),
    gitContentPaths: gitContentPathsOf,
    content: dataStageContentOf(populationRun.content),
    runJob,
    rowBytesHeld: MAP_ROWS_HELD_BYTES,
  });
  return {
    relations: [...stage.staged.values()].flatMap(({ relations }) => relations),
    tallies: Object.fromEntries([...stage.staged].map(([name, { examined, dropped }]: [string, StagedMap]) => [name, { files: examined, dropped }])),
    refusals: new Map([...refused, ...stage.refused].map(([name, { code, message }]) => [name, { refusal: code, refused: message }])),
    noRows: stage.noRows,
    inertGlobs: resolveFindings(stage.inertGlobs, config?.resources?.validation ?? {}),
  };
}

/** Why a statement that reaches a refused map, or gives a CTE a map's name, is not run. */
export function refusalByMaps(sql: string, { refusals, tallies }: Pick<RunMaps, 'refusals' | 'tallies'>): LensRefusal | undefined {
  const [reserved] = mapCtesOf(sql, [...refusals.keys(), ...Object.keys(tallies)]);
  if (reserved !== undefined) return { refusal: 'USAGE_INVALID', refused: `\`${reserved}\` is a reserved relation name; rename the CTE.` };
  const [refused] = mapsReachedBy(sql, refusals.keys());
  return refused === undefined ? undefined : refusals.get(refused);
}

/** How many files the maps these statements reach read, each map's own: undefined when they reach none. */
export function filesReadFor(statements: readonly string[], tallies: MapTallies): number | undefined {
  const reached = new Set(statements.flatMap((sql) => mapsReachedBy(sql, Object.keys(tallies))));
  return reached.size === 0 ? undefined : [...reached].reduce((sum, name) => sum + (tallies[name]?.files ?? 0), 0);
}
