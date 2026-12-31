/**
 * Settings reader — discover and read Claude settings files in precedence order.
 *
 * Precedence (highest → lowest):
 * 1. managed (system-wide, IT admin)
 * 2. project-local (<projectDir>/.claude/settings.local.json)
 * 3. project (<projectDir>/.claude/settings.json)
 * 4. user (`getClaudeUserPaths().userSettingsPath` — honours `CLAUDE_CONFIG_DIR`)
 */

import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { CLAUDE_USER_STATE_UNREADABLE_CODE } from '@vibe-agent-toolkit/schema';
import { classifyFsFault, everyInOrder, isPathAbsentError, VatError } from '@vibe-agent-toolkit/utils';

import { type InputPurpose, readNamedText, readTreeText } from '../input-reads.js';
import { getClaudeProjectPaths, getClaudeUserPaths } from '../paths/claude-paths.js';
import { getManagedSettingsCandidatePaths } from '../paths/managed-settings-path.js';
import {
  ManagedSettingsSchema,
  ProjectSettingsSchema,
  UserSettingsSchema,
} from '../schemas/settings.js';
import type { SettingsLevel } from '../types.js';

import { mergeSettingsLayers } from './settings-merger.js';
import type { EffectiveSettings, SettingsLayer } from './settings-merger.js';



export interface ReadSettingsOptions {
  /** For discovering .claude/settings.json */
  projectDir?: string | undefined;
  /** Explicit override — use this file instead of the system managed-settings path */
  settingsFile?: string | undefined;
}

/**
 * Only an ABSENT file is no layer. One the OS refuses is present and unread, so
 * skipping it would let the run answer as if that layer said nothing: it is a
 * classified fault on the settings file, an input this audit reads (`source`,
 * origin `config`).
 *
 * @throws FsFaultError for a file the OS refuses; VatError {@link CLAUDE_USER_STATE_UNREADABLE_CODE}
 *   for one that is not JSON, naming the file
 */
async function tryReadJson(filePath: string, read: () => Promise<string>): Promise<unknown> {
  let content: string;
  try {
    content = await read();
  } catch (err) {
    if (isPathAbsentError(err)) return null;
    throw classifyFsFault(err, { side: 'source', origin: 'config', action: 'read a settings file', path: filePath });
  }
  try {
    return JSON.parse(content) as unknown;
  } catch (err) {
    const quotable = quotableParserError(err, filePath);
    throw new VatError(CLAUDE_USER_STATE_UNREADABLE_CODE, `Failed to parse settings file ${filePath}: ${String(quotable)}`, { cause: quotable });
  }
}

function selectSettingsSchema(level: SettingsLevel) {
  if (level === 'managed') return ManagedSettingsSchema;
  if (level === 'project' || level === 'project-local') return ProjectSettingsSchema;
  return UserSettingsSchema;
}

async function tryReadLayer(
  filePath: string,
  level: SettingsLevel,
  read: () => Promise<string>,
): Promise<SettingsLayer | null> {
  const raw = await tryReadJson(filePath, read);
  if (raw === null) return null;

  const schema = selectSettingsSchema(level);
  const result = schema.safeParse(raw);

  if (!result.success) {
    throw new VatError(
      CLAUDE_USER_STATE_UNREADABLE_CODE,
      `Invalid settings file ${filePath}: ${JSON.stringify(result.error.issues)}`
    );
  }

  return {
    level,
    file: filePath,
    settings: result.data,
  };
}

/** A layer where Claude looks for it, which nobody named: a pipe there is refused, not waited on. */
function tryReadFoundLayer(filePath: string, level: SettingsLevel, purpose: InputPurpose): Promise<SettingsLayer | null> {
  return tryReadLayer(filePath, level, () => readTreeText(purpose, filePath));
}

async function tryAddLayer(
  layers: SettingsLayer[],
  filePath: string,
  level: SettingsLevel,
  purpose: InputPurpose,
): Promise<void> {
  const layer = await tryReadFoundLayer(filePath, level, purpose);
  if (layer !== null) layers.push(layer);
}

async function readManagedLayer(options: ReadSettingsOptions): Promise<SettingsLayer | null> {
  const { settingsFile } = options;
  if (settingsFile) {
    // The operator's file stands in for the managed one, wherever it is, and may be a pipe.
    return tryReadLayer(settingsFile, 'managed', () => readNamedText(settingsFile));
  }
  let found: SettingsLayer | null = null;
  // In order: the first candidate present wins, and an unreadable one refuses before any later one is read.
  await everyInOrder(getManagedSettingsCandidatePaths(), async (candidate) => {
    found = await tryReadFoundLayer(candidate, 'managed', 'claudeSettings');
    return found === null;
  });
  return found;
}

/**
 * Read all available settings layers in precedence order (highest first).
 * Skips files that don't exist. Throws a classified filesystem fault for a file the
 * OS refuses, and {@link CLAUDE_USER_STATE_UNREADABLE_CODE} for one that does not
 * parse or fails its schema.
 */
export async function readSettingsLayers(
  options: ReadSettingsOptions = {}
): Promise<SettingsLayer[]> {
  const layers: SettingsLayer[] = [];

  // 1. Managed settings (or explicit override)
  const managedLayer = await readManagedLayer(options);
  if (managedLayer !== null) layers.push(managedLayer);

  // 2 & 3. Project settings (local overrides base)
  if (options.projectDir) {
    const { projectSettingsLocalPath, projectSettingsPath } = getClaudeProjectPaths(options.projectDir);
    await tryAddLayer(layers, projectSettingsLocalPath, 'project-local', 'operatorPath');
    await tryAddLayer(layers, projectSettingsPath, 'project', 'operatorPath');
  }

  // 4. User settings
  await tryAddLayer(layers, getClaudeUserPaths().userSettingsPath, 'user', 'claudeSettings');

  return layers;
}

/**
 * Convenience: read all layers and merge into EffectiveSettings.
 */
export async function readEffectiveSettings(
  options: ReadSettingsOptions = {}
): Promise<EffectiveSettings> {
  const layers = await readSettingsLayers(options);
  return mergeSettingsLayers(layers);
}

export {type EffectiveSettings, type SettingsLayer} from './settings-merger.js';
