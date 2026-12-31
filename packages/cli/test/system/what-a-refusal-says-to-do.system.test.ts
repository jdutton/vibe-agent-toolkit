/**
 * Each thing a refusal of a file says to do, done: the refusal is gone, and the file is in what ships. One project holds
 * every case. It is built as it was refused, and again with each remedy applied. Every token is made up.
 */

import { rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configure, LINKS, marksBySkill, OPEN, openFor, plantTree, type Run, runVat, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

interface Case {
  /** What the refusal says to do. */
  readonly says: string;
  /** What the skill's text links to, and what its `files:` names: before, and with the remedy applied. */
  readonly text?: readonly [before: string, after: string];
  readonly entry?: readonly [before: string | undefined, after: string];
  /** A link this case is about, by the project's path of each. It goes when the remedy is applied. */
  readonly link?: readonly [at: string, target: string];
  /** Files the remedy writes. */
  readonly puts?: Readonly<Record<string, string>>;
}

const CASES: Readonly<Record<string, Case>> = {
  'config-ignored': { says: 'Name `hidden/a.txt` itself', entry: ['by-link.txt', 'hidden/a.txt'], link: ['by-link.txt', 'hidden/a.txt'] },
  'config-outside': { says: 'copy the file into the project, and name the copy', entry: ['away.txt', 'hidden/copied.txt'], link: ['away.txt', '../outside/o.txt'], puts: { 'hidden/copied.txt': OPEN } },
  'pattern-ignored': { says: 'put the file itself where the link is', entry: ['in/*.txt', 'in/*.txt'], link: ['in/p.txt', '../hidden/a.txt'], puts: { 'in/p.txt': OPEN } },
  'document-ignored': { says: 'add `hidden/b.txt` under `files:`', text: ['r.txt', 'got.txt'], entry: [undefined, 'hidden/b.txt'], link: ['skills/document-ignored/r.txt', '../../hidden/b.txt'] },
  'document-outside': { says: 'copy it into the project and add the copy under `files:`', text: ['r.txt', 'got.txt'], entry: [undefined, 'hidden/copied.txt'], link: ['skills/document-outside/r.txt', '../../../outside/o.txt'] },
  'document-named': { says: 'Add it under `files:` and link to its `dest:`', text: ['../../hidden/a.txt', 'got.txt'], entry: [undefined, 'hidden/a.txt'] },
  'document-untracked': { says: 'Add it to git in `clone`', text: ['../../clone/new.txt', '../../clone/new.txt'] },
  'ignored-link': { says: 'Link to `shared/s.txt` itself', text: ['local.txt', '../../shared/s.txt'], link: ['skills/ignored-link/local.txt', '../../shared/s.txt'] },
  itself: { says: 'Put the file itself where the link is', link: ['skills/itself/SKILL.md', '../../hidden/SKILL.md'], puts: { 'skills/itself/SKILL.md': skillText('itself', OPEN) } },
};

/** What a build of the plugins says to do, before. */
const PLUGIN_SAYS = ['Point `source:` at a folder whose files are committed', 'add `hidden/assets/a.txt` under `files:`', 'Put the file itself where the link is', 'Name `hidden/a.txt` itself'];

/** Files found by a default name, each a link to an ignored file: the marketplace's, and a plugin's. By what each says, and where it ships. */
const BY_DEFAULT_NAME: Readonly<Record<string, readonly [target: string, ships: string]>> = {
  'CHANGELOG.md': ['hidden/a.txt', 'CHANGELOG.md'],
  'plug/README.md': ['../hidden/a.txt', 'plugins/plug/README.md'],
  'plug/CHANGELOG.md': ['../hidden/a.txt', 'plugins/plug/CHANGELOG.md'],
};

const configOf = (when: 0 | 1): string => JSON.stringify({
  skills: {
    include: ['skills/*/SKILL.md'],
    config: Object.fromEntries(Object.entries(CASES).flatMap(([name, { entry }]) => {
      const source = entry?.[when];
      return source === undefined ? [] : [[name, { files: [{ source, dest: source.includes('*') ? 'got' : 'got.txt' }] }]];
    })),
  },
  claude: { marketplaces: { m: { owner: { name: 'o' }, publish: { readme: when === 0 ? 'readme.md' : 'hidden/a.txt' }, plugins: [
    { name: 'plug', source: 'plug', skills: [], files: when === 0 ? [] : [{ source: 'hidden/assets/a.txt', dest: 'assets/a.txt' }] },
    { name: 'other', source: when === 0 ? 'linked' : 'other', skills: [] },
  ] } } },
});

describe.skipIf(LINKS === null)('what a refusal says to do', () => {
  const scratch = tempDirTracker('vat-what-a-refusal-says-to-do-');
  let temp = '';
  let project = '';
  const vat = (...args: string[]): Promise<Run> => runVat(args, { cwd: project, out: safePath.join(project, 'dist'), cache: safePath.join(temp, 'cache') });
  const texts = (when: 0 | 1): Record<string, string> => Object.fromEntries(Object.entries(CASES).filter(([name]) => name !== 'itself')
    .map(([name, { text }]) => [`skills/${name}/SKILL.md`, skillText(name, text === undefined ? 'Hi' : `[it](${text[when]})`)]));

  beforeAll(() => {
    temp = scratch.create();
    project = safePath.join(temp, 'project');
    plantTree(project, {
      '../outside/o.txt': OPEN,
      '../outside/commands/c.md': OPEN,
      '.gitignore': 'hidden/\ndist/\nlocal.txt\n',
      'package.json': '{"name":"x","version":"1.0.0"}',
      'hidden/a.txt': OPEN,
      'hidden/b.txt': OPEN,
      'hidden/SKILL.md': skillText('itself', OPEN),
      'hidden/assets/a.txt': OPEN,
      'hidden/plugin.json': '{"name":"plug"}',
      'shared/s.txt': OPEN,
      'clone/README.md': 'x\n',
      'plug/commands/c.md': '---\ndescription: d\n---\nHi\n',
      'plug/assets/a.txt': OPEN,
      ...texts(0),
    }, {
      ...Object.fromEntries(Object.values(CASES).flatMap(({ link }) => (link === undefined ? [] : [link]))),
      'readme.md': 'hidden/a.txt',
      linked: '../outside',
      'plug/.claude-plugin/plugin.json': '../../hidden/plugin.json',
      ...Object.fromEntries(Object.entries(BY_DEFAULT_NAME).map(([path, [target]]) => [path, target])),
    });
    commitTestFixture(safePath.join(project, 'clone'));
    writeFileTree(project, { 'clone/new.txt': OPEN });
    configure(project, configOf(0));
    commitTestFixture(project);
    rmSync(safePath.join(project, 'plug/assets'), { recursive: true });
    plantTree(project, {}, { 'plug/assets': '../hidden/assets' });
  });
  afterAll(() => { scratch.cleanupAll(); });

  it('is said of every file, and once done lets each into what ships', async () => {
    const skills = await vat('skills', 'build');
    expect(skills.status, skills.said).toBe(1);
    const errors = skills.findings.filter(({ severity }) => severity === 'error').map(({ message, fix }) => `${message} ${fix ?? ''}`);
    expect(Object.entries(CASES).filter(([, { says }]) => !errors.some((text) => text.includes(says))).map(([name]) => name), errors.join('\n')).toEqual([]);
    const plugins = await vat('claude', 'plugin', 'build');
    expect(plugins.status, plugins.said).toBe(2);
    expect(PLUGIN_SAYS.filter((says) => !plugins.said.replaceAll(/\s+/g, ' ').includes(says)), plugins.said).toEqual([]);

    // Standard error names each on a line of its own.
    const lines = plugins.said.split('\n');
    for (const path of Object.keys(BY_DEFAULT_NAME)) {
      const about = lines.filter((line) => line.startsWith(`${path} is reached`) || line.startsWith(`  - '${path.replace('plug/', '')}' points`));
      expect(about, plugins.said).toEqual([expect.stringMatching(/leads to hidden\/a\.txt, .* Put the file itself where the link is/)]);
    }

    for (const at of [...Object.keys(BY_DEFAULT_NAME), ...Object.values(CASES).flatMap(({ link }) => (link === undefined ? [] : [link[0]])), 'plug/assets', 'plug/.claude-plugin/plugin.json', 'linked', 'readme.md']) rmSync(safePath.join(project, at));
    writeFileTree(project, {
      ...texts(1), ...Object.fromEntries(Object.values(CASES).flatMap(({ puts = {} }) => Object.entries(puts))),
      'plug/.claude-plugin/plugin.json': '{"name":"plug"}', 'other/commands/c.md': OPEN, ...Object.fromEntries(Object.keys(BY_DEFAULT_NAME).map((path) => [path, OPEN])),
    });
    configure(project, configOf(1));
    runGitOrThrow(['add', 'new.txt'], { cwd: safePath.join(project, 'clone') });
    commitTestFixture(project);

    const built = await vat('build');
    expect(built.status, built.said).toBe(0);
    expect(marksBySkill(built.shipped)).toEqual(openFor(Object.keys(CASES)));
    const inMarketplace = Object.keys(built.shipped).flatMap((path) => /marketplaces\/m\/(.*)$/.exec(path)?.[1] ?? []);
    expect(new Set(inMarketplace)).toEqual(new Set(['README.md', 'plugins/plug/assets/a.txt', 'plugins/other/commands/c.md', ...Object.values(BY_DEFAULT_NAME).map(([, ships]) => ships)]));
  });
});
