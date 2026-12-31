/** The author's files a marketplace ships: those its config names, those with a default name, and its plugins' folders. */

import { getPluginSourceDir, listPluginSourceSkillDirs } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudeMarketplaceConfig } from '@vibe-agent-toolkit/resources';
import { forEachInOrder, safePath } from '@vibe-agent-toolkit/utils';

import { refuseForAll, type ShippedInput, shippingRefusals } from '../../../utils/shipped-input.js';
import { isFilePath } from '../marketplace/license-utils.js';

import { resolvePluginChangelogPath } from './plugin-changelog.js';
import { planPluginCopy, type PluginCopyPlan, PluginSymlinkRefusedError } from './tree-copy.js';

type NamedFiles = Pick<ClaudeMarketplaceConfig, 'publish' | 'plugins'>;

function filesOf(projectRoot: string, { publish, plugins }: NamedFiles): ShippedInput[] {
  const files: ShippedInput[] = [];
  const add = (namedBy: ShippedInput['namedBy'], ...paths: string[]): void => { for (const path of paths) files.push({ path, projectRoot, namedBy }); };
  for (const plugin of plugins) {
    if (plugin.externalSource !== undefined) continue;
    const folder = getPluginSourceDir(projectRoot, plugin);
    add('source', folder);
    add('fixed', safePath.join(folder, '.claude-plugin/plugin.json'));
    const changelog = resolvePluginChangelogPath(folder, plugin, projectRoot);
    if (changelog !== undefined) add(plugin.changelog ? 'config' : 'fixed', changelog);
    add('config', ...(plugin.files ?? []).map(({ source }) => safePath.resolve(projectRoot, source)));
  }
  add('fixed', safePath.join(projectRoot, 'LICENSE'));
  for (const [named, byDefault] of [[publish?.readme, 'README.md'], [publish?.changelog, 'CHANGELOG.md']] as const) add(named ? 'config' : 'fixed', safePath.resolve(projectRoot, named ?? byDefault));
  if (publish?.license !== undefined && isFilePath(publish.license)) add('config', safePath.resolve(projectRoot, publish.license));
  return files;
}

/**
 * Refuse marketplaces whose config names a file or folder which may not ship: what `vat validate` asks. It does not look
 * inside a plugin's folder.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE`, naming every one
 */
export function assertMarketplacesMayShip(projectRoot: string, marketplaces: readonly NamedFiles[]): void {
  refuseForAll(shippingRefusals(marketplaces.flatMap((marketplace) => filesOf(projectRoot, marketplace))).values());
}

/** What a build found in a plugin's folder. */
export interface PlannedPlugin {
  /** Its own skills' directories, relative to `skills/`: packaged or taken from the pool, never copied as they stand. */
  readonly skillDirs: readonly string[];
  readonly copy: PluginCopyPlan;
}

/**
 * What each plugin's folder ships, by plugin name, asked before the build writes anything.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE`, naming every file, folder and link of these marketplaces which may
 *   not ship; {@link PluginSymlinkRefusedError} when one plugin's links are all there is to name
 */
export async function planPlugins(projectRoot: string, marketplaces: readonly NamedFiles[], warn: (message: string) => void): Promise<ReadonlyMap<string, PlannedPlugin>> {
  const refused = shippingRefusals(marketplaces.flatMap((marketplace) => filesOf(projectRoot, marketplace)));
  const planned = new Map<string, PlannedPlugin>();
  const badLinks: PluginSymlinkRefusedError[] = [];
  // In order: a folder the system will not list is named deterministically.
  await forEachInOrder(marketplaces.flatMap(({ plugins }) => plugins), async (plugin) => {
    const sourceDir = getPluginSourceDir(projectRoot, plugin);
    if (plugin.externalSource !== undefined || refused.has(sourceDir)) return;
    const skillDirs = listPluginSourceSkillDirs(sourceDir);
    const copy = await planPluginCopy({ sourceDir, projectRoot, excludeSkillDirs: skillDirs, exclude: plugin.exclude ?? [], warn });
    for (const [path, line] of copy.refused) if (!refused.has(path)) refused.set(path, line);
    // One line a file: a link named above is not named again as one that leaves the folder.
    const unnamed = (copy.badLinks?.refused ?? []).filter(({ path }) => !refused.has(safePath.join(sourceDir, path)));
    if (unnamed.length > 0) badLinks.push(new PluginSymlinkRefusedError(unnamed));
    planned.set(plugin.name, { skillDirs, copy });
  });
  const [first, ...others] = badLinks;
  if (first !== undefined && others.length === 0 && refused.size === 0) throw first;
  refuseForAll([...refused.values(), ...badLinks.map(({ message }) => message)]);
  return planned;
}
