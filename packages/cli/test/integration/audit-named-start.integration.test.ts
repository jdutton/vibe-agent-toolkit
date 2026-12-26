/**
 * An audit of a plugin or a marketplace by its own path: it is walked as from the directory above, each option means there
 * what it does for any directory, and what only naming it gives is still given.
 */
import { chmodSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentOf, HOST, linkTo, marketplaceOf, saidOf } from '../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-named-start-');
afterEach(() => {
  vi.unstubAllEnvs();
  scratch.cleanupAll();
});

const PLUGIN = '.claude-plugin/plugin.json';
const SHOP = '.claude-plugin/marketplace.json';
const NO_FRONTMATTER = '# Nothing\n';
const SKILL = '---\nname: one\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# One\n';
const MISSING = 'COMPONENT_DECLARED_BUT_MISSING';
const pluginOf = (more: Readonly<Record<string, unknown>> = {}): string => JSON.stringify({ name: 'plug', version: '1.0.0', description: 'A plugin.', author: { name: 'T' }, license: 'MIT', ...more });

/** A plugin with a skill in each place, and a plugin in it. */
const DEEP = {
  [`p/${PLUGIN}`]: pluginOf(),
  'p/skills/one/SKILL.md': SKILL,
  'p/skills/group/two/SKILL.md': SKILL,
  'p/extra/SKILL.md': SKILL,
  [`p/nested/${PLUGIN}`]: pluginOf(),
  'p/nested/skills/in/SKILL.md': SKILL,
} as const;
const EVERYTHING = ['agent-skill extra/SKILL.md', 'agent-skill nested/skills/in/SKILL.md', 'agent-skill skills/group/two/SKILL.md', 'agent-skill skills/one/SKILL.md', 'claude-plugin .', 'claude-plugin nested'];

function treeOf(files: Readonly<Record<string, string>>): string {
  const root = scratch.create();
  plantFiles(root, files);
  return root;
}

const rowsOf = async (dir: string, options?: Parameters<typeof documentOf>[2], from?: string): Promise<string[]> => (await saidOf(dir, options, from)).rows;

describe('a plugin that is named', () => {
  it('has all beneath it examined, once', async () => {
    expect(await rowsOf(safePath.join(treeOf(DEEP), 'p'))).toEqual(EVERYTHING);
  });

  it('has the notes of each plugin in it said once, from above and by name, and those of a plugin in a skill by each', async () => {
    const notes = { 'p/CLAUDE.md': '# N\n', 'p/nested/CLAUDE.md': '# N\n', 's/SKILL.md': SKILL, [`s/kid/${PLUGIN}`]: pluginOf(), 's/kid/CLAUDE.md': '# N\n' };
    const root = treeOf({ ...DEEP, ...notes });
    const notesOf = async (dir: string): Promise<(string | undefined)[]> => (await documentOf('named', dir, {})).findings.filter(({ code }) => code === 'PACKAGED_AGENT_INSTRUCTION_FILE').map(({ location }) => location).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''));
    // The config of the skill may silence what is found in it, and is not that of the plugin.
    expect(await notesOf(root)).toEqual(['p/CLAUDE.md', 'p/nested/CLAUDE.md', 's/kid/CLAUDE.md', 's/kid/CLAUDE.md']);
    expect(await notesOf(safePath.join(root, 'p'))).toEqual(['CLAUDE.md', 'nested/CLAUDE.md']);
  });

  it.each([['its own directory lists', marketplaceOf('./skills/one')], ['it does not list', marketplaceOf()]])('has a broken SKILL.md said once, deeper than --no-recursive looks, that %s as a marketplace alone', async (_what, listing) => {
    const root = treeOf({ [SHOP]: listing, 'skills/one/SKILL.md': NO_FRONTMATTER });
    expect((await saidOf(root, { recursive: false })).findings).toEqual(['SKILL_MISSING_FRONTMATTER skills/one/SKILL.md']);
  });

  it('has a plugin it lists as a marketplace, and its notes, reported once when --no-recursive or git leaves it out of the walk', async () => {
    const listing = marketplaceOf('./far/kid', './skills/one');
    const root = treeOf({ [PLUGIN]: pluginOf(), [SHOP]: listing, [`far/kid/${PLUGIN}`]: pluginOf(), 'far/kid/CLAUDE.md': '# N\n', 'skills/one/SKILL.md': SKILL, 'skills/one/CLAUDE.md': '# N\n' });
    const once = { rows: ['agent-skill skills/one/SKILL.md', 'claude-plugin .', 'claude-plugin far/kid', 'marketplace .'], findings: ['PACKAGED_AGENT_INSTRUCTION_FILE far/kid/CLAUDE.md', 'PACKAGED_AGENT_INSTRUCTION_FILE skills/one/CLAUDE.md'] };
    expect(await saidOf(root, { recursive: false })).toEqual(once);
    runGitOrThrow(['init', '-q'], { cwd: root });
    for (const ignored of ['far/\nskills/\n', 'far/\nskills/one/SKILL.md\n']) {
      plantFiles(root, { '.gitignore': ignored });
      expect(await saidOf(root)).toEqual(once);
    }
  });

  it.skipIf(!HOST.links)('has each path to a skill that its manifest omits, though two lead to one skill', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf({ skills: ['./more'] }), 'skills/one/SKILL.md': SKILL });
    linkTo(safePath.join(root, 'skills/one'), safePath.join(root, 'skills/also'), 'dir');
    expect((await saidOf(root)).findings.filter((finding) => finding.startsWith('COMPONENT_PRESENT'))).toEqual(['COMPONENT_PRESENT_BUT_UNDECLARED skills/also/SKILL.md', 'COMPONENT_PRESENT_BUT_UNDECLARED skills/one/SKILL.md']);
  });

  it.skipIf(CANNOT_DENY_READS)('has the notes in a skill it ships said once, when a part of it is refused and a SKILL.md is beside its manifest', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), 'SKILL.md': SKILL, 'skills/one/SKILL.md': SKILL, 'skills/one/CLAUDE.md': '# N\n', 'bin/run.py': 'x = 1\n' });
    const bin = safePath.join(root, 'bin');
    chmodSync(bin, 0o000);
    try {
      expect((await saidOf(root, { recursive: false })).findings.filter((finding) => finding.startsWith('PACKAGED_AGENT'))).toEqual(['PACKAGED_AGENT_INSTRUCTION_FILE skills/one/CLAUDE.md']);
    } finally {
      chmodSync(bin, 0o755);
    }
  });

  it.skipIf(!HOST.links)('has each link that the walk does not follow, though two lead to one place', async () => {
    const root = treeOf({ [`p/${PLUGIN}`]: pluginOf(), 'out/SKILL.md': SKILL, 'p/one/x.txt': '', 'p/two/x.txt': '' });
    for (const link of ['also', 'extra']) linkTo(safePath.join(root, 'out'), safePath.join(root, 'p', link), 'dir');
    linkTo(safePath.join(root, 'out/SKILL.md'), safePath.join(root, 'p/one/SKILL.md'), 'file');
    linkTo(safePath.join(root, 'out/SKILL.md'), safePath.join(root, 'p/two/SKILL.md'), 'file');
    expect((await saidOf(safePath.join(root, 'p'))).findings).toEqual(['SCAN_PATH_UNREADABLE one/SKILL.md', 'SCAN_PATH_UNREADABLE two/SKILL.md']);
  });

  it.skipIf(!HOST.links)('has a skill it ships examined whose SKILL.md is a link, though it lists the directory of the skill as a plugin', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), [SHOP]: marketplaceOf('./skills/one'), 'skills/one/x.txt': '', 'doc.md': NO_FRONTMATTER });
    linkTo(safePath.join(root, 'doc.md'), safePath.join(root, 'skills/one/SKILL.md'), 'file');
    const { rows, findings } = await saidOf(root);
    expect(rows).toEqual(['agent-skill skills/one/SKILL.md', 'claude-plugin .', 'marketplace .']);
    expect(findings).toEqual(['SKILL_MISSING_FRONTMATTER skills/one/SKILL.md']);
  });

  it('is looked into one level under --no-recursive, with the skills it ships', async () => {
    expect(await rowsOf(safePath.join(treeOf(DEEP), 'p'), { recursive: false })).toEqual(['agent-skill skills/one/SKILL.md', 'claude-plugin .', 'claude-plugin nested']);
  });

  it('is rid of what --exclude names, from the directory named', async () => {
    expect(await rowsOf(safePath.join(treeOf(DEEP), 'p'), { exclude: ['extra/**', 'nested', 'skills/one/**'] })).toEqual(['agent-skill skills/group/two/SKILL.md', 'claude-plugin .']);
  });

  it('is rid of what the resources.exclude of its project names, unless it is itself what that names', async () => {
    const config = (pattern: string): string => `version: 1\nresources:\n  exclude: ["${pattern}"]\n`;
    const root = treeOf({ ...DEEP, 'vibe-agent-toolkit.config.yaml': config('p/{extra,nested,skills/one}/**') });
    expect(await rowsOf(safePath.join(root, 'p'))).toEqual(['agent-skill skills/group/two/SKILL.md', 'claude-plugin .']);
    plantFiles(root, { 'vibe-agent-toolkit.config.yaml': config('p/**') });
    expect(await rowsOf(safePath.join(root, 'p'))).toEqual(EVERYTHING);
  });

  it('is examined when git ignores it, and what git ignores in it is not, but for the skills it ships', async () => {
    const root = treeOf({ ...DEEP, '.gitignore': 'p/\n' });
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect(await rowsOf(safePath.join(root, 'p'))).toEqual(EVERYTHING);
    plantFiles(root, { '.gitignore': 'p/extra/\np/nested/\np/skills/one/\n' });
    expect(await rowsOf(safePath.join(root, 'p'))).toEqual(['agent-skill skills/group/two/SKILL.md', 'agent-skill skills/one/SKILL.md', 'claude-plugin .']);
    expect(await rowsOf(safePath.join(root, 'p'), { includeArtifacts: true })).toEqual(EVERYTHING);
  });

  it('is one when git ignores its manifest, or --exclude names it', async () => {
    const root = treeOf({ ...DEEP, '.gitignore': '/p/.claude-plugin/\n' });
    expect(await rowsOf(safePath.join(root, 'p'), { exclude: ['.claude-plugin/**'] })).toEqual(EVERYTHING);
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect(await rowsOf(safePath.join(root, 'p'))).toEqual(EVERYTHING);
  });

  it('has a compatibility block for itself and for each plugin in it', async () => {
    const { data } = await documentOf('named', safePath.join(treeOf(DEEP), 'p'), { compat: true });
    expect(data.files.filter((row) => 'compatibility' in row).map(({ path }) => path).toSorted((a, b) => a.localeCompare(b))).toEqual(['.', 'nested']);
  });

  it('has the settings asked of itself and of each plugin in it', async () => {
    const root = treeOf({ ...DEEP, 'settings.json': '{"disableAllHooks":true}', 'p/nested/hooks/hooks.json': '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]}}' });
    const { findings } = await saidOf(safePath.join(root, 'p'), { compat: true, settings: safePath.join(root, 'settings.json') });
    expect(findings.filter((line) => line.startsWith('SETTINGS_POLICY_CONFLICT'))).toHaveLength(1);
  });

  it('is asked for what it declares, and a plugin in it that nothing names is not', async () => {
    const root = treeOf({ ...DEEP, [`p/${PLUGIN}`]: pluginOf({ commands: './gone.md' }), [`p/nested/${PLUGIN}`]: pluginOf({ commands: './gone.md' }) });
    const missing = async (dir: string): Promise<string[]> => (await saidOf(dir)).findings.filter((line) => line.startsWith(MISSING));
    expect(await missing(safePath.join(root, 'p'))).toEqual([`${MISSING} ${PLUGIN}`]);
    expect(await missing(root)).toEqual([]);
  });

  it.skipIf(!HOST.links)('has a skill examined that it links from outside, and nothing else that a link leads to', async () => {
    const root = treeOf({ [`p/${PLUGIN}`]: pluginOf(), 'p/skills/one/SKILL.md': SKILL, 'out/two/SKILL.md': NO_FRONTMATTER, 'out/two/deeper/SKILL.md': NO_FRONTMATTER });
    linkTo(safePath.join(root, 'out/two'), safePath.join(root, 'p/skills/two'), 'dir');
    linkTo(safePath.join(root, 'out'), safePath.join(root, 'p/docs'), 'dir');
    for (const inGit of [false, true]) {
      if (inGit) runGitOrThrow(['init', '-q'], { cwd: root });
      expect(await saidOf(safePath.join(root, 'p'))).toEqual({ rows: ['agent-skill skills/one/SKILL.md', 'agent-skill skills/two/SKILL.md', 'claude-plugin .'], findings: ['SKILL_MISSING_FRONTMATTER skills/two/SKILL.md'] });
    }
  });

  it.skipIf(!HOST.links)('is walked through a link to it', async () => {
    const root = treeOf(DEEP);
    linkTo(safePath.join(root, 'p'), safePath.join(root, 'link'), 'dir');
    for (const inGit of [false, true]) {
      if (inGit) runGitOrThrow(['init', '-q'], { cwd: root });
      expect(await rowsOf(safePath.join(root, 'link'))).toEqual(EVERYTHING);
    }
  });

  it('is walked when it is cloned from a URL', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), 'extra/SKILL.md': SKILL });
    runGitOrThrow(['init', '-q'], { cwd: root });
    runGitOrThrow(['add', '-A'], { cwd: root });
    runGitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x'], { cwd: root });
    expect(await rowsOf(root, {}, 'by git URL')).toEqual(['agent-skill extra/SKILL.md', 'claude-plugin .']);
  });
});

describe('a marketplace that is named', () => {
  const GONE = pluginOf({ commands: './gone.md' });

  it('has its plugins asked for what they declare, and one that it does not list is examined and not asked', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./plugins/a'), [`m/plugins/a/${PLUGIN}`]: GONE, [`m/plugins/b/${PLUGIN}`]: GONE });
    expect(await saidOf(safePath.join(root, 'm'))).toEqual({ rows: ['claude-plugin plugins/a', 'claude-plugin plugins/b', 'marketplace .'], findings: [`${MISSING} plugins/a/${PLUGIN}`] });
  });

  it('beside a plugin.json or a SKILL.md is asked for its plugins too', async () => {
    for (const beside of [{ [`m/${PLUGIN}`]: pluginOf() }, { 'm/SKILL.md': SKILL }]) {
      const root = treeOf({ ...beside, [`m/${SHOP}`]: marketplaceOf('./a', './gone'), [`m/a/${PLUGIN}`]: GONE });
      const { rows, findings } = await saidOf(safePath.join(root, 'm'));
      expect(rows).toEqual(expect.arrayContaining(['claude-plugin a', 'marketplace .']));
      expect(findings).toEqual([`${MISSING} a/${PLUGIN}`, 'MARKETPLACE_PLUGIN_SOURCE_MISSING gone']);
    }
  });

  it('has each plugin it lists examined that the walk does not meet: deeper, ignored by git', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./plugins/a'), [`m/plugins/a/${PLUGIN}`]: GONE, 'm/plugins/a/skills/one/SKILL.md': SKILL, '.gitignore': '/m/plugins/\n' });
    const all = { rows: ['agent-skill plugins/a/skills/one/SKILL.md', 'claude-plugin plugins/a', 'marketplace .'], findings: [`${MISSING} plugins/a/${PLUGIN}`] };
    expect(await saidOf(safePath.join(root, 'm'), { recursive: false })).toEqual(all);
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect(await saidOf(safePath.join(root, 'm'))).toEqual(all);
    plantFiles(root, { '.gitignore': '/m/plugins/a/.claude-plugin/\n' });
    expect(await saidOf(safePath.join(root, 'm'))).toEqual(all);
    expect(await rowsOf(safePath.join(root, 'm'), { exclude: ['plugins/**'] })).toEqual(['marketplace .']);
  });

  it.skipIf(!HOST.links)('has a plugin examined that it lists by a link', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a'), [`m/held/deep/${PLUGIN}`]: GONE, 'm/held/deep/extra/SKILL.md': NO_FRONTMATTER });
    linkTo(safePath.join(root, 'm/held/deep'), safePath.join(root, 'm/a'), 'dir');
    // Said of the place it is met at, and asked of the one that is listed.
    const { rows, findings } = await saidOf(safePath.join(root, 'm'));
    expect(rows.filter((row) => row.startsWith('claude-plugin') || row.startsWith('marketplace'))).toEqual(expect.arrayContaining(['marketplace .', 'claude-plugin a']));
    expect(findings.filter((line) => line.startsWith(MISSING))).toHaveLength(1);
    expect(findings.filter((line) => line.startsWith('SKILL_MISSING_FRONTMATTER'))).toHaveLength(1);
  });
});

describe('a file that is named', () => {
  it('is all that is audited, whatever is beside it', async () => {
    const root = treeOf({ ...DEEP, 'p/SKILL.md': SKILL, 'p/installed_plugins.json': '{"version":2,"plugins":{}}' });
    expect(await rowsOf(safePath.join(root, 'p/SKILL.md'))).toEqual(['agent-skill SKILL.md']);
    expect(await rowsOf(safePath.join(root, 'p/installed_plugins.json'))).toEqual(['registry installed_plugins.json']);
  });
});
