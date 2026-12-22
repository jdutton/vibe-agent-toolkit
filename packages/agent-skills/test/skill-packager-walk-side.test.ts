/**
 * The side the packager gives a filesystem error out of its link walk: the destination's when the
 * project holds the run's output, else the source's. Deciding it resolves the project root and
 * every output of the run, so it is decided only once the walk has thrown: a walk that succeeds
 * looks nothing up.
 */

import { writeFileSync } from 'node:fs';

import { FS_FAULT_CODE, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import type * as CrawlModule from '@vibe-agent-toolkit/utils/crawl';
import { onCrawlOutput } from '@vibe-agent-toolkit/utils/crawl';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as WalkModule from '../src/walk-link-graph.js';
import { walkLinkGraph } from '../src/walk-link-graph.js';

import { createFrontmatter, packageSkillInRun, setupTempDir } from './test-helpers.js';

vi.mock('@vibe-agent-toolkit/utils/crawl', async (importOriginal) => {
  const real = await importOriginal<typeof CrawlModule>();
  return { ...real, onCrawlOutput: vi.fn(real.onCrawlOutput) };
});
vi.mock('../src/walk-link-graph.js', async (importOriginal) => {
  const real = await importOriginal<typeof WalkModule>();
  return { ...real, walkLinkGraph: vi.fn(real.walkLinkGraph) };
});

const { getTempDir } = setupTempDir('packager-walk-side-');

/** A project `project/` holding one skill, and where each case's output goes. */
function project(): { skillPath: string; root: string; inside: string; outside: string } {
  const root = mkdirSyncReal(safePath.join(getTempDir(), 'project'));
  const skillPath = safePath.join(root, 'SKILL.md');
  writeFileSync(skillPath, `${createFrontmatter({ name: 'walked-skill' })}\n\n# Walked\n`);
  return { skillPath, root, inside: safePath.join(root, 'pkg'), outside: safePath.join(getTempDir(), 'elsewhere', 'pkg') };
}

/** The packager's next walk is the real one, under the packager's own options, over a registry that throws `error`. */
async function nextWalkThrows(error: Error): Promise<void> {
  const real = await vi.importActual<typeof WalkModule>('../src/walk-link-graph.js');
  vi.mocked(walkLinkGraph).mockImplementationOnce((id, registry, options) => real.walkLinkGraph(id, {
    getResource: (path) => registry.getResource(path),
    getResourceById: () => {
      throw error;
    },
  }, options));
}

const packaged = (skillPath: string, outputPath: string): ReturnType<typeof packageSkillInRun> =>
  packageSkillInRun(skillPath, { outputPath, formats: ['directory'] });

describe("the packager's link walk decides a fault's side only when it throws", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('a walk that succeeds looks no side up', async () => {
    const { skillPath, inside } = project();
    await packaged(skillPath, inside);
    expect(walkLinkGraph).toHaveBeenCalled();
    expect(onCrawlOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['destination', 'inside'],
    ['source', 'outside'],
  ] as const)("a raw errno out of the walk is the %s's when the output is %s the project", async (side, where) => {
    const made = project();
    await nextWalkThrows(Object.assign(new Error(`EACCES: permission denied, realpath '${made.root}'`), { code: 'EACCES', syscall: 'realpath', path: made.root }));
    await expect(packaged(made.skillPath, made[where])).rejects.toMatchObject({
      code: FS_FAULT_CODE,
      side,
      message: `Could not walk the links of ${made.skillPath} (EACCES): ${toForwardSlash(made.root)}`,
    });
    expect(onCrawlOutput).toHaveBeenCalledTimes(1);
  });

  it('a defect out of the walk stays the defect it is', async () => {
    const { skillPath, inside } = project();
    const defect = new TypeError('a bug in the walk');
    await nextWalkThrows(defect);
    await expect(packaged(skillPath, inside)).rejects.toBe(defect);
  });
});
