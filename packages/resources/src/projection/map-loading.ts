/**
 * Reaches the maps and reduces of a run, each from its config: its `module` is read as git content, and what that
 * declares is had by compiling and running it once, or, a map's, from the store.
 */

import { readParameters } from '@vibe-agent-toolkit/schema/module-parameters';
import { countWork, everywhere, mapWithConcurrency, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { GIT_NO_ANSWER_CODE, gitFindRoot, gitLinksCheckedOutAsFiles } from '@vibe-agent-toolkit/utils/git';
import { pathPresent, resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { type ModuleFiles, repositoryFiles } from '../modules/files.js';
import type { MadeBy, RunModuleJob } from '../modules/jobs.js';
import { loadMap, type LoadedMap, loadReduce, type ModuleRefusal } from '../modules/load-map.js';
import { SearchParametersSchema, TEXT_SEARCH, textSearchModule } from '../modules/text-search.js';
import type { MapConfig, ReduceConfig } from '../schemas/project-config.js';

import { type FilePlace, listedGitContentHolds, snapshotGitContentHolds } from './crawl-source.js';
import { resolveRootPath, type RunRoot, runRootOf } from './identity.js';
import { digestOf } from './map-declaration-subject.js';
import { type MapStore, readingOnce, storedDeclarations } from './map-declarations.js';
import type { ReachedReduce } from './reduce-in-a-run.js';
import { decideFile, isWithheld } from './router.js';
import { once } from './row-set-consumers.js';
import type { RowSetDigests } from './row-set-id.js';

/** A map or a reduce that cannot be used, in VAT's words and then the module's own. */
export interface MapRefusal {
  readonly code: 'CONFIG_INVALID';
  readonly message: string;
  /** What its modules printed as they loaded. */
  readonly printed: readonly string[];
}

interface RefusedLoad {
  readonly ok: false;
  readonly refusal: MapRefusal;
}

type MapConfigs = Readonly<Record<string, MapConfig>>;
type ReduceConfigs = Readonly<Record<string, ReduceConfig>>;

/**
 * What to refuse the run with when a `module` is no file, whether a statement reaches its map or reduce or not.
 *
 * @param configDir - The directory of the config file that declares them
 */
export function absentModule({ maps = {}, reduces = {} }: { readonly maps?: MapConfigs | undefined; readonly reduces?: ReduceConfigs | undefined }, configDir: string): string | undefined {
  const placed = (block: string, configs: Readonly<Record<string, { readonly module: string }>>): { at: string; module: string }[] => Object.entries(configs).map(([name, { module }]) => ({ at: `resources.${block}.${name}`, module }));
  const named = [...placed('maps', maps), ...placed('reduces', reduces)];
  const absent = named.find(({ module }) => module !== TEXT_SEARCH && !pathPresent(resolveAssetReference(module, configDir), 'entry', everywhere('source'), 'probe'));
  return absent === undefined ? undefined : `${absent.at}.module names no file: ${absent.module}`;
}

/** The repository `root` is in, as typed where the typed path passes its top: `gitFindRoot` goes by where a folder really is. */
function repositoryOf(root: RunRoot): RunRoot {
  return runRootOf(gitFindRoot(root.typed) ?? root.typed);
}

/** A map to load: its module's path among the files it is read from, and the parameters config gives that module. */
interface Wanted {
  readonly name: string;
  readonly module: string;
  readonly given: Readonly<Record<string, unknown>>;
}

/** The text of each search in `maps`, by a path: two slashes together, which no import comes to and no file of the repository has. */
function searchesIn(names: readonly string[], maps: MapConfigs): { readonly pathOf: ReadonlyMap<string, string>; readonly textAt: ReadonlyMap<string, string> } {
  const texts = names.flatMap((name) => {
    const config = maps[name];
    if (config?.module !== TEXT_SEARCH) return [];
    const text = textSearchModule(SearchParametersSchema.parse(config.parameters).patterns);
    return [{ name, path: `${TEXT_SEARCH}//${digestOf(text)}.ts`, text }];
  });
  return { pathOf: new Map(texts.map(({ name, path }) => [name, path])), textAt: new Map(texts.map(({ path, text }) => [path, text])) };
}

/** The files of the repository a project is in, as its modules may read them, each read once, and that repository's own root. */
interface FilesOfModules {
  readonly top: string;
  readonly files: ModuleFiles;
}

/** Where modules are, and whether the run crawls the repository they are in, and so takes a snapshot of it anyhow. */
interface ModulesPlace {
  /** The analysis root. The modules may lie anywhere in the repository it is in. */
  readonly root: RunRoot;
  readonly isCrawled: boolean;
}

/**
 * The one view of those files that a run's maps and reduces share: git is asked when the first module is looked for.
 *
 * @param placeOf - Where the modules are
 * @param fileAt - Where a file really lies ({@link RunContentCache.placeOf}), or `look` from a caller that has no run
 * @returns A function that throws the coded error of git when it gives no answer about them, or whose `files` do
 */
export const filesOfModules = (placeOf: () => ModulesPlace, fileAt: PlaceOfFile): (() => FilesOfModules) => once(() => filesAround(placeOf(), fileAt));

type PlaceOfFile = (absolutePath: string, root: RunRoot) => FilePlace;

function filesAround({ root, isCrawled }: ModulesPlace, fileAt: PlaceOfFile): FilesOfModules {
  const repository = repositoryOf(root);
  const top = repository.real;
  const holds = (isCrawled ? snapshotGitContentHolds : listedGitContentHolds)(top);
  const linksAsFiles = gitLinksCheckedOutAsFiles(top);
  // Whatever stopped git here, a snapshot has the coded error for, and git's own words.
  if (linksAsFiles === null) snapshotGitContentHolds(top);
  if (linksAsFiles === null) throw new VatError(GIT_NO_ANSWER_CODE, 'git did not say which files of the repository are links, so no module can be read.');
  // A link may lead to the project alone, so what is under it is judged as the project's own too.
  const isCredentialFile = (path: string): boolean => {
    const absolute = safePath.join(top, path);
    const place = fileAt(absolute, repository);
    return [repository, root].some((under) => isWithheld(decideFile(absolute, null, under, place)));
  };
  const isListed = (path: string): boolean => holds(safePath.join(top, path));
  return { top, files: readingOnce(repositoryFiles({ root: top, isListed, linksAsFiles, isCredentialFile })) };
}

function refusalOf(kind: MadeBy, name: string, { message, thrown, printed }: ModuleRefusal): MapRefusal {
  const own = thrown === null ? '' : `: ${thrown}`;
  return { code: 'CONFIG_INVALID', message: `The ${kind} \`${name}\` cannot be used. ${message}${own}`, printed };
}

/** The path of a config's `module` among the files of the repository at `top`. */
const modulePathOf = (module: string, top: string, configDir: string): string => safePath.relative(top, resolveAssetReference(module, configDir));

/** What a map declares, and the parameters it is given. */
export type DeclaredMap = Pick<LoadedMap, 'kinds' | 'tables' | 'parameters'>;

/** A map a statement of the run reaches. */
export interface ReachedMap {
  /** Its name in config. */
  readonly name: string;
  readonly map: DeclaredMap;
  /** What identifies its rows, beside each file. */
  readonly digests: RowSetDigests;
  /** Its code, compiled now if the store gave what it declares. */
  readonly load: () => Promise<{ readonly ok: true; readonly map: LoadedMap } | RefusedLoad>;
}

/** Does one thing for each map or reduce after another: each thread that compiles loads TypeScript first, which costs more than compiling them all does. */
export function oneByOne<Each, Answer>(maps: readonly Each[], work: (map: Each) => Promise<Answer>): Promise<Answer[]> {
  return mapWithConcurrency(maps, work, 1);
}

/** Runs one load of a named module, and may tell of it as it starts and of why it is refused as it ends. */
export type LoadingOne = <Answer extends { readonly ok: true } | RefusedLoad>(name: string, load: () => Promise<Answer>) => Promise<Answer>;

/** A load nobody watches. */
export const unwatched: LoadingOne = (_name, load) => load();

interface MapsToLoad {
  /** The names of the maps to load, each a key of {@link maps}. */
  readonly names: readonly string[];
  readonly maps: MapConfigs;
  readonly configDir: string;
  /** {@link filesOfModules} of the run. */
  readonly around: () => FilesOfModules;
  readonly runJob: RunModuleJob;
  /** Where what each module declares is kept, or undefined for a run that keeps nothing. */
  readonly store: MapStore | undefined;
  /** Around each load, one the returned {@link ReachedMap.load} runs later too. */
  readonly loading: LoadingOne;
}

/**
 * Finds what each named map declares: from the store when it holds that for the module's code as it is, else by loading it.
 * One that cannot be used is refused, and the others are still reached.
 *
 * @throws The coded error of git when it gives no answer about the files a module of the project's own is among
 */
export async function loadMaps({ names, maps, configDir, around, runJob, store, loading }: MapsToLoad): Promise<{ readonly loaded: readonly ReachedMap[]; readonly refused: ReadonlyMap<string, MapRefusal> }> {
  const searches = searchesIn(names, maps);
  const files: ModuleFiles = {
    read: (path) => {
      const text = searches.textAt.get(path);
      // A search is no file, so a run of searches alone asks git for none.
      return text === undefined ? around().files.read(path) : { ok: true, text, byteLength: Buffer.byteLength(text) };
    },
  };
  const from = resolveRootPath(configDir);
  const wanted = names.flatMap((name): Wanted[] => {
    const config = maps[name];
    const search = searches.pathOf.get(name);
    if (search !== undefined) return [{ name, module: search, given: {} }];
    return config === undefined ? [] : [{ name, module: modulePathOf(config.module, around().top, from), given: config.parameters ?? {} }];
  });
  const declarations = await storedDeclarations([...new Set(wanted.map(({ module }) => module))], files, store);
  const load = ({ name, module, given }: Wanted, through = files): ReturnType<ReachedMap['load']> => loading(name, async (): ReturnType<ReachedMap['load']> => {
    countWork('map.modulesLoaded', 1);
    const answer = await loadMap({ files: through, runJob }, { module, parameters: given });
    return answer.ok ? answer : { ok: false, refusal: refusalOf('map', name, answer.refusal) };
  });
  const digestsOf = (codeDigest: string, { tables, parameters }: DeclaredMap): RowSetDigests => ({
    codeDigest, tablesDigest: digestOf(tables), parametersDigest: digestOf(parameters), runtimeDigest: store?.runtimeDigest ?? '', mapsBelowDigest: '',
  });
  const reached = await oneByOne(wanted, async (each): Promise<ReachedMap | { readonly name: string; readonly refusal: MapRefusal }> => {
    const { name, module, given } = each;
    const stored = declarations.served(module);
    const read = stored === undefined ? undefined : readParameters(stored.declared.parameters, given);
    // Parameters that do not fit are refused by the load itself, in its own words.
    if (stored !== undefined && read?.ok === true) {
      const map = { kinds: stored.declared.kinds, tables: stored.declared.tables, parameters: read.parameters };
      return { name, map, digests: digestsOf(stored.codeDigest, map), load: () => load(each) };
    }
    const { loaded, codeDigest } = await declarations.load(module, (through) => load(each, through));
    if (!loaded.ok) return { name, refusal: loaded.refusal };
    const { map } = loaded;
    return { name, map, digests: digestsOf(codeDigest, map), load: () => Promise.resolve(loaded) };
  });
  await declarations.settle();
  return {
    loaded: reached.filter((each): each is ReachedMap => 'load' in each),
    refused: new Map(reached.flatMap((each) => ('refusal' in each ? [[each.name, each.refusal] as const] : []))),
  };
}

/** What is wrong with the lists config has statements for, against those the module asks for. */
function listsProblem(name: string, given: readonly string[], asked: readonly string[]): string | undefined {
  const at = `resources.reduces.${name}.rows`;
  const missing = asked.find((list) => !given.includes(list));
  if (missing !== undefined) return `${at} has no statement for \`${missing}\`, which its module asks for`;
  const unasked = given.find((list) => !asked.includes(list));
  const lists = asked.map((list) => `\`${list}\``).join(', ');
  return unasked === undefined ? undefined : `${at} gives \`${unasked}\`, which its module does not ask for: it asks for ${lists}`;
}

type ReduceAnswer = { readonly ok: true; readonly reached: ReachedReduce } | RefusedLoad;

/**
 * What loads a reduce by its name in `reduces`, or says why it cannot be used. A module that several import is read once.
 *
 * @returns A function that throws the coded error of git when it gives no answer about the files the modules are among
 */
export function reduceLoader({ reduces, configDir, around, runJob }: Omit<MapsToLoad, 'maps' | 'names' | 'store' | 'loading'> & { readonly reduces: ReduceConfigs }): (name: string) => Promise<ReduceAnswer> {
  const at = resolveRootPath(configDir);
  return async (name) => {
    const config = reduces[name];
    if (config === undefined) throw new Error(`No reduce is named ${name}`);
    countWork('reduce.modulesLoaded', 1);
    const { top, files } = around();
    const answer = await loadReduce({ files, runJob }, { module: modulePathOf(config.module, top, at), parameters: config.parameters ?? {} });
    if (!answer.ok) return { ok: false, refusal: refusalOf('reduce', name, answer.refusal) };
    const problem = listsProblem(name, Object.keys(config.rows), Object.keys(answer.reduce.rows));
    if (problem !== undefined) return { ok: false, refusal: { code: 'CONFIG_INVALID', message: `The reduce \`${name}\` cannot be used. ${problem}`, printed: [] } };
    return { ok: true, reached: { name, reduce: answer.reduce, statements: config.rows } };
  };
}
