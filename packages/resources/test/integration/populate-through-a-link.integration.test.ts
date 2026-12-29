/** `populate` itself, given the root as a link spells it and an ignore oracle opened by the same spelling. */

import { rmSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { GitTracker } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, normalizedTmpdir, resetProjectRootCaches, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ContributorRegistry } from '../../src/projection/contributor.js';
import { DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor } from '../../src/projection/contributors/filesystem-extent.js';
import { crawlSourceFor } from '../../src/projection/crawl-source.js';
import { populate } from '../../src/projection/merge.js';
import type { Projection } from '../../src/projection/projection.js';
import { inOwnRun } from '../helpers/population-run.js';
import { plantSymlinkFixture, removeSymlinkFixture } from '../helpers/symlink-fixture.js';

/** Populate `root`, with a tracker that knows its files by that spelling. */
async function populated(root: string): Promise<Projection> {
  const gitTracker = new GitTracker(root);
  await gitTracker.initialize();
  const registry = new ContributorRegistry();
  registry.register(new FilesystemExtentContributor((at) => crawlSourceFor(at, []), DEFAULT_CONTENT_DEMAND));
  return (await inOwnRun(populate, { root, registry, gitTracker })).projection;
}

const links = symlinkCapability();

describe.skipIf(links === null)('populate over a root reached through a link', () => {
  let root = '';
  const link = safePath.join(normalizedTmpdir(), `vat-populate-link-${process.pid}`);

  beforeAll(() => {
    if (links === null) return;
    ({ root } = plantSymlinkFixture({
      prefix: 'vat-populate-real-', files: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md'], links: [], ignore: ['built/'], untrackedFiles: ['built/b.md'],
    }));
    createSymlink(links, root, link, 'dir');
  });

  afterAll(() => {
    rmSync(link, { force: true });
    removeSymlinkFixture(root);
  });

  it('files the real path as the root, and knows what git ignores', async () => {
    const [direct, linked] = [await populated(root), await populated(link)];

    expect(direct.resourceRealizations.find(({ path }) => path === 'built/b.md')).toMatchObject({ gitignored: true });
    expect(linked.roots).toEqual(direct.roots);
    expect(linked.resourceRealizations).toEqual(direct.resourceRealizations);
  });

  it('asks git no more than for the project opened directly, and where no file really is', async () => {
    const callsOver = async (at: string): Promise<{ git: number; realpath: number }> => {
      resetProjectRootCaches();
      const before = readWorkCounters();
      await populated(at);
      const after = readWorkCounters();
      return { git: after['git.calls'] - before['git.calls'], realpath: after['io.fs.realpath'] - before['io.fs.realpath'] };
    };
    const direct = await callsOver(root);

    // Its root's alone: it holds more files than that.
    expect(direct.realpath).toBeLessThanOrEqual(5);
    expect((await callsOver(link)).git).toBe(direct.git);
  });
});
