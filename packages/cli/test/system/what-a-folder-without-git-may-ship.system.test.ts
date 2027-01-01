/**
 * What a project whose config lies in no repository may ship. The folder may hold repositories, and each answers for its
 * own files; a link that lies in none stays in the project's folder. Every token is made up.
 */

import { appendFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configure, expectRefused, IGNORED, LINKS, marksBySkill, OPEN, openFor, OUTSIDE, plantTree, type Run, runInProject, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const scratch = tempDirTracker('vat-what-a-folder-without-git-may-ship-');

/** What each skill's text links to (`text`) or its config names (`entry`), and the code of the finding, or that it ships. */
const CASES: Readonly<Record<string, { readonly text: string; readonly at?: string } | { readonly entry: string }>> = {
  'clone-link': { text: 'a.txt' },
  'clone-text': { text: '../../hidden/t.txt' },
  'clone-untracked': { text: '../../loose.txt' },
  'clone-entry': { entry: 'clone/l.txt' },
  'beside-entry': { entry: '../shared/l.txt' },
  'beside-pattern': { entry: '../shared/*' },
  'git-installed': { entry: 'node_modules/lib/.git/config' },
  'clone-tracked': { text: '../../open.txt' },
  'folder-link': { entry: 'by-link.txt' },
};
const REFUSED: Readonly<Record<string, string>> = {
  'clone-link': IGNORED, 'clone-text': IGNORED, 'clone-untracked': OUTSIDE, 'clone-entry': IGNORED, 'beside-entry': OUTSIDE, 'beside-pattern': OUTSIDE, 'git-installed': OUTSIDE,
};
const SHIPS = Object.keys(CASES).filter((name) => !(name in REFUSED));

const configOf = (skills: readonly string[]): string => JSON.stringify({
  skills: {
    include: skills.map((name) => `clone/skills/${name}/SKILL.md`),
    config: Object.fromEntries(skills.flatMap((name) => {
      const one = CASES[name];
      return one !== undefined && 'entry' in one ? [[name, { files: [{ source: one.entry, dest: one.entry.includes('*') ? 'got' : 'got.txt' }] }]] : [];
    })),
  },
});

describe.skipIf(LINKS === null)('what a project in no repository may ship', () => {
  let temp = '';
  let project = '';
  const vat = (args: string[]): Promise<Run> => runInProject(temp, args);

  beforeAll(() => {
    temp = scratch.create();
    project = safePath.join(temp, 'project');
    plantTree(temp, {
      'private/t.txt': `${SECRET}\n`,
      'lib/package.json': '{"name":"lib","version":"1.0.0"}',
      'project/open.txt': `${OPEN}\n`,
      'project/clone/.gitignore': 'hidden/\n',
      'project/clone/open.txt': `${OPEN}\n`,
      'project/clone/hidden/t.txt': `${SECRET}\n`,
      ...Object.fromEntries(Object.entries(CASES).map(([name, one]) => [`project/clone/skills/${name}/SKILL.md`, skillText(name, 'text' in one ? `[it](${one.text})` : 'Hi')])),
    }, {
      'shared/l.txt': '../private/t.txt',
      'project/by-link.txt': 'open.txt',
      'project/clone/l.txt': 'hidden/t.txt',
      'project/clone/skills/clone-link/a.txt': '../../hidden/t.txt',
      'project/node_modules/lib': '../../lib',
    });
    commitTestFixture(safePath.join(project, 'clone'));
    writeFileTree(project, { 'clone/loose.txt': `${SECRET}\n` });
    commitTestFixture(safePath.join(temp, 'lib'));
    appendFileSync(safePath.join(temp, 'lib/.git/config'), `# ${SECRET}\n`);
  });
  afterAll(() => { scratch.cleanupAll(); });

  it.each(['validate', 'build'])('refuses what a repository in it ignores, and a link that leaves it: skills %s', async (command) => {
    configure(project, configOf(Object.keys(REFUSED)));
    const run = await vat(['skills', command]);
    const errors = run.findings.filter(({ severity }) => severity === 'error');
    const about = (name: string): string[] => {
      const one = CASES[name];
      const marks = one !== undefined && 'entry' in one ? `'${one.entry}'` : `skills/${name}/`;
      return errors.filter(({ location, message }) => `${location ?? ''} ${message}`.includes(marks)).map(({ code }) => code);
    };
    expect(Object.fromEntries(Object.keys(REFUSED).map((name) => [name, about(name)])), run.said).toEqual(Object.fromEntries(Object.entries(REFUSED).map(([name, code]) => [name, [code]])));
    expectRefused(run, 1);
  });

  it('ships what stays in its folder, and what a repository in it tracks', async () => {
    configure(project, configOf(SHIPS));
    const { status, said, shipped } = await vat(['skills', 'build']);
    expect(status, said).toBe(0);
    expect(marksBySkill(shipped)).toEqual(openFor(SHIPS));
  });
});
