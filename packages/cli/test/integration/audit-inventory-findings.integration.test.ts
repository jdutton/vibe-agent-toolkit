/**
 * On each of these ways `vat audit` reaches a plugin, a file or a directory of it that cannot be read or used is said, of
 * that path and no other, and the run is never `ok`. Two checks may each say it, and none says the same thing twice.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { mapInOrder, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { marketplaceOf } from '../helpers/audit-matrix.js';
import { initTestGitRepo, runAudit, writerUnder } from '../test-helpers.js';

const PLUGIN = '.claude-plugin/plugin.json';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const HOOKS = 'hooks/hooks.json';
const SKILL = 'skills/one/SKILL.md';
const ROOT_SKILL = 'SKILL.md';
const OTHER = 'other/README.md';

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

/** The codes that say what is wrong with `file`, but for advice, and what the run says of any other path. No result says one thing twice. */
async function findingsOn(root: string, file: string): Promise<{ codes: string[]; elsewhere: string[] }> {
  const results = await runAudit(root);
  const said = results.flatMap(({ type, path, issues }) => issues.map(({ code, location, message, line, link }) => JSON.stringify([type, path, code, location, message, line, link])));
  expect(said.filter((saying, at) => said.indexOf(saying) !== at)).toEqual([]);
  const issues = results.flatMap((result) => result.issues).filter((issue) => issue.severity !== 'info');
  return {
    codes: [...new Set(issues.filter((issue) => issue.location === file).map((issue) => issue.code))].toSorted((a, b) => a.localeCompare(b)),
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

  it.each(Object.keys(BROKEN))('says of a %s that is broken what is wrong with it', async (file) => {
    const { root, at } = treeOf(route, { [file]: BROKEN[file] ?? '' });
    const codes = file === SKILL ? ['PLUGIN_INVALID_JSON', 'SKILL_MISSING_FRONTMATTER'] : ['PLUGIN_INVALID_JSON'];
    expect(await findingsOn(root, `${at}${file}`)).toEqual({ codes, elsewhere: [] });
  });

  // What a plugin declares is judged where the plugin, or a marketplace that holds it, is what was named.
  it('says that a file the plugin declares is not there, once, unless the plugin was met from above', async () => {
    const manifest = { ...JSON.parse(PLUGIN_FILES[PLUGIN] ?? '') as object, commands: ['./commands/gone.md'] };
    const issues = (await runAudit(treeOf(route, { [PLUGIN]: JSON.stringify(manifest) }).root)).flatMap((result) => result.issues);
    expect(issues.filter((issue) => issue.code === 'COMPONENT_DECLARED_BUT_MISSING')).toHaveLength(route.startsWith('a directory above') ? 0 : 1);
  });

  it.skipIf(CANNOT_DENY_READS).each(['commands', 'hooks'])('says that it may not list %s, in a repository, and none on a skill it read', async (directory) => {
    const { root, at } = treeOf(route, { 'commands/a.md': '# A\n', 'skills/two/SKILL.md': skillNamed('two') });
    initTestGitRepo(root);
    denied.push(safePath.join(root, at, directory));
    chmodSync(safePath.join(root, at, directory), 0o000);
    expect(await findingsOn(root, `${at}${directory}`)).toEqual({ codes: ['SCAN_PATH_UNREADABLE'], elsewhere: [] });
  });

  // The walk knows a plugin by the files of its .claude-plugin directory, so one that holds none is no plugin to it.
  const isPluginToRoute = (file: string): boolean => file !== PLUGIN || route !== 'a directory above it';

  it.each([PLUGIN, HOOKS, '.mcp.json', SKILL].filter(isPluginToRoute))('says of a %s that is a directory that it is no such file', async (file) => {
    const { root, at } = treeOf(route);
    rmSync(safePath.join(root, at, file));
    mkdirSyncReal(safePath.join(root, at, file));
    expect((await findingsOn(root, `${at}${file}`)).codes).toEqual(['SCAN_PATH_UNREADABLE']);
  });

  it.skipIf(CANNOT_DENY_READS).each([PLUGIN, HOOKS, '.mcp.json', SKILL, 'skills', 'skills/one', 'hooks'])('says that it may not read %s', async (file) => {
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

  it.each([['a repository', true], ['no repository', false]])('says of the SKILL.md of a linked skill what is wrong with it, and what its plugin could not use, under a directory in %s', async (_what, inRepository) => {
    const { root } = treeOf('a directory above it');
    writerUnder(root)(`ext/two/${ROOT_SKILL}`, BROKEN[SKILL] ?? '');
    link(root, safePath.join(root, 'ext/two'), 'plug/skills/two');
    if (inRepository) initTestGitRepo(root);
    const spelledBoth = await Promise.all(['ext/two', 'plug/skills/two'].map((dir) => findingsOn(root, `${dir}/${ROOT_SKILL}`)));
    expect(spelledBoth.map(({ codes }) => codes)).toEqual([['SKILL_MISSING_FRONTMATTER'], ['PLUGIN_INVALID_JSON']]);
  });
});

describe.skipIf(CANNOT_DENY_READS)('vat audit of a marketplace that may not look at a plugin it names', () => {
  it('says so, and not that the plugin is not there', async () => {
    const { root } = treeOf('a marketplace that holds it');
    const plugins = safePath.join(root, 'plugins');
    chmodSync(plugins, 0o000);
    try {
      expect(await findingsOn(root, 'plugins/plug')).toEqual({ codes: ['SCAN_PATH_UNREADABLE'], elsewhere: [] });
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
  it('says what is wrong with a broken SKILL.md beside the plugin', async () => {
    const { root } = treeOf('a skill beside the plugin', { [ROOT_SKILL]: BROKEN[SKILL] ?? '' });
    expect((await findingsOn(root, ROOT_SKILL)).codes).toEqual(['PLUGIN_INVALID_JSON', 'SKILL_MISSING_FRONTMATTER']);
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

  it('says nothing of a broken SKILL.md that --exclude leaves out', async () => {
    const { root } = treeOf('a directory above it', { [SKILL]: BROKEN[SKILL] ?? '' });
    const found = await mapInOrder([['plug/skills/**'], []], async (exclude) =>
      (await runAudit(root, { exclude })).flatMap((result) => result.issues).some((issue) => issue.location === `plug/${SKILL}`));
    expect(found).toEqual([false, true]);
  });
});
