/**
 * The git crawl over a repository whose root is the filesystem's own (`/`, `C:/`), as in some
 * containers. That root already ends in a separator, so a `root + '/'` prefix test holds nothing
 * and the crawl reported an empty repository. Git's answers are injected: no test writes there.
 */
import { parse } from 'node:path';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import type * as Git from '@vibe-agent-toolkit/utils/git';
import { expect, it, vi } from 'vitest';

import { GitCrawlSource } from '../src/projection/crawl-source.js';

const ROOT = toForwardSlash(parse(safePath.resolve('.')).root);

vi.mock('@vibe-agent-toolkit/utils/git', async (importOriginal) => ({
  ...(await importOriginal<typeof Git>()),
  gitTreeSnapshot: (): Git.GitTreeSnapshot => ({
    ok: true,
    hash: 'a tree',
    repositoryRoot: ROOT,
    entries: ['vat-top.md', 'vat-docs/deep/a.md'].map((gitPath) => ({
      absolutePath: safePath.join(ROOT, gitPath), gitPath, oid: 'a blob', mode: '100644', isSymlink: false, isSubmodule: false,
    })),
  }),
  gitSnapshotAbsentEntries: (): ReadonlySet<string> => new Set(),
  gitLsOthers: (): string[] => [],
}));

it('lists the files and the directories above them, and no file as a directory', async () => {
  const listed = await new GitCrawlSource(ROOT, []).enumerate();

  expect(listed.map(({ absolutePath, shape }) => [safePath.relative(ROOT, absolutePath), shape])).toEqual([
    ['vat-top.md', 'file'],
    ['vat-docs/deep/a.md', 'file'],
    ['vat-docs/deep', 'directory'],
    ['vat-docs', 'directory'],
  ]);
});
