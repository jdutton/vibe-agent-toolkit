/**
 * A bundle holds what a document or a link leads to only if the project holds that file, and nothing of git's own. Each case is a skill with one way to a file; what a file holds says which file it was. Every token is made up.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { IGNORED, makeLinks, marksBySkill, OPEN, openFor, OUTSIDE, type Run, runVat, type Said, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { cleanupTestTempDir, createTestTempDir, writeFileTree } from './test-common.js';

const LINKS = symlinkCapability();
const REPOSITORY = 'in or through another repository';
const GITS = "one of git's own files";
const UNTRACKED = 'a file that is not in git';
const BY_IGNORED_LINK = 'reached by a symbolic link that git ignores';

interface Case {
  /** What the skill's text links to, or (`entry`) what its `files:` names, relative to the skill. */
  readonly to: string;
  /** Links made in the skill's folder: name to target. `OUT/` is the folder beside the project, by its absolute path. */
  readonly links?: Readonly<Record<string, string>>;
  readonly entry?: true;
  /** The code of the finding that refuses it, or that it ships. */
  readonly answer: typeof IGNORED | typeof OUTSIDE | 'ships';
  /** What the finding calls the file, where its code does not say. */
  readonly called?: string;
  /** The file a link leads to, by its path in the project, for a finding to name. */
  readonly leadsTo?: string;
}

const CASES: Readonly<Record<string, Case>> = {
  'ignored-text': { to: 'a.txt', links: { 'a.txt': '../../hidden/t.txt' }, answer: IGNORED, leadsTo: 'hidden/t.txt' },
  'ignored-markdown': { to: 'ref.md', links: { 'ref.md': '../../hidden/h.md' }, answer: IGNORED, leadsTo: 'hidden/h.md' },
  'ignored-json': { to: 'd.json', links: { 'd.json': '../../hidden/d.json' }, answer: IGNORED, leadsTo: 'hidden/d.json' },
  'outside-absolute': { to: 'cfg.txt', links: { 'cfg.txt': 'OUT/c.txt' }, answer: OUTSIDE },
  'outside-relative': { to: 'cfg.txt', links: { 'cfg.txt': '../../../outside/c.txt' }, answer: OUTSIDE },
  'folder-ignored': { to: 'd/t.txt', links: { d: '../../hidden' }, answer: IGNORED, leadsTo: 'hidden/t.txt' },
  'folder-outside': { to: 'd/c.txt', links: { d: '../../../outside' }, answer: OUTSIDE },
  'link-to-a-link': { to: 'a.txt', links: { 'a.txt': 'b.txt', 'b.txt': '../../hidden/t.txt' }, answer: IGNORED, leadsTo: 'hidden/t.txt' },
  'submodule-ignored': { to: '../../vend/private.md', answer: IGNORED },
  'submodule-tracked': { to: '../../vend/pub.md', answer: 'ships' },
  'link-into-submodule': { to: 'a.txt', links: { 'a.txt': '../../vend/private.txt' }, answer: OUTSIDE, called: REPOSITORY, leadsTo: 'vend/private.txt' },
  // Whoever clones the project has no such link.
  'ignored-link-text': { to: 'local.txt', links: { 'local.txt': '../../shared/s.txt' }, answer: IGNORED, called: BY_IGNORED_LINK },
  // The skill itself is the link.
  itself: { to: '', links: { 'SKILL.md': '../../hidden/SKILL.md' }, answer: IGNORED, leadsTo: 'hidden/SKILL.md' },
  'entry-ignored': { to: 'a.txt', links: { 'a.txt': '../../hidden/t.txt' }, entry: true, answer: IGNORED, leadsTo: 'hidden/t.txt' },
  'entry-outside': { to: 'a.txt', links: { 'a.txt': '../../../outside/c.txt' }, entry: true, answer: OUTSIDE },
  'entry-pattern': { to: 'in/*.txt', links: { 'in/a.txt': '../../../hidden/t.txt' }, entry: true, answer: IGNORED, leadsTo: 'hidden/t.txt' },
  'entry-named-output': { to: '../../gen/out.txt', entry: true, answer: 'ships' },
  'entry-tracked': { to: 'a.txt', links: { 'a.txt': '../../shared/s.txt' }, entry: true, answer: 'ships' },
  tracked: { to: 'a.txt', links: { 'a.txt': '../../shared/s.txt' }, answer: 'ships' },
  'tracked-chain': { to: 'a.txt', links: { 'a.txt': 'b.txt', 'b.txt': '../../shared/s.txt' }, answer: 'ships' },
  'tracked-folder': { to: 'd/s.txt', links: { d: '../../shared' }, answer: 'ships' },
  // Git's own folder is no content of the project, whoever names it.
  'git-text': { to: '../../.git/config', answer: OUTSIDE, called: GITS },
  'git-link': { to: 'c.txt', links: { 'c.txt': '../../.git/config' }, answer: OUTSIDE, called: GITS, leadsTo: '.git/config' },
  'git-submodule': { to: 'c.txt', links: { 'c.txt': '../../.git/modules/vend/config' }, answer: OUTSIDE, called: GITS, leadsTo: '.git/modules/vend/config' },
  'git-entry': { to: 'c.txt', links: { 'c.txt': '../../.git/config' }, entry: true, answer: OUTSIDE, called: GITS, leadsTo: '.git/config' },
  'git-entry-spelled': { to: '../../.git/config', entry: true, answer: OUTSIDE, called: GITS },
  // A repository inside the project answers for its own files; a link into it leads out of this one.
  'clone-ignored': { to: '../../tools/clone/own.txt', answer: IGNORED },
  'clone-untracked': { to: '../../tools/clone/prod.txt', answer: OUTSIDE, called: UNTRACKED },
  'clone-link': { to: 'k.txt', links: { 'k.txt': '../../tools/clone/prod.txt' }, answer: OUTSIDE, called: REPOSITORY, leadsTo: 'tools/clone/prod.txt' },
  'clone-tracked': { to: '../../tools/clone/r.txt', answer: 'ships' },
  'submodule-untracked': { to: '../../vend/prod.key', answer: OUTSIDE, called: UNTRACKED },
  // Nor does the project hold a repository in a folder it ignores, whatever that repository says of its own files.
  'private-clone-text': { to: '../../private/clone/r.txt', answer: IGNORED },
  'private-clone-link': { to: '../../private/clone/l.txt', answer: IGNORED, leadsTo: 'private/clone/r.txt' },
  'private-clone-entry-link': { to: '../../private/clone/l.txt', entry: true, answer: IGNORED, leadsTo: 'private/clone/r.txt' },
  'private-clone-entry': { to: '../../private/clone/own.txt', entry: true, answer: 'ships' },
  'private-worktree-text': { to: '../../private/tree/shared/s.txt', answer: IGNORED },
  // The same where the pattern is of what the folder holds, and not of the folder.
  'private-contents-text': { to: '../../own/r.txt', answer: IGNORED },
  'private-contents-entry-link': { to: '../../own/l.txt', entry: true, answer: IGNORED, leadsTo: 'own/r.txt' },
  'private-contents-worktree': { to: '../../wt/f/shared/s.txt', answer: IGNORED },
  // The package manager's ignored link leads to a workspace, and a link the workspace holds leads on.
  'workspace-entry': { to: '../../node_modules/@x/lib/prompts/h.md', entry: true, answer: IGNORED, leadsTo: 'hidden/h.md' },
  'workspace-pattern': { to: '../../node_modules/@x/lib/prompts/*.md', entry: true, answer: IGNORED, leadsTo: 'hidden/h.md' },
  'workspace-outside': { to: '../../node_modules/@x/lib/away/o.txt', entry: true, answer: OUTSIDE },
  'workspace-file': { to: '../../node_modules/@x/lib/ok.txt', entry: true, answer: 'ships' },
  'ignored-link-entry': { to: 'local.txt', links: { 'local.txt': '../../../outside/c.txt' }, entry: true, answer: OUTSIDE },
  // One ignored file in a workspace's folder, by a link to the workspace, to the project, and by one the workspace commits.
  'workspace-ignored': { to: '../../node_modules/@x/lib/conf/*', entry: true, answer: IGNORED, leadsTo: 'packages/lib/conf/k.key' },
  'project-by-itself': { to: '../../node_modules/self/conf/*', entry: true, answer: IGNORED, leadsTo: 'conf/k.key' },
  'workspace-folder-link': { to: '../../node_modules/@x/lib/keys/*', entry: true, answer: IGNORED, leadsTo: 'hidden/keys/k.txt' },
  // A match is judged as a path a person spelled: at the links on its way, and for git's own files.
  'ignored-link-pattern': { to: '../../mixed/*.txt', entry: true, answer: OUTSIDE },
  'ignored-file-pattern': { to: '../../assets/**/*', entry: true, answer: 'ships' },
  'clone-pattern': { to: '../../tools/**/*', entry: true, answer: OUTSIDE, called: "is git's own, so it does not ship" },
  // An ignored link nobody committed is no package, whatever its folder holds.
  'ignored-link-folder': { to: '../../local/key.txt', entry: true, answer: IGNORED, leadsTo: 'config/key.txt' },
  // The index holds `swapped/x.txt`; on disk `swapped` is now an ignored file.
  'swapped-text': { to: '../../swapped', answer: IGNORED },
  'swapped-link': { to: 'a.txt', links: { 'a.txt': '../../swapped' }, answer: IGNORED, leadsTo: 'swapped' },
  // Ignored output ships by its own name, and by no link.
  'output-itself': { to: '../../out/v2/cli.txt', entry: true, answer: 'ships' },
  'output-pattern': { to: '../../out/v2/*', entry: true, answer: IGNORED, leadsTo: 'out/v2/cli.txt' },
  'output-latest': { to: '../../out/latest/cli.txt', entry: true, answer: IGNORED, leadsTo: 'out/v2/cli.txt' },
  'output-not-spelled': { to: '../../wide/**/*.txt', entry: true, answer: IGNORED, leadsTo: 'wide/hid/s.key' },
};
/** What each skill that ships holds beside its own text. */
const FILES: Readonly<Record<string, readonly string[]>> = {
  'submodule-tracked': ['submodule-tracked/resources/pub.md'],
  'entry-named-output': ['entry-named-output/got.txt'],
  'entry-tracked': ['entry-tracked/got.txt'],
  tracked: ['tracked/resources/a.txt'],
  'tracked-chain': ['tracked-chain/resources/a.txt'],
  'tracked-folder': ['tracked-folder/resources/s.txt'],
  'clone-tracked': ['clone-tracked/resources/r.txt'],
  'private-clone-entry': ['private-clone-entry/got.txt'],
  'workspace-file': ['workspace-file/got.txt'],
  'ignored-file-pattern': ['ignored-file-pattern/got/a.txt', 'ignored-file-pattern/got/.env'],
  'output-itself': ['output-itself/got.txt'],
};
const isRefused = ({ answer }: Case): boolean => answer !== 'ships';
const named = (keep: (one: Case) => boolean): string[] => Object.keys(CASES).filter((name) => keep(CASES[name] as Case));
const sourceOf = (name: string): string => safePath.join('skills', name, CASES[name]?.to ?? '');

/** The config: every case's `files:`, and the skills a build is asked for. */
function configOf(skills: readonly string[]): string {
  const entries = Object.entries(CASES).filter(([name, { entry }]) => entry === true && skills.includes(name));
  return JSON.stringify({
    skills: {
      include: skills.map((name) => `skills/${name}/SKILL.md`),
      config: Object.fromEntries(entries.map(([name, { to }]) => [name, { files: [{ source: sourceOf(name), dest: to.includes('*') ? 'got' : 'got.txt' }] }])),
    },
    resources: { collections: { docs: { include: ['docs/*.md'] } } },
  });
}

/** What a report says of each case: its finding names the skill's folder, or the source its config names. */
function saidOf(name: string, findings: readonly Said[]): readonly Said[] {
  const entry = CASES[name]?.entry === true;
  return findings.filter(({ code, location, message }) => code.startsWith('LINK_') && (entry ? message.includes(`'${sourceOf(name)}'`) : /^(?:skills\/)?([^/]+)\//.exec(location ?? '')?.[1] === name));
}

const indexed = (repository: string, path: string): string => spawnSync(gitExecutable(), ['-C', repository, 'rev-parse', `:${path}`], { encoding: 'utf8' }).stdout.trim();

describe.skipIf(LINKS === null)('what a bundle may hold', () => {
  let temp = '';
  let project = '';

  const vat = (args: string[], cwd = project, out = safePath.join(cwd, 'dist')): Promise<Run> => runVat(args, { cwd, out, cache: safePath.join(temp, 'cache') });
  /** One run for every case that asks what it said. */
  const runs = new Map<string, Promise<Run>>();
  const once = (command: string, skills: string[]): Promise<Run> => {
    const key = `${command} ${skills.join(' ')}`;
    const run = runs.get(key) ?? (async () => {
      rmSync(safePath.join(project, 'dist'), { recursive: true, force: true });
      writeFileTree(project, { 'vibe-agent-toolkit.config.yaml': configOf(skills) });
      return vat(command.split(' '));
    })();
    runs.set(key, run);
    return run;
  };

  beforeAll(() => {
    if (LINKS === null) return;
    temp = createTestTempDir('vat-what-a-bundle-may-hold-');
    project = safePath.join(temp, 'project');
    writeFileTree(safePath.join(temp, 'outside'), { 'c.txt': `${SECRET}\n` });
    writeFileTree(safePath.join(project, 'vend'), { '.gitignore': 'private.*\n', 'pub.md': `# P\n\n${OPEN}\n`, 'private.md': `# P\n\n${SECRET}\n`, 'private.txt': `${SECRET}\n` });
    commitTestFixture(safePath.join(project, 'vend'));
    writeFileTree(project, {
      '.gitignore': 'hidden/\ngen/\ndist/\nnode_modules/\n*.key\n.env\nlocal.txt\n/local\n/config/key.txt\n/private/\n/own/*\n!/own/.gitkeep\n/wt/*/*\n/swapped\n/out/\nhid/\n',
      'package.json': '{"name":"x","version":"1.0.0"}',
      'hidden/t.txt': `${SECRET}\n`,
      'hidden/h.md': `# H\n\n${SECRET}\n`,
      'hidden/d.json': `{"a":"${SECRET}"}`,
      'hidden/SKILL.md': skillText('itself', SECRET).replace('description: Use', `description: ${SECRET} Use`),
      'hidden/keys/k.txt': `${SECRET}\n`,
      'conf/k.key': `${SECRET}\n`,
      'packages/lib/conf/k.key': `${SECRET}\n`,
      'gen/out.txt': `${OPEN}\n`,
      'shared/s.txt': `${OPEN}\n`,
      'packages/lib/ok.txt': `${OPEN}\n`,
      'mixed/b.txt': `${OPEN}\n`,
      'assets/a.txt': `${OPEN}\n`,
      'assets/.env': `${OPEN}\n`,
      'config/README.md': '# C\n',
      'config/key.txt': `${SECRET}\n`,
      'out/v2/cli.txt': `${OPEN}\n`,
      'wide/w.txt': `${OPEN}\n`,
      'wide/hid/s.key': `${SECRET}\n`,
      'tools/t.txt': `${OPEN}\n`,
      'docs/a.md': '# A\n\n[ignored](ref.md) [tracked](s.txt) [submodule](../vend/pub.md) [private](../vend/private.md) [git](../.git/config)\n',
      ...Object.fromEntries(Object.entries(CASES).filter(([name]) => name !== 'itself').map(([name, { to, entry }]) => [`skills/${name}/SKILL.md`, skillText(name, entry === true ? 'Hi' : `[it](${to})`)])),
    });
    makeLinks(LINKS, project, {
      ...Object.fromEntries(Object.entries(CASES).flatMap(([name, { links = {} }]) => Object.entries(links).map(([at, target]) => [`skills/${name}/${at}`, target.replace('OUT', safePath.join(temp, 'outside'))]))),
      'docs/ref.md': '../hidden/h.md',
      'docs/s.txt': '../shared/s.txt',
      'packages/lib/prompts/h.md': '../../../hidden/h.md',
      'packages/lib/away/o.txt': '../../../../outside/c.txt',
      'packages/lib/keys': '../../hidden/keys',
      'node_modules/@x/lib': '../../packages/lib',
      'node_modules/self': '..',
      'mixed/local.txt': '../../outside/c.txt',
      local: 'config',
      'out/v2/bin.txt': 'cli.txt',
      'out/latest': 'v2',
      'wide/hid/l.txt': 's.key',
    });
    writeFileTree(project, { 'elsewhere/x.txt': 'x\n' });
    commitTestFixture(project);
    spawnSync(gitExecutable(), ['-C', project, 'update-index', '--add', '--cacheinfo', `100644,${indexed(project, 'elsewhere/x.txt')},swapped/x.txt`]);
    writeFileTree(project, { swapped: `${SECRET}\n` });
    // What the project never committed: a clone, a key in the submodule, and what git keeps to itself.
    writeFileTree(project, { 'tools/clone/r.txt': `${OPEN}\n`, 'tools/clone/.gitignore': 'own.txt\n', 'tools/clone/own.txt': `${SECRET}\n`, 'vend/prod.key': `${SECRET}\n`, '.git/modules/vend/config': `# ${SECRET}\n` });
    commitTestFixture(safePath.join(project, 'tools/clone'));
    writeFileTree(project, { 'tools/clone/prod.txt': `${SECRET}\n` });
    writeFileTree(project, { 'private/clone/r.txt': `${SECRET}\n`, 'private/clone/own.txt': `${OPEN}\n`, 'own/r.txt': `${SECRET}\n` });
    for (const clone of ['private/clone', 'own']) {
      makeLinks(LINKS, project, { [`${clone}/l.txt`]: 'r.txt' });
      commitTestFixture(safePath.join(project, clone));
    }
    for (const tree of ['private/tree', 'wt/f']) {
      runGitOrThrow(['worktree', 'add', '--quiet', '--detach', tree], { cwd: project });
      writeFileTree(project, { [`${tree}/shared/s.txt`]: `${SECRET}\n` });
    }
    for (const path of ['.git/config', 'tools/clone/.git/config']) appendFileSync(safePath.join(project, path), `# ${SECRET}\n`);
  });
  afterAll(() => { cleanupTestTempDir(temp); });

  const COMMANDS = ['skills validate', 'skills build', 'audit skills'];
  describe.each(COMMANDS)('%s', (command) => {
    it.each(named(isRefused))('refuses %s', async (name) => {
      const { findings } = await once(command, Object.keys(CASES));
      expect(saidOf(name, findings).map(({ code, severity }) => [severity, code])).toEqual([['error', CASES[name]?.answer]]);
    });

    it('ends with 1, and neither ships nor prints what is private', async () => {
      const { status, said, shipped } = await once(command, Object.keys(CASES));
      expect(status).toBe(1);
      expect(Object.entries(shipped).filter(([, mark]) => mark === SECRET)).toEqual([]);
      expect(said).not.toContain(SECRET);
    });
  });

  it.each(named((one) => isRefused(one) && one.links !== undefined && one.called !== BY_IGNORED_LINK))('says a link is why, and where it leads: %s', async (name) => {
    const { leadsTo } = CASES[name] as Case;
    const { findings } = await once('skills validate', Object.keys(CASES));
    const where = leadsTo === undefined ? 'outside the project' : `to ${leadsTo}`;
    expect(saidOf(name, findings).map(({ message }) => message)).toEqual([expect.stringContaining(`symbolic link that leads ${where}`)]);
  });

  it.each(named((one) => one.called !== undefined))('calls the file what it is: %s', async (name) => {
    const { findings } = await once('skills validate', Object.keys(CASES));
    expect(saidOf(name, findings).map(({ message }) => message)).toEqual([expect.stringContaining(CASES[name]?.called ?? '')]);
  });

  it('never tells an author to commit an ignored file', async () => {
    const { findings } = await once('skills validate', Object.keys(CASES));
    const advice = findings.filter(({ code }) => code === IGNORED).map(({ message, fix }) => `${message} ${fix ?? ''}`);
    expect(advice.filter((text) => /commit|unignore|adjust \.gitignore/i.test(text))).toEqual([]);
  });

  it('ships none of what git does not list where nothing else stops the build', async () => {
    const { status, shipped } = await once('skills build', named((one) => isRefused(one)).filter((name) => /^(?:git|clone|private|workspace|swapped|output)-|^submodule-untracked|^ignored-link|^project-by/.test(name)));
    expect(Object.entries(shipped).filter(([, mark]) => mark === SECRET)).toEqual([]);
    expect(status).toBe(1);
  });

  it('is asked of the file a document links to: resources validate', async () => {
    const { status, findings } = await vat(['resources', 'validate']);
    expect(status).toBe(1);
    expect(findings.filter(({ location }) => location === 'docs/a.md').map(({ link, code }) => [link, code])).toEqual([['ref.md', 'LINK_TO_GITIGNORED'], ['../vend/private.md', 'LINK_TO_GITIGNORED']]);
  });

  it.each(['itself', 'ignored-text'])('is refused by skills package as by build: %s', async (name) => {
    const { status, findings, said, shipped } = await vat(['skills', 'package', `skills/${name}/SKILL.md`, '--output', safePath.join(temp, 'packaged', name)], project, safePath.join(temp, 'packaged', name));
    expect(status, said).toBe(1);
    expect(findings.filter(({ severity }) => severity === 'error').map(({ code }) => code)).toEqual([CASES[name]?.answer]);
    expect(shipped).toEqual({});
    // No package.json, manifest or archive made of what the file says of itself.
    expect(existsSync(safePath.join(temp, 'packaged', name))).toBe(false);
    expect(said).not.toContain(SECRET);
  });

  it.each(['severity', 'allow'])('stays out when its finding is silenced: %s', async (how) => {
    const codes = [IGNORED, OUTSIDE];
    const silenced = how === 'severity' ? { severity: Object.fromEntries(codes.map((code) => [code, 'ignore'])) } : { allow: Object.fromEntries(codes.map((code) => [code, [{ paths: ['**/*'], reason: 'made up' }]])) };
    const skills = ['ignored-text', 'ignored-markdown', 'outside-relative', 'folder-ignored'];
    writeFileTree(project, { 'vibe-agent-toolkit.config.yaml': JSON.stringify({ skills: { include: skills.map((name) => `skills/${name}/SKILL.md`), defaults: { validation: silenced } } }) });
    rmSync(safePath.join(project, 'dist'), { recursive: true, force: true });
    const { said, shipped } = await vat(['skills', 'build']);
    expect(Object.values(shipped), said).not.toContain(SECRET);
    expect(said).not.toContain(SECRET);
  });

  it('ships what is tracked, by a link or not, and what a files: entry names itself', async () => {
    const ships = named(({ answer }) => answer === 'ships');
    const { status, said, shipped } = await once('skills build', ships);
    expect(status, said).toBe(0);
    expect(marksBySkill(shipped)).toEqual(openFor(ships));
    // Each by its name: a mark says only that a skill holds one of its files.
    const files = ships.flatMap((name) => FILES[name] ?? [`${name}: no file is named for it`]).map((path) => `skills/${path}`);
    expect(new Set(Object.keys(shipped))).toEqual(new Set(files));
  });

  it('is asked of no repository above the project: one that is itself a worktree in an ignored folder ships', async () => {
    const own = safePath.join(project, 'private/own');
    runGitOrThrow(['worktree', 'add', '--quiet', own], { cwd: project });
    writeFileTree(own, { 'vibe-agent-toolkit.config.yaml': configOf(['tracked']) });
    const { status, said, shipped } = await vat(['skills', 'build'], own);
    expect(status, said).toBe(0);
    expect(marksBySkill(shipped)).toEqual(openFor(['tracked']));
  });
});
