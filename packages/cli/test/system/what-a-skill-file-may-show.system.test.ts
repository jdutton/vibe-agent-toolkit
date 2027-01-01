/**
 * A skill whose `SKILL.md` may not ship from where it is: no command prints its text, a command that ships nothing still
 * reads it, and what the refusal says to do works. Every token is made up.
 */

import { cpSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configure, expectRefused, IGNORED, LINKS, OPEN, plantTree, type Run, runInProject, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

const scratch = tempDirTracker('vat-what-a-skill-file-may-show-');

describe.skipIf(LINKS === null)('a skill file that may not ship from where it is', () => {
  let temp = '';
  let project = '';
  const vat = (...args: string[]): Promise<Run> => runInProject(temp, args);

  beforeAll(() => {
    temp = scratch.create();
    project = safePath.join(temp, 'project');
    plantTree(temp, {
      'dev/foo/SKILL.md': skillText('foo', '[it](a.md)'),
      'dev/foo/a.md': `# A\n\n${OPEN}\n`,
      'project/.gitignore': 'hidden/\ndist/\n',
      'project/hidden/SKILL.md': `---\nname: [${SECRET}\ndescription: "x\n---\n# Bad\n`,
      'project/README.md': 'x\n',
    }, { 'project/skills/foo': '../../dev/foo', 'project/unparsed/bad/SKILL.md': '../../hidden/SKILL.md' });
    commitTestFixture(safePath.join(temp, 'dev'));
    commitTestFixture(project);
  });
  afterAll(() => { scratch.cleanupAll(); });

  it.each([['skills', 'validate'], ['skills', 'build'], ['skills', 'package', 'unparsed/bad', '--output', 'dist/bad'], ['audit', 'unparsed']])('never prints the text of one it cannot parse: %s %s', async (...args) => {
    configure(project, JSON.stringify({ skills: { include: ['unparsed/*/SKILL.md'] } }));
    const run = await vat(...args);
    expectRefused(run, 1);
    expect(run.said).toContain(IGNORED);
  });

  it('says of a skill whose folder is a link to use its real path or put the folder there, and either works', async () => {
    configure(project, JSON.stringify({ skills: { include: ['skills/*/SKILL.md'] } }));
    const package_ = (path: string): Promise<Run> => vat('skills', 'package', path, '--output', 'dist/foo', '--force');
    const refused = await package_('skills/foo');
    expectRefused(refused, 1);
    expect(refused.said.replaceAll(/\s+/g, ' ')).toContain('The link is the folder `skills/foo`. Use the real path, or put the whole folder where the link is.');

    const review = await vat('skill', 'review', 'skills/foo');
    expect(review.status, review.said).toBe(0);

    const byRealPath = await package_('../dev/foo');
    expect(byRealPath.status, byRealPath.said).toBe(0);
    expect(byRealPath.shipped).toEqual({ 'foo/resources/a.md': OPEN });

    rmSync(safePath.join(project, 'skills/foo'));
    cpSync(safePath.join(temp, 'dev/foo'), safePath.join(project, 'skills/foo'), { recursive: true });
    commitTestFixture(project);
    const inPlace = await package_('skills/foo');
    expect(inPlace.status, inPlace.said).toBe(0);
    expect(inPlace.shipped).toEqual({ 'foo/resources/a.md': OPEN });
  });
});
