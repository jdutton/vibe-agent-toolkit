/**
 * What a JSON or YAML parser says of a file quotes it, and a file under any name VAT reads can lie in a folder on the
 * credentials list. Each lane that says a file does not parse is run over one text twice: in an ordinary folder, where it
 * says what the parser said, and in a listed one, where it says only that the file does not parse.
 *
 * `packages/dev-tools/test/integration/parser-message-boundary.integration.test.ts` holds every other parser call to the same function.
 */

import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspect } from 'node:util';

import { parseEvalSuite, validateInstalledPluginsRegistry, validateMarketplace } from '@vibe-agent-toolkit/agent-skills';
import {
  analyzeCompatibility, buildClaudeUserPaths, extractClaudeMarketplaceInventory, extractClaudePluginInventory, readKnownMarketplaces,
  readSettingsLayers, shippedJsonErrors, validatePlugin, validateSettingsFile,
} from '@vibe-agent-toolkit/claude-marketplace';
import {
  ContributorRegistry, crawlSourceFor, DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor, loadSchema, NO_GIT_MEMBERS, parseConfigFile, populate,
  withParseDispatcher, withPopulationRun,
} from '@vibe-agent-toolkit/resources';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { __internal as harness } from '../../agent-skills/src/skill-test/run-harness.js';
import { PluginExtentContributor } from '../../claude-marketplace/src/projection/plugin-extent.js';
import { shippingFinds } from '../../dev-tools/test/reviewed-sites.js';
import { readMarkdownResource } from '../../resource-compiler/src/compiler/markdown-text.js';
import { resolveMarkdownPath } from '../../resource-compiler/src/transformer/path-resolver.js';
import { readSettingsFile } from '../src/commands/audit-settings.js';
import { composePublishTree } from '../src/commands/claude/marketplace/publish-tree.js';
import { readPackageJson } from '../src/commands/claude/plugin/helpers.js';
import { parsePluginJsonFiles, readAuthorPluginJson } from '../src/commands/claude/plugin/plugin-validators.js';
import { __internal as uninstall } from '../src/commands/claude/plugin/uninstall.js';
import { loadSeedFile } from '../src/commands/corpus/seed.js';
import { checkCliBuildSync } from '../src/commands/doctor.js';
import { updateSkillTestConfig } from '../src/commands/skill/test/configure.js';
import { readSnapshot } from '../src/qa-snapshot/store.js';
import { loadConfig } from '../src/utils/config-loader.js';
import { createLogger } from '../src/utils/logger.js';
import { readPackageJsonOrAbsent } from '../src/utils/package-json.js';

const TOLD = 'zqTold';
const BAD_JSON = `{"a": ${TOLD}`;
const BAD_YAML = `a: [${TOLD}\nb: "c`;

const PLUGIN = '.claude-plugin/plugin.json';
const CATALOG = '.claude-plugin/marketplace.json';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const NO_TRACKER = { gitTrackerSource: () => undefined, purpose: 'operatorPath' } as never;
const label = { side: 'source', label: 'the package' } as const;

/** `uninstall --all`, which answers for the package in the current directory. */
function packageToUninstall(dir: string): unknown {
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
  try {
    return uninstall.resolveUninstall(undefined, { all: true }, createLogger({}));
  } finally {
    cwd.mockRestore();
  }
}

/** What the rows say of a plugin whose manifest does not parse. */
async function pluginRows(root: string): Promise<unknown> {
  const registry = new ContributorRegistry();
  registry.register(new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND));
  registry.register(new PluginExtentContributor());
  const { projection } = await withPopulationRun(NO_GIT_MEMBERS, (run) => populate({ root, registry, run }));
  return projection.realizationConditions;
}

/** What a test run prints of its friction report. */
function frictionReport(dir: string): string {
  const said: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => said.push(String(chunk)) > 0);
  harness.emitFrictionReport(safePath.join(dir, 'friction.json'));
  stderr.mockRestore();
  return said.join('');
}

/** Each lane: the module that says it, the file that does not parse, and what reads it, given the folder it lies under. */
const LANES: readonly (readonly [module: string, lane: string, file: string, run: (dir: string) => unknown])[] = [
  ['claude-marketplace/src/inventory/extract-plugin.ts', 'the inventory of a plugin', PLUGIN, (dir) => extractClaudePluginInventory(dir, NO_TRACKER)],
  ['claude-marketplace/src/inventory/extract-marketplace.ts', 'the inventory of a marketplace', CATALOG, (dir) => extractClaudeMarketplaceInventory(dir, NO_TRACKER)],
  ['claude-marketplace/src/inventory/extract-plugin.ts', 'the hooks file of a plugin', 'hooks/hooks.json', (dir) => shippedJsonErrors(dir, 'hooks/hooks.json', 'operatorPath')],
  ['claude-marketplace/src/validators/plugin-validator.ts', 'the validation of a plugin', PLUGIN, (dir) => validatePlugin(dir)],
  ['claude-marketplace/src/compatibility-analyzer.ts', 'the compatibility of a plugin', PLUGIN, (dir) => withParseDispatcher((dispatcher) => analyzeCompatibility(dir, dir, dispatcher, () => false))],
  ['agent-skills/src/validators/marketplace-validator.ts', 'the validation of a marketplace', CATALOG, (dir) => validateMarketplace(dir)],
  ['agent-skills/src/validators/registry-validator.ts', 'the validation of a registry', 'installed_plugins.json', (dir) => validateInstalledPluginsRegistry(safePath.join(dir, 'installed_plugins.json'))],
  ['claude-marketplace/src/settings/settings-auditor.ts', 'the validation of a settings file', 'settings.json', (dir) => validateSettingsFile(safePath.join(dir, 'settings.json'))],
  ['claude-marketplace/src/settings/settings-reader.ts', 'the settings of a run', 'settings.json', (dir) => readSettingsLayers({ settingsFile: safePath.join(dir, 'settings.json') })],
  ['claude-marketplace/src/install/plugin-registry.ts', 'the known marketplaces', 'plugins/known_marketplaces.json', (dir) => readKnownMarketplaces(buildClaudeUserPaths(dir), 'source')],
  ['agent-skills/src/skill-test/eval-inputs.ts', 'an eval suite', 'evals.json', (dir) => parseEvalSuite(BAD_JSON, safePath.join(dir, 'evals.json'))],
  ['cli/src/utils/package-json.ts', 'a package manifest', 'package.json', (dir) => readPackageJsonOrAbsent(safePath.join(dir, 'package.json'))],
  ['cli/src/commands/claude/plugin/helpers.ts', 'a package to install', 'package.json', (dir) => readPackageJson(dir, label)],
  ['cli/src/commands/claude/plugin/plugin-validators.ts', 'a plugin an author wrote', PLUGIN, (dir) => readAuthorPluginJson(dir, dir)],
  ['cli/src/commands/claude/plugin/plugin-validators.ts', 'the files of a built plugin', '.mcp.json', (dir) => parsePluginJsonFiles(dir, 'source', (file) => file)],
  ['cli/src/utils/config-loader.ts', 'the project config', CONFIG, (dir) => loadConfig(dir, 'source')],
  ['cli/src/commands/skill/test/configure.ts', 'the config a command edits', CONFIG, (dir) => updateSkillTestConfig(safePath.join(dir, CONFIG), 'demo', { maxTurns: 3 }, () => undefined, 'source')],
  ['cli/src/commands/corpus/seed.ts', 'a corpus seed', 'seed.yaml', (dir) => loadSeedFile(safePath.join(dir, 'seed.yaml'))],
  ['cli/src/qa-snapshot/store.ts', 'a snapshot', 'manifest.json', (dir) => readSnapshot(dir)],
  ['cli/src/commands/doctor.ts', 'the source tree doctor compares', 'packages/cli/package.json', (dir) => checkCliBuildSync({ version: '1.0.0' } as never, dir)],
  ['resources/src/config-parser.ts', 'the config a library reads', CONFIG, (dir) => parseConfigFile(safePath.join(dir, CONFIG))],
  ['resources/src/schema-loader.ts', 'a schema', 's.json', (dir) => loadSchema('./s.json', dir, { mode: 'permissive', strictSchema: false })],
  ['cli/src/commands/claude/plugin/uninstall.ts', 'the package whose plugins go', 'package.json', packageToUninstall],
  ['cli/src/commands/claude/marketplace/publish-tree.ts', 'a marketplace to publish', `dist/.claude/plugins/marketplaces/m/${CATALOG}`, (dir) => composePublishTree({ marketplaceName: 'm', configDir: dir, outputDir: mkdirSyncReal(safePath.join(dir, 'out')) })],
  ['claude-marketplace/src/projection/plugin-extent.ts', 'the rows of a plugin', `plug/${PLUGIN}`, pluginRows],
  ['resource-compiler/src/transformer/path-resolver.ts', 'an installed package', 'node_modules/pkg/package.json', (dir) => resolveMarkdownPath('pkg/a.md', safePath.join(dir, 'a.ts'))],
  ['resource-compiler/src/compiler/markdown-text.ts', 'a compiled document', 'a.md', (dir) => readMarkdownResource(safePath.join(dir, 'a.md'))],
  ['agent-skills/src/skill-test/run-harness.ts', 'the friction report of a test run', 'friction.json', frictionReport],
  ['agent-skills/src/skill-test/run-harness.ts', 'the grading a test run wrote', 'grading.json', (dir) => harness.assertVatWroteArtifacts(harness.resolveArtifactPaths(dir), false)],
];

/** A text the parser of a file by that name refuses. */
function badTextOf(file: string): string {
  if (file.endsWith('.md')) return `---\n${BAD_YAML}\n---\n`;
  return file.endsWith('.yaml') ? BAD_YAML : BAD_JSON;
}

/** A YAML alias that names nothing: the parser's error for it is of no class of its own, and names it. */
const BAD_ALIAS = `resources: *${TOLD}\n`;

/** Each command given a file of any name: one on the list is refused by where it lies, whether it parses or not. */
const NAMED: readonly (readonly [what: string, file: string, wellFormed: string, run: (path: string) => unknown])[] = [
  ['the settings file of an audit', 'settings.json', `{"apiKeyHelper": "${TOLD}"}`, (path) => readSettingsFile(path, undefined)],
  ['the seed of a corpus scan', 'seed.yaml', `plugins:\n  - { source: ./a, name: ${TOLD}, bucket: official, confidence: curated, maturity: example }\n`, loadSeedFile],
];

const LINKS = symlinkCapability();

/** Everything a run answers or throws, causes and all but the stack, which quotes this file. */
async function saidBy(run: () => unknown): Promise<string> {
  const said = await Promise.resolve().then(run).catch((error: unknown) => error);
  return inspect(said, { depth: null });
}

/** Each call of the helper in a module. */
const helperCalls = (body: string): string[] => [...body.matchAll(/(?<!function )\bquotableParserError\(/g)].map(() => 'call');

describe('a file that does not parse', () => {
  const suite = setupAsyncTempDirSuite('parser-messages');
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('has a lane here for every call that says so', () => {
    const calls = new Map([...shippingFinds(helperCalls, [])].map(([module, found]) => [toForwardSlash(module), found.length]));
    const lanes = Map.groupBy(LANES, ([module]) => `packages/${module}`);
    expect([...calls].filter(([module, count]) => (lanes.get(module)?.length ?? 0) < count), 'calls with no lane').toEqual([]);
    expect([...lanes.keys()].filter((module) => !calls.has(module)), 'lanes of a module that asks nothing').toEqual([]);
  });

  it.each(LANES)('is quoted by %s, %s, only when it is not on the credentials list', async (_module, _lane, file, run) => {
    const [ordinary, listed] = ['plain', '.ssh'].map((folder) => {
      const dir = safePath.join(suite.getTempDir(), folder, 'it');
      mkdirSyncReal(dirname(safePath.join(dir, file)), { recursive: true });
      writeFileSync(safePath.join(dir, file), badTextOf(file));
      return dir;
    }) as [string, string];

    expect(await saidBy(() => run(ordinary))).toContain(TOLD);

    const said = await saidBy(() => run(listed));
    expect(said).toContain('on the list of files that hold credentials');
    expect(said).not.toContain(TOLD);
  });

  it.each(['plain', '.ssh'])('is refused as a config for an alias that names nothing, quoted only when it is not listed: %s', async (folder) => {
    const dir = safePath.join(suite.getTempDir(), folder, 'it');
    mkdirSyncReal(dir, { recursive: true });
    writeFileSync(safePath.join(dir, CONFIG), BAD_ALIAS);

    const said = await saidBy(() => loadConfig(dir, 'source'));
    expect(said).toContain('CONFIG_LOAD');
    expect(said.includes(TOLD)).toBe(folder === 'plain');
  });
});

describe('a file a command is given that is on the credentials list', () => {
  const suite = setupAsyncTempDirSuite('listed-arguments');
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it.each(NAMED.flatMap(([what, file, wellFormed, run]) => [['that parses', wellFormed], ['that does not', badTextOf(file)]].map(([how = '', text = '']) => ({ what, how, file, text, run }))))(
    'is refused as $what, one $how, by its path and by where a link to it leads',
    async ({ file, text, run }) => {
      const [listed, ordinary] = [safePath.join(suite.getTempDir(), '.ssh', file), safePath.join(suite.getTempDir(), file)];
      mkdirSyncReal(dirname(listed), { recursive: true });
      writeFileSync(listed, text);
      if (LINKS !== null) createSymlink(LINKS, listed, ordinary, 'file');

      for (const path of LINKS === null ? [listed] : [listed, ordinary]) {
        const said = await saidBy(() => run(path));
        expect(said).toMatch(/USAGE_INVALID/);
        expect(said).toMatch(/on the list of files that hold credentials.*Move the file out of the folder/);
        expect(said).not.toContain(TOLD);
      }
    },
  );
});
