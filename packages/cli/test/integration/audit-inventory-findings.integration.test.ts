/**
 * On each of these ways `vat audit` reaches a plugin, a file or a directory of it that cannot be read or used is one finding,
 * and the run is never `ok`.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { mapInOrder, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { initTestGitRepo, runAudit, writerUnder } from '../test-helpers.js';

const PLUGIN = '.claude-plugin/plugin.json';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const HOOKS = 'hooks/hooks.json';
const SKILL = 'skills/one/SKILL.md';
const ROOT_SKILL = 'SKILL.md';
const OTHER = 'other/README.md';

const marketplaceOf = (...sources: string[]): string =>
  JSON.stringify({ name: 'shop', owner: { name: 'Me' }, plugins: sources.map((source, at) => ({ name: `plug${String(at || '')}`, source, description: 'A plugin.' })) });
const skillNamed = (name: string): string =>
  `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n`;

/** Each way to a plugin: the plugin's directory beneath what is audited, and the files that make the way. */
const ROUTES: Record<string, { at: string; files: Record<string, string> }> = {
  'the plugin itself': { at: '', files: {} },
  'a marketplace that holds it': { at: 'plugins/plug/', files: { [MARKETPLACE]: marketplaceOf('./plugins/plug') } },
  'a marketplace that is the plugin': { at: '', files: { [MARKETPLACE]: marketplaceOf('./') } },
  'a skill beside the plugin': { at: '', files: { [ROOT_SKILL]: skillNamed('plug') } },
  'a skill beside a marketplace that is the plugin': { at: '', files: { [ROOT_SKILL]: skillNamed('plug'), [MARKETPLACE]: marketplaceOf('./') } },
  'a directory above it': { at: 'plug/', files: { [OTHER]: 'Read me.\n' } },
  'a directory above a marketplace that is the plugin': { at: 'plug/', files: { [`plug/${MARKETPLACE}`]: marketplaceOf('./') } },
};

const PLUGIN_FILES: Record<string, string> = {
  [PLUGIN]: JSON.stringify({ name: 'plug', version: '1.0.0', description: 'A plugin.', author: { name: 'Me' }, license: 'MIT' }),
  [HOOKS]: '{"hooks":{}}',
  '.mcp.json': '{"mcpServers":{}}',
  [SKILL]: skillNamed('one'),
};
const BROKEN: Record<string, string> = { [PLUGIN]: '{', [HOOKS]: '{', '.mcp.json': '{', [SKILL]: '---\n- a list\n---\n\n# One\n' };

const roots: string[] = [];
const capability = symlinkCapability();

function emptyRoot(): string {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-inventory-'));
  roots.push(root);
  return root;
}

function treeOf(route: string, changed: Record<string, string> = {}): { root: string; at: string } {
  const root = emptyRoot();
  const { at, files } = ROUTES[route] ?? { at: '', files: {} };
  const write = writerUnder(root);
  for (const [file, text] of Object.entries(files)) write(file, text);
  for (const [file, text] of Object.entries({ ...PLUGIN_FILES, ...changed })) write(`${at}${file}`, text);
  return { root, at };
}

/** The findings about `file` that are not advice, and how many the run has in all beyond advice. */
async function findingsOn(root: string, file: string): Promise<{ codes: string[]; elsewhere: string[] }> {
  const issues = (await runAudit(root)).flatMap((result) => result.issues).filter((issue) => issue.severity !== 'info');
  return {
    codes: issues.filter((issue) => issue.location === file).map((issue) => issue.code),
    elsewhere: issues.filter((issue) => issue.location !== file).map((issue) => `${issue.code} ${String(issue.location)}`),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.each(Object.keys(ROUTES))('vat audit of %s', (route) => {
  const denied: string[] = [];
  afterEach(() => {
    for (const path of denied.splice(0)) if (existsSync(path)) chmodSync(path, 0o755);
  });

  it('finds nothing in a sound plugin, and names each of its files once', async () => {
    const results = await runAudit(treeOf(route).root);
    expect(results.flatMap((result) => result.issues).filter((issue) => issue.severity !== 'info')).toEqual([]);
    const audited = results.map((result) => `${result.type} ${result.path}`);
    expect(new Set(audited).size).toBe(audited.length);
    expect(audited.filter((name) => name.startsWith('claude-plugin'))).toHaveLength(1);
    expect(audited.filter((name) => name.endsWith(SKILL))).toHaveLength(1);
  });

  it.each(Object.keys(BROKEN))('files one finding on a %s that is broken', async (file) => {
    const { root, at } = treeOf(route, { [file]: BROKEN[file] ?? '' });
    const { codes, elsewhere } = await findingsOn(root, `${at}${file}`);
    expect(codes).toHaveLength(1);
    expect(elsewhere).toEqual([]);
  });

  // What a plugin declares is judged where the plugin, or a marketplace that holds it, is what was named.
  it('says that a file the plugin declares is not there, once, unless the plugin was met from above', async () => {
    const manifest = { ...JSON.parse(PLUGIN_FILES[PLUGIN] ?? '') as object, commands: ['./commands/gone.md'] };
    const issues = (await runAudit(treeOf(route, { [PLUGIN]: JSON.stringify(manifest) }).root)).flatMap((result) => result.issues);
    expect(issues.filter((issue) => issue.code === 'COMPONENT_DECLARED_BUT_MISSING')).toHaveLength(route.startsWith('a directory above') ? 0 : 1);
  });

  it.skipIf(CANNOT_DENY_READS).each(['commands', 'hooks'])('files one finding on %s it may not list, in a repository, and none on a skill it read', async (directory) => {
    const { root, at } = treeOf(route, { 'commands/a.md': '# A\n', 'skills/two/SKILL.md': skillNamed('two') });
    initTestGitRepo(root);
    denied.push(safePath.join(root, at, directory));
    chmodSync(safePath.join(root, at, directory), 0o000);
    expect(await findingsOn(root, `${at}${directory}`)).toEqual({ codes: ['SCAN_PATH_UNREADABLE'], elsewhere: [] });
  });

  // The walk knows a plugin by the files of its .claude-plugin directory, so one that holds none is no plugin to it.
  const isPluginToRoute = (file: string): boolean => file !== PLUGIN || route !== 'a directory above it';

  it.each([PLUGIN, HOOKS, '.mcp.json', SKILL].filter(isPluginToRoute))('files one finding on a %s that is a directory', async (file) => {
    const { root, at } = treeOf(route);
    rmSync(safePath.join(root, at, file));
    mkdirSyncReal(safePath.join(root, at, file));
    const { codes } = await findingsOn(root, `${at}${file}`);
    expect(codes).toHaveLength(1);
  });

  it.skipIf(CANNOT_DENY_READS).each([PLUGIN, HOOKS, '.mcp.json', SKILL, 'skills', 'skills/one', 'hooks'])('files one finding on a %s it may not read', async (file) => {
    const { root, at } = treeOf(route);
    denied.push(safePath.join(root, at, file));
    chmodSync(safePath.join(root, at, file), 0o000);
    const { codes, elsewhere } = await findingsOn(root, `${at}${file}`);
    expect(codes).toEqual(['SCAN_PATH_UNREADABLE']);
    expect(elsewhere).toEqual([]);
  });
});

describe('vat audit of a file written in another encoding', () => {
  const encodings: Record<string, (text: string) => Buffer> = {
    'a byte-order mark': (text) => Buffer.from(`\uFEFF${text}`, 'utf-8'),
    'UTF-16': (text) => Buffer.from(`\uFEFF${text}`, 'utf16le'),
  };

  // As Claude does: it loads a marked manifest, and nothing else here.
  it.each<[string, string, string[]]>([
    [PLUGIN, 'a byte-order mark', []],
    [MARKETPLACE, 'a byte-order mark', []],
    [HOOKS, 'a byte-order mark', ['PLUGIN_INVALID_JSON']],
    ['.mcp.json', 'a byte-order mark', ['PLUGIN_INVALID_JSON']],
    [PLUGIN, 'UTF-16', ['PLUGIN_INVALID_JSON']],
    [MARKETPLACE, 'UTF-16', ['MARKETPLACE_INVALID_JSON']],
    [HOOKS, 'UTF-16', ['PLUGIN_INVALID_JSON']],
    ['.mcp.json', 'UTF-16', ['PLUGIN_INVALID_JSON']],
  ])('files on a %s with %s: %j', async (file, encoding, expected) => {
    const { root } = treeOf('a marketplace that is the plugin');
    const path = safePath.join(root, file);
    writeFileSync(path, encodings[encoding]?.(readFileSync(path, 'utf-8')) ?? '');
    const { codes } = await findingsOn(root, file);
    expect(codes).toEqual(expected);
  });
});

describe.skipIf(capability === null)('vat audit of a tree with links', () => {
  const link = (root: string, target: string, path: string): void => {
    if (capability === null) throw new Error('skipped without links');
    createSymlink(capability, target, safePath.join(root, path), 'dir');
  };

  it.each([[ROOT_SKILL, 1], [ROOT_SKILL, 2], [PLUGIN, 1], [PLUGIN, 2]])('stays out of the plugins of a marketplace beside a %s, %i of them links back', async (beside, count) => {
    const root = emptyRoot();
    const plugins = ['./plugins/a', './plugins/b'].slice(0, count);
    const write = writerUnder(root);
    write(beside, beside === PLUGIN ? PLUGIN_FILES[PLUGIN] ?? '' : skillNamed('shop'));
    write(MARKETPLACE, marketplaceOf(...plugins));
    mkdirSyncReal(safePath.join(root, 'plugins'));
    for (const plugin of plugins) link(root, root, plugin);
    const results = await runAudit(root);
    expect(results).toHaveLength(2);
    expect(results.flatMap((result) => result.issues).filter((issue) => issue.severity === 'error')).toEqual([]);
  });

  it.each([['a repository', true], ['no repository', false]])('files a broken SKILL.md of a linked skill once, under a directory in %s', async (_what, inRepository) => {
    const { root } = treeOf('a directory above it');
    writerUnder(root)(`ext/two/${ROOT_SKILL}`, BROKEN[SKILL] ?? '');
    link(root, safePath.join(root, 'ext/two'), 'plug/skills/two');
    if (inRepository) initTestGitRepo(root);
    // By the path that the walk has for it: the link leads to the skill it met.
    const { codes, elsewhere } = await findingsOn(root, `ext/two/${ROOT_SKILL}`);
    expect([codes, elsewhere.filter((said) => said.includes(ROOT_SKILL))]).toEqual([[expect.any(String)], []]);
  });
});

describe.skipIf(CANNOT_DENY_READS)('vat audit of a marketplace that may not look at a plugin it names', () => {
  it('says so, beside the directory that the walk may not list, and not that the plugin is not there', async () => {
    const { root } = treeOf('a marketplace that holds it');
    const plugins = safePath.join(root, 'plugins');
    chmodSync(plugins, 0o000);
    try {
      expect(await findingsOn(root, 'plugins/plug')).toEqual({ codes: ['SCAN_PATH_UNREADABLE'], elsewhere: ['SCAN_PATH_UNREADABLE plugins'] });
    } finally {
      chmodSync(plugins, 0o755);
    }
  });
});

describe.skipIf(CANNOT_DENY_READS)('vat audit of a plugin whose skills link into a directory outside it that may not be listed', () => {
  it('says so once', async () => {
    const { root } = treeOf('a directory above it');
    const write = writerUnder(root);
    for (const skill of ['one', 'two']) write(`plug/skills/${skill}/${ROOT_SKILL}`, `${skillNamed(skill)}\n[Notes](../../../shut/notes.md)\n`);
    write('shut/notes.md', '# Notes\n');
    initTestGitRepo(root);
    chmodSync(safePath.join(root, 'shut'), 0o000);
    try {
      const issues = (await runAudit(safePath.join(root, 'plug'))).flatMap((result) => result.issues);
      expect(issues.filter((issue) => issue.code === 'SCAN_PATH_UNREADABLE').map((issue) => issue.message)).toEqual([expect.stringContaining('../shut')]);
    } finally {
      chmodSync(safePath.join(root, 'shut'), 0o755);
    }
  });
});

describe('vat audit of what a marketplace or a plugin names', () => {
  it('files a broken SKILL.md beside the plugin once', async () => {
    const { root } = treeOf('a skill beside the plugin', { [ROOT_SKILL]: BROKEN[SKILL] ?? '' });
    expect((await findingsOn(root, ROOT_SKILL)).codes).toHaveLength(1);
  });

  it('audits a plugin it lists twice once', async () => {
    const { root } = treeOf('a marketplace that holds it', { [`../../${MARKETPLACE}`]: marketplaceOf('./plugins/plug', './plugins/plug') });
    expect((await runAudit(root)).filter((result) => result.type === 'claude-plugin')).toHaveLength(1);
  });

  it('names a document a skill links to that is too deep to parse by its own code', async () => {
    const deep = `---\nnested: ${'['.repeat(1001)}${']'.repeat(1001)}\n---\n# Deep\n`;
    const { root } = treeOf('the plugin itself', { [SKILL]: `${skillNamed('one')}\n[Deep](../../docs/deep.md)\n`, 'docs/deep.md': deep });
    initTestGitRepo(root);
    expect(await findingsOn(root, 'docs/deep.md')).toEqual({ codes: ['RESOURCE_PARSE_LIMIT_EXCEEDED'], elsewhere: [] });
  });
});

describe('vat audit of a directory, a skill of a plugin left out', () => {
  it.each(['git ignores it', '--exclude names it'])('does not call a skill undeclared when %s', async (how) => {
    const { root } = treeOf('a directory above it', { [PLUGIN]: JSON.stringify({ ...JSON.parse(PLUGIN_FILES[PLUGIN] ?? '') as object, skills: [] }) });
    const isIgnored = how === 'git ignores it';
    if (isIgnored) {
      writerUnder(root)('.gitignore', 'skills/\n');
      initTestGitRepo(root);
    }
    const issues = (await runAudit(root, isIgnored ? {} : { exclude: ['plug/skills/**'] })).flatMap((result) => result.issues);
    expect(issues).toEqual([]);
  });

  it('says nothing of a broken SKILL.md that git ignores', async () => {
    const { root } = treeOf('a directory above it', { [SKILL]: BROKEN[SKILL] ?? '' });
    writerUnder(root)('.gitignore', 'skills/\n');
    initTestGitRepo(root);
    expect((await findingsOn(root, `plug/${SKILL}`)).codes).toEqual([]);
  });

  it('says nothing of a broken SKILL.md that the config of the project leaves out', async () => {
    const { root } = treeOf('a directory above it', { [SKILL]: BROKEN[SKILL] ?? '' });
    writerUnder(root)('vibe-agent-toolkit.config.yaml', 'resources:\n  exclude: ["plug/skills/one/**"]\n');
    expect((await runAudit(root)).flatMap((result) => result.issues)).toEqual([]);
  });

  it('says nothing of a broken SKILL.md that --exclude leaves out', async () => {
    const { root } = treeOf('a directory above it', { [SKILL]: BROKEN[SKILL] ?? '' });
    const found = await mapInOrder([['plug/skills/**'], []], async (exclude) =>
      (await runAudit(root, { exclude })).flatMap((result) => result.issues).filter((issue) => issue.location === `plug/${SKILL}`).length);
    expect(found).toEqual([0, 1]);
  });
});
