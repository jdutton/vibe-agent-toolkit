/**
 * What git ignores is ignored whichever path a project is opened by. The project lies below the top of its repository,
 * and the link leads to the project, so the path typed passes no `.git`. Git also refuses an absolute path that goes by
 * the link, for an ignored file and an ordinary one alike, so a run that only finds the repository still answers wrongly.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commitTestFixture } from '../test-helpers.js';

import { cleanupTestTempDir, createTestTempDir, executeCli, getBinPath, writeFileTree } from './test-common.js';

const CONFIG = 'vibe-agent-toolkit.config.yaml';
const skill = (name: string, body: string): string => `---\nname: ${name}\ndescription: Use when testing one thing in a small made-up project.\n---\n# ${name}\n\n${body}\n`;
const TREE = {
  '.gitignore': 'app/hidden/\nunshared/\n*.local.md\n',
  [`app/${CONFIG}`]: "resources:\n  collections:\n    docs:\n      include: ['docs/**/*.md']\nskills:\n  include: ['skills/*/SKILL.md']\n",
  'app/docs/a.md': '# A\n\n[h](../hidden/h.md) [b](b.md)\n',
  'app/docs/b.md': '# B\n',
  'app/hidden/h.md': '# Hidden\n',
  'app/skills/one/SKILL.md': skill('one', '[ref](ref.md) [h](../../hidden/h.md)'),
  'app/skills/one/ref.md': '# Ref\n',
  'app/plug/.claude-plugin/plugin.json': '{"name":"plug","version":"1.0.0","description":"d"}',
  'app/plug/commands/c.md': '---\ndescription: d\n---\nHi\n',
  'app/plug/notes.local.md': '# Private\n',
  'app/plug/skills/unshared/SKILL.md': skill('unshared', 'Hi'),
};
const LINKS = symlinkCapability();

describe.skipIf(LINKS === null)('what git ignores, in a project opened directly and through a link', () => {
  const bin = getBinPath(import.meta.url);
  let temp = '';
  let repository = '';
  let ways: Readonly<Record<'direct' | 'linked', string>>;

  beforeAll(() => {
    if (LINKS === null) return;
    temp = createTestTempDir('vat-ignored-through-a-link-');
    repository = safePath.join(temp, 'repository');
    writeFileTree(repository, TREE);
    commitTestFixture(repository);
    ways = { direct: safePath.join(repository, 'app'), linked: safePath.join(temp, 'linked') };
    createSymlink(LINKS, ways.direct, ways.linked, 'dir');
  });
  afterAll(() => { cleanupTestTempDir(temp); });

  /** One command's exit code, the codes its report names, and how many git commands a first and a second run of it need. */
  async function outcome(way: 'direct' | 'linked', args: (project: string) => string[]): Promise<{ status: number | null; codes: string[]; git: number }> {
    const trace = safePath.join(temp, `trace-${way}`);
    const env = { VAT_CACHE_DIR: safePath.join(temp, `cache-${way}`), GIT_TRACE: trace };
    writeFileSync(trace, '');
    await executeCli(bin, args(ways[way]), { cwd: temp, env });
    const { status, stdout } = await executeCli(bin, args(ways[way]), { cwd: temp, env });
    return {
      status,
      codes: [...new Set(stdout.match(/\bLINK_TO_[A-Z_]+/g))],
      git: readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('trace: built-in: git')).length,
    };
  }

  it.each<readonly [string, string, (project: string) => string[]]>([
    ['resources validate', 'LINK_TO_GITIGNORED', (project) => ['resources', 'validate', project]],
    ['skills validate', 'LINK_TO_GITIGNORED_FILE', (project) => ['skills', 'validate', project]],
    ['audit of one skill', 'LINK_TO_GITIGNORED_FILE', (project) => ['audit', safePath.join(project, 'skills/one')]],
  ])('is reported alike, by as many git commands: %s', async (_, code, args) => {
    const direct = await outcome('direct', args);
    expect(direct).toMatchObject({ status: 1, codes: [code] });
    expect(direct.git).toBeGreaterThan(0);
    expect(await outcome('linked', args)).toEqual(direct);
  });

  /** `vat claude plugin build` in a project whose one plugin is at `source`, outside the project. */
  async function buildFrom(name: string, source: string): Promise<{ built: { status: number | null; stdout: string; stderr: string }; project: string }> {
    const project = safePath.join(temp, name);
    writeFileTree(project, {
      'package.json': '{"name":"x","version":"1.0.0"}',
      [CONFIG]: `claude:\n  marketplaces:\n    m:\n      owner: {name: o}\n      plugins:\n        - name: plug\n          source: ${source}\n          skills: []\n`,
    });
    return { built: await executeCli(bin, ['claude', 'plugin', 'build'], { cwd: project }), project };
  }

  it('is not shipped in a plugin whose source is outside the project', async () => {
    const { built, project } = await buildFrom('ships-direct', '../repository/app/plug');
    expect(built.status, built.stderr).toBe(0);
    const shipped = readdirSync(safePath.join(project, 'dist'), { recursive: true, encoding: 'utf8' }).map((path) => safePath.join(path));
    expect(shipped.filter((path) => path.endsWith('/commands/c.md'))).toHaveLength(1);
    expect(shipped.filter((path) => path.includes('.local.') || path.includes('unshared'))).toEqual([]);
    // Git is asked about this folder by itself: a skill that is ignored is not one the author forgot to add.
    expect(built.stderr).not.toContain('unshared');
  });

  it('refuses a plugin whose source goes through a link that no repository holds, into one', async () => {
    const { built, project } = await buildFrom('ships-linked', '../linked/plug');
    expect(built.status, built.stderr).toBe(2);
    expect(built.stdout).toContain('code: INPUT_UNREADABLE');
    expect(existsSync(safePath.join(project, 'dist'))).toBe(false);
  });

  // Last: it damages the repository.
  it('names the path typed in what git says of a repository it cannot read', async () => {
    const top = safePath.join(temp, 'top');
    if (LINKS !== null) createSymlink(LINKS, repository, top, 'dir');
    writeFileSync(safePath.join(repository, '.git/index'), 'not an index');
    for (const args of [['resources', 'validate', top], ['resources', 'query', 'SELECT path FROM git_content', top]]) {
      const { status, stdout } = await executeCli(bin, args, { cwd: temp, env: { VAT_CACHE_DIR: safePath.join(temp, 'cache-damaged') } });
      expect(status, args.join(' ')).toBe(2);
      expect(stdout).toContain(top);
      expect(stdout).not.toContain(repository);
    }
  });
});
