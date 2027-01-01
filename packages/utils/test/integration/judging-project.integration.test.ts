/** Which project a path is judged in, in folders that are, hold and lead to projects. */

import { mkdtempSync, rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { judgingProject } from '../../src/io/git/judging-project.js';
import { safePath } from '../../src/path-core.js';
import { plantFiles } from '../../src/testing/plant-files.js';

const LINKS = symlinkCapability();
let root = '';
const at = (path: string): string => safePath.join(root, path);

/** Where each link is, and the folder it leads to. */
const LEADS: Readonly<Record<string, string>> = {
  'opened': 'repo',
  'plain/linked': 'repo/docs',
  'repo/other': 'other', 'repo/owned': 'owned', 'repo/nested': 'repo/hidden/repo', 'repo/docs/inner': 'owned',
  'configured/other': 'other',
};

beforeAll(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'judging-project-'));
  plantFiles(root, {
    'repo/.git/HEAD': '', 'repo/docs/a.md': '', 'repo/hidden/repo/.git/HEAD': '', 'repo/hidden/repo/a.md': '',
    'other/.git/HEAD': '', 'other/deep/a.md': '', 'plain/a.md': '',
    'owned/vibe-agent-toolkit.config.yaml': '', 'owned/a.md': '',
    'configured/vibe-agent-toolkit.config.yaml': '', 'configured/a.md': '',
  });
  if (LINKS !== null) for (const [link, target] of Object.entries(LEADS)) createSymlink(LINKS, at(target), at(link), 'dir');
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('the project that judges a path', () => {
  it.each([['repo/docs/a.md', 'repo'], ['repo/docs', 'repo'], ['repo', 'repo'], ['owned/a.md', 'owned'], ['repo/hidden/repo/a.md', 'repo/hidden/repo']])('%s is judged in its own, %s', (path, project) => {
    expect(judgingProject(at(path))).toBe(at(project));
  });

  it('is none where the path is in none', () => {
    expect(judgingProject(at('plain/a.md'))).toBeNull();
  });

  it.skipIf(LINKS === null).each([
    ['a link to another repository', 'repo/other', 'repo'],
    ['a file far beneath it', 'repo/other/deep/a.md', 'repo'],
    ['a link to a folder with its own config', 'repo/owned/a.md', 'repo'],
    ['a link to a repository nested in the project', 'repo/nested/a.md', 'repo'],
    ['a link out of a project that has a config', 'configured/other/deep/a.md', 'configured'],
    ['a link met through the one the project was opened by', 'opened/other/deep/a.md', 'opened'],
    ['the first of two links, each in a project', 'repo/docs/inner/a.md', 'repo'],
  ])('%s is judged where the link stands: %s', (_what, path, project) => {
    expect(judgingProject(at(path))).toBe(at(project));
  });

  it.skipIf(LINKS === null).each([['opened/docs/a.md', 'opened'], ['opened', 'opened']])('a link that stands in no project decides nothing: %s', (path, project) => {
    expect(judgingProject(at(path))).toBe(at(project));
  });
});
