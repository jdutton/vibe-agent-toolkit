/** What an audit found is in its report: no finding is dropped for another one, or for one that the report does not have, and each path to a part is audited. */
import { chmodSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { safeExecSync } from '@vibe-agent-toolkit/utils/process';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type AuditDocument, documentOf, marketplaceOf } from '../helpers/audit-matrix.js';
import { commitTestFixture } from '../test-helpers.js';

const scratch = tempDirTracker('audit-separate-faults-');
const shut: string[] = [];
afterEach(() => {
  for (const path of shut.splice(0)) chmodSync(path, 0o755);
  scratch.cleanupAll();
  vi.unstubAllEnvs();
});

const REFUSED = 'SCAN_PATH_UNREADABLE';
const PLUGIN_JSON = '.claude-plugin/plugin.json';
const SHOP_JSON = '.claude-plugin/marketplace.json';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const MANIFEST = '{"name":"plug","version":"1.0.0","description":"A plugin.","author":{"name":"Me"},"license":"MIT"}';
const skill = (name: string, body = ''): string => `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked for one.\n---\n\n# ${name}\n${body}`;
const DEEP = `---\nname: a\ndescription: Turns a list into a table.\nnested: ${'['.repeat(1001)}${']'.repeat(1001)}\n---\n# Deep\n`;
const ignoring = (code: string): Record<string, string> => ({ [CONFIG]: `resources:\n  validation:\n    severity:\n      ${code}: ignore\n` });
const declaring = (include: string): string => `skills:\n  include:\n    - "${include}"\n`;
const links = symlinkCapability();
const withLinks = it.skipIf(links === null);
const withDenial = it.skipIf(CANNOT_DENY_READS);

/** A tree of `files`, with `linked` paths each leading to the directory it names, or to a file, and what is in `denied` shut. */
function treeOf(files: Readonly<Record<string, string>>, { linked = {}, denied = [] }: { linked?: Record<string, string | readonly [string, 'file']>; denied?: readonly string[] } = {}): string {
  const root = scratch.create();
  plantFiles(root, files);
  for (const [from, target] of Object.entries(linked)) {
    const [to, type] = typeof target === 'string' ? [target, 'dir' as const] : target;
    rmSync(safePath.join(root, from), { force: true });
    if (links !== null) createSymlink(links, safePath.join(root, to), safePath.join(root, from), type);
  }
  for (const path of denied) {
    chmodSync(safePath.join(root, path), 0o000);
    shut.push(safePath.join(root, path));
  }
  return root;
}

/** `denied`, each with a mode of its own: a directory that may be searched and not listed is 0o111. */
function shutTo(root: string, modes: Readonly<Record<string, number>>): string {
  for (const [path, mode] of Object.entries(modes)) {
    chmodSync(safePath.join(root, path), mode);
    // Opened again from the outside in.
    shut.push(safePath.join(root, path));
  }
  return root;
}

const auditOf = (path: string, options: Parameters<typeof documentOf>[2] = {}): Promise<AuditDocument> => documentOf('named', path, options);
/** Each finding that is no mere remark, as `code place`. */
const saidIn = ({ findings }: AuditDocument): string[] => findings.filter(({ severity }) => severity !== 'info').map(({ code, location, link }) => `${code} ${location ?? link ?? '?'}`);

describe('a finding that the project ignores speaks for nothing', () => {
  withDenial('for a SKILL.md that was refused, and that another skill links', async () => {
    const files = { ...ignoring('LINK_TARGET_UNREADABLE'), 'a/SKILL.md': skill('a', '\n[B](../b/SKILL.md)\n'), 'b/SKILL.md': skill('b') };
    const document = await auditOf(treeOf(files, { denied: ['b/SKILL.md'] }));
    expect(saidIn(document)).toEqual([`${REFUSED} b/SKILL.md`]);
  });

  withDenial('for what --compat could not look at', async () => {
    const files = { ...ignoring(REFUSED), [`p/${PLUGIN_JSON}`]: MANIFEST, 'p/skills/one/SKILL.md': skill('one'), 'p/skills/lock/a.txt': 'a' };
    const document = await auditOf(safePath.join(treeOf(files, { denied: ['p/skills/lock'] }), 'p'), { compat: true });
    expect(saidIn(document)).toEqual(['COMPAT_NOT_CHECKED skills/lock']);
  });
});

describe('a link that was not followed', () => {
  withLinks.each([
    ['no frontmatter', '# Nothing\n', 'SKILL_MISSING_FRONTMATTER'],
    ['frontmatter that is not YAML', '---\nname: [\n---\n', 'SKILL_MISSING_FRONTMATTER'],
    ['frontmatter too deep to parse', DEEP, 'RESOURCE_PARSE_LIMIT_EXCEEDED'],
  ])('is said beside what the plugin found in it, a SKILL.md with %s', async (_what, text, code) => {
    const root = treeOf({ [`w/p/${PLUGIN_JSON}`]: MANIFEST, 'w/p/skills/a/x.txt': 'x', 'ext/a.md': text }, { linked: { 'w/p/skills/a/SKILL.md': ['ext/a.md', 'file'] } });
    expect(saidIn(await auditOf(safePath.join(root, 'w')))).toEqual([`${REFUSED} p/skills/a/SKILL.md`, `${code} p/skills/a/SKILL.md`]);
  });
});

describe('one broken file', () => {
  withLinks('is a finding of each of two plugins that link it', async () => {
    const files = { [`p/${PLUGIN_JSON}`]: MANIFEST, [`q/${PLUGIN_JSON}`]: MANIFEST.replace('plug', 'other'), 'shared.json': '{' };
    const root = treeOf(files, { linked: { 'p/.mcp.json': ['shared.json', 'file'], 'q/.mcp.json': ['shared.json', 'file'] } });
    expect(saidIn(await auditOf(root))).toEqual(['PLUGIN_INVALID_JSON p/.mcp.json', 'PLUGIN_INVALID_JSON q/.mcp.json']);
  });
});

describe('one refused directory', () => {
  withDenial('is said by each step that needs it: the plugin, the skill and its link to a document in it', async () => {
    const files = { [`p/${PLUGIN_JSON}`]: MANIFEST, 'p/skills/a/SKILL.md': skill('a', '\n[Used](r/used.md)\n'), 'p/skills/a/r/used.md': '# Used\n' };
    const document = await auditOf(safePath.join(treeOf(files, { denied: ['p/skills/a/r'] }), 'p'), { warnUnreferencedFiles: true });
    expect(new Set(saidIn(document))).toEqual(new Set([`${REFUSED} skills/a/r`, 'LINK_TARGET_UNREADABLE skills/a/SKILL.md']));
  });
});

describe('--exclude of one of two paths to a plugin', () => {
  const shop = {
    [`m/${SHOP_JSON}`]: marketplaceOf('./plugins/b', './plugins/a'), [`m/plugins/a/${PLUGIN_JSON}`]: MANIFEST,
    'm/plugins/a/skills/x/SKILL.md': skill('x', '\n[Gone](gone.md)\n'),
  };
  const shopWithLink = (): string => safePath.join(treeOf(shop, { linked: { 'm/plugins/b': 'm/plugins/a' } }), 'm');

  withLinks.each([['plugins/b', 'a'], ['plugins/b/**', 'a'], ['plugins/b/skills/**', 'a'], ['plugins/a', 'b']])('%s leaves the other', async (pattern, other) => {
    expect(saidIn(await auditOf(shopWithLink(), { exclude: [pattern] }))).toEqual([`LINK_INTEGRITY_BROKEN plugins/${other}/skills/x/SKILL.md`]);
  });

  withLinks.each([['no --exclude', []], ['an --exclude of something else', ['docs/**']]])('says what is wrong in it once with %s, and counts it once', async (_what, exclude) => {
    const document = await auditOf(shopWithLink(), { exclude });
    expect(saidIn(document)).toHaveLength(1);
    expect(document.data.files).toHaveLength(3);
  });

  it('leaves out the row of a directory that a pattern names with a slash at its end', async () => {
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/a', './plugins/b'), [`plugins/a/${PLUGIN_JSON}`]: MANIFEST, [`plugins/b/${PLUGIN_JSON}`]: '{bad' });
    for (const pattern of ['plugins/b/', '**/b/']) {
      expect((await auditOf(root, { exclude: [pattern] })).data.files.map(({ path }) => path)).toEqual(['.', 'plugins/a']);
    }
  });

  it('is matched from the directory the operator named, in a plugin with no manifest too', async () => {
    const plugins = Object.fromEntries(['a', 'b'].map((name) => [`plugins/${name}/skills/${name}/SKILL.md`, skill(name)]));
    const root = treeOf({ [SHOP_JSON]: marketplaceOf('./plugins/a', './plugins/b'), [`plugins/b/${PLUGIN_JSON}`]: MANIFEST, ...plugins });
    expect((await auditOf(root, { exclude: ['skills/**'] })).data.files.map(({ path }) => path)).toEqual(['.', 'plugins/a/skills/a/SKILL.md', 'plugins/b', 'plugins/b/skills/b/SKILL.md']);
  });
});

describe('a refused directory is said to be refused', () => {
  withDenial('beside a warning that a skill links to it', async () => {
    const files = { [CONFIG]: declaring('skills/*/SKILL.md'), 'skills/one/SKILL.md': skill('one', '\n[Shut](../../shut)\n'), 'shut/hidden/SKILL.md': skill('hidden') };
    const document = await auditOf(treeOf(files, { denied: ['shut'] }));
    expect(saidIn(document).toSorted((a, b) => a.localeCompare(b))).toEqual(['LINK_TO_UNBUNDLED_DIRECTORY skills/one/SKILL.md', `${REFUSED} shut`]);
    expect(document.data).toMatchObject({ counts: { pathsUnreadable: 1 } });
  });

  withDenial('on the row of the plugin it is in, whose own skill links to it', async () => {
    const files = { [CONFIG]: declaring('skills/*/SKILL.md'), [PLUGIN_JSON]: MANIFEST, 'skills/one/SKILL.md': skill('one', '\n[Locked](locked)\n'), 'skills/one/locked/a.txt': 'a' };
    const { data, findings } = await auditOf(treeOf(files, { denied: ['skills/one/locked'] }));
    expect(findings.map(({ code, location }) => `${code} ${location ?? '?'}`)).toContain(`${REFUSED} skills/one/locked`);
    expect(data.files.find(({ path }) => path === '.')).toMatchObject({ type: 'claude-plugin', status: 'findings' });
  });

  withDenial('beside a skill whose link to one file in it could not be checked', async () => {
    const files = { 'skills/one/SKILL.md': skill('one', '\n[Read me](../../plug/README.md)\n'), [`plug/${PLUGIN_JSON}`]: MANIFEST, 'plug/skills/two/SKILL.md': '# broken\n', 'plug/README.md': '# r\n' };
    const document = await auditOf(treeOf(files, { denied: ['plug'] }));
    expect(saidIn(document)).toEqual([`${REFUSED} plug`, 'LINK_TARGET_UNREADABLE skills/one/SKILL.md']);
    expect(document.data).toMatchObject({ counts: { pathsUnreadable: 1 } });
  });

  withDenial('once, for the directory of a skill that a marketplace lists', async () => {
    const shop = JSON.stringify({ name: 'r', owner: { name: 'Me' }, plugins: [{ name: 'p', source: './', strict: false, skills: ['./skills/one'] }] });
    const document = await auditOf(treeOf({ [`r/${SHOP_JSON}`]: shop, 'r/skills/one/SKILL.md': skill('one') }, { denied: ['r/skills/one'] }), { recursive: false });
    expect(saidIn(document)).toEqual([`${REFUSED} r/skills/one`]);
  });

  withDenial('though it is one a config finds its skills in, and only the skill beside it was named', async () => {
    const files = { [CONFIG]: declaring('skills/**/SKILL.md'), 'skills/a/SKILL.md': skill('a'), 'skills/b/SKILL.md': skill('b') };
    expect(saidIn(await auditOf(safePath.join(treeOf(files, { denied: ['skills/b/SKILL.md'] }), 'skills/a')))).toEqual([`${REFUSED} ../b/SKILL.md`]);
  });
});

withDenial('a marketplace whose own plugin cannot be listed is still reported', async () => {
  const files = { [SHOP_JSON]: marketplaceOf('./', './shut/inner'), [PLUGIN_JSON]: MANIFEST, 'bin/run': 'x', [`shut/inner/${PLUGIN_JSON}`]: MANIFEST };
  const document = await auditOf(treeOf(files, { denied: ['shut', 'bin'] }));
  expect(document.data.files.map(({ type }) => type)).toContain('marketplace');
  expect(saidIn(document)).toEqual(expect.arrayContaining([expect.stringContaining(REFUSED)]));
});

describe('a refused directory costs a skill what it needs from it and nothing else', () => {
  const shipping = (source: string): Record<string, string> => ({
    [CONFIG]: `${declaring('skills/*/SKILL.md')}  config:\n    one:\n      files:\n        - source: ${source}\n          dest: d/x.md\n`,
    'skills/one/SKILL.md': skill('one', '\n[Gone](gone.md)\n'), 'skills/two/SKILL.md': skill('two'), 'dist/x.md': 'x\n',
  });

  withDenial.each([
    ['dist/**', [], ['dist']], ['dist/**', ['dist'], []], ['dist/x.md', [], ['dist', 'dist/x.md']], ['dist/x.md', ['dist'], []],
  ])('with files: source %s and --exclude %j', async (source, exclude, refused) => {
    const document = await auditOf(treeOf(shipping(source), { denied: ['dist'] }), { exclude });
    expect(document.data.files.filter(({ type }) => type === 'agent-skill').map(({ path }) => path)).toEqual(['skills/one/SKILL.md', 'skills/two/SKILL.md']);
    expect(saidIn(document).toSorted((a, b) => a.localeCompare(b))).toEqual(['LINK_MISSING_TARGET skills/one/SKILL.md', ...refused.map((path) => `${REFUSED} ${path}`)]);
    expect(document.exit).toBe(1);
  });
});

describe('--exclude of a name, where only a skill was asked about and what it ships lies outside', () => {
  const files = {
    [CONFIG]: `${declaring('skills/*/SKILL.md')}  config:\n    a:\n      files:\n        - source: dist/gen/cli.mjs\n          dest: scripts/cli.mjs\n`,
    'skills/a/SKILL.md': skill('a'), 'skills/a/dist/old.md': 'old\n', 'dist/gen/cli.mjs': '1\n',
  };
  const besideB = { ...files, 'skills/b/SKILL.md': skill('b') };

  withDenial.each([
    ['skills', 'dist/**', besideB, 2], ['skills', 'dist/**', files, 2], ['skills/a', 'dist', files, 2], ['skills', '../dist/**', besideB, 0], ['skills/a', '../../dist', files, 0],
  ])('audit %s --exclude %s', async (named, pattern, tree, said) => {
    const document = await auditOf(safePath.join(treeOf(tree, { denied: ['dist/gen'] }), named), { exclude: [pattern] });
    expect(document.findings.filter(({ code }) => code === REFUSED)).toHaveLength(said);
  });
});

describe('a linked SKILL.md', () => {
  withLinks.each(['a/skills', 'a'])('is said not to be followed when --exclude %s leaves out what it leads to, though that was audited', async (pattern) => {
    const files = { [SHOP_JSON]: marketplaceOf('./a', './b'), [`a/${PLUGIN_JSON}`]: MANIFEST, 'a/skills/x/SKILL.md': skill('x', '\n[Gone](gone.md)\n'), 'b/x/a.txt': 'a' };
    const root = treeOf(files, { linked: { 'b/x/SKILL.md': ['a/skills/x/SKILL.md', 'file'] } });
    expect(saidIn(await auditOf(root, { exclude: [pattern] }))).toContain(`${REFUSED} b/x/SKILL.md`);
  });

  // It is the validator's to say: discovery, which looks for the name of each skill, met it first.
  withLinks.each([
    ['skills/b', ['SKILL_MISSING_FRONTMATTER SKILL.md'], 0], ['.', ['SKILL_MISSING_FRONTMATTER skills/b/SKILL.md'], 0], ['skills/a', [`${REFUSED} ../b/SKILL.md`], 1],
  ])('to nothing is said once and counted once, auditing %s', async (named, said, unreadable) => {
    const root = treeOf({ [CONFIG]: declaring('skills/*/SKILL.md'), 'skills/a/SKILL.md': skill('a'), 'skills/b/a.txt': 'a' }, { linked: { 'skills/b/SKILL.md': ['nowhere', 'file'] } });
    commitTestFixture(root);
    const document = await auditOf(safePath.join(root, named));
    expect(saidIn(document)).toEqual(said);
    expect(document.data).toMatchObject({ counts: { pathsUnreadable: unreadable } });
  });
});

describe('a file that was refused itself', () => {
  withDenial('is said beside the directory it is in, which may be searched and not listed', async () => {
    const root = shutTo(treeOf({ [PLUGIN_JSON]: MANIFEST, 'hooks/hooks.json': '{}' }), { 'hooks/hooks.json': 0o000, hooks: 0o111 });
    expect(saidIn(await auditOf(root)).toSorted((a, b) => a.localeCompare(b))).toEqual([`${REFUSED} hooks`, `${REFUSED} hooks/hooks.json`]);
  });
});

describe('--user', () => {
  withDenial('is not ended by a refused directory that the config above it finds skills in, which it is not about', async () => {
    const files = { [CONFIG]: declaring('work/*/SKILL.md'), 'work/w/a.txt': 'a', [`.claude/plugins/q/${PLUGIN_JSON}`]: MANIFEST.replace(',"license":"MIT"', '') };
    const document = await documentOf('with --user', safePath.join(treeOf(files, { denied: ['work'] }), '.claude'), {});
    expect(document.findings.map(({ code }) => code)).toEqual(['PLUGIN_MISSING_LICENSE']);
    expect(document.exit).toBe(0);
  });

  it('rates what is installed by no config, not even one that is in the directory itself', async () => {
    const rating = 'resources:\n  validation:\n    severity:\n      PLUGIN_MISSING_LICENSE: error\n      PLUGIN_MISSING_AUTHOR: ignore\n';
    const unsigned = MANIFEST.replace(',"license":"MIT"', '').replace(',"author":{"name":"Me"}', '');
    const inTree = (files: Record<string, string>): Promise<AuditDocument> => documentOf('with --user', safePath.join(treeOf(files), '.claude'), {});
    const plugin = { [`.claude/plugins/q/${PLUGIN_JSON}`]: unsigned };
    const rated = await inTree({ ...plugin, [`.claude/${CONFIG}`]: rating });
    const ratingsOf = ({ findings }: AuditDocument): string[] => findings.map(({ code, severity }) => `${code} ${severity}`);
    expect(ratingsOf(rated).filter((said) => /LICENSE|AUTHOR/.test(said))).toHaveLength(2);
    expect(ratingsOf(rated)).toEqual(ratingsOf(await inTree(plugin)));
    expect(rated.exit).toBe(0);
  });
});

describe('a link that cannot be followed is reported whatever its name', () => {
  // What it leads to is a skill or a plugin, of which the scan would then say nothing.
  it.skipIf(CANNOT_DENY_READS || links === null).each([['committed', true, true], ['not committed yet', true, false], ['outside git', false, false]])('%s', async (_is, inGit, isCommitted) => {
    const root = treeOf({ 'kept/SKILL.md': skill('kept'), 'shut/one/SKILL.md': skill('one') }, { linked: { alias: 'shut/one' } });
    if (inGit) commitTestFixture(root);
    if (inGit && !isCommitted) safeExecSync('git', ['rm', '-q', '--cached', 'alias'], { cwd: root, allowGit: true });
    shutTo(root, { shut: 0o000 });
    expect(saidIn(await auditOf(root))).toContain(`${REFUSED} alias`);
  });
});

describe('each path to a plugin is audited', () => {
  withLinks('through each of two links to one marketplace, though the plugin at the other is excluded, and what both lead to', async () => {
    const files = {
      [SHOP_JSON]: marketplaceOf('./a', './b'), 'a.txt': 'a',
      [`n/${SHOP_JSON}`]: marketplaceOf('./p'), [`n/p/${PLUGIN_JSON}`]: '{',
    };
    const document = await auditOf(treeOf(files, { linked: { a: 'n', b: 'n' } }), { exclude: ['a/p', 'n'] });
    expect(saidIn(document)).toEqual([`PLUGIN_INVALID_JSON b/p/${PLUGIN_JSON}`]);
    expect(document.exit).toBe(1);
  });

  withLinks('for a link out of it that only one of them breaks', async () => {
    const files = {
      [`m/${SHOP_JSON}`]: marketplaceOf('./plugins/p', './src/deep/p'), 'm/plugins/guide.md': '# Guide\n',
      [`m/src/deep/p/${PLUGIN_JSON}`]: MANIFEST, 'm/src/deep/p/skills/one/SKILL.md': skill('one', '\n[Guide](../../../guide.md)\n'),
    };
    const document = await auditOf(safePath.join(treeOf(files, { linked: { 'm/plugins/p': 'm/src/deep/p' } }), 'm'));
    expect(saidIn(document)).toContain('LINK_INTEGRITY_BROKEN src/deep/p/skills/one/SKILL.md');
    expect(document.exit).toBe(1);
  });

  withLinks('for a config that governs only one of them', async () => {
    const files = {
      [CONFIG]: `${declaring('ext/*/skills/*/SKILL.md')}  defaults:\n    validation:\n      severity:\n        DESCRIPTION_TOO_VAGUE: error\n`,
      [SHOP_JSON]: marketplaceOf('./plugins/p', './ext/p'), 'plugins/a.txt': 'a', [`ext/p/${PLUGIN_JSON}`]: MANIFEST, 'ext/p/skills/one/SKILL.md': skill('one').replace(/when.*one/, ''),
    };
    const document = await auditOf(treeOf(files, { linked: { 'plugins/p': 'ext/p' } }));
    expect(saidIn(document)).toContain('DESCRIPTION_TOO_VAGUE ext/p/skills/one/SKILL.md');
    expect(document.exit).toBe(1);
  });
});

describe('--exclude takes out what it names and nothing else', () => {
  it('for a file that --compat and --settings would count', async () => {
    const files = { [`p/${PLUGIN_JSON}`]: MANIFEST, 'p/hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"python3 run.py"}]}]}}', 'p/hooks/run.py': 'x = 1\n', 'settings.json': '{"disableAllHooks":true}' };
    const root = treeOf(files);
    const rowWith = async (exclude: string[]): Promise<unknown> => (await auditOf(safePath.join(root, 'p'), { compat: true, settings: safePath.join(root, 'settings.json'), exclude })).data.files[0];
    const counted = await rowWith([]);
    expect(counted).toMatchObject({ settings: { compatible: false } });
    const left = await rowWith(['hooks/**']);
    expect(left).toMatchObject({ settings: { compatible: true }, compatibility: { fileCounts: expect.anything() } });
    expect((left as { compatibility: { fileCounts: unknown } }).compatibility.fileCounts).not.toEqual((counted as { compatibility: { fileCounts: unknown } }).compatibility.fileCounts);
  });

  it('and not the finding of a skill that links to an excluded directory', async () => {
    const files = { [CONFIG]: declaring('skills/*/SKILL.md'), 'skills/one/SKILL.md': skill('one', '\n[Vendor](../../vendor)\n'), 'vendor/a.txt': 'a' };
    expect(saidIn(await auditOf(treeOf(files), { exclude: ['vendor/**'] }))).toEqual(['LINK_TO_UNBUNDLED_DIRECTORY skills/one/SKILL.md']);
  });
});
