/** A file is judged where it is read: one that a link has replaced since the walk asked about it is refused, and not written. */

import { existsSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as WalkModule from '../../src/walk-link-graph.js';
import { packageSkillInRun, setupTempDir } from '../test-helpers.js';

/** Run once, when the walk has given its answer. */
let afterTheWalk: (() => void) | undefined;
vi.mock('../../src/walk-link-graph.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WalkModule>();
  return {
    ...actual,
    walkLinkGraph: (...args: Parameters<typeof actual.walkLinkGraph>) => {
      const walked = actual.walkLinkGraph(...args);
      afterTheWalk?.();
      return walked;
    },
  };
});

const { getTempDir } = setupTempDir('packager-judged-again-');

describe('a file the packager reads to rewrite its links', () => {
  afterEach(() => { afterTheWalk = undefined; });

  it.for(['ref.md', 'SKILL.md'])('is refused where a link has replaced it since the walk: %s', async (name, { skip }) => {
    const links = symlinkCapability() ?? skip();
    const root = safePath.join(getTempDir(), name.toLowerCase());
    const skill = safePath.join(root, 'skill');
    mkdirSyncReal(skill, { recursive: true });
    writeFileSync(safePath.join(root, '.gitignore'), 'hidden.md\n');
    writeFileSync(safePath.join(root, 'hidden.md'), '# Made up\n\nmade-up-secret\n');
    writeFileSync(safePath.join(skill, 'SKILL.md'), '---\nname: one\ndescription: Use when testing one made-up thing here.\n---\n# One\n\n[ref](ref.md)\n');
    writeFileSync(safePath.join(skill, 'ref.md'), '# Ref\n');
    runGitOrThrow(['init', '--quiet'], { cwd: root });
    runGitOrThrow(['add', '.'], { cwd: root });
    const outputPath = safePath.join(root, 'out');
    const replaced = vi.fn(() => {
      rmSync(safePath.join(skill, name));
      createSymlink(links, '../hidden.md', safePath.join(skill, name), 'file');
    });
    afterTheWalk = replaced;

    await expect(packageSkillInRun(safePath.join(skill, 'SKILL.md'), { outputPath })).rejects.toThrow(/leads to \S*hidden\.md, a file git ignores/);

    expect(replaced).toHaveBeenCalledOnce();
    expect(existsSync(safePath.join(outputPath, name === 'ref.md' ? 'resources/ref.md' : name))).toBe(false);
  });
});
