/**
 * The settings checker reports what it could NOT compare, itself.
 *
 * 🚩 It used to answer with `SettingsConflict[]` alone, and every path it
 * failed to see fell out of that answer as "no conflict": a skill directory it
 * could not list (`chmod 000`), a SKILL.md it could not read, a frontmatter
 * that would not parse — and, worst, a skill reached through a SYMLINK, which
 * the walk's `Dirent.isFile()`/`isDirectory()` both answer `false` for. The
 * audit's validator lane reads those same symlinked skills (`existsSync`
 * follows the link) and reports their `allowed-tools`, so one run printed
 * `CAPABILITY_LOCAL_SHELL` on `skills/linked/SKILL.md` beside
 * `settings: compatible: true` under a `deny: ["Bash"]` that blocks it.
 *
 * `vat audit` tried to recover the unchecked list from the validator's own
 * result codes, which is blind to a directory (no SKILL.md result exists for
 * it) and unreachable for an unreadable file (the compat analyzer threw first).
 * The checker is the one that enumerated and read; it says what it skipped.
 *
 * The fixture is shared with the analyzer's suite of the same shape
 * (`compatibility-analyzer-unchecked.test.ts`): both lanes walk the plugin
 * through one helper, and both are held to the same layout.
 */

import * as fs from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability, type SymlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { refuseAsyncFs, CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { checkSettingsCompatibility } from '../src/settings/settings-compat-checker.js';
import type { EffectiveSettings } from '../src/settings/settings-merger.js';

import {
  BASH_SKILL,
  DENY_BASH,
  LINKED_SKILL_FILES,
  PLAIN_SKILL,
  SKILLS,
  linkCycle,
  linkSharedSkills,
  setupRefusedSkillFixture,
  writeSkill,
} from './refused-skill-fixture.js';
import { nothingLeftOut, useSuiteParseDispatcher } from './test-helpers.js';

const getFixture = setupRefusedSkillFixture('vat-compat-unchecked-');

/** One dispatcher for the whole file, as `vat audit` holds one for a run. */
const parseDispatcher = useSuiteParseDispatcher();

/** The skill files (plugin-relative) the checker reported a Bash conflict on. */
function conflictFiles(check: Awaited<ReturnType<typeof checkSettingsCompatibility>>): string[] {
  return check.conflicts.map((c) => /^Tool "Bash" in (.*) blocked/.exec(c.detail)?.[1] ?? c.detail).sort((a, b) => a.localeCompare(b));
}

describe('checkSettingsCompatibility — skills reached through a symlink', () => {
  const cap = symlinkCapability();

  it.skipIf(cap === null)('checks a symlinked skill DIRECTORY and a symlinked SKILL.md like plain ones', async () => {
    if (cap === null) return;
    await linkSharedSkills(cap, getFixture());

    const check = await checkSettingsCompatibility(getFixture().pluginDir, DENY_BASH, parseDispatcher(), nothingLeftOut);

    expect(conflictFiles(check)).toEqual(LINKED_SKILL_FILES);
    expect(check.unchecked).toEqual([]);
  });

  it.skipIf(cap === null)('does not loop on a symlink cycle', async () => {
    if (cap === null) return;
    await linkCycle(cap, getFixture());

    // Terminates, and still finds everything reachable exactly once.
    const check = await checkSettingsCompatibility(getFixture().pluginDir, DENY_BASH, parseDispatcher(), nothingLeftOut);
    const files = conflictFiles(check);
    expect(new Set(files).size).toBe(files.length);
  });
});

describe.skipIf(CANNOT_DENY_READS)('checkSettingsCompatibility — a path the filesystem refuses', () => {
  it('lists an unlistable skill directory under `unchecked`, and still checks its siblings', async () => {
    const { pluginDir } = getFixture();
    const lockedDir = safePath.join(pluginDir, SKILLS, 'locked-dir');
    await writeSkill(lockedDir, BASH_SKILL('locked'));
    await writeSkill(safePath.join(pluginDir, SKILLS, 'plain'), BASH_SKILL('plain'));
    await getFixture().lock(lockedDir);

    const check = await checkSettingsCompatibility(pluginDir, DENY_BASH, parseDispatcher(), nothingLeftOut);

    expect(conflictFiles(check)).toContain(PLAIN_SKILL);
    const unchecked = check.unchecked.find((u) => u.path === lockedDir);
    expect(unchecked?.reason).toMatch(/EACCES|EPERM/);
  });

  it('lists an unreadable SKILL.md under `unchecked`, with the OS reason', async () => {
    const { pluginDir } = getFixture();
    const lockedFile = await writeSkill(safePath.join(pluginDir, SKILLS, 'locked-file'), BASH_SKILL('locked-file'));
    await getFixture().lock(lockedFile);

    const check = await checkSettingsCompatibility(pluginDir, DENY_BASH, parseDispatcher(), nothingLeftOut);

    expect(conflictFiles(check)).not.toContain('skills/locked-file/SKILL.md');
    const unchecked = check.unchecked.find((u) => u.path === lockedFile);
    expect(unchecked?.reason).toMatch(/EACCES|EPERM/);
  });
});

describe('checkSettingsCompatibility — a SKILL.md whose frontmatter cannot be read', () => {
  it.each([
    ['malformed YAML', '---\nname: x\nallowed-tools: [Bash\n---\n', 'Failed to parse YAML'],
    ['an empty block', '---\n\n---\n# x\n', 'Frontmatter is empty'],
    ['a scalar block', '---\nhello\n---\n# x\n', 'not a YAML mapping'],
  ])('lists %s under `unchecked`, carrying the parser message', async (_label, content, reason) => {
    const { pluginDir } = getFixture();
    const file = await writeSkill(safePath.join(pluginDir, SKILLS, 'unparseable'), content);

    const check = await checkSettingsCompatibility(pluginDir, DENY_BASH, parseDispatcher(), nothingLeftOut);

    expect(conflictFiles(check)).not.toContain('skills/unparseable/SKILL.md');
    expect(check.unchecked.find((u) => u.path === file)?.reason).toContain(reason);
  });

  it('reports nothing unchecked for a plugin whose every skill it read', async () => {
    const clean = safePath.join(getFixture().root, 'clean-plugin');
    await writeSkill(safePath.join(clean, SKILLS, 'a'), BASH_SKILL('a'));

    const check = await checkSettingsCompatibility(clean, DENY_BASH, parseDispatcher(), nothingLeftOut);

    expect(conflictFiles(check)).toEqual(['skills/a/SKILL.md']);
    expect(check.unchecked).toEqual([]);
  });
});

/** A plugin whose `hooks.json` links to a file elsewhere in the plugin. */
async function pluginWithLinkedHooks(cap: SymlinkCapability, name: string): Promise<string> {
  const plugin = safePath.join(getFixture().root, name);
  await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
  const target = safePath.join(plugin, 'shared', 'real-hooks.json');
  await fs.mkdir(safePath.join(plugin, 'shared'));
  await fs.writeFile(target, '{}', 'utf-8');
  createSymlink(cap, target, safePath.join(plugin, 'hooks.json'), 'file');
  return plugin;
}

describe('checkSettingsCompatibility — whether the plugin has a hooks.json', () => {
  const cap = symlinkCapability();
  const DISABLE_HOOKS: EffectiveSettings = {
    permissions: { allow: [], ask: [], deny: [] },
    disableAllHooks: { value: true, provenance: { level: 'managed', file: 'managed-settings.json' } },
  };

  /**
   * "Is there a hooks.json?" is answered by the listing the skill walk made, so what the walk could
   * not see is the plugin's `unchecked` path, never "no hooks".
   */
  it.skipIf(cap === null)('lists a linked hooks.json whose target the OS refuses under `unchecked`, never as "no hooks"', async () => {
    if (cap === null) return;
    const plugin = await pluginWithLinkedHooks(cap, 'hooks-refused-plugin');
    const hooksPath = safePath.join(plugin, 'hooks.json');

    const restore = refuseAsyncFs('stat', hooksPath, 'EACCES');
    try {
      const check = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
      expect(check.conflicts).toEqual([]);
      expect(check.unchecked).toEqual([{ path: hooksPath, reason: expect.stringContaining('EACCES') }]);
    } finally {
      restore();
    }
  });

  it.skipIf(cap === null)('follows a linked hooks.json, and takes a dangling one for no hooks', async () => {
    if (cap === null) return;
    const plugin = await pluginWithLinkedHooks(cap, 'hooks-linked-plugin');
    const linked = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(linked.conflicts.map((c) => c.type)).toEqual(['hook-disabled']);

    await fs.rm(safePath.join(plugin, 'shared', 'real-hooks.json'));
    const dangling = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(dangling).toEqual({ conflicts: [], unchecked: [] });
  });

  it('takes only the plugin\'s own hooks.json for its hooks, not one deeper in the tree', async () => {
    const plugin = safePath.join(getFixture().root, 'hooks-nested-plugin');
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
    await fs.writeFile(safePath.join(plugin, SKILLS, 'a', 'hooks.json'), '{}', 'utf-8');

    const check = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(check.conflicts).toEqual([]);
  });

  it.for(['directory', 'device'])('says that a hooks.json that is a %s was not checked, and takes it for no hooks', async (what, ctx) => {
    if (what === 'device' && (cap === null || process.platform === 'win32')) ctx.skip();
    const plugin = safePath.join(getFixture().root, `hooks-${what}-plugin`);
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
    const hooks = safePath.join(plugin, 'hooks.json');
    if (what === 'device' && cap !== null) createSymlink(cap, '/dev/null', hooks, 'file');
    else await fs.mkdir(hooks);

    const check = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(check).toEqual({ conflicts: [], unchecked: [{ path: hooks, reason: expect.stringContaining('not a regular file') }] });
  });

  it('says that a SKILL.md that is a directory was not checked', async () => {
    const plugin = safePath.join(getFixture().root, 'skill-directory-plugin');
    const skill = safePath.join(plugin, SKILLS, 'a', 'SKILL.md');
    await fs.mkdir(skill, { recursive: true });
    expect(await checkSettingsCompatibility(plugin, DENY_BASH, parseDispatcher(), nothingLeftOut)).toEqual({ conflicts: [], unchecked: [{ path: skill, reason: expect.stringContaining('not a regular file') }] });
  });

  it('takes a Hooks.json for no hooks, whatever the disk thinks of case', async () => {
    const plugin = safePath.join(getFixture().root, 'hooks-other-case-plugin');
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
    await fs.writeFile(safePath.join(plugin, 'Hooks.json'), '{}', 'utf-8');
    expect(await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut)).toEqual({ conflicts: [], unchecked: [] });
  });

  it('says the plugin was not checked, and claims no hook conflict, when its directory cannot be listed', async () => {
    const plugin = safePath.join(getFixture().root, 'hooks-unlistable-plugin');
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
    await fs.writeFile(safePath.join(plugin, 'hooks.json'), '{}', 'utf-8');
    const restore = refuseAsyncFs('readdir', plugin, 'EACCES');
    try {
      expect(await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut)).toEqual({ conflicts: [], unchecked: [{ path: plugin, reason: expect.stringContaining('EACCES') }] });
    } finally {
      restore();
    }
  });

  it('reports the hook conflict when hooks.json is there and readable (positive case)', async () => {
    const plugin = safePath.join(getFixture().root, 'hooks-present-plugin');
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));
    await fs.writeFile(safePath.join(plugin, 'hooks.json'), '{}', 'utf-8');

    const check = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(check.conflicts.map((c) => c.type)).toEqual(['hook-disabled']);
  });

  it('reports no hook conflict when hooks.json is absent (positive case)', async () => {
    const plugin = safePath.join(getFixture().root, 'hooks-absent-plugin');
    await writeSkill(safePath.join(plugin, SKILLS, 'a'), BASH_SKILL('a'));

    const check = await checkSettingsCompatibility(plugin, DISABLE_HOOKS, parseDispatcher(), nothingLeftOut);
    expect(check.conflicts).toEqual([]);
  });
});

describe('checkSettingsCompatibility - what is left out', () => {
  it('neither compares a skill that is left out nor says that it was not compared', async () => {
    const { pluginDir } = getFixture();
    await writeSkill(safePath.join(pluginDir, SKILLS, 'left'), BASH_SKILL('left'));
    await writeSkill(safePath.join(pluginDir, SKILLS, 'broken'), '---\nname: [\n---\n');
    const checked = (isLeftOut: (path: string) => boolean): ReturnType<typeof checkSettingsCompatibility> => checkSettingsCompatibility(pluginDir, DENY_BASH, parseDispatcher(), isLeftOut);

    const all = await checked(nothingLeftOut);
    expect(conflictFiles(all)).toContain('skills/left/SKILL.md');
    expect(all.unchecked.map(({ path }) => path)).toContain(safePath.join(pluginDir, SKILLS, 'broken/SKILL.md'));

    const some = await checked((path) => ['left', 'broken'].some((name) => path.endsWith(`/${name}`)));
    expect(conflictFiles(some)).not.toContain('skills/left/SKILL.md');
    expect(some.unchecked.map(({ path }) => path)).not.toContain(safePath.join(pluginDir, SKILLS, 'broken/SKILL.md'));
  });
});
