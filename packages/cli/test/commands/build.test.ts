import { mkdir, writeFile } from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { __internal, checkShippedPluginSkillLinks } from '../../src/commands/build.js';
import { createTempDirTracker } from '../system/test-common.js';

function skillDirPath(cwd: string, marketplace: string, plugin: string, skill: string): string {
  return safePath.join(
    cwd, 'dist', '.claude', 'plugins', 'marketplaces', marketplace, 'plugins', plugin, 'skills', skill,
  );
}

describe('checkShippedPluginSkillLinks', () => {
  const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-build-shipped-links-');

  afterEach(() => cleanupTempDirs());

  it('returns a PACKAGED_BROKEN_LINK error for a shipped skill with a dead relative link', async () => {
    const cwd = createTempDir();
    const skillDir = skillDirPath(cwd, 'mp1', 'plugin-a', 'skill-a');
    mkdirSyncReal(skillDir, { recursive: true });
    await writeFile(
      safePath.join(skillDir, 'SKILL.md'),
      '---\nname: skill-a\ndescription: test\n---\n\nSee [missing](./missing.md).\n',
    );

    const { findings: issues } = await checkShippedPluginSkillLinks(cwd);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('PACKAGED_BROKEN_LINK');
    expect(issues[0]?.severity).toBe('error');
    // Nothing on record says what a built file is a copy of, so the fix names both causes.
    expect(issues[0]?.fix).toMatch(/copy of one on the list of files that hold credentials.*Otherwise report the issue/);
  });

  it('returns no issues for a shipped skill with only valid links', async () => {
    const cwd = createTempDir();
    const skillDir = skillDirPath(cwd, 'mp1', 'plugin-a', 'skill-a');
    mkdirSyncReal(skillDir, { recursive: true });
    await mkdir(safePath.join(skillDir, 'docs'), { recursive: true });
    await writeFile(safePath.join(skillDir, 'docs', 'guide.md'), '# Guide\n');
    await writeFile(
      safePath.join(skillDir, 'SKILL.md'),
      '---\nname: skill-a\ndescription: test\n---\n\nSee [guide](./docs/guide.md).\n',
    );

    const { findings: issues } = await checkShippedPluginSkillLinks(cwd);

    expect(issues).toHaveLength(0);
  });

  it.each(['', 'mp1/plugins', 'mp1/plugins/plugin-a/skills'])('stops at a built directory it could not list (marketplaces/%s), never passing the skills under it', async (refused) => {
    const cwd = createTempDir();
    const skillDir = skillDirPath(cwd, 'mp1', 'plugin-a', 'skill-a');
    mkdirSyncReal(skillDir, { recursive: true });
    await writeFile(safePath.join(skillDir, 'SKILL.md'), '---\nname: skill-a\ndescription: test\n---\n\nBody.\n');
    const dir = safePath.join(cwd, 'dist', '.claude', 'plugins', 'marketplaces', refused);
    const session = installFaultFs({ within: cwd, faults: [{ family: 'list', path: (path) => path === dir, errno: 'EACCES' }] });
    try {
      await expect(checkShippedPluginSkillLinks(cwd)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      session.restore();
    }
  });

  it('examines nothing, and finds nothing, when no plugin tree has been built', async () => {
    const cwd = createTempDir();

    const report = await checkShippedPluginSkillLinks(cwd);

    expect([report.examined, report.findings]).toEqual([0, []]);
  });

  // Self-containment (docs/skill-quality-and-compatibility.md): a skill is a
  // portable unit that may be mounted standalone, so a link escaping the skill
  // dir is a broken shipped link even when the target co-ships in a sibling
  // skill of the same plugin. The correct fix is to bundle the file into the
  // skill and link it as ./foo.md, not to reach into a sibling.
  it('flags a link that escapes the skill dir to a sibling skill, even though the sibling file co-ships in the plugin', async () => {
    const cwd = createTempDir();
    const skillA = skillDirPath(cwd, 'mp1', 'plugin-a', 'skill-a');
    const skillB = skillDirPath(cwd, 'mp1', 'plugin-a', 'skill-b');
    mkdirSyncReal(skillA, { recursive: true });
    await mkdir(safePath.join(skillB, 'refs'), { recursive: true });
    await writeFile(safePath.join(skillB, 'refs', 'guide.md'), '# Guide\n');
    await writeFile(safePath.join(skillB, 'SKILL.md'), '---\nname: skill-b\ndescription: test\n---\n\n# skill-b\n');
    await writeFile(
      safePath.join(skillA, 'SKILL.md'),
      '---\nname: skill-a\ndescription: test\n---\n\nSee [guide](../skill-b/refs/guide.md).\n',
    );

    const { findings: issues } = await checkShippedPluginSkillLinks(cwd);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('PACKAGED_BROKEN_LINK');
  });
});

describe('vat build — the line a completed run closes with', () => {
  const phase = (examined: number) => ({ report: { examined } });

  it('prints the success line when the phases examined something', () => {
    expect(__internal.buildCompleteLine([phase(0), phase(4)])).toBe('\n✅ Build complete');
  });

  it('prints no success line over phases that examined nothing, however many ran', () => {
    // The phase COUNT is two here; a banner keyed on it would print the check mark.
    expect(__internal.buildCompleteLine([phase(0), phase(0)])).toBe('\n⚠️ Not a verdict: nothing was examined');
  });
});
