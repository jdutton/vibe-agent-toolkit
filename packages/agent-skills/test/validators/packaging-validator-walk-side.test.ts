/**
 * The side the packaging validator gives a filesystem error out of its link walk: the source's for
 * a source skill, and the destination's for a built one, which is VAT's own output re-read.
 */

import { FS_FAULT_CODE, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { describe, expect, it, vi } from 'vitest';

import type * as WalkModule from '../../src/walk-link-graph.js';
import {
  createSkillContent,
  createSkillFile,
  nextWalkThrows,
  refusedRealpath,
  setupTempDir,
  validateForPackagingInRun,
} from '../test-helpers.js';

vi.mock('../../src/walk-link-graph.js', async (importOriginal) => {
  const real = await importOriginal<typeof WalkModule>();
  return { ...real, walkLinkGraph: vi.fn(real.walkLinkGraph) };
});

const { getTempDir } = setupTempDir('validator-walk-side-');

describe("the packaging validator's link walk", () => {
  it.each([
    ['source', 'source'],
    ['built', 'destination'],
  ] as const)("a raw errno out of the walk of a %s skill is the %s's", async (context, side) => {
    const root = getTempDir();
    const skillPath = createSkillFile(root, createSkillContent({ name: 'walked-skill' }));
    await nextWalkThrows(refusedRealpath(root));
    await expect(validateForPackagingInRun(skillPath, {}, undefined, context)).rejects.toMatchObject({
      code: FS_FAULT_CODE,
      side,
      message: `Could not walk the links of ${toForwardSlash(skillPath)} (EACCES): ${toForwardSlash(root)}`,
    });
  });
});
