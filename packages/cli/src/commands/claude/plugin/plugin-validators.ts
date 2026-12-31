/**
 * Build-time validators for plugin declarations.
 *
 * - listPluginDirs: the directories under plugins/, listed once a build.
 * - verifyPluginDirCaseMatch: guards against macOS/Windows case-insensitive FS drift
 *   (plugin: "foo-bar" -> plugins/Foo-Bar/ locally would break on Linux CI).
 * - verifyNoCaseCollidingPluginNames: rejects pairs whose toLowerCase() collides.
 * - parsePluginJsonFiles: parse-only JSON validation of hooks.json + .mcp.json
 *   (deep schema validation is Claude runtime's job).
 * - readAuthorPluginJson: the author's own .claude-plugin/plugin.json, parsed.
 *
 * A declaration mistake refuses `CONFIG_INVALID`; a plugin file that is not JSON
 * refuses `INPUT_UNREADABLE`.
 */

import { SHIPPED_JSON_FILES } from '@vibe-agent-toolkit/claude-marketplace';
import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { classifyFsFault, forEachInOrder, type FsSide, isPathAbsentError, parseShippedJson, safePath } from '@vibe-agent-toolkit/utils';
import { direntKindFollowing, readdir, readTextContentSync } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError } from '../../../utils/command-refusal.js';
import { shippedFile } from '../../../utils/shipped-input.js';
import { readShippedText } from '../../../utils/shipped-text.js';

/**
 * The value `read` returns, or `undefined` when there is nothing at `path`.
 * Any other failure is the input's refusal (`INPUT_UNREADABLE`), never an
 * absence — `existsSync` answers false for an EACCES too.
 */
function unlessAbsentSync<T>(path: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    throw classifyFsFault(error, { side: 'source', origin: 'content', action: 'read the plugin', path });
  }
}

/** {@link unlessAbsentSync} for an async read. */
async function unlessAbsent<T>(path: string, side: FsSide, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    throw classifyFsFault(error, { side, origin: 'content', action: 'read the plugin', path });
  }
}

/** What `parse` makes of the `text` of the file at `path`, refusing text that is not JSON as `INPUT_UNREADABLE` under `label`. */
function parseJsonInput(text: string, path: string, label: string, parse: (text: string) => unknown): unknown {
  try {
    return parse(text);
  } catch (e) {
    const quotable = quotableParserError(e, path);
    throw new CommandRefusalError('INPUT_UNREADABLE', `${label} is not valid JSON: ${quotable.message}`, { cause: quotable });
  }
}

/**
 * The names under `<projectRoot>/plugins/` that are directories, or link to one; none when there is
 * no `plugins/`, as for a plugin assembled from `files:` alone.
 *
 * @throws {FsFaultError} `INPUT_UNREADABLE` when the OS will not list it
 */
export async function listPluginDirs(projectRoot: string): Promise<readonly string[]> {
  const pluginsBase = safePath.join(projectRoot, 'plugins');
  const entries = await unlessAbsent(pluginsBase, 'source', () => readdir(pluginsBase, { withFileTypes: true }));
  if (entries === undefined) return [];

  const kinds = await Promise.all(entries.map((e) => direntKindFollowing(pluginsBase, e, projectRoot)));
  return entries.filter((_, i) => kinds[i] === 'directory').map((e) => e.name);
}

/** Refuse a plugin whose directory, among {@link listPluginDirs}' `dirNames`, is spelled in another case. */
export function verifyPluginDirCaseMatch(dirNames: readonly string[], pluginName: string): void {
  const matchInsensitive = dirNames.find((name) => name.toLowerCase() === pluginName.toLowerCase());
  if (matchInsensitive !== undefined && matchInsensitive !== pluginName) {
    throw new CommandRefusalError(
      'CONFIG_INVALID',
      `Plugin "${pluginName}" declared in config, but on-disk directory is "plugins/${matchInsensitive}/". ` +
        `Names must match exactly (case-sensitive). This check catches macOS/Windows case-insensitive FS drift ` +
        `that would break on Linux CI. Rename the directory or the config entry to match.`,
    );
  }
}

export function verifyNoCaseCollidingPluginNames(names: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const name of names) {
    const key = name.toLowerCase();
    const prior = seen.get(key);
    if (prior === name) {
      throw new CommandRefusalError(
        'CONFIG_INVALID',
        `Plugin name "${name}" is declared more than once across marketplaces. ` +
          `Plugin names must be globally unique within a repo; rename one.`,
      );
    }
    if (prior && prior !== name) {
      throw new CommandRefusalError(
        'CONFIG_INVALID',
        `Plugin names "${prior}" and "${name}" differ only in case. ` +
          `They would collide on case-insensitive filesystems; rename one.`,
      );
    }
    seen.set(key, name);
  }
}

/**
 * The author-supplied `.claude-plugin/plugin.json` in a plugin source dir, or
 * `undefined` when there is none. In any encoding: the build writes the merged one itself.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` when it cannot be read or is not JSON
 */
export function readAuthorPluginJson(
  pluginSourceDir: string,
  projectRoot: string,
): (Record<string, unknown> & { version?: string }) | undefined {
  const path = safePath.join(pluginSourceDir, '.claude-plugin', 'plugin.json');
  const content = unlessAbsentSync(path, () => readTextContentSync(shippedFile({ path, projectRoot, namedBy: 'fixed' })));
  return content === undefined
    ? undefined
    : parseJsonInput(content.text, path, 'Author .claude-plugin/plugin.json', JSON.parse) as Record<string, unknown>;
}

/**
 * Refuse a plugin whose `hooks/hooks.json` or `.mcp.json` Claude would not load.
 *
 * @param side - `source` for the plugin as authored, `destination` for the one this run built
 * @param labelOf - What the refusal calls the file
 */
export async function parsePluginJsonFiles(pluginDir: string, side: FsSide, labelOf: (file: string) => string): Promise<void> {
  await forEachInOrder(SHIPPED_JSON_FILES, async (file) => {
    const path = safePath.join(pluginDir, file);
    const raw = await unlessAbsent(path, side, () => readShippedText(path));
    if (raw !== undefined) parseJsonInput(raw, path, labelOf(file), (text) => parseShippedJson(text, 'claude-refuses-a-mark'));
  });
}
