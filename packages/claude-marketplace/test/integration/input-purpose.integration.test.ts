/**
 * Whose file each read says it is: Claude's own, or one the operator gave. The place counters cannot tell the
 * two apart, so the purposes are taken where they are stated.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import type * as Io from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { extractClaudeInstallInventory } from '../../src/inventory/extract-install.js';
import { extractClaudeMarketplaceInventory } from '../../src/inventory/extract-marketplace.js';
import { NO_GIT_TRACKER } from '../../src/inventory/extract-skill.js';
import { getSettingsFileFields, resolveSettingsPaths, validateSettingsFile } from '../../src/settings/settings-auditor.js';
import { readSettingsLayers } from '../../src/settings/settings-reader.js';

const stated = vi.hoisted(() => [] as { purpose: string; path: string }[]);
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const real = await importOriginal<typeof Io>();
  // The package's own assets are neither's.
  const outside = Object.fromEntries(Object.entries(real.outside).map(([name, call]) => [name, (...given: unknown[]): unknown => {
    if (given[0] !== 'vatAsset') stated.push({ purpose: String(given[0]), path: String(given[1]) });
    return Reflect.apply(call, undefined, given);
  }]));
  return { ...real, outside };
});
vi.mock('../../src/paths/managed-settings-path.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getManagedSettingsCandidatePaths: () => [`${process.env['CLAUDE_CONFIG_DIR'] ?? ''}/managed.json`],
}));

const scratch = tempDirTracker('input-purpose-');
let root: string;
const at = (...names: string[]): string => safePath.join(root, ...names);

beforeEach(() => {
  root = scratch.create();
  vi.stubEnv('CLAUDE_CONFIG_DIR', at('claude'));
  stated.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  scratch.cleanupAll();
});

/** `<purpose> <path in the scratch directory>` of each, once, sorted. */
const said = (): string[] => [...new Set(stated.map(({ purpose, path }) => `${purpose} ${safePath.relative(root, path)}`))].toSorted((a, b) => a.localeCompare(b));

describe('a settings file', () => {
  const OWN = ['claudeSettings claude/managed.json', 'claudeSettings claude/settings.json'];
  const PROJECT = ['operatorPath project/.claude/settings.json', 'operatorPath project/.claude/settings.local.json'];
  beforeEach(() => {
    plantFiles(root, { 'given.json': '{}', 'claude/settings.json': '{}', 'project/.claude/settings.json': '{}', 'project/.claude/settings.local.json': '{}' });
  });

  it.each<[string, () => Promise<unknown>, string[]]>([
    ['each layer read', () => readSettingsLayers({ projectDir: at('project') }), [...OWN, ...PROJECT]],
    ['each layer read, the managed one named', () => readSettingsLayers({ projectDir: at('project'), settingsFile: at('given.json') }), [...OWN.slice(1), 'operatorPath given.json', ...PROJECT]],
    ['each layer looked at', () => resolveSettingsPaths(at('project')), [...OWN, ...PROJECT]],
    ['one to validate', () => validateSettingsFile(at('given.json')), ['operatorPath given.json']],
    ['one to list the fields of', () => getSettingsFileFields(at('given.json')), ['operatorPath given.json']],
  ])('%s', async (_what, read, expected) => {
    await read();
    expect(said()).toEqual(expected);
  });
});

describe('a plugin and a marketplace', () => {
  const plugin = JSON.stringify({ name: 'one', version: '1.0.0', description: 'One.' });
  const shop = {
    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'shop', owner: { name: 'me' }, plugins: [{ name: 'one', source: './plugins/one' }] }),
    'plugins/one/.claude-plugin/plugin.json': plugin,
    'plugins/one/hooks/hooks.json': '{}',
  };
  const under = (directory: string, files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).map(([name, text]) => [`${directory}/${name}`, text]));
  /** The purposes stated, and whether each of `files` was read. */
  const expectAll = (purpose: string, files: readonly string[]): void => {
    expect(new Set(stated.map((one) => one.purpose))).toEqual(new Set([purpose]));
    expect(said()).toEqual(expect.arrayContaining(files.map((file) => `${purpose} ${file}`)));
  };

  it("are Claude's own, every one Claude installed", async () => {
    const files = { ...under('claude/plugins/marketplaces/shop', shop), 'claude/plugins/cache/shop/one/1.0.0/.claude-plugin/plugin.json': plugin };
    plantFiles(root, files);
    await extractClaudeInstallInventory({ gitTrackerSource: NO_GIT_TRACKER, pathsOrRoot: at('claude') });
    expectAll('claudeSettings', [...Object.keys(files), 'claude/plugins/marketplaces', 'claude/plugins/cache', 'claude/plugins/cache/shop', 'claude/plugins/cache/shop/one']);
  });

  it("are the operator's, one the operator gave", async () => {
    const files = under('shop', shop);
    plantFiles(root, files);
    await extractClaudeMarketplaceInventory(at('shop'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });
    expectAll('operatorPath', [...Object.keys(files), 'shop/plugins/one']);
  });
});
