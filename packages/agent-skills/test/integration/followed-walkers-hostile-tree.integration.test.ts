/**
 * The three FOLLOWING walks in this package — the skill-source content hash,
 * the bundled-resource detector, the post-build file walk — each recursed
 * through a link back into their own tree until the stack or the path length
 * gave out. Each now holds a `FollowedWalk` from `@vibe-agent-toolkit/utils`
 * and refuses the revisit by name. One suite, the shared hostile tree's
 * `loop` shape planted in a clean subtree, all three walkers.
 */
import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, symlinkCapability, createSymlink, DirectoryWalkRevisitedError } from '@vibe-agent-toolkit/utils/io';
import { type HostileTree, hostileTreePerTest, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkUnreferencedFiles, withPackagedOutput } from '../../src/post-build-checks.js';
import { hashDirectory } from '../../src/skill-source/content-hash.js';
import { detectBundledResourceWithoutLinks } from '../../src/validators/bundled-resource-link-detection.js';

/** `root/nested/scripts/a.sh` plus a SKILL.md — a skill-shaped subtree under the hostile root. */
function plantSkill(tree: HostileTree, name: string): { skillDir: string; scripts: string } {
  const skillDir = safePath.join(tree.root, 'nested');
  const scripts = safePath.join(skillDir, 'scripts');
  mkdirSyncReal(scripts, { recursive: true });
  writeFileSync(safePath.join(scripts, 'a.sh'), 'echo a\n');
  writeFileSync(safePath.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: A skill for the walker suite.\n---\n`);
  return { skillDir, scripts };
}

/** {@link plantSkill} plus `scripts/back -> skillDir`: one loop. `''` where the host cannot link. */
function plantLoopedSkill(tree: HostileTree): string {
  const cap = symlinkCapability();
  if (cap === null) return '';
  const { skillDir, scripts } = plantSkill(tree, 'looped');
  createSymlink(cap, skillDir, safePath.join(scripts, 'back'), 'dir');
  return skillDir;
}

describe('following walkers on a tree with a link back into itself', () => {
  const hostile = hostileTreePerTest('followed-walkers-');
  beforeEach(hostile.plant);
  afterEach(hostile.clear);
  const tree = (): HostileTree => hostile.tree();

  it('hashDirectory refuses the loop instead of hashing forever', async ({ skip }) => {
    const skillDir = plantLoopedSkill(tree());
    if (skillDir === '') skip('host cannot create symlinks');

    await expect(hashDirectory(skillDir)).rejects.toThrow(DirectoryWalkRevisitedError);
  });

  it('detectBundledResourceWithoutLinks refuses the loop under a bundled subdirectory', async ({ skip }) => {
    const skillDir = plantLoopedSkill(tree());
    if (skillDir === '') skip('host cannot create symlinks');

    await expect(detectBundledResourceWithoutLinks(() => Promise.resolve(''), skillDir, [], skillDir, { side: 'source', unreadable: 'refuse' })).rejects.toThrow(DirectoryWalkRevisitedError);
  });

  it('checkUnreferencedFiles refuses the loop in a packaged output tree', async ({ skip }) => {
    const skillDir = plantLoopedSkill(tree());
    if (skillDir === '') skip('host cannot create symlinks');

    await expect(withPackagedOutput(skillDir, (output) => checkUnreferencedFiles(output, []), { dispatcher: undefined })).rejects.toThrow(DirectoryWalkRevisitedError);
  });

  // The validator walks whatever tree its caller hands it — an author's skill, or a ZIP extracted
  // into $TMPDIR — so a directory it cannot resolve is a fault on the side the CALLER names.
  const withRefusedScripts = async (work: (skillDir: string, scripts: string) => Promise<void>): Promise<void> => {
    const { skillDir, scripts } = plantSkill(tree(), 'refused');
    const session = installFaultFs({ within: tree().root, faults: [{ family: 'meta', op: 'realpath', path: (p) => p === scripts, errno: 'EACCES' }] });
    try {
      await work(skillDir, scripts);
    } finally {
      session.restore();
    }
  };

  it.each(['source', 'environment'] as const)('detectBundledResourceWithoutLinks raises a refused realpath on the side its caller names (%s)', (side) =>
    withRefusedScripts(async (skillDir, scripts) => {
      await expect(detectBundledResourceWithoutLinks(() => Promise.resolve(''), skillDir, [], skillDir, { side, unreadable: 'refuse' }))
        .rejects.toThrow(expect.objectContaining({ code: 'FS_FAULT', side, faultClass: 'refused', path: scripts }));
    }));

  it('detectBundledResourceWithoutLinks reports a refused realpath where its caller goes on', () =>
    withRefusedScripts(async (skillDir) => {
      expect(await detectBundledResourceWithoutLinks(() => Promise.resolve(''), skillDir, [], skillDir, { side: 'source', unreadable: 'report' }))
        .toEqual([expect.objectContaining({ code: 'SCAN_PATH_UNREADABLE', location: 'scripts' })]);
    }));

  it('control: the same subtree without the loop walks cleanly in all three', async () => {
    const { skillDir } = plantSkill(tree(), 'plain');

    expect(await hashDirectory(skillDir)).toMatch(/^[0-9a-f]{64}$/);
    expect(await detectBundledResourceWithoutLinks(() => Promise.resolve('scripts/a.sh'), skillDir, [], skillDir, { side: 'source', unreadable: 'refuse' })).toEqual([]);
    expect(Array.isArray(await withPackagedOutput(skillDir, (output) => checkUnreferencedFiles(output, []), { dispatcher: undefined }))).toBe(true);
  });
});
