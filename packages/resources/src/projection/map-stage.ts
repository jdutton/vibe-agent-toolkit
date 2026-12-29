/**
 * Runs the maps a run reaches over the files each one gets: which files (`map-routing.ts`), each distinct content once
 * for all its maps, and what each file came to. The rows are held in memory, never stored.
 */

import { basename, extname } from 'node:path';

import { anchoredAt, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';
import { countWork, mapWithConcurrency, safePath } from '@vibe-agent-toolkit/utils';

import type { ContentKey } from '../content-key.js';
import type { RunModuleJob } from '../modules/jobs.js';
import { type LoadedMap, reads } from '../modules/load-map.js';
import { mapRaw, type MapOutcome } from '../modules/map-raw.js';
import type { MapRows } from '../modules/rows.js';
import { DATA_OUTPUT_CAPS } from '../parse-limits.js';

import { credentialFileOf } from './data-credential-files.js';
import { contentKeyOf, contentUnder, type DataStageContent, failureOf, gitContentTest, type PairFailure, remedyFor } from './data-stage.js';
import { type PlacedPath, type RootedExtents, rootsByExtent } from './extent-roots.js';
import { keepsText, type MapRelation, mapRoutesSpec, mapTableSpec } from './map-relations.js';
import { GLOB_HINT, mapGlobInertFindings, type MapsRouting, routeForMap } from './map-routing.js';
import type { QueryProjection } from './query-projection.js';

/** The most bytes of maps' rows, as JSON, one run holds: what a run with no store holds of the other row sets. */
export const MAP_ROWS_HELD_BYTES = DATA_OUTPUT_CAPS.outputBytes;

/** A map a statement of the run reaches, by its name in config. */
export interface ReachedMap {
  readonly name: string;
  readonly map: LoadedMap;
}

export interface MapStageInput {
  readonly projection: RootedExtents & {
    readonly resourceRealizations: readonly Pick<QueryProjection['resourceRealizations'][number], 'extentId' | 'path' | 'contentKey' | 'contentState' | 'contentFaultClass' | 'mime'>[];
  };
  readonly maps: readonly ReachedMap[];
  readonly routing: MapsRouting;
  /** The paths under a root that are git content, or `undefined` when all of its files are; throws when git gives no answer. */
  readonly gitContentPaths: (rootPath: string) => ReadonlySet<string> | undefined;
  readonly content: DataStageContent;
  readonly runJob: RunModuleJob;
  /** The most bytes of rows, as JSON, the run holds. A file whose rows would pass it is refused. */
  readonly rowBytesHeld: number;
}

/** What one map came to. */
export interface StagedMap {
  /** Each declared table, then the routes. */
  readonly relations: readonly MapRelation[];
  /** How many files it read, with rows or not: those in state `facts`. */
  readonly examined: number;
  /** How many files its config chose and its module takes no kind of, by extension, or by name when it has none. */
  readonly dropped: Readonly<Record<string, number>>;
}

export interface MapStageResult {
  readonly staged: ReadonlyMap<string, StagedMap>;
  /** The maps no file reached, each with why. */
  readonly refused: ReadonlyMap<string, { readonly code: 'CONFIG_INVALID'; readonly message: string }>;
  /** A `MAP_FILE_NO_ROWS` for each file and code, in the order of the files. */
  readonly noRows: readonly ValidationIssue[];
  /** A `MAP_GLOB_INERT` for each glob that matches no file. */
  readonly inertGlobs: readonly ValidationIssue[];
}

interface MappedFile {
  readonly root: string;
  readonly path: string;
  readonly placed: PlacedPath;
  readonly absolutePath: string;
  readonly realization: MapStageInput['projection']['resourceRealizations'][number];
}
interface Route {
  readonly file: MappedFile;
  /** Its place among all the run's: file by file, and in each file map by map. */
  readonly place: number;
  readonly kind: MapKind;
  readonly withheld: boolean;
}
interface RoutedMap extends ReachedMap {
  readonly routes: readonly Route[];
  readonly dropped: Readonly<Record<string, number>>;
}

interface Failure {
  readonly state: 'defective' | 'refused';
  readonly code: string;
  /** VAT's own words, which quote no value. */
  readonly detail: string;
  /** What the module's own error said, which may quote the file. */
  readonly thrown: string | null;
  readonly fix: string;
}
type Mapped = { readonly rows: MapRows } | { readonly failure: Failure };

const ROUTE_AWAY = 'keep it from the map with the map\'s `exclude`, or from every map with resources.unmapped';
const OWN_FIXES = {
  defective: `fix the map or the file, or ${ROUTE_AWAY}`,
  refused: `run again; if it is refused on every run, have the map do less, or ${ROUTE_AWAY}`,
} as const;

const CREDENTIAL_FILE: Failure = {
  state: 'refused', code: 'MAP_CREDENTIAL_FILE', thrown: null, fix: ROUTE_AWAY,
  detail: 'its name is on the list of credential files, and a column of the map keeps free text',
};

const unread = (failure: PairFailure): Failure => ({ state: failure.state, code: failure.code, detail: failure.detail, thrown: null, fix: remedyFor(failure, ROUTE_AWAY) });

/** The git content of the run, in the projection's order. */
function gitContentFiles({ projection, gitContentPaths }: MapStageInput): MappedFile[] {
  const rootOf = rootsByExtent(projection);
  const isGitContent = gitContentTest(gitContentPaths);
  return projection.resourceRealizations.flatMap((realization) => {
    // A submodule is one name of git's and no file.
    if (realization.contentState === 'none') return [];
    const root = rootOf(realization.extentId);
    const { path } = realization;
    return isGitContent(root, path) ? [{ root: root.id, path, placed: { root, path }, absolutePath: safePath.join(root.real, path), realization }] : [];
  });
}

/** What a dropped file is counted under. */
const extensionOf = (path: string): string => extname(path) || basename(path);

function routed({ name, map }: ReachedMap, at: number, { maps, routing }: MapStageInput, files: readonly MappedFile[]): RoutedMap {
  const takes = { kinds: map.kinds, keepsText: keepsText(map.tables) };
  const routes: Route[] = [];
  const dropped = new Map<string, number>();
  for (const [index, file] of files.entries()) {
    const answer = routeForMap(file.placed, name, takes, routing);
    if (answer.became === 'dropped') dropped.set(extensionOf(file.path), (dropped.get(extensionOf(file.path)) ?? 0) + 1);
    else if (answer.became !== 'not chosen') routes.push({ file, place: index * maps.length + at, kind: answer.kind, withheld: answer.became === 'withheld' });
  }
  return { name, map, routes, dropped: Object.fromEntries([...dropped].sort(([a], [b]) => (a < b ? -1 : 1))) };
}

function emptyMessage({ name, dropped }: RoutedMap): string {
  const counts = Object.entries(dropped).map(([extension, count]) => `${extension} (${String(count)})`);
  const why = counts.length === 0 ? 'its `include` matches no git-content file that `exclude` and resources.unmapped leave' : `its module takes no file of the kinds it was given: ${counts.join(', ')}`;
  const hint = counts.length === 0 ? ` ${GLOB_HINT}` : '';
  return `No file reaches the map \`${name}\`: ${why}.${hint} Fix resources.maps.${name}, or set allowEmpty: true on it if it may get none.`;
}

/** One content some maps are to map, and a file that holds it. */
interface Content {
  readonly key: ContentKey;
  readonly absolutePath: string;
  /** Each map, and the place of the first file it is given this content for. */
  readonly maps: Map<string, { readonly map: LoadedMap<'raw'>; readonly place: number }>;
}

/** Rows a map gave of one content, before it is known which files the run has room for. `rows` is gone once it is sure to have none. */
interface Given {
  readonly place: number;
  readonly bytes: number;
  rows: MapRows | undefined;
  /** Whether a file has had them. */
  isKept: boolean;
}

/**
 * Holds the rows of each content for each map, up to a cap. They are charged once for each file, for each file's are held
 * apart, in the order of the files ({@link Route.place}) and not in the order they arrive: from the first that pass the
 * cap on, none are kept, so each run refuses the same files.
 */
class HeldRows {
  readonly #given = new Map<string, Given | { readonly failure: Failure }>();
  readonly #cap: number;
  /** The bytes in hand, each content's once: never more than its files are charged. */
  #bytes = 0;
  /** The first place whose rows are sure to be past the cap. */
  #fullAt = Number.POSITIVE_INFINITY;
  /** What the files charged so far came to. */
  #charged = 0;

  constructor(cap: number) {
    this.#cap = cap;
  }

  /** @param place - That of the first file the map is given this content for */
  take(place: number, key: ContentKey, name: string, outcome: MapOutcome): void {
    if (outcome.state !== 'facts') {
      this.fail(key, name, { state: outcome.state, code: outcome.code, detail: outcome.message, thrown: outcome.thrown, fix: OWN_FIXES[outcome.state] });
      return;
    }
    const { rows, bytes } = outcome;
    const isHeld = place < this.#fullAt;
    this.#given.set(`${name}\0${key}`, { place, bytes, rows: isHeld ? rows : undefined, isKept: false });
    if (isHeld) this.#bytes += bytes;
    while (this.#bytes > this.#cap) this.#dropLast();
  }

  fail(key: ContentKey, name: string, failure: Failure): void {
    this.#given.set(`${name}\0${key}`, { failure });
  }

  /** The rows in hand pass the cap, so with whatever comes before them the last of them does: it is let go now. */
  #dropLast(): void {
    let last: Given | undefined;
    for (const given of this.#given.values()) if ('rows' in given && given.rows !== undefined && given.place > (last?.place ?? -1)) last = given;
    if (last === undefined) return;
    last.rows = undefined;
    this.#bytes -= last.bytes;
    this.#fullAt = last.place;
  }

  /** What one more file came to, charged for its rows. Asked once every content has been taken, in the order of the files. */
  charge(key: ContentKey, name: string): Mapped {
    const given = this.#given.get(`${name}\0${key}`);
    if (given === undefined) throw new Error(`The map ${name} was never run over a file it was given.`);
    if ('failure' in given) return given;
    const { rows, bytes } = given;
    const before = this.#charged;
    this.#charged += bytes;
    if (rows !== undefined && this.#charged <= this.#cap) {
      if (!given.isKept) countWork('map.filesMapped', 1);
      given.isKept = true;
      return { rows };
    }
    return { failure: {
      state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', thrown: null, fix: `have the run's maps give fewer rows, or ${ROUTE_AWAY}`,
      detail: `the run's maps made ${String(before)} bytes of rows before it, and with this file's ${String(bytes)} pass the ${String(this.#cap)} a run holds`,
    } };
  }
}

/** Runs each content once, by all its maps in one job. */
async function mapContents(contents: readonly Content[], { content, runJob, rowBytesHeld }: MapStageInput): Promise<HeldRows> {
  const held = new HeldRows(rowBytesHeld);
  await mapWithConcurrency(contents, async ({ key, absolutePath, maps }) => {
    const failAll = (failure: PairFailure): void => { for (const name of maps.keys()) held.fail(key, name, unread(failure)); };
    try {
      const read = await contentUnder(key, absolutePath, content);
      if ('failure' in read) {
        failAll(read.failure);
        return;
      }
      const outcomes = await mapRaw(runJob, [...maps.values()].map(({ map }) => map), { text: read.keyed.content, byteLength: read.keyed.byteLength }, { keepPrinted: false });
      for (const [index, [name, { place }]] of [...maps].entries()) held.take(place, key, name, outcomes[index] as MapOutcome);
    } catch (error) {
      failAll(failureOf(error));
    }
  });
  return held;
}

type Identity = Awaited<ReturnType<typeof contentKeyOf>>;

/** The key of each file some map is given, read now where the run has not read it yet. */
async function identitiesOf(maps: readonly RoutedMap[], content: DataStageContent): Promise<ReadonlyMap<MappedFile, Identity>> {
  const files = [...new Set(maps.flatMap(({ routes }) => routes.filter(({ withheld }) => !withheld).map(({ file }) => file)))];
  return new Map(await mapWithConcurrency(files, async (file) => [file, await contentKeyOf({ ...file.realization, absolutePath: file.absolutePath }, content)] as const));
}

function contentsOf(maps: readonly RoutedMap[], identities: ReadonlyMap<MappedFile, Identity>): Content[] {
  const contents = new Map<ContentKey, Content>();
  for (const { name, map, routes } of maps) {
    if (!reads(map, 'raw')) continue;
    for (const { file, place, withheld } of routes) {
      const identity = identities.get(file);
      if (withheld || identity === undefined || 'failure' in identity) continue;
      const content = contents.get(identity.key) ?? { key: identity.key, absolutePath: file.absolutePath, maps: new Map() };
      if (!content.maps.has(name)) content.maps.set(name, { map, place });
      contents.set(identity.key, content);
    }
  }
  return [...contents.values()];
}

/** What one map made of one file, and the key of what it read. */
interface FileResult {
  readonly route: Route;
  readonly blob: ContentKey | null;
  readonly mapped: Mapped;
}

function resultOf(name: string, route: Route, identities: ReadonlyMap<MappedFile, Identity>, held: HeldRows): FileResult {
  if (route.withheld) return { route, blob: route.file.realization.contentKey, mapped: { failure: CREDENTIAL_FILE } };
  const identity = identities.get(route.file);
  if (identity === undefined) throw new Error(`The file ${route.file.path} was never keyed for a map it was given to.`);
  if ('failure' in identity) return { route, blob: null, mapped: { failure: unread(identity.failure) } };
  return { route, blob: identity.key, mapped: held.charge(identity.key, name) };
}

function relationsOf(name: string, { tables }: LoadedMap, results: readonly FileResult[]): MapRelation[] {
  const placeOf = ({ route: { file, kind } }: FileResult) => ({ root: file.root, path: file.path, variant: kind });
  return [
    ...Object.entries(tables).map(([table, columns]) => ({
      spec: mapTableSpec(name, table, columns),
      rows: results.flatMap((result) => ('rows' in result.mapped ? (result.mapped.rows[table] ?? []).map((row, seq) => ({ ...placeOf(result), seq, ...row })) : [])),
    })),
    {
      spec: mapRoutesSpec(name),
      rows: results.map((result) => {
        const { mapped, blob } = result;
        return { ...placeOf(result), blob, ...('failure' in mapped ? { state: mapped.failure.state, code: mapped.failure.code } : { state: 'facts', code: null }) };
      }),
    },
  ];
}

interface Defect { readonly map: string; readonly file: MappedFile; readonly failure: Failure }

/**
 * What a module's own error said is shown, for it may be all there is to go by. A credential file's is withheld: that is
 * decided by each path, so a file of the same text elsewhere still shows its own.
 */
function wordsOf({ file, failure }: Defect): string {
  if (failure.thrown === null) return failure.detail;
  const own = credentialFileOf(file.placed) === undefined ? failure.thrown : '(withheld: the file is on the list of credential files)';
  return `${failure.detail}: ${own}`;
}

function noRowsFindings(defects: readonly Defect[]): ValidationIssue[] {
  const byFile = Map.groupBy(defects, ({ file, failure }) => `${file.path}\0${failure.code}`);
  return [...byFile.values()].flatMap((stopped) => {
    const [first] = stopped;
    if (first === undefined) return [];
    const { file: { path }, failure: { code } } = first;
    const each = stopped.map((defect) => `\`${defect.map}\` (${defect.failure.state} ${code}): ${wordsOf(defect)}`);
    return [{
      code: 'MAP_FILE_NO_ROWS' as const,
      severity: 'error' as const,
      fix: [...new Set(stopped.map(({ failure }) => failure.fix))].join('; or '),
      ...anchoredAt(`'${path}' has no rows this run in ${String(stopped.length)} map(s). ${each.join('. ')}. Every other file still answers, and each map's routes table names this one.`, path),
    }];
  });
}

/**
 * Runs every reached map over its files.
 *
 * @throws The coded error of git when it gives no answer, and what is a fault of VAT's or its install's
 */
export async function runMapStage(input: MapStageInput): Promise<MapStageResult> {
  const files = gitContentFiles(input);
  const all = input.maps.map((reached, at) => routed(reached, at, input, files));
  const isEmpty = ({ name, routes }: RoutedMap): boolean => routes.length === 0 && input.routing.maps.get(name)?.allowEmpty !== true;
  const maps = all.filter((map) => !isEmpty(map));
  const identities = await identitiesOf(maps, input.content);
  const held = await mapContents(contentsOf(maps, identities), input);
  // In one order, the files', whatever is held is charged and each finding is given.
  const inOrder = maps
    .flatMap(({ name, routes }) => routes.map((route) => ({ name, route })))
    .sort((a, b) => a.route.place - b.route.place)
    .map(({ name, route }) => ({ name, result: resultOf(name, route, identities, held) }));
  const defects = inOrder.flatMap(({ name, result: { route: { file }, mapped } }) => ('failure' in mapped ? [{ map: name, file, failure: mapped.failure }] : []));
  const resultsOf = Map.groupBy(inOrder, ({ name }) => name);
  const results = maps.map((map) => ({ ...map, results: (resultsOf.get(map.name) ?? []).map(({ result }) => result) }));
  return {
    staged: new Map(results.map(({ name, map, results: own, dropped }) => [name, {
      relations: relationsOf(name, map, own),
      examined: own.filter(({ mapped }) => 'rows' in mapped).length,
      dropped,
    }])),
    refused: new Map(all.filter(isEmpty).map((map) => [map.name, { code: 'CONFIG_INVALID', message: emptyMessage(map) }])),
    noRows: noRowsFindings(defects),
    inertGlobs: mapGlobInertFindings(files.map(({ path }) => path), input.maps.map(({ name }) => name), input.routing),
  };
}
