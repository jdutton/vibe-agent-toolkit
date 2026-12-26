/** One part of a tree that VAT will not read costs that part and says so; the rest is audited. And what `--exclude` names is not spoken of. */
import nodeFs, { chmodSync } from 'node:fs';
import { basename } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { asLongChain, documentOf, marketplaceOf } from '../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-refused-part-');
afterEach(() => {
  scratch.cleanupAll();
});

const REFUSED = 'SCAN_PATH_UNREADABLE';
const PLUGIN_JSON = '.claude-plugin/plugin.json';
const SHOP_JSON = '.claude-plugin/marketplace.json';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const MANIFEST = '{"name":"plug","version":"1.0.0","description":"A plugin.","author":{"name":"Me"},"license":"MIT"}';
const LISTED = '---\n- a list\n---\n\n# One\n';
const skill = (name: string, body = ''): string => `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n${body}`;
const DECLARED = { [CONFIG]: 'skills:\n  include:\n    - "skills/*/SKILL.md"\n', 'skills/one/SKILL.md': skill('one'), 'skills/two/SKILL.md': skill('two') };
const links = symlinkCapability();
const withLinks = it.skipIf(links === null);

function link(root: string, from: string, to: string, type: 'file' | 'dir'): void {
  if (links !== null) createSymlink(links, safePath.join(root, to), safePath.join(root, from), type);
}

/** `files` in the directory `t` of a tree of its own, the part `refused` of it at the end of more links than VAT follows. */
function treeOf(files: Readonly<Record<string, string>>, refused?: string, type: 'file' | 'dir' = 'file'): string {
  const root = scratch.create();
  plantFiles(safePath.join(root, 't'), files);
  if (refused !== undefined) asLongChain(type)(safePath.join(root, 't', refused), root);
  return safePath.join(root, 't');
}

/** What the audit of `path` examined, and each finding as `code place`: once, for two steps may each say of one part that they could not read it. */
async function saidOf(path: string, options: Parameters<typeof documentOf>[2] = {}): Promise<{ examined: string[]; said: string[] }> {
  const { data, findings } = await documentOf('named', path, options);
  return {
    examined: data.files.filter(({ type }) => type !== 'unknown').map(({ type, path: at }) => `${type} ${at}`),
    said: [...new Set(findings.map(({ code, location }) => `${code} ${location ?? '?'}`))],
  };
}

describe('an audit with a part it may not read', () => {
  withLinks('examines the plugin whose own SKILL.md is refused', async () => {
    const root = treeOf({ [PLUGIN_JSON]: MANIFEST, 'SKILL.md': skill('plug') }, 'SKILL.md');
    expect(await saidOf(root)).toEqual({ examined: ['claude-plugin .'], said: [`${REFUSED} SKILL.md`] });
  });

  withLinks('examines the skills of a plugin whose plugin.json is refused', async () => {
    const { examined, said } = await saidOf(treeOf({ [PLUGIN_JSON]: MANIFEST, 'skills/one/SKILL.md': skill('one') }, PLUGIN_JSON));
    expect(examined).toEqual(['agent-skill skills/one/SKILL.md']);
    // One says it of the directory, which has no place of its own in the report: it is its root.
    expect(said).toEqual([`${REFUSED} ?`, `${REFUSED} ${PLUGIN_JSON}`]);
  });

  it('examines the plugin beside a marketplace.json that is a directory', async () => {
    const { examined, said } = await saidOf(treeOf({ [PLUGIN_JSON]: MANIFEST, [`${SHOP_JSON}/x.txt`]: 'x' }));
    expect(examined).toContain('claude-plugin .');
    expect(said.filter((one) => !one.endsWith(SHOP_JSON))).toEqual([]);
    expect(said).toHaveLength(1);
  });

  withLinks('examines the other skills a config declares', async () => {
    expect(await saidOf(treeOf(DECLARED, 'skills/one/SKILL.md'))).toEqual({ examined: ['agent-skill skills/two/SKILL.md'], said: [`${REFUSED} skills/one/SKILL.md`] });
  });

  withLinks('examines the skills under a config it may not read, from wherever it starts', async () => {
    const root = treeOf(DECLARED, CONFIG);
    expect(await saidOf(root)).toEqual({ examined: ['agent-skill skills/one/SKILL.md', 'agent-skill skills/two/SKILL.md'], said: [`${REFUSED} ${CONFIG}`] });
    expect((await saidOf(safePath.join(root, 'skills/one/SKILL.md'))).examined).toHaveLength(1);
  });

  withLinks('examines a declared skill that links to a document it may not read', async () => {
    const files = { ...DECLARED, 'skills/one/SKILL.md': skill('one', '\n[Notes](notes.md)\n'), 'skills/one/notes.md': '# Notes\n' };
    const { examined, said } = await saidOf(treeOf(files, 'skills/one/notes.md'));
    expect(examined).toHaveLength(2);
    expect(said).toEqual([`${REFUSED} skills/one/notes.md`, 'LINK_TARGET_UNREADABLE skills/one/SKILL.md']);
  });
});

describe('an audit that meets a link', () => {
  withLinks('says that it cannot be followed, whatever its name and however many links lead to it', async () => {
    const root = treeOf({ [PLUGIN_JSON]: MANIFEST, 'skills/two/SKILL.md': skill('two'), 'ext/one/SKILL.md': skill('one') }, 'ext/one', 'dir');
    link(root, 'skills/one', 'ext/one', 'dir');
    expect((await saidOf(safePath.join(root, '..'))).said).toEqual(expect.arrayContaining([`${REFUSED} t/skills/one`, `${REFUSED} t/ext/one`]));
  });

  withLinks('says of a SKILL.md, a manifest or a registry that it is a link and was not followed', async () => {
    const root = treeOf({ 'one/SKILL.md': skill('one'), 'x/shared.md': skill('two'), 'x/plugin.json': MANIFEST, 'plug/skills/a.txt': 'a', 'two/a.txt': 'a' });
    link(root, 'two/SKILL.md', 'x/shared.md', 'file');
    link(root, 'plug/.claude-plugin', 'x', 'dir');
    // Neither a name that says nothing, nor a skill that was examined where it is, is a gap.
    link(root, 'two/notes.md', 'x/shared.md', 'file');
    link(root, 'x/SKILL.md', 'one/SKILL.md', 'file');
    const { examined, said } = await saidOf(root);
    expect(examined).toEqual(['agent-skill one/SKILL.md']);
    expect(said.toSorted((a, b) => a.localeCompare(b))).toEqual([`${REFUSED} plug/.claude-plugin`, `${REFUSED} two/SKILL.md`]);
    expect((await saidOf(root, { exclude: ['two', 'plug/**'] })).said).toEqual([]);
  });

  withLinks('back to the marketplace it is in enters it once', async () => {
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/plug', './plugins/back'), [`plugins/plug/${PLUGIN_JSON}`]: MANIFEST });
    link(root, 'plugins/back', '.', 'dir');
    const { examined } = await saidOf(root);
    expect(examined).toEqual(['marketplace .', 'claude-plugin plugins/plug']);
  });
});

/**
 * Have the system's `lstat` follow a chain of any length, where VAT's own walk refuses it: on Windows CI the system's
 * `lstat` gave no ELOOP through the matrix's chain, where macOS's does. Where VAT refuses a part is then VAT's to say.
 */
function withSystemFollowingFurther(): void {
  const lstat = nodeFs.lstatSync;
  vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((path: string, options?: Parameters<typeof lstat>[1]) => {
    try {
      return lstat(path, options);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ELOOP') throw error;
      let dir = safePath.resolve(path, '..');
      while (lstat(dir).isSymbolicLink()) dir = safePath.resolve(dir, '..', nodeFs.readlinkSync(dir));
      return lstat(safePath.join(dir, basename(path)), options);
    }
  }) as typeof nodeFs.lstatSync);
}

/** Where each refusal the audit of `path` reports is filed, as often as it is said. */
async function refusalsOf(path: string, options: Parameters<typeof documentOf>[2] = {}): Promise<string[]> {
  const { findings } = await documentOf('named', path, options);
  return findings.filter(({ code }) => code === REFUSED).map(({ location }) => location ?? '.');
}

/** Each part of a plugin that may be a link, what it leads to in the directory nobody may read, and what `--exclude` leaves it out by. */
const INTO_DENIED: Readonly<Record<string, readonly [to: string, type: 'file' | 'dir', exclude: readonly string[]]>> = {
  hooks: ['h', 'dir', ['hooks', 'hooks/**']],
  '.mcp.json': ['m.json', 'file', ['.mcp.json']],
  'skills/one': ['s', 'dir', ['skills/one', 'skills/one/**']],
};

/** The refusals of an audit of a plugin whose `parts` are links into a directory nobody may read, and of one that excludes them. */
async function refusalsIntoDenied(parts: readonly string[]): Promise<{ said: string[]; excluded: string[] }> {
  const root = treeOf({ [PLUGIN_JSON]: MANIFEST, 'skills/.keep': '' });
  const denied = safePath.join(root, '..', 'out', 'denied');
  plantFiles(denied, { 'h/hooks.json': '{"hooks":{}}', 'm.json': '{}', 's/SKILL.md': skill('one') });
  for (const part of parts) {
    const [to, type] = INTO_DENIED[part] ?? [];
    if (to !== undefined && type !== undefined) link(root, part, `../out/denied/${to}`, type);
  }
  chmodSync(denied, 0o000);
  try {
    const exclude = parts.flatMap((part) => INTO_DENIED[part]?.[2] ?? []);
    return { said: await refusalsOf(root), excluded: await refusalsOf(root, { exclude }) };
  } finally {
    chmodSync(denied, 0o755);
  }
}

describe('an audit of a plugin with a link into a directory nobody may read', () => {
  it.skipIf(links === null || CANNOT_DENY_READS).each([
    // The walk says it of the link it did not follow, and the plugin of the part it could not read.
    [['hooks'], ['hooks', 'hooks']],
    [['.mcp.json'], ['.mcp.json', '.mcp.json']],
    [['skills/one'], ['skills/one', 'skills/one']],
    [['hooks', '.mcp.json'], ['.mcp.json', '.mcp.json', 'hooks', 'hooks']],
  ])('files it at the link and nowhere else, and nothing once it is excluded: %j', async (parts, said) => {
    const refusals = await refusalsIntoDenied(parts);
    expect({ ...refusals, said: refusals.said.toSorted((a, b) => a.localeCompare(b)) }).toEqual({ said, excluded: [] });
  });
});

describe('an audit with a directory at the end of more links than VAT follows, where the system follows them all', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  withLinks('says once that the directory may not be read, and of nothing in it', async () => {
    const root = treeOf({ [PLUGIN_JSON]: MANIFEST, 'hooks/hooks.json': '{"hooks":{}}' }, 'hooks', 'dir');
    withSystemFollowingFurther();
    expect(await refusalsOf(root)).toEqual(['hooks']);
  });

  withLinks('says once of a plugin that its manifests may not be read', async () => {
    const root = treeOf({ [PLUGIN_JSON]: MANIFEST }, '.claude-plugin', 'dir');
    withSystemFollowingFurther();
    expect((await refusalsOf(root)).filter((location) => location === '.')).toEqual(['.']);
  });
});

describe('--exclude', () => {
  const plugin = { [PLUGIN_JSON]: MANIFEST, 'hooks/extra.json': '{', 'hooks/hooks.json': '{', 'skills/one/SKILL.md': LISTED, 'skills/two/SKILL.md': skill('two') };

  it('leaves out what it names of a named plugin: a skill, a file of it and what only --compat reads', async () => {
    const root = treeOf(plugin);
    expect((await saidOf(root, { compat: true })).said.length).toBeGreaterThan(2);
    expect(await saidOf(root, { compat: true, exclude: ['skills/one', 'hooks/**'] })).toEqual({ examined: ['claude-plugin .', 'agent-skill skills/two/SKILL.md'], said: [] });
  });

  it('leaves a held plugin out of what was examined', async () => {
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/plug'), ...Object.fromEntries(Object.entries(plugin).map(([path, text]) => [`plugins/plug/${path}`, text])) });
    expect(await saidOf(root, { compat: true, exclude: ['plugins/plug'] })).toEqual({ examined: ['marketplace .'], said: [] });
  });

  it('does not silence the manifest of the very plugin that was named', async () => {
    const root = treeOf({ [PLUGIN_JSON]: '{', 'skills/two/SKILL.md': skill('two') });
    expect((await saidOf(root, { exclude: ['.claude-plugin/**'] })).said).toEqual([`PLUGIN_INVALID_JSON ${PLUGIN_JSON}`]);
  });

  withLinks('leaves out a refused document that a skill links', async () => {
    const root = treeOf({ 'SKILL.md': skill('one', '\n[Notes](notes.md)\n'), 'notes.md': '# Notes\n' }, 'notes.md');
    expect((await saidOf(root)).said).toEqual([`${REFUSED} notes.md`, 'LINK_TARGET_UNREADABLE SKILL.md']);
    expect((await saidOf(root, { exclude: ['notes.md'] })).said).toEqual([]);
  });
});
