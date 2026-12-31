/**
 * What a project below its repository's top may ship. Its repository holds more than its own folder, so a link there to
 * another file of the repository ships, and a way out of what the repository holds does not. Every token is made up.
 */

import { rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configure, expectRefused, IGNORED, LINKS, makeLinks, marksBySkill, OPEN, openFor, OUTSIDE, type Run, runVat, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const scratch = tempDirTracker('vat-what-a-workspace-may-ship-');

/** `files:` sources that lead away, by the skill that names each. */
const REFUSED: Readonly<Record<string, readonly [source: string, code: string]>> = {
  'folder-link': ['../shared/d/t.txt', IGNORED],
  'folder-link-pattern': ['../shared/d/*.txt', IGNORED],
  'folder-link-out': ['../shared/o/c.txt', OUTSIDE],
  'file-link': ['../shared/l.txt', IGNORED],
  // Made since the last commit, and beside the project, not in it.
  'file-link-new': ['../shared/n.txt', OUTSIDE],
};
/** Files a package manager put under `node_modules`, and one beside the project: what a config names there ships. */
const INSTALLED: Readonly<Record<string, string>> = {
  'pnpm-package': 'node_modules/foo/x.txt',
  'pnpm-pattern': 'node_modules/foo/*.txt',
  'pnpm-workspace': 'node_modules/@x/lib/ok.txt',
  'npm-workspace': '../../node_modules/@x/lib/ok.txt',
  'workspace-built': '../../node_modules/@x/lib/built/b.txt',
  beside: '../lib/ok.txt',
};
/** Links to what the same repository holds elsewhere. */
const SHARED = ['shared-document', 'shared-skill-file', 'shared-skill-folder'];

const configOf = (skills: readonly string[], sources: Readonly<Record<string, string>>): string => JSON.stringify({
  skills: {
    include: skills.map((name) => `skills/${name}/SKILL.md`),
    config: Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, { files: [{ source, dest: source.includes('*') ? 'got' : 'got.txt' }] }])),
  },
  claude: { marketplaces: { m: { owner: { name: 'o' }, plugins: [{ name: 'plug', source: 'plug', skills: [] }] } } },
});

describe.skipIf(LINKS === null)('what a project below the top of its repository may ship', () => {
  let temp = '';

  /** A repository holding the project `packages/tool`, with a skill for each of `own`. */
  function plant(name: string, own: readonly string[]): { top: string; project: string } {
    const top = safePath.join(temp, name, 'top');
    const project = safePath.join(top, 'packages/tool');
    writeFileTree(safePath.join(temp, name), {
      'outside/c.txt': `${SECRET}\n`,
      'outside/priv/SKILL.md': skillText('priv', SECRET),
      // Its own config makes this folder a project, for whoever asks where the link leads.
      'outside/priv/vibe-agent-toolkit.config.yaml': '{"skills":{"include":["*.md"]}}',
      // `dist/` is not ignored: what one step of a build writes, a later one may read.
      'top/.gitignore': 'hidden/\nbuilt/\nnode_modules\n',
      'top/LICENSE': `${OPEN}\n`,
      'top/README.md': `# T\n\n${OPEN}\n`,
      'top/hidden/t.txt': `${SECRET}\n`,
      'top/docs/shared.md': `# S\n\n${OPEN}\n`,
      'top/shared-skills/shared-skill-folder/SKILL.md': skillText('shared-skill-folder', OPEN),
      'top/shared-skills/file/SKILL.md': skillText('shared-skill-file', OPEN),
      'top/packages/lib/package.json': '{"name":"@x/lib","version":"1.0.0"}',
      'top/packages/lib/ok.txt': `${OPEN}\n`,
      'top/packages/lib/built/b.txt': `${OPEN}\n`,
      'top/node_modules/.pnpm/foo@1.0.0/node_modules/foo/x.txt': `${OPEN}\n`,
      'top/packages/tool/package.json': '{"name":"tool","version":"1.0.0"}',
      'top/packages/tool/plug/commands/c.md': '---\ndescription: d\n---\nHi\n',
      'top/packages/tool/skills/shared-document/SKILL.md': skillText('shared-document', '[it](ref.md)'),
      ...Object.fromEntries(own.filter((skill) => skill !== 'priv').map((skill) => [`top/packages/tool/skills/${skill}/SKILL.md`, skillText(skill, 'Hi')])),
    });
    if (LINKS !== null) {
      makeLinks(LINKS, top, {
        'packages/shared/d': '../../hidden',
        'packages/shared/o': '../../../outside',
        'packages/shared/l.txt': '../../hidden/t.txt',
        'packages/shared/n.txt': '../lib/new.txt',
        'node_modules/@x/lib': '../../packages/lib',
        'packages/tool/node_modules/foo': '../../../node_modules/.pnpm/foo@1.0.0/node_modules/foo',
        'packages/tool/node_modules/@x/lib': '../../../lib',
        'packages/tool/LICENSE': '../../LICENSE',
        'packages/tool/README.md': '../../README.md',
        'packages/tool/skills/shared-document/ref.md': '../../../../docs/shared.md',
        'packages/tool/skills/shared-skill-file/SKILL.md': '../../../../shared-skills/file/SKILL.md',
        'packages/tool/skills/shared-skill-folder': '../../../shared-skills/shared-skill-folder',
        ...(own.includes('priv') && { 'packages/tool/skills/priv': '../../../../outside/priv' }),
      });
    }
    commitTestFixture(top);
    writeFileTree(top, { 'packages/lib/new.txt': `${SECRET}\n` });
    return { top, project };
  }

  /** Run the CLI in the project of `plant(name)`. */
  const vat = (name: string, args: string[], out = safePath.join(temp, name, 'top/packages/tool/dist')): Promise<Run> =>
    runVat(args, { cwd: safePath.join(temp, name, 'top/packages/tool'), out, cache: safePath.join(temp, 'cache') });

  let project = '';
  beforeAll(() => {
    if (LINKS === null) return;
    temp = scratch.create();
    ({ project } = plant('repository', ['priv', ...Object.keys(REFUSED)]));
  });
  afterAll(() => { scratch.cleanupAll(); });

  it.each(['validate', 'build'])('is judged at each link on the way to what a config names beside the project: skills %s', async (command) => {
    configure(project, configOf(Object.keys(REFUSED), Object.fromEntries(Object.entries(REFUSED).map(([name, [source]]) => [name, source]))));
    const run = await vat('repository', ['skills', command]);
    const errors = run.findings.filter(({ severity }) => severity === 'error');
    expect(Object.fromEntries(Object.entries(REFUSED).map(([name, [source]]) => [name, errors.filter(({ message }) => message.includes(`'${source}'`)).map(({ code }) => code)])))
      .toEqual(Object.fromEntries(Object.entries(REFUSED).map(([name, [, code]]) => [name, [code]])));
    expectRefused(run, 1);
  });

  it('is judged by the project the skill was named in, not the one its link leads to: skills package', async () => {
    const out = safePath.join(temp, 'packaged');
    const { status, findings, said, shipped } = await vat('repository', ['skills', 'package', 'skills/priv/SKILL.md', '--output', out], out);
    expect(shipped).toEqual({});
    expect(status, said).toBe(1);
    expect(findings.filter(({ severity }) => severity === 'error').map(({ code }) => code)).toEqual([OUTSIDE]);
    expect(said).not.toContain(SECRET);
  });

  it.each(['skills validate', 'audit skills', 'build'])('takes every link to what the repository holds, and what is installed: %s', async (command) => {
    const skills = [...SHARED, ...Object.keys(INSTALLED)];
    const name = `shared-${command.replace(' ', '-')}`;
    const { project: at } = plant(name, Object.keys(INSTALLED));
    configure(at, configOf(skills, INSTALLED));
    const { status, findings, said, shipped } = await vat(name, command.split(' '));
    expect(findings.filter(({ severity }) => severity === 'error').map(({ code, location }) => [code, location])).toEqual([]);
    expect(status, said).toBe(0);
    if (command === 'build') {
      expect(marksBySkill(shipped)).toEqual(openFor(skills));
      expect(Object.keys(shipped).filter((path) => /(?:LICENSE|marketplaces\/m\/README\.md)$/.test(path))).toHaveLength(2);
    }
  });

  it.each(['validate', 'build'])('refuses a license that leads to a file git ignores: %s', async (command) => {
    const { project: at } = plant(`license-${command}`, ['beside']);
    rmSync(safePath.join(at, 'LICENSE'));
    if (LINKS !== null) makeLinks(LINKS, at, { LICENSE: '../../hidden/t.txt' });
    configure(at, configOf(['beside'], {}));
    commitTestFixture(safePath.join(at, '../..'));
    const { status, said, shipped } = await vat(`license-${command}`, [command]);
    expect([status, Object.values(shipped).includes(SECRET)], said).toEqual([2, false]);
    expect(said).toContain('code: INPUT_UNREADABLE');
    expect(said).not.toContain(SECRET);
  });

  it('takes what is installed, by a package manager that links and one that does not', async () => {
    const { project: at } = plant('installed', Object.keys(INSTALLED));
    configure(at, configOf(Object.keys(INSTALLED), INSTALLED));
    const { status, said, shipped } = await vat('installed', ['skills', 'build']);
    expect(status, said).toBe(0);
    expect(marksBySkill(shipped)).toEqual(openFor(Object.keys(INSTALLED)));
  });

  it('takes what is installed where the repository was not copied along, as in a container, but no workspace: nothing says it is one', async () => {
    const { top, project: at } = plant('no-repository', Object.keys(INSTALLED));
    rmSync(safePath.join(top, '.git'), { recursive: true });
    configure(at, configOf(Object.keys(INSTALLED), INSTALLED));
    const { status, findings, said } = await vat('no-repository', ['skills', 'build']);
    const workspaces = ['pnpm-workspace', 'npm-workspace', 'workspace-built'];
    expect(status, said).toBe(1);
    expect(findings.filter(({ severity }) => severity === 'error').map(({ code, message }) => [code, workspaces.find((name) => message.includes(`'${String(INSTALLED[name])}'`))])).toEqual(workspaces.map((name) => [OUTSIDE, name]));

    const others = Object.entries(INSTALLED).filter(([name]) => !workspaces.includes(name));
    const names = others.map(([name]) => name);
    configure(at, configOf(names, Object.fromEntries(others)));
    const built = await vat('no-repository', ['skills', 'build']);
    expect(built.status, built.said).toBe(0);
    expect(marksBySkill(built.shipped)).toEqual(openFor(names));
  });

  it('ships nothing git gave no answer about, and says so', async () => {
    const at = safePath.join(temp, 'broken/top/packages/tool');
    writeFileTree(at, {
      // A repository that is not there: every question to git fails.
      '.git': 'gitdir: ../nowhere\n',
      'skills/text/SKILL.md': skillText('text', '[it](a.txt)'),
      'skills/text/a.txt': `${SECRET}\n`,
      'skills/entry/SKILL.md': skillText('entry', 'Hi'),
      'vibe-agent-toolkit.config.yaml': JSON.stringify({
        skills: { include: ['skills/*/SKILL.md'], config: { entry: { files: [{ source: 'named.txt', dest: 'x.txt' }] } } },
      }),
    });
    if (LINKS !== null) makeLinks(LINKS, at, { 'named.txt': 'skills/text/a.txt' });
    for (const command of ['validate', 'build']) {
      const { status, findings, said, shipped } = await vat('broken', ['skills', command]);
      expect(status, said).toBe(1);
      expect(findings.filter(({ severity }) => severity === 'error').map(({ code, message }) => [code, message.includes('git gave no answer')]), said).toEqual([['LINK_TARGET_UNREADABLE', true], ['LINK_TARGET_UNREADABLE', true]]);
      expect(shipped).toEqual({});
    }
  });
});
