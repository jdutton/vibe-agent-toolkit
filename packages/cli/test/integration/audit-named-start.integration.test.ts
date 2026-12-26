/**
 * An audit of a plugin or a marketplace by its own path: it is walked as from the directory above, each option means there
 * what it does for any directory, and what only naming it gives is still given.
 */
import { chmodSync, existsSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildAuditReport, resetAuditCaches } from '../../src/commands/audit.js';
import { documentOf, HOST, linkTo, marketplaceOf, saidOf } from '../helpers/audit-matrix.js';
import { silentLogger } from '../test-doubles.js';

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

const NOTES = 'PACKAGED_AGENT_INSTRUCTION_FILE';
const rowsOf = async (dir: string, options?: Parameters<typeof documentOf>[2], from?: string): Promise<string[]> => (await saidOf(dir, options, from)).rows;

/** The file-system calls of an audit of `root`, and its report. */
async function auditedWithCalls(root: string, options: Parameters<typeof buildAuditReport>[1] = { validation: undefined }): Promise<{ calls: number; report: Awaited<ReturnType<typeof buildAuditReport>>['report'] }> {
  const count = (): number => Object.entries(readWorkCounters()).reduce((sum, [name, times]) => (/^io\.fs\.(?:l?stat|readdir|realpath|open)$/.test(name) ? sum + times : sum), 0);
  resetAuditCaches();
  const before = count();
  const { report } = await buildAuditReport(root, options, 0, silentLogger);
  return { calls: count() - before, report };
}

/** The file-system calls of an audit of `depth` marketplaces, each of which lists the next one, and the one after it or the next again. */
async function callsOf(depth: number, beside: Readonly<Record<string, string>>, isLinked: boolean, exclude: string[]): Promise<number> {
  const levels = Array.from({ length: depth }, (_unused, level) => 'in/'.repeat(level));
  const root = treeOf(Object.fromEntries(levels.flatMap((level) => [[`${level}${SHOP}`, isLinked ? marketplaceOf('./a', './b') : marketplaceOf('./in', './in/in')], [`${level}in/in/x.txt`, ''], ...Object.entries(beside).map(([path, text]) => [`${level}${path}`, text])])));
  if (isLinked) for (const level of levels) for (const link of ['a', 'b']) linkTo(safePath.join(root, `${level}in`), safePath.join(root, `${level}${link}`), 'dir');
  const { calls, report } = await auditedWithCalls(root, { validation: undefined, exclude });
  expect(report.data?.files.filter(({ type }) => type === 'marketplace')).toHaveLength(depth);
  return calls;
}

/** The file-system calls of an audit of a marketplace that lists `listed`, each a link to `n`, a marketplace that holds eight plugins. */
async function callsThrough(listed: readonly string[]): Promise<number> {
  const held = Array.from({ length: 8 }, (_unused, index) => `p${index}`);
  const root = treeOf(Object.fromEntries([[SHOP, marketplaceOf(...listed.map((link) => `./${link}`))], [`n/${SHOP}`, marketplaceOf(...held.map((name) => `./${name}`))], ...held.map((name) => [`n/${name}/${PLUGIN}`, pluginOf()])]));
  for (const link of listed) linkTo(safePath.join(root, 'n'), safePath.join(root, link), 'dir');
  return (await auditedWithCalls(root)).calls;
}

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

  it('has a skill that is broken said once when its marketplace lists the directory of it, and as little of it as of one that is sound when --no-recursive does not reach it', async () => {
    for (const listing of [marketplaceOf('./skills/one'), marketplaceOf()]) {
      const root = treeOf({ [SHOP]: listing, 'skills/one/SKILL.md': NO_FRONTMATTER });
      expect((await saidOf(root)).findings).toEqual(['SKILL_MISSING_FRONTMATTER skills/one/SKILL.md']);
    }
    for (const text of [SKILL, NO_FRONTMATTER]) {
      expect(await saidOf(treeOf({ [SHOP]: marketplaceOf(), 'skills/one/SKILL.md': text }), { recursive: false })).toEqual({ rows: ['marketplace .'], findings: [] });
    }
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

  it.skipIf(!HOST.links)('has a skill audited once, however many links in it lead to it', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), 'skills/one/SKILL.md': SKILL });
    for (const link of ['a', 'b', 'c']) linkTo(safePath.join(root, 'skills/one'), safePath.join(root, `skills/${link}`), 'dir');
    // Each audit of a skill reads its text itself: the run keeps no store.
    const before = readWorkCounters()['skillText.noStore'] ?? 0;
    await auditedWithCalls(root);
    expect((readWorkCounters()['skillText.noStore'] ?? 0) - before).toBe(1);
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
    const config = (pattern: string): string => `resources:\n  exclude: ["${pattern}"]\n`;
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

  it('has the notes in a skill of it said once, when an exclude names its manifest', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), 'skills/one/SKILL.md': SKILL, 'skills/one/CLAUDE.md': '# N\n' });
    expect((await saidOf(root, { exclude: ['.claude-plugin/**'] })).findings).toEqual([`${NOTES} skills/one/CLAUDE.md`]);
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

/** `r/p`, a plugin whose skill `x` is a link to `outside/shared`, which holds a CLAUDE.md beneath it; in git `r` alone, or nothing. */
function linkedOut(isInGit: boolean): string {
  const root = treeOf({ [`r/p/${PLUGIN}`]: pluginOf(), 'r/p/skills/.keep': '', 'outside/shared/SKILL.md': SKILL, 'outside/shared/deep/CLAUDE.md': '# N\n' });
  linkTo(safePath.join(root, 'outside/shared'), safePath.join(root, 'r/p/skills/x'), 'dir');
  if (isInGit) runGitOrThrow(['init', '-q'], { cwd: safePath.join(root, 'r') });
  return root;
}

describe('a skill that is a link to a directory outside the audited one', () => {
  it.skipIf(!HOST.links).each([false, true])('is examined and its directory not searched, in git %s', async (isInGit) => {
    const { rows, findings } = await saidOf(safePath.join(linkedOut(isInGit), 'r/p'));
    expect([rows, findings]).toEqual([['agent-skill skills/x/SKILL.md', 'claude-plugin .'], []]);
  });

  it.skipIf(!HOST.links || CANNOT_DENY_READS)('says once that a directory beneath it may not be read', async () => {
    const root = linkedOut(false);
    const shut = safePath.join(root, 'outside/shared/shut');
    plantFiles(shut, { 'a.md': '' });
    chmodSync(shut, 0o000);
    try {
      expect((await saidOf(safePath.join(root, 'r/p'))).findings).toEqual(['SCAN_PATH_UNREADABLE skills/x/shut']);
    } finally {
      chmodSync(shut, 0o755);
    }
  });

  it.skipIf(!HOST.links)('is searched when it is the one named, by the link', async () => {
    expect((await saidOf(safePath.join(linkedOut(false), 'r/p/skills/x'))).findings).toEqual([`${NOTES} deep/CLAUDE.md`]);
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

  it('whose plugins is not a list has that said, alone and beside a plugin.json or a SKILL.md', async () => {
    for (const beside of [{}, { [`m/${PLUGIN}`]: pluginOf() }, { 'm/SKILL.md': SKILL }]) {
      const root = treeOf({ ...beside, [`m/${SHOP}`]: JSON.stringify({ name: 'm', owner: { name: 'T' }, plugins: { a: { source: './a' } } }), [`m/a/${PLUGIN}`]: GONE });
      const { findings } = await saidOf(safePath.join(root, 'm'));
      expect(findings.filter((line) => line.startsWith('MARKETPLACE_'))).toEqual([`MARKETPLACE_INVALID_SCHEMA ${SHOP}`]);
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

  it.skipIf(!HOST.links)('has a plugin that it lists by links said once, by the path that the walk has for it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a', './b'), [`m/held/deep/${PLUGIN}`]: GONE, 'm/held/deep/CLAUDE.md': '# N\n', 'm/held/deep/extra/SKILL.md': NO_FRONTMATTER });
    for (const link of ['a', 'b']) linkTo(safePath.join(root, 'm/held/deep'), safePath.join(root, 'm', link), 'dir');
    expect(await saidOf(safePath.join(root, 'm'))).toEqual({
      rows: ['agent-skill held/deep/extra/SKILL.md', 'claude-plugin held/deep', 'marketplace .'],
      findings: [`${MISSING} held/deep/${PLUGIN}`, `${NOTES} held/deep/CLAUDE.md`, 'SKILL_MISSING_FRONTMATTER held/deep/extra/SKILL.md'],
    });
  });

  it.skipIf(!HOST.links)('has the SKILL.md that git ignores in a plugin audited, though it lists the plugin by a link', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a'), [`m/kid/${PLUGIN}`]: pluginOf(), 'm/kid/SKILL.md': NO_FRONTMATTER, '.gitignore': '/m/kid/SKILL.md\n' });
    linkTo(safePath.join(root, 'm/kid'), safePath.join(root, 'm/a'), 'dir');
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect((await saidOf(safePath.join(root, 'm'))).findings).toEqual(['SKILL_MISSING_FRONTMATTER kid/SKILL.md']);
  });

  it('has a plugin that it lists in another letter case said once, where the disk has one name for both', async ({ skip }) => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./Kid'), [`m/kid/${PLUGIN}`]: GONE, 'm/kid/CLAUDE.md': '# N\n' });
    if (!existsSync(safePath.join(root, 'm/KID'))) skip();
    expect(await saidOf(safePath.join(root, 'm'))).toEqual({ rows: ['claude-plugin kid', 'marketplace .'], findings: [`${MISSING} kid/${PLUGIN}`, `${NOTES} kid/CLAUDE.md`] });
  });

  it.skipIf(!HOST.links)('has a broken skill that two links lead to said once, and nothing beneath it, which is outside it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf(), 'm/skills/x.txt': '', 'out/SKILL.md': NO_FRONTMATTER, 'out/CLAUDE.md': '# N\n' });
    for (const link of ['a', 'b']) linkTo(safePath.join(root, 'out'), safePath.join(root, 'm/skills', link), 'dir');
    const { findings } = await saidOf(safePath.join(root, 'm'));
    expect(findings.filter((line) => line.startsWith(NOTES))).toEqual([]);
    expect(findings.filter((line) => line.startsWith('SKILL_MISSING_FRONTMATTER'))).toHaveLength(1);
  });

  it.skipIf(CANNOT_DENY_READS || !HOST.links)('is examined for the rest where its .claude-plugin may not be read, once whatever links lead to it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a', './b'), 'm/kid/.claude-plugin/plugin.json': '{}', 'm/kid/hooks/hooks.json': '{bad' });
    const kid = safePath.join(root, 'm/kid');
    for (const link of ['a', 'b']) linkTo(kid, safePath.join(root, 'm', link), 'dir');
    const marker = safePath.join(kid, '.claude-plugin');
    chmodSync(marker, 0o000);
    try {
      expect((await saidOf(kid)).findings).toContain('PLUGIN_INVALID_JSON hooks/hooks.json');
      const { findings } = await saidOf(safePath.join(root, 'm'));
      expect(findings.filter((said) => said.startsWith('PLUGIN_INVALID_JSON'))).toEqual(['PLUGIN_INVALID_JSON a/hooks/hooks.json']);
      for (const link of ['a', 'b']) expect(findings).toContain(`SCAN_PATH_UNREADABLE ${link}/.claude-plugin`);
    } finally {
      chmodSync(marker, 0o755);
    }
  });

  it.skipIf(!HOST.links || CANNOT_DENY_READS)('has each plugin that it lists and that is refused said by the path it is listed by', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a', './b'), 'm/shut/x.txt': '' });
    const shut = safePath.join(root, 'm/shut');
    for (const link of ['a', 'b']) linkTo(shut, safePath.join(root, 'm', link), 'dir');
    chmodSync(shut, 0o000);
    try {
      expect((await saidOf(safePath.join(root, 'm'))).findings).toEqual(['a', 'b', 'shut'].map((path) => `SCAN_PATH_UNREADABLE ${path}`));
    } finally {
      chmodSync(shut, 0o755);
    }
  });

  it('is rid of the manifest and the SKILL.md that an exclude names, of what it lists and beside its own manifest, which is audited', async () => {
    const names = ['.claude-plugin/**', 'SKILL.md', 'a/.claude-plugin/**', 'a/SKILL.md'];
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a'), 'm/SKILL.md': NO_FRONTMATTER, [`m/a/${PLUGIN}`]: '{bad', 'm/a/SKILL.md': NO_FRONTMATTER });
    const named = safePath.join(root, 'm');
    const asked = await saidOf(named, { exclude: names });
    expect(asked).toEqual({ rows: ['marketplace .'], findings: [] });
    const fromRoot = names.map((name) => `m/${name}`);
    plantFiles(root, { 'vibe-agent-toolkit.config.yaml': `resources:\n  exclude: ${JSON.stringify(fromRoot)}\n` });
    expect(await saidOf(named)).toEqual(asked);
  });

  it.skipIf(!HOST.links)('has nothing said of a plugin that the resources.exclude of its project names by each path to it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./a', './b', './far/kid'), [`m/n/${SHOP}`]: marketplaceOf('./p'), [`m/n/p/${PLUGIN}`]: '{bad', [`m/far/kid/${PLUGIN}`]: '{bad' });
    for (const link of ['a', 'b']) linkTo(safePath.join(root, 'm/n'), safePath.join(root, 'm', link), 'dir');
    plantFiles(root, { 'vibe-agent-toolkit.config.yaml': 'resources:\n  exclude: ["m/n/**", "m/*/p/**", "m/far/kid/**"]\n' });
    expect(await saidOf(safePath.join(root, 'm'))).toEqual({ rows: ['marketplace .', 'marketplace a'], findings: [] });
  });

  it.skipIf(!HOST.links).each([
    ['a skill it ships by a link has wrong', {}, 'LINK_INTEGRITY_BROKEN kid/skills/bad/SKILL.md'],
    ['its manifest declares and is not there', { commands: ['./commands/gone.md'] }, `${MISSING} kid/${PLUGIN}`],
  ])('has what %s said of a plugin it lists, though a SKILL.md in git is a link to that plugin', async (_what, more, said) => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./kid'), [`m/kid/${PLUGIN}`]: pluginOf(more), 'm/kid/skills/.keep': '', 'm/aaa/.keep': '', 'ext/bad/SKILL.md': `${SKILL}\n[Gone](gone.md)\n` });
    linkTo(safePath.join(root, 'ext/bad'), safePath.join(root, 'm/kid/skills/bad'), 'dir');
    linkTo(safePath.join(root, 'm/kid'), safePath.join(root, 'm/aaa/SKILL.md'), 'dir');
    runGitOrThrow(['init', '-q'], { cwd: root });
    runGitOrThrow(['add', '-A'], { cwd: root });
    runGitOrThrow(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'all'], { cwd: root });
    expect((await saidOf(safePath.join(root, 'm'))).findings).toContain(said);
  });

  it.skipIf(!HOST.links)('has a skill that one plugin it lists ships by a link audited once, where a later walk meets it in another', async () => {
    const linking = SKILL.replace('# One\n', '# One\n\nSee [the notes](../../only-q.md).\n');
    const root = treeOf({ [SHOP]: marketplaceOf('./p', './q'), '.gitignore': '/q/\n', [`p/${PLUGIN}`]: pluginOf(), [`q/${PLUGIN}`]: pluginOf(), 'q/skills/one/SKILL.md': linking, 'q/only-q.md': '# Q\n', 'p/skills/.keep': '' });
    linkTo(safePath.join(root, 'q/skills/one'), safePath.join(root, 'p/skills/one'), 'dir');
    runGitOrThrow(['init', '-q'], { cwd: root });
    const before = readWorkCounters()['skillText.noStore'] ?? 0;
    const { findings, rows } = await saidOf(root);
    expect([findings.filter((said) => said.startsWith('LINK_')), rows.filter((row) => row.includes('SKILL.md')), (readWorkCounters()['skillText.noStore'] ?? 0) - before]).toEqual([[], ['agent-skill q/skills/one/SKILL.md'], 1]);
  });

  it.skipIf(!HOST.links)('looks once at a marketplace that two paths it lists lead to', async () => {
    const [none, one, two, three] = [await callsThrough([]), await callsThrough(['a']), await callsThrough(['a', 'b']), await callsThrough(['a', 'b', 'c'])];
    expect(three - two).toBe(two - one);
    expect(two - one).toBeLessThan((one - none) / 2);
  });

  it.skipIf(CANNOT_DENY_READS || !HOST.links)('has each path it lists said, to a plugin whose .claude-plugin may not be read, though the walk meets a skill in it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./l1', './l2'), [`m/real/${PLUGIN}`]: pluginOf(), 'm/real/SKILL.md': SKILL });
    for (const link of ['l1', 'l2']) linkTo(safePath.join(root, 'm/real'), safePath.join(root, 'm', link), 'dir');
    const marker = safePath.join(root, 'm/real/.claude-plugin');
    chmodSync(marker, 0o000);
    try {
      expect((await saidOf(safePath.join(root, 'm'))).findings.filter((said) => said.startsWith('SCAN_PATH_UNREADABLE'))).toEqual(['l1', 'l2', 'real'].map((path) => `SCAN_PATH_UNREADABLE ${path}/.claude-plugin`));
    } finally {
      chmodSync(marker, 0o755);
    }
  });

  it.skipIf(CANNOT_DENY_READS)('says nothing of a SKILL.md in a plugin it lists that may not be read, and audits the one beside a .claude-plugin that may not be', async () => {
    for (const [refused, beside, said] of [['kid', {}, []], ['kid/.claude-plugin', { 'kid/SKILL.md': SKILL }, ['agent-skill kid/SKILL.md']]] as const) {
      const root = treeOf({ [SHOP]: marketplaceOf('./kid'), [`kid/${PLUGIN}`]: pluginOf(), ...beside });
      chmodSync(safePath.join(root, refused), 0o000);
      try {
        const { findings, rows } = await saidOf(root, { recursive: false });
        expect([findings, rows.filter((row) => row.includes('SKILL.md'))]).toEqual([[`SCAN_PATH_UNREADABLE ${refused}`], said]);
      } finally {
        chmodSync(safePath.join(root, refused), 0o755);
      }
    }
  });

  it.skipIf(CANNOT_DENY_READS)('has a skill that is broken audited in a plugin it lists whose .claude-plugin may not be read, under --no-recursive', async () => {
    const root = treeOf({ [SHOP]: marketplaceOf('./kid'), [`kid/${PLUGIN}`]: pluginOf(), 'kid/skills/one/SKILL.md': NO_FRONTMATTER });
    const marker = safePath.join(root, 'kid/.claude-plugin');
    chmodSync(marker, 0o000);
    try {
      expect((await saidOf(root, { recursive: false })).rows).toContain('agent-skill kid/skills/one/SKILL.md');
    } finally {
      chmodSync(marker, 0o755);
    }
  });

  it('has the SKILL.md beside its manifest audited, though git ignores it', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf(), 'm/SKILL.md': SKILL, '.gitignore': '/m/SKILL.md\n' });
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect(await rowsOf(safePath.join(root, 'm'))).toEqual(['agent-skill SKILL.md', 'marketplace .']);
  });

  it('costs as much for each plugin it lists, however many it lists', async () => {
    const callsFor = async (count: number): Promise<number> => {
      const names = Array.from({ length: count }, (_unused, index) => `p${index}`);
      const root = treeOf(Object.fromEntries([[SHOP, marketplaceOf(...names.map((name) => `./${name}`))], ...names.map((name) => [`${name}/${PLUGIN}`, pluginOf()])]));
      // A path is resolved against those the walk met by what is around it, not by each it met.
      const spies = [vi.spyOn(safePath, 'relative'), vi.spyOn(safePath, 'resolve')];
      try {
        await auditedWithCalls(root);
        return spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const [ten, twenty, thirty] = [await callsFor(10), await callsFor(20), await callsFor(30)];
    // What grows faster than the plugins is the sort of what the walk met, by much less than a plugin each.
    expect(thirty - twenty - (twenty - ten)).toBeLessThan((twenty - ten) / 10 / 10);
  });

  it('has the notes of a plugin in another plugin said once, when the walk meets neither and the inner one is listed first', async () => {
    const root = treeOf({ [SHOP]: marketplaceOf('./far/out/in', './far/out'), [`far/out/${PLUGIN}`]: pluginOf(), [`far/out/in/${PLUGIN}`]: pluginOf(), 'far/out/in/CLAUDE.md': '# N\n' });
    expect((await saidOf(root, { recursive: false })).findings).toEqual([`${NOTES} far/out/in/CLAUDE.md`]);
  });

  it.skipIf(!HOST.links)('has the notes said of a plugin whose path through a link no --exclude names, though it names what the link leads to', async () => {
    const root = treeOf({ [PLUGIN]: pluginOf(), [SHOP]: marketplaceOf('./link'), [`kid/${PLUGIN}`]: pluginOf(), 'kid/CLAUDE.md': '# N\n' });
    linkTo(safePath.join(root, 'kid'), safePath.join(root, 'link'), 'dir');
    expect((await saidOf(root, { exclude: ['kid/**'] })).findings).toEqual([`${NOTES} link/CLAUDE.md`]);
  });

  it.skipIf(!HOST.links)('has the notes said of a plugin that a link in another plugin leads to, which the search of that one does not follow', async () => {
    const root = treeOf({ [`m/${SHOP}`]: marketplaceOf('./x/a'), [`m/x/${PLUGIN}`]: pluginOf(), [`m/y/${PLUGIN}`]: pluginOf(), 'm/y/CLAUDE.md': '# N\n', '.gitignore': '/m/y/\n' });
    linkTo(safePath.join(root, 'm/y'), safePath.join(root, 'm/x/a'), 'dir');
    runGitOrThrow(['init', '-q'], { cwd: root });
    expect((await saidOf(safePath.join(root, 'm'))).findings).toEqual([`${NOTES} x/a/CLAUDE.md`]);
  });

  it.skipIf(!HOST.links)('has a plugin examined through the one link to its marketplace that no --exclude names, at any depth', async () => {
    const root = treeOf({ [SHOP]: marketplaceOf('./a', './b'), 'x.txt': '', [`n/${SHOP}`]: marketplaceOf('./in'), [`n/in/${SHOP}`]: marketplaceOf('./p'), [`n/in/p/${PLUGIN}`]: '{bad' });
    for (const link of ['a', 'b']) linkTo(safePath.join(root, 'n'), safePath.join(root, link), 'dir');
    expect((await saidOf(root, { exclude: ['a/in/p', 'n'] })).findings).toEqual([`PLUGIN_INVALID_JSON b/in/p/${PLUGIN}`]);
  });

  describe('and holds a marketplace that holds another, and so on', () => {
    const listed: [string, Record<string, string>, boolean, string[]][] = [
      ['beside a plugin.json each', { [PLUGIN]: pluginOf() }, false, []], ['alone', {}, false, []],
      ['listed by two links each', {}, true, []], ['listed by two links each, and excluded but for those', {}, true, ['**/in']],
    ];
    it.each(listed.filter(([, , isLinked]) => HOST.links || !isLinked))('%s does not cost twice as much again for each level more', async (_how, beside, isLinked, exclude) => {
      const [three, six, nine] = [await callsOf(3, beside, isLinked, exclude), await callsOf(6, beside, isLinked, exclude), await callsOf(9, beside, isLinked, exclude)];
      expect(three).toBeGreaterThan(0);
      // Twice the calls for each level is eight times as many for three more.
      expect(nine - six).toBeLessThan(2 * (six - three));
    });
  });
});

describe('a file that is named', () => {
  it('is all that is audited, whatever is beside it', async () => {
    const root = treeOf({ ...DEEP, 'p/SKILL.md': SKILL, 'p/installed_plugins.json': '{"version":2,"plugins":{}}' });
    expect(await rowsOf(safePath.join(root, 'p/SKILL.md'))).toEqual(['agent-skill SKILL.md']);
    expect(await rowsOf(safePath.join(root, 'p/installed_plugins.json'))).toEqual(['registry installed_plugins.json']);
  });
});
