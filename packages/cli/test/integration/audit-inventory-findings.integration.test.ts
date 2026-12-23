/**
 * Whatever way `vat audit` reaches a plugin, a file or a directory of it that cannot be read or used is one finding,
 * and the run is never `ok`.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { mapInOrder, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { runAudit, writerUnder } from '../test-helpers.js';

const PLUGIN = '.claude-plugin/plugin.json';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const HOOKS = 'hooks/hooks.json';
const SKILL = 'skills/one/SKILL.md';
const ROOT_SKILL = 'SKILL.md';
const OTHER = 'other/README.md';

const marketplaceOf = (source: string): string =>
  JSON.stringify({ name: 'shop', owner: { name: 'Me' }, plugins: [{ name: 'plug', source, description: 'A plugin.' }] });
const skillNamed = (name: string): string =>
  `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n`;

/** Each way to a plugin: the plugin's directory beneath what is audited, and the files that make the way. */
const ROUTES: Record<string, { at: string; files: Record<string, string> }> = {
  'the plugin itself': { at: '', files: {} },
  'a marketplace that holds it': { at: 'plugins/plug/', files: { [MARKETPLACE]: marketplaceOf('./plugins/plug') } },
  'a marketplace that is the plugin': { at: '', files: { [MARKETPLACE]: marketplaceOf('./') } },
  'a skill beside the plugin': { at: '', files: { [ROOT_SKILL]: skillNamed('plug') } },
  'a skill beside a marketplace that is the plugin': { at: '', files: { [ROOT_SKILL]: skillNamed('plug'), [MARKETPLACE]: marketplaceOf('./') } },
  'a skill beside a marketplace that holds it': { at: 'plugins/plug/', files: { [ROOT_SKILL]: skillNamed('shop'), [MARKETPLACE]: marketplaceOf('./plugins/plug') } },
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

function treeOf(route: string, changed: Record<string, string> = {}): { root: string; at: string } {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-inventory-'));
  roots.push(root);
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

describe.each(Object.keys(ROUTES))('vat audit of %s', (route) => {
  const denied: string[] = [];
  afterEach(() => {
    for (const path of denied.splice(0)) if (existsSync(path)) chmodSync(path, 0o755);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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

  it('says once that a file the plugin declares is not there', async () => {
    const manifest = { ...JSON.parse(PLUGIN_FILES[PLUGIN] ?? '') as object, commands: ['./commands/gone.md'] };
    const issues = (await runAudit(treeOf(route, { [PLUGIN]: JSON.stringify(manifest) }).root)).flatMap((result) => result.issues);
    expect(issues.filter((issue) => issue.code === 'COMPONENT_DECLARED_BUT_MISSING')).toHaveLength(1);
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

describe('vat audit of a file Claude refuses to load for its encoding', () => {
  const encodings: Record<string, (text: string) => Buffer> = {
    'a byte-order mark': (text) => Buffer.from(`\uFEFF${text}`, 'utf-8'),
    'UTF-16': (text) => Buffer.from(`\uFEFF${text}`, 'utf16le'),
  };

  it.each(Object.keys(encodings).flatMap((encoding) => [PLUGIN, HOOKS, '.mcp.json', MARKETPLACE].map((file) => ({ encoding, file }))))(
    'files one error on a $file with $encoding', async ({ encoding, file }) => {
      const { root } = treeOf('a marketplace that is the plugin');
      const path = safePath.join(root, file);
      writeFileSync(path, encodings[encoding]?.(readFileSync(path, 'utf-8')) ?? '');
      const { codes } = await findingsOn(root, file);
      expect(codes).toEqual([file === MARKETPLACE ? 'MARKETPLACE_INVALID_JSON' : 'PLUGIN_INVALID_JSON']);
    });
});

describe('vat audit of a marketplace that is its own plugin, with no plugin.json', () => {
  it.each([HOOKS, '.mcp.json', SKILL])('files one finding on a broken %s', async (file) => {
    const { root } = treeOf('a marketplace that is the plugin', { [file]: BROKEN[file] ?? '' });
    rmSync(safePath.join(root, PLUGIN));
    expect((await findingsOn(root, file)).codes).toHaveLength(1);
  });
});

describe('vat audit of a directory, a skill of a plugin left out', () => {
  it('says nothing of a broken SKILL.md that --exclude leaves out', async () => {
    const { root } = treeOf('a directory above it', { [SKILL]: BROKEN[SKILL] ?? '' });
    const found = await mapInOrder([['plug/skills/**'], []], async (exclude) =>
      (await runAudit(root, { exclude })).flatMap((result) => result.issues).filter((issue) => issue.location === `plug/${SKILL}`).length);
    expect(found).toEqual([0, 1]);
  });
});
