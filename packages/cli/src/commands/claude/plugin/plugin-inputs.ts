/** The files a marketplace ships because its config names them, or because they have a default name. */

import { getPluginSourceDir } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudeMarketplaceConfig } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';

import { assertAllMayShip } from '../../../utils/shipped-input.js';
import { isFilePath } from '../marketplace/license-utils.js';

import { resolvePluginChangelogPath } from './plugin-changelog.js';

type NamedFiles = Pick<ClaudeMarketplaceConfig, 'publish' | 'plugins'>;

function* filesOf(configDir: string, { publish, plugins }: NamedFiles): Iterable<string> {
  for (const plugin of plugins) {
    if (plugin.externalSource !== undefined) continue;
    const folder = getPluginSourceDir(configDir, plugin);
    yield folder;
    yield safePath.join(folder, '.claude-plugin/plugin.json');
    const changelog = resolvePluginChangelogPath(folder, plugin, configDir);
    if (changelog !== undefined) yield changelog;
    for (const { source } of plugin.files ?? []) yield safePath.resolve(configDir, source);
  }
  yield safePath.join(configDir, 'LICENSE');
  yield safePath.resolve(configDir, publish?.readme ?? 'README.md');
  yield safePath.resolve(configDir, publish?.changelog ?? 'CHANGELOG.md');
  if (publish?.license !== undefined && isFilePath(publish.license)) yield safePath.resolve(configDir, publish.license);
}

/**
 * Refuse marketplaces that would ship a file or folder which may not: asked by the build before it copies any, and by
 * `vat validate`. Their skills are asked about where they are packaged, and a link inside a plugin's folder where that is copied.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE`, naming every one
 */
export function assertMarketplacesMayShip(configDir: string, marketplaces: readonly NamedFiles[]): void {
  assertAllMayShip(marketplaces.flatMap((marketplace) => [...filesOf(configDir, marketplace)]), configDir);
}
