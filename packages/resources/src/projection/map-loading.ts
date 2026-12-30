/**
 * Reaches the maps of a run, each from its config: `resources.maps.<map>.module` is read as git content, and what it
 * declares is had from the store, or by compiling and running it once.
 */

import { readParameters } from '@vibe-agent-toolkit/schema/module-parameters';
import { countWork, everywhere, mapWithConcurrency, relativeEscapesRoot, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { GIT_NO_ANSWER_CODE, gitFindRoot, gitLinksCheckedOutAsFiles } from '@vibe-agent-toolkit/utils/git';
import { pathPresent, resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { type ModuleFiles, repositoryFiles } from '../modules/files.js';
import type { RunModuleJob } from '../modules/jobs.js';
import { loadMap, type LoadedMap, type ModuleRefusal } from '../modules/load-map.js';
import { SearchParametersSchema, TEXT_SEARCH, textSearchModule } from '../modules/text-search.js';
import type { MapConfig } from '../schemas/project-config.js';

import { snapshotGitContentMembers } from './crawl-source.js';
import { credentialFileOf } from './data-credential-files.js';
import { resolveRootPath, type RunRoot, runRootOf } from './identity.js';
import { digestOf } from './map-declaration-subject.js';
import { type MapStore, readingOnce, storedDeclarations } from './map-declarations.js';
import { once } from './row-set-consumers.js';
import type { RowSetDigests } from './row-set-id.js';

/** A map that cannot be used, in VAT's words and then the module's own. */
export interface MapRefusal {
  readonly code: 'CONFIG_INVALID';
  readonly message: string;
  /** What its modules printed as they loaded. */
  readonly printed: readonly string[];
}

type MapConfigs = Readonly<Record<string, MapConfig>>;

/**
 * What to refuse the run with when a map's `module` is no file, whether a statement reaches the map or not.
 *
 * @param configDir - The directory of the config file that declares the maps
 */
export function absentMapModule(maps: MapConfigs, configDir: string): string | undefined {
  const absent = Object.entries(maps).find(([, { module }]) => module !== TEXT_SEARCH && !pathPresent(resolveAssetReference(module, configDir), 'entry', everywhere('source'), 'probe'));
  return absent === undefined ? undefined : `resources.maps.${absent[0]}.module names no file: ${absent[1].module}`;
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

/** The files of the repository `root` is in, as a module may read them, and that repository's own root. */
function filesAround(root: RunRoot): { readonly top: string; readonly files: ModuleFiles } {
  const repository = repositoryOf(root);
  const top = repository.real;
  const { files, symlinks } = snapshotGitContentMembers(top);
  const linksAsFiles = gitLinksCheckedOutAsFiles(top);
  if (linksAsFiles === null) throw new VatError(GIT_NO_ANSWER_CODE, 'git did not say which files of the repository are links, so no map\'s module can be read.');
  // A link may lead to the project alone, so what is under it is judged as the project's own too.
  const isCredentialFile = (path: string): boolean => {
    const own = safePath.relative(root.real, safePath.join(top, path));
    return credentialFileOf({ root: repository, path }) !== undefined || (!relativeEscapesRoot(own) && credentialFileOf({ root, path: own }) !== undefined);
  };
  const listed = new Set([...files, ...symlinks].map((path) => safePath.relative(top, path)));
  return { top, files: repositoryFiles({ root: top, listed, linksAsFiles, isCredentialFile }) };
}

function refusalOf(name: string, { message, thrown, printed }: ModuleRefusal): MapRefusal {
  const own = thrown === null ? '' : `: ${thrown}`;
  return { code: 'CONFIG_INVALID', message: `The map \`${name}\` cannot be used. ${message}${own}`, printed };
}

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
  readonly load: () => Promise<{ readonly ok: true; readonly map: LoadedMap } | { readonly ok: false; readonly refusal: MapRefusal }>;
}

/** Does one thing for each map after another: each thread that compiles loads TypeScript first, which costs more than compiling them all does. */
export function oneByOne<Each, Answer>(maps: readonly Each[], work: (map: Each) => Promise<Answer>): Promise<Answer[]> {
  return mapWithConcurrency(maps, work, 1);
}

interface MapsToLoad {
  /** The names of the maps to load, each a key of {@link maps}. */
  readonly names: readonly string[];
  readonly maps: MapConfigs;
  readonly configDir: string;
  /** The analysis root. The modules may lie anywhere in the repository it is in. */
  readonly root: RunRoot;
  readonly runJob: RunModuleJob;
  /** Where what each module declares is kept, or undefined for a run that keeps nothing. */
  readonly store: MapStore | undefined;
}

/**
 * Finds what each named map declares: from the store when it holds that for the module's code as it is, else by loading it.
 * One that cannot be used is refused, and the others are still reached.
 *
 * @throws The coded error of git when it gives no answer about the files a module of the project's own is among
 */
export async function loadMaps({ names, maps, configDir, root, runJob, store }: MapsToLoad): Promise<{ readonly loaded: readonly ReachedMap[]; readonly refused: ReadonlyMap<string, MapRefusal> }> {
  const searches = searchesIn(names, maps);
  // Asked for by the first module of the project's own: a search is no file, so a run of searches alone lists none here.
  const around = once(() => filesAround(root));
  const files = readingOnce({
    read: (path) => {
      const text = searches.textAt.get(path);
      return text === undefined ? around().files.read(path) : { ok: true, text, byteLength: Buffer.byteLength(text) };
    },
  });
  const from = resolveRootPath(configDir);
  const wanted = names.flatMap((name): Wanted[] => {
    const config = maps[name];
    const search = searches.pathOf.get(name);
    if (search !== undefined) return [{ name, module: search, given: {} }];
    return config === undefined ? [] : [{ name, module: safePath.relative(around().top, resolveAssetReference(config.module, from)), given: config.parameters ?? {} }];
  });
  const declarations = await storedDeclarations([...new Set(wanted.map(({ module }) => module))], files, store);
  const load = async ({ name, module, given }: Wanted, through = files): ReturnType<ReachedMap['load']> => {
    countWork('map.modulesLoaded', 1);
    const answer = await loadMap({ files: through, runJob }, { module, parameters: given });
    return answer.ok ? answer : { ok: false, refusal: refusalOf(name, answer.refusal) };
  };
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
