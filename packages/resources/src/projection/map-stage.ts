/**
 * The maps a run reaches, over the files each one gets: which files (`map-routing.ts`), the row set of each, and what each
 * file came to. The rows are kept as every instance's are, by the row-set stage (`data-stage.ts`): it says which the store
 * holds ({@link MapStage.serve}), and has the rest made, each distinct content once for all its maps of a kind
 * ({@link MapStage.mapRest}). A run with no store holds them in hand, in what the other instances leave of its one cap.
 */

import { basename, extname } from 'node:path';

import { anchoredAt, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { MapKind, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { countWork, FS_CONCURRENCY, mapWithConcurrency, safePath } from '@vibe-agent-toolkit/utils';

import type { ContentKey } from '../content-key.js';
import type { RunModuleJob } from '../modules/jobs.js';
import { type LoadedMap, reads } from '../modules/load-map.js';
import { mapFile, type MapOutcome } from '../modules/map-file.js';

import { BLOB_NOT_TEXT } from './blob-condition-codes.js';
import { contentKeyOf, contentUnder, type DataStageContent, failureOf, gitContentTest, type MapRowSets, type MapRowTarget, type PairFailure, remedyFor } from './data-stage.js';
import { type PlacedPath, type RootedExtents, rootsByExtent } from './extent-roots.js';
import { type MapRefusal, oneByOne, type ReachedMap } from './map-loading.js';
import { keepsText, type MapRelations, mapRoutesSpec, mapTableSpec } from './map-relations.js';
import { type ChosenFiles, GLOB_HINT, type MapCandidate, mapGlobInertFindings, mapGlobKindFindings, type MapsRouting, routeForMap } from './map-routing.js';
import { encodedRows, MAP_INSTANCE, type MapFailureRow, type MapRowRow } from './map-row-sets.js';
import type { QueryProjection } from './query-projection.js';
import { isListedRealization } from './router.js';
import { ROW_SET_INSTANCE_FIELDS, type RowSetId, type RowSetInstanceFields } from './row-set-id.js';
import type { FactStore, MapRowSetsRead, RowSetGroup } from './store.js';
import { isOfWithheldFile } from './withheld-rows.js';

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
  /** Whether what the maps print is kept, which a run for a test shows and every other drops. */
  readonly keepsPrinted: boolean;
}

/** What one map came to. */
export interface StagedMap {
  readonly relations: MapRelations;
  /** How many files it read, with rows or not: those in state `facts`. */
  readonly examined: number;
  /** How many files its config chose and its module takes no kind of, by extension, or by name when it has none. */
  readonly dropped: Readonly<Record<string, number>>;
  /** Whether one of those is a credential file, so that a row of the map's may hold part of one. */
  readonly readsCredentials: () => boolean;
}

export interface MapStageResult {
  readonly staged: ReadonlyMap<string, StagedMap>;
  /** The maps no file reached, and those whose code could not be loaded after all, each with why. */
  readonly refused: ReadonlyMap<string, { readonly code: 'CONFIG_INVALID'; readonly message: string }>;
  /** A `MAP_FILE_NO_ROWS` for each file and code, in the order of the files. */
  readonly noRows: readonly ValidationIssue[];
  /** A `MAP_GLOB_INERT` for each glob that matches no file, and a `MAP_GLOB_KIND_MISMATCH` for each whose files its map all skips. */
  readonly globFindings: readonly ValidationIssue[];
  /** What the maps printed, by file, if it was to be kept; and what a module that would not load did. */
  readonly printed: readonly string[];
}

interface MappedFile extends MapCandidate {
  readonly root: string;
  readonly placed: PlacedPath;
  readonly absolutePath: string;
  readonly realization: MapStageInput['projection']['resourceRealizations'][number];
}
interface Route {
  readonly file: MappedFile;
  /** Its place among all the run's: file by file, and in each file map by map. */
  readonly place: number;
  readonly kind: MapKind;
  /** Why it is kept from the map, in {@link CREDENTIAL_WORDS}, or null when it is not. */
  readonly withheld: keyof typeof CREDENTIAL_WORDS | null;
}
interface RoutedMap {
  readonly reached: ReachedMap;
  readonly routes: readonly Route[];
  /** Those its module takes no kind of. */
  readonly skipped: ChosenFiles['skipped'];
}

interface Failure {
  readonly state: 'defective' | 'refused';
  readonly code: string;
  /** VAT's own words, which quote no value. */
  readonly detail: string;
  /** What the module's own error said, which may quote the file; null when it threw none, or it was not kept. */
  readonly thrown: string | null;
  /** Whether it threw one that was not kept. */
  readonly withheld: boolean;
  readonly fix: string;
}
const ROUTE_AWAY = 'keep it from the map with the map\'s `exclude`, or from every map with resources.unmapped';
const FIX_DEFECTIVE = `fix the map or the file, or ${ROUTE_AWAY}`;
const RUN_AGAIN = 'run again; if it is refused on every run,';
const FIX_REFUSED = `${RUN_AGAIN} have the map do less, or ${ROUTE_AWAY}`;
/** A parsed file is read in the job that maps it, and that may be what was too much. */
const FIX_REFUSED_PARSED = `${RUN_AGAIN} ${ROUTE_AWAY}, split the file, or have the map do less`;
const refusedFix = (kind: MapKind): string => (kind === 'raw' ? FIX_REFUSED : FIX_REFUSED_PARSED);

const CREDENTIAL_WORDS = {
  'keeps text': 'and a column of the map keeps free text',
  'not raw': 'whose files reach a map only as `raw`, and the map does not list it',
} as const;
const credentialFile = (why: keyof typeof CREDENTIAL_WORDS): Failure => ({
  state: 'refused', code: 'MAP_CREDENTIAL_FILE', thrown: null, withheld: false, fix: ROUTE_AWAY,
  detail: `its name is on the list of credential files, ${CREDENTIAL_WORDS[why]}`,
});

const unread = (failure: PairFailure): Failure => ({ state: failure.state, code: failure.code, detail: failure.detail, thrown: null, withheld: false, fix: remedyFor(failure, ROUTE_AWAY) });

/** The git content of the run, in the projection's order. */
function gitContentFiles({ projection, gitContentPaths, content }: MapStageInput): MappedFile[] {
  const rootOf = rootsByExtent(projection);
  const isGitContent = gitContentTest(gitContentPaths);
  return projection.resourceRealizations.flatMap((realization) => {
    // A submodule is one name of git's and no file.
    if (realization.contentState === 'none') return [];
    const root = rootOf(realization.extentId);
    const { path, mime } = realization;
    if (!isGitContent(root, path)) return [];
    const absolutePath = safePath.join(root.real, path);
    const isListed = (): boolean => isListedRealization(realization, absolutePath, root, () => content.placeOf(absolutePath, root));
    return [{ root: root.id, path, mime, isListed, placed: { root, path }, absolutePath, realization }];
  });
}

/** What a dropped file is counted under. */
const extensionOf = (path: string): string => extname(path) || basename(path);

function routed(reached: ReachedMap, at: number, { maps, routing }: MapStageInput, files: readonly MappedFile[]): RoutedMap {
  const { name, map } = reached;
  const takes = { kinds: map.kinds, keepsText: keepsText(map.tables) };
  const routes: Route[] = [];
  const skipped: ChosenFiles['skipped'][number][] = [];
  for (const [index, file] of files.entries()) {
    const answer = routeForMap(file, name, takes, routing);
    if (answer.became === 'dropped') skipped.push({ path: file.path, isListed: file.isListed, takenAs: answer.takenAs });
    else if (answer.became !== 'not chosen') routes.push({ file, place: index * maps.length + at, kind: answer.kind, withheld: answer.became === 'withheld' ? answer.why : null });
  }
  return { reached, routes, skipped };
}

/** How many files a map skips, by {@link extensionOf}. */
function droppedOf({ skipped }: RoutedMap): StagedMap['dropped'] {
  const counts = [...Map.groupBy(skipped, ({ path }) => extensionOf(path))].map(([extension, files]) => [extension, files.length] as const);
  return Object.fromEntries(counts.toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

function emptyMessage(map: RoutedMap): string {
  const { name } = map.reached;
  const counts = Object.entries(droppedOf(map)).map(([extension, count]) => `${extension} (${String(count)})`);
  const why = counts.length === 0 ? 'its `include` matches no git-content file that `exclude` and resources.unmapped leave' : `its module takes no file of the kinds it was given: ${counts.join(', ')}`;
  const hint = counts.length === 0 ? ` ${GLOB_HINT}` : '';
  return `No file reaches the map \`${name}\`: ${why}.${hint} Fix resources.maps.${name}, or set allowEmpty: true on it if it may get none.`;
}

/** The rows one or more maps give of one content: maps with the same code, tables and parameters share them. */
interface RowSet {
  readonly key: ContentKey;
  readonly group: Group;
  /** Those of the same content as `raw`, which take the place of these when its bytes are no text; null where the map lists no `raw`, or these are they. */
  readonly ifNotText: RowSet | null;
  /** Whether a file is routed to it, and does not only fall back on it. */
  isRouted: boolean;
  /** A file that holds the content. */
  readonly absolutePath: string;
  /** That of the first file it is asked for. */
  place: number;
  /** The map of each time it is asked for. */
  readonly askedBy: ReachedMap[];
}
/** The row sets of all maps with the same digests, of one kind, by content key. */
interface Group {
  readonly instance: RowSetInstanceFields;
  readonly variant: MapKind;
  readonly keepsText: boolean;
  readonly rowSets: Map<ContentKey, RowSet>;
}

function rowSetIn(group: Group, key: ContentKey, { file, place }: Route, map: ReachedMap, ifNotText: RowSet | null): RowSet {
  const rowSet = group.rowSets.get(key) ?? { key, group, ifNotText, isRouted: false, absolutePath: file.absolutePath, place, askedBy: [] };
  group.rowSets.set(key, rowSet);
  rowSet.place = Math.min(rowSet.place, place);
  rowSet.askedBy.push(map);
  return rowSet;
}

const idOf = ({ key, group: { instance, variant } }: RowSet): RowSetId => ({ contentKey: key, variant, ...instance });

/** What one map is asked of one file: a row set, or nothing, for the file cannot be read or is kept from it. */
interface Asked {
  readonly name: string;
  readonly route: Route;
  readonly blob: ContentKey | null;
  readonly of: RowSet | { readonly failure: Failure };
}

/** What a map's answer is kept as: a failure the file's own bytes decide, or its rows. */
function failureRow(rowSet: RowSet, { code, detail, thrown }: Failure): MapFailureRow {
  const withheld = thrown !== null && isOfWithheldFile(rowSet.key);
  return { blob: rowSet.key, variant: rowSet.group.variant, code, message: detail, thrown: withheld ? null : thrown, withheld };
}

const storedFailure = ({ code, message, thrown, withheld }: MapFailureRow): Failure => ({ state: 'defective', code, detail: message, thrown, withheld, fix: FIX_DEFECTIVE });

/** Rows in hand, before it is known which the run has room for. `rows` is gone once it is sure to have none. */
interface Given {
  readonly rowSet: RowSet;
  readonly bytes: number;
  rows: readonly MapRowRow[] | undefined;
}

/**
 * Holds the rows of a run with no store, up to a cap, each row set once, in the order of the files that ask for them
 * ({@link RowSet.place}) and not in the order they arrive: from the first that passes the cap on, none is kept, so each run
 * refuses the same ones.
 */
class HeldRows {
  readonly #given: Given[] = [];
  /** Those of {@link #given} that have their rows, by place: the last is the next to go. */
  readonly #inHand: Given[] = [];
  readonly #cap: number;
  /** What the run held before its maps, then with the rows in hand. */
  readonly #before: number;
  #bytes: number;
  /** The first place whose rows are sure to be past the cap. */
  #fullAt = Number.POSITIVE_INFINITY;

  constructor({ held, cap }: Extract<MapRowTarget, { readonly cap: number }>) {
    this.#cap = cap;
    this.#before = held;
    this.#bytes = held;
  }

  take(rowSet: RowSet, rows: readonly MapRowRow[], bytes: number): void {
    const isHeld = rowSet.place < this.#fullAt;
    const given: Given = { rowSet, bytes, rows: isHeld ? rows : undefined };
    this.#given.push(given);
    if (isHeld) {
      this.#bytes += bytes;
      this.#inHand.splice(this.#inHand.findLastIndex((each) => each.rowSet.place < rowSet.place) + 1, 0, given);
    }
    while (this.#bytes > this.#cap && this.#dropLast());
  }

  /** The rows in hand pass the cap, so with whatever comes before them the last of them does: it is let go now. */
  #dropLast(): boolean {
    const last = this.#inHand.pop();
    if (last === undefined) return false;
    last.rows = undefined;
    this.#bytes -= last.bytes;
    this.#fullAt = last.rowSet.place;
    return true;
  }

  /** Each row set taken, with its rows, or why the run has no room for them. */
  settled(): { readonly rowSet: RowSet; readonly of: readonly MapRowRow[] | Failure }[] {
    let before = this.#before;
    return this.#given.toSorted((a, b) => a.rowSet.place - b.rowSet.place).map(({ rowSet, rows, bytes }) => {
      const passed = before;
      before += bytes;
      return { rowSet, of: rows ?? {
        state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', thrown: null, withheld: false, fix: `have the run's maps give fewer rows, or ${ROUTE_AWAY}`,
        detail: `with no store to write to, the run had ${String(passed)} bytes of rows before it, and with this file's ${String(bytes)} they pass the ${String(this.#cap)} it holds`,
      } };
    });
  }
}

type Identity = Awaited<ReturnType<typeof contentKeyOf>>;

/** The key of each file some map is given, read now where the run has not read it yet. */
async function identitiesOf(maps: readonly RoutedMap[], content: DataStageContent): Promise<ReadonlyMap<MappedFile, Identity>> {
  const files = [...new Set(maps.flatMap(({ routes }) => routes.filter(({ withheld }) => withheld === null).map(({ file }) => file)))];
  return new Map(await mapWithConcurrency(files, async (file) => [file, await contentKeyOf({ ...file.realization, placed: file.placed, absolutePath: file.absolutePath }, content)] as const));
}

/** What each map is asked, in the order of the files, and the row sets that takes. */
function askedOf(maps: readonly RoutedMap[], identities: ReadonlyMap<MappedFile, Identity>): Pick<RoutedMaps, 'asked' | 'groups'> {
  const groups = new Map<string, Group>();
  const groupOf = (instance: RowSetInstanceFields, variant: MapKind, tables: TableSpecs): Group => {
    const text = JSON.stringify([variant, ...ROW_SET_INSTANCE_FIELDS.map((field) => instance[field])]);
    const group = groups.get(text) ?? { instance, variant, keepsText: keepsText(tables), rowSets: new Map() };
    groups.set(text, group);
    return group;
  };
  const asked = maps.flatMap(({ reached: map, routes }) => {
    const { name, digests } = map;
    // Found once for the map, not once a file.
    const own = new Map<MapKind, Group>();
    const ownGroup = (kind: MapKind): Group => {
      const group = own.get(kind) ?? groupOf({ instance: MAP_INSTANCE, ...digests }, kind, map.map.tables);
      own.set(kind, group);
      return group;
    };
    const takesRaw = map.map.kinds.raw === true;
    return routes.map((route): Asked => {
      const { file, kind } = route;
      if (route.withheld !== null) return { name, route, blob: file.realization.contentKey, of: { failure: credentialFile(route.withheld) } };
      const identity = identities.get(file);
      if (identity === undefined) throw new Error(`The file ${file.path} was never keyed for a map it was given to.`);
      if ('failure' in identity) return { name, route, blob: null, of: { failure: unread(identity.failure) } };
      const { key } = identity;
      const ifNotText = takesRaw && kind !== 'raw' ? rowSetIn(ownGroup('raw'), key, route, map, null) : null;
      const rowSet = rowSetIn(ownGroup(kind), key, route, map, ifNotText);
      rowSet.isRouted = true;
      return { name, route, blob: key, of: rowSet };
    });
  });
  return { asked: asked.toSorted((a, b) => a.route.place - b.route.place), groups: [...groups.values()] };
}

const WITHHELD = '(withheld: the file is on the list of credential files)';

interface Defect { readonly map: string; readonly file: MappedFile; readonly failure: Failure }

/**
 * What a module's own error said is shown, for it may be all there is to go by. A credential file's is withheld; a file of
 * the same text elsewhere has another key, and shows its own.
 */
function wordsOf({ file, failure }: Defect): string {
  if (failure.thrown === null && !failure.withheld) return failure.detail;
  const isWithheld = failure.withheld || file.isListed();
  const own = isWithheld ? WITHHELD : String(failure.thrown);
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

/** The maps of a run and what each is asked, found once however often the run stages its row sets. */
export interface RoutedMaps {
  readonly input: MapStageInput;
  readonly maps: readonly RoutedMap[];
  readonly asked: readonly Asked[];
  readonly groups: readonly Group[];
  readonly refused: MapStageResult['refused'];
  readonly globFindings: readonly ValidationIssue[];
}

/**
 * Finds the files of every reached map, and the row set of each.
 *
 * @throws The coded error of git when it gives no answer
 */
export async function routeMaps(input: MapStageInput): Promise<RoutedMaps> {
  const files = gitContentFiles(input);
  const all = input.maps.map((reached, at) => routed(reached, at, input, files));
  const isEmpty = ({ reached, routes }: RoutedMap): boolean => routes.length === 0 && input.routing.maps.get(reached.name)?.allowEmpty !== true;
  const maps = all.filter((map) => !isEmpty(map));
  return {
    input,
    maps,
    ...askedOf(maps, await identitiesOf(maps, input.content)),
    refused: new Map(all.filter(isEmpty).map((map) => [map.reached.name, { code: 'CONFIG_INVALID', message: emptyMessage(map) }])),
    globFindings: [
      ...mapGlobInertFindings(files.map(({ path }) => path), input.maps.map(({ name }) => name), input.routing),
      ...maps.flatMap(({ reached: { name, map }, routes, skipped }) => mapGlobKindFindings(name, { taken: routes.map(({ file }) => file.path), skipped }, keepsText(map.tables), input.routing)),
    ],
  };
}

/** How many files are left to one thread before another is started for them, which must load every map's code first. */
const FILES_A_THREAD = 8;

/** What a job made of one row set. A failure `isOfText` when the file's text alone decides it. */
interface Made { readonly rowSet: RowSet; readonly of: { readonly failure: Failure; readonly isOfText: boolean } | { readonly rows: readonly MapRowRow[]; readonly bytes: number } }

function madeOf(rowSet: RowSet, { tables }: LoadedMap, outcome: MapOutcome): Made {
  if (outcome.state === 'facts') return { rowSet, of: { rows: encodedRows(idOf(rowSet), tables, outcome.rows), bytes: outcome.bytes } };
  const { state, code, message, thrown } = outcome;
  return { rowSet, of: { failure: { state, code, detail: message, thrown, withheld: false, fix: state === 'defective' ? FIX_DEFECTIVE : refusedFix(rowSet.group.variant) }, isOfText: state === 'defective' } };
}

/** The maps of a run, in one staging of its row sets. */
export class MapStage implements MapRowSets {
  readonly groups: readonly RowSetGroup[];
  readonly #routed: RoutedMaps;
  /** The row sets the run needs: those files are routed to, then those they turn out to fall back on. */
  readonly #needed: Set<RowSet>;
  /** Those the store did not serve, needed or not: every one, until it is asked. */
  #unserved: ReadonlySet<RowSet>;
  readonly #failures = new Map<RowSet, Failure>();
  /** Without a store: the rows of each row set in state `facts`. */
  readonly #inHand = new Map<RowSet, readonly MapRowRow[]>();
  readonly #unusable = new Map<string, MapRefusal>();
  readonly #printed = new Map<RowSet, readonly string[]>();
  /** Whether rows were refused for want of room in hand. */
  isPastCap = false;

  constructor(routedMaps: RoutedMaps) {
    this.#routed = routedMaps;
    const rowSets = routedMaps.groups.flatMap((group) => [...group.rowSets.values()]);
    this.#needed = new Set(rowSets.filter(({ isRouted }) => isRouted));
    this.#unserved = new Set(rowSets);
    this.groups = routedMaps.groups.map((group) => ({ instance: group.instance, variant: group.variant, contentKeys: [...group.rowSets.keys()] }));
  }

  /** Takes what the store holds. */
  serve(read: readonly MapRowSetsRead[]): number {
    this.#unserved = new Set(this.#routed.groups.flatMap(({ rowSets }, at) => {
      const answer = read[at];
      if (answer === undefined) throw new Error('The store answered for fewer groups of row sets than it was asked for.');
      const rest = answer.missing.flatMap((key) => rowSets.get(key) ?? []);
      for (const failure of answer.failures) {
        const rowSet = rowSets.get(failure.blob);
        if (rowSet !== undefined) this.#fail(rowSet, storedFailure(failure));
      }
      return rest;
    }));
    return this.served().length;
  }

  #fail(rowSet: RowSet, failure: Failure): void {
    this.#failures.set(rowSet, failure);
    const standing = this.#standingFor(rowSet);
    if (standing !== rowSet) this.#needed.add(standing);
  }

  /** The row set that answers for the files routed to `rowSet`: another, once it is known that their bytes are no text. */
  #standingFor(rowSet: RowSet): RowSet {
    return this.#failures.get(rowSet)?.code === BLOB_NOT_TEXT ? rowSet.ifNotText ?? rowSet : rowSet;
  }

  served(): readonly RowSetId[] {
    return [...this.#needed].filter((rowSet) => !this.#unserved.has(rowSet)).map((rowSet) => idOf(rowSet));
  }

  held(): readonly RowSetId[] {
    return [...this.#needed].filter((rowSet) => !this.#failures.has(rowSet)).map((rowSet) => idOf(rowSet));
  }

  async mapRest(target: MapRowTarget): Promise<void> {
    const inHand = 'write' in target ? undefined : new HeldRows(target);
    const loaded = new Map<ReachedMap, LoadedMap>();
    const make = async (left: readonly RowSet[]): Promise<void> => {
      if (left.length === 0) return;
      await this.#load(left, loaded);
      await this.#mapAll(left, loaded, target, inHand);
    };
    const routed = this.#left(new Set());
    await make(routed);
    // Those needed now that a parsed file's bytes turned out to be no text.
    await make(this.#left(new Set(routed)));
    for (const { rowSet, of } of inHand?.settled() ?? []) this.#settle(rowSet, of);
  }

  /** The row sets the run needs and neither the store nor `mapped` has, in the order of the files. */
  #left(mapped: ReadonlySet<RowSet>): readonly RowSet[] {
    return [...this.#needed].filter((rowSet) => this.#unserved.has(rowSet) && !mapped.has(rowSet)).sort((a, b) => a.place - b.place);
  }

  async #mapAll(left: readonly RowSet[], loaded: ReadonlyMap<ReachedMap, LoadedMap>, target: MapRowTarget, inHand: HeldRows | undefined): Promise<void> {
    const byContent = Map.groupBy(left, ({ key, group: { variant } }) => `${variant} ${key}`);
    await mapWithConcurrency([...byContent.values()], async (sharing) => {
      const made = await this.#mapped(sharing, loaded);
      for (const { rowSet, of } of made) {
        if ('failure' in of) this.#fail(rowSet, of.failure);
        else if (inHand === undefined) countWork('map.filesMapped', 1);
        else inHand.take(rowSet, of.rows, of.bytes);
      }
      if ('write' in target) await Promise.all(made.map(({ rowSet, of }) => this.#write(rowSet, of, target.write)));
    }, Math.min(FS_CONCURRENCY, Math.ceil(byContent.size / FILES_A_THREAD)));
  }

  #settle(rowSet: RowSet, of: readonly MapRowRow[] | Failure): void {
    if ('state' in of) {
      this.#failures.set(rowSet, of);
      this.isPastCap = true;
      return;
    }
    this.#inHand.set(rowSet, of);
    countWork('map.filesMapped', 1);
  }

  /** Stores the rows, or a failure the file's text decides: never one of this run's time, memory or thread, nor of a read. */
  async #write(rowSet: RowSet, of: Made['of'], write: Extract<MapRowTarget, { readonly write: unknown }>['write']): Promise<void> {
    if (!('failure' in of)) {
      await write({ id: idOf(rowSet), rows: { mapFailures: [], mapRows: of.rows }, keepsText: rowSet.group.keepsText }, of.bytes);
    } else if (of.isOfText) {
      const row = failureRow(rowSet, of.failure);
      await write({ id: idOf(rowSet), rows: { mapFailures: [row], mapRows: [] }, keepsText: rowSet.group.keepsText }, JSON.stringify(row).length);
    }
  }

  /** The code of each map with a row set to make. One that will not load has no answer at all, whatever the store holds of it. */
  async #load(left: readonly RowSet[], loaded: Map<ReachedMap, LoadedMap>): Promise<void> {
    const asking = new Set(left.flatMap(({ askedBy }) => askedBy));
    await oneByOne([...asking].filter((reached) => !loaded.has(reached) && !this.#unusable.has(reached.name)), async (reached) => {
      const answer = await reached.load();
      if (answer.ok) loaded.set(reached, answer.map);
      else this.#unusable.set(reached.name, answer.refusal);
    });
  }

  /** Maps one content as one kind, once for each of the row sets it is to make. */
  async #mapped(sharing: readonly RowSet[], loaded: ReadonlyMap<ReachedMap, LoadedMap>): Promise<readonly Made[]> {
    const { content, runJob, keepsPrinted } = this.#routed.input;
    const kind = sharing[0]?.group.variant ?? 'raw';
    const jobs = sharing.flatMap((rowSet) => {
      const map = rowSet.askedBy.map((reached) => loaded.get(reached)).find((each) => each !== undefined);
      return map !== undefined && reads(map, kind) ? [{ rowSet, map }] : [];
    });
    const [first] = jobs;
    if (first === undefined) return [];
    const failAll = (failure: PairFailure): Made[] => jobs.map(({ rowSet }) => ({ rowSet, of: { failure: unread(failure), isOfText: false } }));
    try {
      const read = await contentUnder(first.rowSet.key, first.rowSet.absolutePath, content);
      if ('failure' in read) return failAll(read.failure);
      const outcomes = await mapFile(runJob, jobs.map(({ map }) => map), { kind, text: read.keyed.content, byteLength: read.keyed.byteLength }, { keepPrinted: keepsPrinted });
      return jobs.map(({ rowSet, map }, index) => {
        const outcome = outcomes[index] as MapOutcome;
        if (outcome.printed.length > 0) this.#printed.set(rowSet, isOfWithheldFile(rowSet.key) ? [WITHHELD] : outcome.printed);
        return madeOf(rowSet, map, outcome);
      });
    } catch (error) {
      return failAll(failureOf(error));
    }
  }

  /** What each map came to, once the row sets are staged: their rows are read from `store`, or from hand when there is none. */
  result(store: FactStore | undefined): MapStageResult {
    const { maps, asked, refused, globFindings } = this.#routed;
    const usable = asked.filter(({ name }) => !this.#unusable.has(name));
    const askedBy = Map.groupBy(usable, ({ name }) => name);
    const defects = usable.flatMap((each) => {
      const failure = this.#failureOf(each);
      return failure === undefined ? [] : [{ map: each.name, file: each.route.file, failure }];
    });
    return {
      staged: new Map(maps.filter(({ reached: { name } }) => !this.#unusable.has(name)).map((map) => {
        const { reached } = map;
        const own = askedBy.get(reached.name) ?? [];
        const read = own.filter((each) => this.#failureOf(each) === undefined);
        return [reached.name, { relations: this.#relationsOf(reached, own, store), examined: read.length, dropped: droppedOf(map), readsCredentials: () => read.some(({ route: { file } }) => file.isListed()) }];
      })),
      refused: new Map([...refused, ...[...this.#unusable].map(([name, { code, message }]) => [name, { code, message }] as const)]),
      noRows: noRowsFindings(defects),
      globFindings,
      printed: [
        ...[...this.#unusable.values()].flatMap(({ printed }) => printed),
        ...[...this.#printed].toSorted(([a], [b]) => a.place - b.place).flatMap(([, lines]) => lines),
      ],
    };
  }

  #failureOf({ of }: Asked): Failure | undefined {
    return 'failure' in of ? of.failure : this.#failures.get(this.#standingFor(of));
  }

  #relationsOf({ name, digests, map: { tables } }: ReachedMap, asked: readonly Asked[], store: FactStore | undefined): MapRelations {
    return {
      routes: {
        spec: mapRoutesSpec(name),
        rows: asked.map((each) => {
          const { route: { file, kind }, blob, of } = each;
          const failure = this.#failureOf(each);
          return { root: file.root, path: file.path, variant: 'failure' in of ? kind : this.#standingFor(of).group.variant, blob, state: failure?.state ?? 'facts', code: failure?.code ?? null };
        }),
      },
      tables: Object.entries(tables).map(([table, columns]) => mapTableSpec(name, table, columns)),
      rowSets: store === undefined
        ? { rows: [...new Set(asked.flatMap(({ of }) => ('failure' in of ? [] : [this.#standingFor(of)])))].flatMap((rowSet) => this.#inHand.get(rowSet) ?? []) }
        : { stored: { store, instance: { instance: MAP_INSTANCE, ...digests } } },
    };
  }
}
