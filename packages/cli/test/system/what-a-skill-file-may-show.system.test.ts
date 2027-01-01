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
      'project/hidden/whole.md': skillText('whole', `[it](${SECRET}.md)`).replace('Use when', SECRET),
      'project/hidden/warned.md': skillText('warned', OPEN).replace('\n', `\nkind: !made-up ${SECRET}\n`),
      'project/hidden/bad.json': `{\n  "a": ${SECRET}\n}\n`,
      'project/README.md': 'x\n',
      'project/deny.json': '{"permissions":{"deny":["Bash"]}}',
      'project/linking/SKILL.md': skillText('linking', '[notes](notes.md)'),
      'project/allow.json': '{}',
      'project/holder/plug/.claude-plugin/plugin.json': '{"name":"plug","version":"1.0.0","description":"Made up."}',
      'project/sound/.claude-plugin/plugin.json': '{"name":"sound","version":"1.0.0","description":"Made up."}',
      'project/holder/shop/README.md': 'x\n',
      'project/holder/unnamed/README.md': 'x\n',
    }, {
      'project/linking/notes.md': '../hidden/whole.md',
      'project/holder/plug/skills/broken/SKILL.md': '../../../../hidden/SKILL.md',
      'project/holder/warned/SKILL.md': '../../hidden/warned.md',
      'project/holder/plug/.mcp.json': '../../hidden/bad.json',
      'project/holder/plug/hooks/hooks.json': '../../../hidden/bad.json',
      'project/holder/shop/.claude-plugin/marketplace.json': '../../../hidden/bad.json',
      'project/holder/unnamed/.claude-plugin/plugin.json': '../../../hidden/bad.json',
      'project/sound/skills/foo': '../../../dev/foo',
      'project/skills/foo': '../../dev/foo', 'project/unparsed/bad/SKILL.md': '../../hidden/SKILL.md' });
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

  // No config declares them. Each file is a link to one git ignores that does not parse, or that the YAML library warns of.
  const UNQUOTED = '; a link leads to this file, which may not ship, so nothing of it is quoted';
  // A parser quotes the start of what it stopped at.
  const START_OF_SECRET = SECRET.slice(0, 5);

  it.each([[[]], [['--compat', '--settings', 'deny.json', '--verbose']]])('says of each file of a plugin or a marketplace that it does not parse, and quotes none of it: audit %j', async (options) => {
    configure(project, '{}');
    const { said, findings } = await vat('audit', 'holder', ...options);
    expect(said).not.toContain(START_OF_SECRET);
    expect(new Set(findings.filter(({ message }) => message.includes(UNQUOTED)).map(({ location }) => location))).toEqual(new Set([
      'plug/hooks/hooks.json', 'plug/.mcp.json', 'plug/skills/broken/SKILL.md', 'shop/.claude-plugin/marketplace.json', 'unnamed/.claude-plugin/plugin.json',
      ...(options.length > 0 ? ['unnamed'] : []),
    ]));
  });

  it.each(['plug', 'shop', 'unnamed'])('lists what %s holds, and quotes none of a file that does not parse', async (folder) => {
    configure(project, '{}');
    const { said } = await vat('inventory', `holder/${folder}`);
    expect(said).not.toContain(START_OF_SECRET);
    expect(said.replaceAll(/\s+/g, ' ')).toContain(UNQUOTED);
  });

  it('reads a plugin\'s skill that is a link into another repository, and passes it', async () => {
    configure(project, '{}');
    const run = await vat('audit', 'sound', '--compat', '--settings', 'allow.json');
    expect(run.status, run.said).toBe(0);
    expect(run.said).toContain('skills/foo/SKILL.md');
    expect(run.said).not.toContain('LINK_OUTSIDE_PROJECT');
  });

  it('never prints the text of a document that one it packages links to by a link', async () => {
    configure(project, '{}');
    const run = await vat('skills', 'package', 'linking', '--output', 'dist/linking');
    expectRefused(run, 1);
    expect(run.said.replaceAll(/\s+/g, ' ')).toMatch(/notes\.md is reached by a symbolic link that leads to \S*hidden\/whole\.md, a file git ignores/);
  });

  it.each([['audit', 'skills/foo/SKILL.md'], ['skills', 'install', 'skills/foo', '--target', 'claude', '--scope', 'project', '--dry-run']])('reads the documents of a skill whose folder the user names through a link: %s %s', async (...args) => {
    configure(project, '{}');
    const run = await vat(...args);
    expect(run.status, run.said).toBe(0);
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
