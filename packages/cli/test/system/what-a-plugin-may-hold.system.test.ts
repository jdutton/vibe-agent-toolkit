/**
 * What a marketplace ships beside its skills: `files:` entries, a manifest, changelogs, a license, a readme and a source
 * folder. Each is one way to a file the project does not hold. Every token is made up.
 */

import { appendFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGit } from '@vibe-agent-toolkit/utils/git';
import { symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeLinks, OPEN, type Run, runVat, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const LINKS = symlinkCapability();
const scratch = tempDirTracker('vat-what-a-plugin-may-hold-');
const UNREADABLE = 'code: INPUT_UNREADABLE';
const PUBLISH = ['claude', 'marketplace', 'publish', '--dry-run'];

/** Each link, and what the refusal says of where it leads. */
const REFUSED: Readonly<Record<string, readonly [target: string, why: string]>> = {
  'named.txt': ['hidden/t.txt', 'to hidden/t.txt'],
  'away.txt': ['../outside/c.txt', 'outside the project'],
  'git.txt': ['.git/config', 'to .git/config'],
  'plug/CHANGELOG.md': ['../hidden/h.md', 'to hidden/h.md'],
  'plug/.claude-plugin/plugin.json': ['../../hidden/d.json', 'to hidden/d.json'],
  linked: ['../outside', 'outside the project'],
  // Built output, by a link beside it.
  'out/latest.txt': ['named.txt', 'to out/named.txt'],
  LICENSE: ['hidden/t.txt', 'to hidden/t.txt'],
  'legal.txt': ['hidden/t.txt', 'to hidden/t.txt'],
  'readme.md': ['hidden/h.md', 'to hidden/h.md'],
  // An ignored link, found by its default name.
  'CHANGELOG.md': ['../outside/c.txt', 'outside the project'],
};
/** A folder git holds and a link has since replaced: a file of it leads where no document or config says. */
const SWAPPED = 'plug/assets/a.txt is reached by a symbolic link that leads to hidden/assets/a.txt';
const LEAVES = "'commands/away.txt' points outside the plugin source";
const manifest = (mark: string): string => JSON.stringify({ name: 'plug', description: mark });
const configOf = (publish: object, plugins: readonly object[]): string => JSON.stringify({ claude: { marketplaces: { m: { owner: { name: 'o' }, publish, plugins } } } });
const entries = (...sources: string[]): object[] => sources.map((source, at) => ({ source, dest: `x${String(at)}.txt` }));

describe.skipIf(LINKS === null)('what a plugin may hold', () => {
  let temp = '';
  beforeAll(() => { temp = scratch.create(); });
  afterAll(() => { scratch.cleanupAll(); });

  /** A project named `name`, committed, and the CLI in it. */
  function plant(name: string, files: Readonly<Record<string, string>>, links: Readonly<Record<string, string>>): { at: string; vat: (args: string[]) => Promise<Run> } {
    const at = safePath.join(temp, name, 'project');
    writeFileTree(at, {
      '../outside/c.txt': `${SECRET}\n`,
      '.gitignore': 'hidden/\ndist/\nnode_modules/\n/CHANGELOG.md\nout/\n.env\nown/*\n',
      'package.json': '{"name":"x","version":"1.0.0"}',
      'hidden/t.txt': SECRET,
      'hidden/h.md': `# H\n\n${SECRET}\n`,
      'hidden/d.json': manifest(SECRET),
      'open.txt': `${OPEN}\n`,
      'plug/commands/c.md': '---\ndescription: d\n---\nHi\n',
      ...files,
    });
    if (LINKS !== null) makeLinks(LINKS, at, links);
    commitTestFixture(at);
    appendFileSync(safePath.join(at, '.git/config'), `# ${SECRET}\n`);
    return { at, vat: (args) => runVat(args, { cwd: at, out: safePath.join(at, 'dist'), cache: safePath.join(temp, 'cache') }) };
  }

  it('names every refused file at once, in validate as in build, and a build those in a plugin too', async () => {
    const { at, vat } = plant('refused', {
      'vibe-agent-toolkit.config.yaml': configOf({ readme: 'readme.md', license: './legal.txt' }, [
        { name: 'plug', source: 'plug', skills: [], exclude: ['CHANGELOG.md'], files: entries('named.txt', 'away.txt', 'git.txt', 'out/latest.txt') },
        { name: 'other', source: 'linked', skills: [] },
      ]),
      'out/named.txt': SECRET, 'hidden/assets/a.txt': SECRET, 'plug/assets/a.txt': OPEN,
    }, { ...Object.fromEntries(Object.entries(REFUSED).map(([path, [target]]) => [path, target])), 'plug/commands/away.txt': '../../../outside/c.txt' });
    rmSync(safePath.join(at, 'plug/assets'), { recursive: true });
    if (LINKS !== null) makeLinks(LINKS, at, { 'plug/assets': '../hidden/assets' });
    for (const command of [['validate'], ['build'], ['claude', 'plugin', 'build']]) {
      const { status, said, shipped } = await vat(command);
      expect(Object.values(shipped), said).not.toContain(SECRET);
      expect(status, said).toBe(2);
      expect(said).toContain(UNREADABLE);
      expect(said).not.toContain(SECRET);
      const flat = said.replaceAll(/\s+/g, ' ');
      expect(Object.entries(REFUSED).filter(([path, [, why]]) => !flat.includes(`${path} is reached by a symbolic link that leads ${why}`)).map(([path]) => path)).toEqual([]);
      const isBuild = command[0] !== 'validate';
      expect([flat.includes(SWAPPED), flat.includes(LEAVES)], said).toEqual([isBuild, isBuild]);
    }
  });

  it('names a license, readme and changelog that became such links after the build: publish', async () => {
    const { at, vat } = plant('published', {
      'legal.txt': OPEN, 'notes.md': `## [Unreleased]\n\n- ${OPEN}\n`, 'own/readme.md': OPEN, 'own/r.md': `# R\n\n${SECRET}\n`,
      'vibe-agent-toolkit.config.yaml': configOf({ license: './legal.txt', changelog: 'notes.md', readme: 'own/readme.md' }, [{ name: 'plug', source: 'plug', skills: [] }]),
      'hidden/notes.md': `## [Unreleased]\n\n- ${SECRET}\n`,
    }, {});
    // A clone, whose files the project ignores by a pattern of what the folder holds.
    commitTestFixture(safePath.join(at, 'own'));
    const remote = safePath.join(temp, 'published/remote');
    for (const args of [['init', '--bare', remote], ['remote', 'add', 'origin', remote]]) expect(runGit(args, { cwd: at }).ok).toBe(true);
    const built = await vat(['build']);
    expect(built.status, built.said).toBe(0);
    const before = await vat(PUBLISH);
    expect(before.status, before.said).toBe(0);
    const turned = { 'legal.txt': 'hidden/t.txt', 'notes.md': 'hidden/notes.md', 'own/readme.md': 'r.md' };
    for (const path of Object.keys(turned)) rmSync(safePath.join(at, path));
    if (LINKS !== null) makeLinks(LINKS, at, turned);
    const { status, said } = await vat(PUBLISH);
    expect(status, said).toBe(2);
    expect(said).not.toContain(SECRET);
    const flat = said.replaceAll(/\s+/g, ' ');
    expect(Object.entries(turned).filter(([path, target]) => !flat.includes(`${path} is reached by a symbolic link that leads to ${path.includes('own/') ? 'own/' : ''}${target}`))).toEqual([]);
  });

  it('refuses a link from a plugin to a file nobody committed, with a repository and without', async () => {
    const { at, vat } = plant('stray', { 'vibe-agent-toolkit.config.yaml': configOf({}, [{ name: 'plug', source: 'plug', skills: [] }]) }, { 'plug/commands/note.txt': '../../loose.txt' });
    writeFileTree(at, { 'loose.txt': SECRET });
    for (const hasRepository of [true, false]) {
      if (!hasRepository) rmSync(safePath.join(at, '.git'), { recursive: true });
      const { status, said, shipped } = await vat(['build']);
      expect(status, said).toBe(2);
      expect(shipped).toEqual({});
      expect(said).toContain("'commands/note.txt' points outside the plugin source");
    }
  });

  it('refuses a link in the skill a plugin holds', async () => {
    const { vat } = plant('own-skill', {
      'plug/skills/own/SKILL.md': skillText('own', '[r](ref.md)'),
      'vibe-agent-toolkit.config.yaml': configOf({}, [{ name: 'plug', source: 'plug', skills: [] }]),
    }, { 'plug/skills/own/ref.md': '../../../hidden/h.md' });
    const { status, said, shipped } = await vat(['build']);
    expect(Object.values(shipped), said).not.toContain(SECRET);
    expect(status, said).toBe(1);
    expect(said.replaceAll(/\s+/g, ' ')).toContain('symbolic link that leads to hidden/h.md');
  });

  it('ships what the project holds by a link, an ignored file by its own name, and what a linked source folder tracks', async () => {
    const { vat } = plant('ships', {
      'out/named.txt': OPEN, 'README.md': OPEN, 'plug/CHANGELOG.md': OPEN, 'plug/.claude-plugin/plugin.json': manifest(OPEN),
      'folder/open.txt': OPEN, 'folder/.env': SECRET, 'folder/commands/c.md': '---\ndescription: d\n---\nHi\n',
      'vibe-agent-toolkit.config.yaml': configOf({ license: './open.txt' }, [
        { name: 'plug', source: 'plug', skills: [], files: [{ source: 'by-link.txt', dest: 'link.txt' }, { source: 'out/named.txt', dest: 'named.txt' }] },
        { name: 'other', source: 'linked', skills: [] },
      ]),
    }, { 'by-link.txt': 'open.txt', LICENSE: 'open.txt', linked: 'folder' });
    const { status, said, shipped } = await vat(['build']);
    expect(status, said).toBe(0);
    expect(Object.values(shipped)).not.toContain(SECRET);
    expect(new Set(Object.keys(shipped).map((path) => basename(path)))).toEqual(new Set(['CHANGELOG.md', 'LICENSE', 'README.md', 'link.txt', 'named.txt', 'open.txt', 'plugin.json']));
  });
});
