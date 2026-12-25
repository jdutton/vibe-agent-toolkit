/** What a check found is said once, however often it met it. What another check found of the same file, with another code, stays. */
import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentOf } from '../../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-said-once-');
afterEach(() => {
  vi.unstubAllEnvs();
  scratch.cleanupAll();
});

const MANIFEST = '{"name":"plug","version":"1.0.0","description":"A plugin.","author":{"name":"Me"},"license":"MIT"}';
const LISTED = '---\n- a list\n---\n\n# One\n';
const NOT_JSON = '{ this is not JSON';
const links = symlinkCapability();

function treeOf(files: Readonly<Record<string, string>>): string {
  const root = scratch.create();
  plantFiles(root, files);
  return root;
}

/** Each finding whose code is one of `codes`, as `code place`. */
async function said(root: string, codes: readonly string[], options: Parameters<typeof documentOf>[2] = {}, way = 'named'): Promise<string[]> {
  const { findings } = await documentOf(way, root, options);
  return findings.filter(({ code }) => codes.includes(code)).map(({ code, location }) => `${code} ${location ?? '?'}`);
}

describe('vat audit says what each check found', () => {
  it.skipIf(links === null)('of a skill that a plugin links: what is wrong with it, once for each path to it', async () => {
    const root = treeOf({ 'ext/one/SKILL.md': LISTED, 'plug/.claude-plugin/plugin.json': MANIFEST, 'plug/skills/two/SKILL.md': LISTED });
    if (links !== null) createSymlink(links, safePath.join(root, 'ext/one'), safePath.join(root, 'plug/skills/one'), 'dir');
    expect(await said(root, ['SKILL_MISSING_FRONTMATTER', 'PLUGIN_INVALID_JSON'])).toEqual([
      'SKILL_MISSING_FRONTMATTER ext/one/SKILL.md', 'SKILL_MISSING_FRONTMATTER plug/skills/one/SKILL.md', 'SKILL_MISSING_FRONTMATTER plug/skills/two/SKILL.md',
    ]);
  });

  it('of a plugin in a plugin, which has the file of the inner one in its tree too', async () => {
    const root = treeOf({
      'out/.claude-plugin/plugin.json': MANIFEST, 'out/CLAUDE.md': '# Outer\n',
      'out/in/.claude-plugin/plugin.json': MANIFEST.replace('plug', 'inner'), 'out/in/CLAUDE.md': '# Inner\n',
    });
    const code = 'PACKAGED_AGENT_INSTRUCTION_FILE';
    expect((await said(root, [code])).toSorted((a, b) => a.localeCompare(b))).toEqual([`${code} out/CLAUDE.md`, `${code} out/in/CLAUDE.md`, `${code} out/in/CLAUDE.md`]);
  });

  it.each([
    ['hooks/hooks.json', 'PLUGIN_INVALID_JSON'],
    ['.claude-plugin/plugin.json', 'PLUGIN_INVALID_JSON'],
  ])('of %s, and that --compat could not use it either', async (file, code) => {
    const root = treeOf({ '.claude-plugin/plugin.json': MANIFEST, [file]: NOT_JSON });
    expect(await said(root, [code, 'COMPAT_NOT_CHECKED'], { compat: true })).toEqual(expect.arrayContaining([`${code} ${file}`, expect.stringContaining('COMPAT_NOT_CHECKED')]));
  });

  it('of a file that only --compat reads, once, as not checked', async () => {
    const root = treeOf({ '.claude-plugin/plugin.json': MANIFEST, 'hooks/extra.json': NOT_JSON });
    expect(await said(root, ['PLUGIN_INVALID_JSON', 'COMPAT_NOT_CHECKED'], { compat: true })).toEqual(['COMPAT_NOT_CHECKED hooks/extra.json']);
  });
});

describe('vat audit --user', () => {
  it('says that it could not load the config of what it audits', async () => {
    const root = treeOf({ 'vibe-agent-toolkit.config.yaml': 'skills: [\n', 'plugins/plug/.claude-plugin/plugin.json': MANIFEST });
    expect(await said(root, ['SCAN_PATH_UNREADABLE'], {}, 'with --user')).toEqual(['SCAN_PATH_UNREADABLE vibe-agent-toolkit.config.yaml']);
  });

  it('rates its findings by the config of the directory it audits', async () => {
    const code = 'PACKAGED_AGENT_INSTRUCTION_FILE';
    const config = (severity: string): string => `skills:\n  include: ["skills/*/SKILL.md"]\n  defaults:\n    validation:\n      severity:\n        ${code}: ${severity}\n`;
    const files = { 'plugins/plug/.claude-plugin/plugin.json': MANIFEST, 'plugins/plug/CLAUDE.md': '# Notes\n' };
    const askedOf = (severity: string): Promise<string[]> => said(treeOf({ ...files, 'vibe-agent-toolkit.config.yaml': config(severity) }), [code], {}, 'with --user');
    expect(await askedOf('ignore')).toEqual([]);
    expect(await askedOf('info')).toHaveLength(1);
  });
});
