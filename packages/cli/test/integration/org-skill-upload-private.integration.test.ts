/**
 * An upload sends what a folder holds, so a file git ignores that nothing but the folder names stops it, and so does a skill
 * folder that a link leads to and that is private. `skills install` is driven with a stand-in client; `versions add` prepares its
 * upload by the same call.
 */

import { mkdtempSync, rmSync } from 'node:fs';

import type { MultipartResult, OrgApiClient } from '@vibe-agent-toolkit/claude-marketplace';
import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { normalizedTmpdir, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { collectSkillUploadFiles, installFromLocal } from '../../src/commands/claude/org/skills.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { LINKS, OPEN, plantTree, SECRET, skillText } from '../helpers/shipped-bytes.js';
import { recordingLogger } from '../helpers/upload-logger.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-org-private-'));
  vi.stubEnv(VAT_CACHE_DIR_ENV, safePath.join(dir, 'cache'));
  plantTree(safePath.join(dir, 'project'), {
    '.gitignore': 'dist/\nhidden/\n.env\n*.key\n.DS_Store\nskills/unlisted/SKILL.md\n',
    'skills/source/SKILL.md': skillText('source', OPEN), 'skills/source/.env': SECRET, 'skills/source/conf/a.key': SECRET,
    'skills/clean/SKILL.md': skillText('clean', OPEN), 'skills/clean/new.md': OPEN, 'skills/clean/.DS_Store': SECRET, 'skills/clean/deep/.DS_Store': SECRET,
    'skills/unlisted/SKILL.md': skillText('unlisted', OPEN), 'skills/unlisted/a.md': OPEN,
    'skills/checkout/SKILL.md': skillText('checkout', OPEN),
    'dist/skills/built/SKILL.md': skillText('built', OPEN), 'dist/skills/built/scripts/cli.mjs': OPEN,
    'hidden/private/SKILL.md': skillText('private', SECRET),
  }, { 'skills/linked': '../hidden/private' });
  plantTree(safePath.join(dir, 'plain'), { 'SKILL.md': skillText('plain', OPEN), '.env': OPEN }, {});
  const cwd = safePath.join(dir, 'project');
  runGitOrThrow(['init', '--quiet'], { cwd });
  // Its `.git` is a file, as a submodule's and a worktree's is.
  runGitOrThrow(['init', '--quiet', '--separate-git-dir', safePath.join(dir, 'made-up-git')], { cwd: safePath.join(cwd, 'skills/checkout') });
  runGitOrThrow(['add', '.gitignore', 'skills/source', 'skills/clean/SKILL.md'], { cwd });
});

/** Made once for a project with a config and once for one without: links to a folder that is, or looks like, a project of its own. */
const LINKED = ['other', 'other/skills/s', 'configured/skills/s', 'nested/skills/s'];
const PROJECTS = ['without-config', 'with-config'];
beforeAll(() => {
  const folder = { 'SKILL.md': skillText('top', SECRET), 'skills/s/SKILL.md': skillText('s', SECRET) };
  for (const name of PROJECTS) {
    const home = safePath.join(dir, name);
    plantTree(home, {
      ...Object.fromEntries(['other', 'configured', 'project/hidden/repo'].flatMap((at) => Object.entries(folder).map(([path, text]) => [`${at}/${path}`, text]))),
      'configured/vibe-agent-toolkit.config.yaml': '{}', 'project/.gitignore': 'hidden/\n', 'project/own/SKILL.md': skillText('own', OPEN),
      ...(name === 'with-config' && { 'project/vibe-agent-toolkit.config.yaml': '{}' }),
    }, { 'project/other': '../other', 'project/configured': '../configured', 'project/nested': 'hidden/repo', 'opened': 'project' });
    for (const at of ['other', 'project', 'project/hidden/repo']) runGitOrThrow(['init', '--quiet'], { cwd: safePath.join(home, at) });
  }
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Upload a folder: the bodies sent, all that was said, and the refusal. */
async function uploaded(folder: string): Promise<{ sent: string[]; said: string; code: string | undefined }> {
  const sent: string[] = [];
  const client = { uploadSkill: ({ body }: MultipartResult) => {
    sent.push(body.toString('utf8'));
    return Promise.resolve({ id: 'made-up', display_title: 'made-up', latest_version: '1', created_at: '2026-01-01T00:00:00Z' });
  } } as unknown as OrgApiClient;
  const logger = recordingLogger();
  try {
    await installFromLocal(safePath.join(dir, folder), undefined, client, logger);
    return { sent, said: logger.lines.join('\n'), code: undefined };
  } catch (error) {
    return { sent, said: [...logger.lines, (error as Error).message].join('\n'), code: refusalCodeOf(error) };
  }
}

describe('a skill folder is uploaded', () => {
  it('only without the files git ignores in it, naming every one of them', async () => {
    const { sent, said, code } = await uploaded('project/skills/source');
    expect({ sent, code }).toEqual({ sent: [], code: 'INPUT_UNREADABLE' });
    expect(said).toContain('Cannot upload .env, conf/a.key: a file git ignores. Run `vat skills build` and upload the built skill from `dist/skills`, or take it out of the folder.');
    expect(said).not.toContain(SECRET);
  });

  it.skipIf(LINKS === null)('only where the folder is no link to a private one', async () => {
    const { sent, said, code } = await uploaded('project/skills/linked');
    expect({ sent, code }).toEqual({ sent: [], code: 'INPUT_UNREADABLE' });
    expect(said).toContain('is reached by a symbolic link that leads to hidden/private/SKILL.md, a file git ignores');
    expect(said).not.toContain(SECRET);
  });

  it.skipIf(LINKS === null).each(PROJECTS.flatMap((project) => LINKED.map((folder) => `${project}/project/${folder}`)))('only where no link leads to a project that is not the one the link stands in: %s', async (folder) => {
    const { sent, said, code } = await uploaded(folder);
    expect({ sent, code }, said).toEqual({ sent: [], code: 'INPUT_UNREADABLE' });
    expect(said).not.toContain(SECRET);
  });

  it.each(['project/skills/source', ...(LINKS === null ? [] : ['project/skills/linked'])])('from a list that none can have without the question: %s', async (folder) => {
    await expect(collectSkillUploadFiles(safePath.join(dir, folder))).rejects.toThrow('a file git ignores');
  });

  it.each<readonly [string, string, number]>([
    ['a built skill, in a folder git ignores as a whole', 'project/dist/skills/built', 2],
    ['a skill with a file not added to git yet', 'project/skills/clean', 2],
    ['a skill in no repository', 'plain', 2],
    ['a skill whose own `SKILL.md` git ignores, which is named with it', 'project/skills/unlisted', 2],
    ['a skill that is a repository of its own', 'project/skills/checkout', 1],
    ...(LINKS === null ? [] : [['a skill of a project opened through a link', 'without-config/opened/own', 1]] as const),
  ])('as it is: %s', async (_what, folder, files) => {
    const { sent, said, code } = await uploaded(folder);
    // `gitdir:` is what a `.git` file says.
    for (const kept of [SECRET, 'gitdir:']) expect(sent.join('')).not.toContain(kept);
    expect({ code, sent: sent.map((body) => body.split(OPEN).length - 1) }, said).toEqual({ code: undefined, sent: [files] });
  });
});
