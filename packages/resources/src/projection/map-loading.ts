/** Loads the maps a run reaches, each from its config: `resources.maps.<map>.module` read as git content, then run once. */

import { countWork, everywhere, relativeEscapesRoot, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { GIT_NO_ANSWER_CODE, gitFindRoot, gitLinksCheckedOutAsFiles } from '@vibe-agent-toolkit/utils/git';
import { pathPresent, resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { type ModuleFiles, repositoryFiles } from '../modules/files.js';
import type { RunModuleJob } from '../modules/jobs.js';
import { loadMap, type ModuleRefusal } from '../modules/load-map.js';
import type { MapConfig } from '../schemas/project-config.js';

import { snapshotGitContentMembers } from './crawl-source.js';
import { credentialFileOf } from './data-credential-files.js';
import { resolveRootPath, type RunRoot, runRootOf } from './identity.js';
import type { ReachedMap } from './map-stage.js';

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
  const absent = Object.entries(maps).find(([, { module }]) => !pathPresent(resolveAssetReference(module, configDir), 'entry', everywhere('source'), 'probe'));
  return absent === undefined ? undefined : `resources.maps.${absent[0]}.module names no file: ${absent[1].module}`;
}

/** The repository `root` is in, as typed where the typed path passes its top: `gitFindRoot` goes by where a folder really is. */
function repositoryOf(root: RunRoot): RunRoot {
  return runRootOf(gitFindRoot(root.typed) ?? root.typed);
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

interface MapsToLoad {
  /** The names of the maps to load, each a key of {@link maps}. */
  readonly names: readonly string[];
  readonly maps: MapConfigs;
  readonly configDir: string;
  /** The analysis root. The modules may lie anywhere in the repository it is in. */
  readonly root: RunRoot;
  readonly runJob: RunModuleJob;
}

/**
 * Loads each named map. One that cannot be used is refused, and the others still load.
 *
 * @throws The coded error of git when it gives no answer: outside a repository no map can be loaded
 */
export async function loadMaps({ names, maps, configDir, root, runJob }: MapsToLoad): Promise<{ readonly loaded: readonly ReachedMap[]; readonly refused: ReadonlyMap<string, MapRefusal> }> {
  const { top, files } = filesAround(root);
  const from = resolveRootPath(configDir);
  const loads = await Promise.all(names.flatMap((name) => {
    const config = maps[name];
    if (config === undefined) return [];
    const module = safePath.relative(top, resolveAssetReference(config.module, from));
    return [loadMap({ files, runJob }, { module, parameters: config.parameters ?? {} }).then((load) => ({ name, load }))];
  }));
  countWork('map.modulesLoaded', loads.length);
  return {
    loaded: loads.flatMap(({ name, load }) => (load.ok ? [{ name, map: load.map }] : [])),
    refused: new Map(loads.flatMap(({ name, load }) => (load.ok ? [] : [[name, refusalOf(name, load.refusal)] as const]))),
  };
}
