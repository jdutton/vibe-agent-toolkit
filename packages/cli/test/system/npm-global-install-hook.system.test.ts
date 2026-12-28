/**
 * Which `npm install -g` adds a plugin to the user's Claude Code: real npm installs of packed probe
 * packages, into a prefix, a home and a temp directory of the test's own. The packages carry the names and the
 * dependencies of the published ones, and their hook runs the built `vat`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { safeExecSync } from '@vibe-agent-toolkit/utils/process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTempDirTracker, getBinPath, isolatedScratchEnv, writeTestFile } from './test-common.js';

const PLUGIN_PACKAGE = '@vibe-agent-toolkit/vat-development-agents';
const UMBRELLA_PACKAGE = 'vibe-agent-toolkit';
const ORG_PACKAGE = '@acme/tools';
const HOOK_LOG = 'hook.log';

const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-npm-global-hook-');
const binPath = getBinPath(import.meta.url);
let root: string;

/** Where `install` packs and installs, and what it packed. */
const at = (...parts: string[]): string => safePath.join(root, ...parts);

/**
 * This process's environment without what npm told the script that runs the tests. Turbo hands those
 * names on in capitals on Windows, where they would win over what npm tells the hook under test.
 */
const envWithoutNpm = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith('npm_')));

/** Run npm away from the user's own cache, settings, home and temp directory (`scratch` holds the last two), and without the network. */
function npm(args: string[], cwd: string, scratch: string): void {
  for (const dir of ['home', 'tmp']) mkdirSyncReal(safePath.join(scratch, dir), { recursive: true });
  safeExecSync('npm', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...envWithoutNpm(),
      ...isolatedScratchEnv(scratch),
      npm_config_cache: at('cache'),
      npm_config_userconfig: at('npmrc'),
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      // npm 12 runs no install script it was not told to; an older npm ignores the setting.
      npm_config_dangerously_allow_all_scripts: 'true',
    },
  });
}

/** Write one package and pack it. A package with a plugin runs the install hook and logs what it said. */
function pack(name: string, options: { readonly plugin?: string; readonly marketplace?: string; readonly dependsOn?: string } = {}): string {
  const file = name.replace('@', '').replace('/', '-');
  const dir = at('src', file);
  mkdirSyncReal(dir, { recursive: true });
  const dependencies = options.dependsOn === undefined ? {} : { [options.dependsOn]: `file:${tarballOf(options.dependsOn)}` };
  const hook = `node "${binPath}" claude plugin install --npm-postinstall 2>${HOOK_LOG}`;
  writeTestFile(safePath.join(dir, 'package.json'), JSON.stringify({
    name, version: '1.0.0', dependencies, ...(options.plugin === undefined ? {} : { scripts: { postinstall: hook } }),
  }));
  if (options.plugin !== undefined) {
    const plugin = safePath.join(dir, 'dist', '.claude', 'plugins', 'marketplaces', options.marketplace ?? 'probe', 'plugins', options.plugin);
    mkdirSyncReal(safePath.join(plugin, '.claude-plugin'), { recursive: true });
    mkdirSyncReal(safePath.join(plugin, 'skills', 'hello'), { recursive: true });
    writeTestFile(safePath.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: options.plugin, description: 'Probe', author: { name: 'Probe' } }));
    writeTestFile(safePath.join(plugin, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\ndescription: A probe skill\n---\n\n# Hello\n');
  }
  npm(['pack', '--pack-destination', at('packed')], dir, root);
  return dir;
}

const tarballOf = (name: string): string => at('packed', `${name.replace('@', '').replace('/', '-')}-1.0.0.tgz`);

/** What the registry files of a Claude folder name, sorted: all the same plugins, or a hook lost one. */
interface Registered {
  readonly installed: readonly string[];
  readonly enabled: readonly string[];
  readonly marketplaces: readonly string[];
}

function registeredIn(claudeDir: string): Registered {
  const keys = (file: string, field?: string): string[] => {
    const path = safePath.join(claudeDir, file);
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, object>;
    return Object.keys(field === undefined ? parsed : parsed[field] ?? {}).sort((a, b) => a.localeCompare(b));
  };
  return {
    installed: keys('plugins/installed_plugins.json', 'plugins'),
    enabled: keys('settings.json', 'enabledPlugins'),
    marketplaces: keys('plugins/known_marketplaces.json'),
  };
}

/** `npm install -g <specs>` into a new prefix and home; what it left in Claude Code's registry files. */
function installGlobally(label: string, specs: string | readonly string[], globally = '-g'): Registered & { readonly said: (...place: string[]) => string } {
  const prefix = at(label, 'prefix');
  mkdirSyncReal(prefix, { recursive: true });
  npm(['install', globally, '--prefix', prefix, ...[specs].flat()], root, at(label));
  const modules = process.platform === 'win32' ? safePath.join(prefix, 'node_modules') : safePath.join(prefix, 'lib', 'node_modules');
  return {
    ...registeredIn(safePath.join(at(label), 'home', '.claude')),
    said: (...place) => readFileSync(safePath.join(modules, ...place, HOOK_LOG), 'utf-8'),
  };
}

describe('the plugin install hook under a real `npm install -g`', () => {
  let orgSource: string;

  beforeAll(() => {
    root = createTempDir();
    mkdirSyncReal(at('packed'), { recursive: true });
    writeTestFile(at('npmrc'), '');
    pack(PLUGIN_PACKAGE, { plugin: 'toolkit' });
    pack(UMBRELLA_PACKAGE, { dependsOn: PLUGIN_PACKAGE });
    orgSource = pack(ORG_PACKAGE, { plugin: 'acme', dependsOn: UMBRELLA_PACKAGE });
    pack('spices', { plugin: 'spices', marketplace: 'kitchen' });
    pack('uses-toolkit', { dependsOn: UMBRELLA_PACKAGE });
    pack('uses-acme', { dependsOn: ORG_PACKAGE });
  });

  afterAll(cleanupTempDirs);

  it.each([
    ['the plugin package itself', PLUGIN_PACKAGE, ['toolkit@probe']],
    ['the toolkit', UMBRELLA_PACKAGE, ['toolkit@probe']],
    ['a package that ships its own plugin through VAT: its plugin and not the toolkit\'s', ORG_PACKAGE, ['acme@probe']],
    ['a package that only depends on such a one', 'uses-acme', []],
  ])('of %s', (_what, name, plugins) => {
    expect(installGlobally(name.replaceAll(/\W/g, '-'), tarballOf(name)).installed).toEqual(plugins);
  });

  it('of a package that only depends on the toolkit adds nothing, and says how to add it', () => {
    const { installed, said } = installGlobally('dependent', tarballOf('uses-toolkit'));

    expect(installed).toEqual([]);
    const lines = said('uses-toolkit', 'node_modules', PLUGIN_PACKAGE).trim().split('\n');
    expect(lines).toEqual([`Skipping the Claude Code plugin of ${PLUGIN_PACKAGE}: npm does not say you asked for it by name. To add it: npx vibe-agent-toolkit claude plugin install npm:${PLUGIN_PACKAGE}`]);
  });

  it.each([
    // The alias names the folder, as `mine@npm:@acme/tools` does; a file needs no registry.
    ['under an alias', 'alias', `mine@file:`, '-g'],
    ['with --location=global', 'location', '', '--location=global'],
  ])('of a package %s', (_how, label, alias, globally) => {
    expect(installGlobally(label, `${alias}${tarballOf(ORG_PACKAGE)}`, globally).installed).toEqual(['acme@probe']);
  });

  it('of a package\'s own directory, which npm links into place', () => {
    expect(installGlobally('directory', orgSource).installed).toEqual(['acme@probe']);
  });

  it('of a package\'s own directory under an alias, which npm links into place under the alias', () => {
    expect(installGlobally('aliased-directory', `mine@file:${orgSource}`).installed).toEqual(['acme@probe']);
  });

  it('of two packages with a plugin each adds both, though npm runs their hooks at once', () => {
    const both = ['acme@probe', 'spices@kitchen'];
    expect(installGlobally('two', [tarballOf(ORG_PACKAGE), tarballOf('spices')])).toMatchObject({ installed: both, enabled: both, marketplaces: ['kitchen', 'probe'] });
    // The hooks' one lock is in the test's temp directory, not the real one.
    expect(readdirSync(at('two', 'tmp')).filter((name) => name.startsWith('vat-plugin-install-'))).toHaveLength(1);
  });
});
