import { writeFileSync } from 'node:fs';

import type { ProjectConfig } from '@vibe-agent-toolkit/resources';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { DirectoryListingRefusedError } from '@vibe-agent-toolkit/utils/crawl';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { withReaddirSyncRefused } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import {
  computeTreeCopiedSkillLocations,
  getPluginOutputDir,
  getPluginSourceDir,
  indexPluginLocalSkills,
  indexSkillLocations,
  listPluginSourceSkillDirs,
  skillNameToFsPath,
  type DistributedSkillLocation,
  type UntrackedPluginSkillDir,
} from '../src/plugin-distribution-layout.js';

import { setupTempDir } from './test-helpers.js';

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const MARKET = 'prod';
const POOL_PLUGIN = 'pool-plugin';
const TREE_PLUGIN = 'tree-plugin';
const TREE_SOURCE = 'vendors/tree';
const SKILL_ONE = 'skill-one';
const SKILL_TWO = 'skill-two';
const REAL_SKILL = 'real-skill';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a two-plugin ProjectConfig for computeTreeCopiedSkillLocations tests. */
function makeTwoPluginConfig(): ProjectConfig {
  return {
    claude: {
      marketplaces: {
        [MARKET]: {
          owner: { name: 'Test Owner' },
          plugins: [
            {
              name: POOL_PLUGIN,
              skills: '*',
              // No source → uses plugins/<name>; no skills/ dir created in tests
            },
            {
              name: TREE_PLUGIN,
              skills: [],
              source: TREE_SOURCE,
            },
          ],
        },
      },
    },
  };
}

/** Create a skill directory (its `SKILL.md` is what MAKES it a skill). */
function writeSkillDir(skillsDir: string, dirPath: string): void {
  const dir = safePath.join(skillsDir, dirPath);
  mkdirSyncReal(dir, { recursive: true });
  writeFileSync(safePath.join(dir, 'SKILL.md'), `# ${dirPath}\n`);
}

/**
 * Create a plugin source directory structure under tempDir.
 *
 * Creates:
 *   <tempDir>/<sourceRelPath>/skills/<skillDirPaths[i]>/SKILL.md
 *   <tempDir>/<sourceRelPath>/skills/README.md             (stray file — must be excluded)
 */
function createPluginSourceTree(
  tempDir: string,
  sourceRelPath: string,
  skillDirPaths: string[],
): void {
  const skillsDir = safePath.join(tempDir, sourceRelPath, 'skills');
  mkdirSyncReal(skillsDir, { recursive: true });
  writeFileSync(safePath.join(skillsDir, 'README.md'), '# skills\n');
  for (const dirPath of skillDirPaths) {
    writeSkillDir(skillsDir, dirPath);
  }
}

/** Pool-plugin dir + a source tree carrying `skills`; returns the temp root + config. */
function setupTreeFixture(
  getTempDir: () => string,
  skills: string[] = [SKILL_ONE],
): { tempDir: string; config: ProjectConfig } {
  const tempDir = getTempDir();
  const config = makeTwoPluginConfig();
  mkdirSyncReal(safePath.join(tempDir, 'plugins', POOL_PLUGIN), { recursive: true });
  createPluginSourceTree(tempDir, TREE_SOURCE, skills);
  return { tempDir, config };
}

// ---------------------------------------------------------------------------
// getPluginOutputDir
// ---------------------------------------------------------------------------

describe('getPluginOutputDir', () => {
  it('constructs the expected dist path with forward slashes', () => {
    const result = getPluginOutputDir('/project', 'my-market', 'my-plugin');
    expect(toForwardSlash(result)).toBe(
      '/project/dist/.claude/plugins/marketplaces/my-market/plugins/my-plugin',
    );
  });

  it('handles multi-segment configDir correctly', () => {
    const result = getPluginOutputDir('/home/user/project', 'acme', 'core-plugin');
    expect(toForwardSlash(result)).toBe(
      '/home/user/project/dist/.claude/plugins/marketplaces/acme/plugins/core-plugin',
    );
  });
});

// ---------------------------------------------------------------------------
// getPluginSourceDir
// ---------------------------------------------------------------------------

describe('getPluginSourceDir', () => {
  it('defaults to plugins/<name> when source is absent', () => {
    const result = getPluginSourceDir('/project', { name: 'my-plugin' });
    expect(toForwardSlash(result)).toBe('/project/plugins/my-plugin');
  });

  it('uses plugin.source when provided', () => {
    const result = getPluginSourceDir('/project', {
      name: 'my-plugin',
      source: 'vendors/custom-src',
    });
    expect(toForwardSlash(result)).toBe('/project/vendors/custom-src');
  });

  it('handles a deeply nested source path', () => {
    const result = getPluginSourceDir('/project', { name: 'x', source: 'nested/deep/src' });
    expect(toForwardSlash(result)).toBe('/project/nested/deep/src');
  });
});

// ---------------------------------------------------------------------------
// listPluginSourceSkillDirs
// ---------------------------------------------------------------------------

describe('listPluginSourceSkillDirs', () => {
  const { getTempDir } = setupTempDir('vat-plugin-layout-list-');

  it('returns [] when the plugin source dir has no skills/ subdirectory', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'no-skills-plugin');
    mkdirSyncReal(pluginSourceDir, { recursive: true });

    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual([]);
  });

  it('returns [] when the plugin source dir does not exist at all', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'nonexistent-plugin');
    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual([]);
  });

  it('returns only skill directories, skipping stray files', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'multi-skill-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, 'skill-alpha');
    writeSkillDir(skillsDir, 'skill-beta');
    writeFileSync(safePath.join(skillsDir, 'README.md'), '# skills\n');
    writeFileSync(safePath.join(skillsDir, 'index.json'), '{}');

    const result = listPluginSourceSkillDirs(pluginSourceDir);
    expect([...result].sort((a, b) => a.localeCompare(b))).toEqual(['skill-alpha', 'skill-beta']);
  });

  /**
   * A listing that decides WHICH skills get packaged must not answer with fewer
   * of them because one directory refused to be listed: the skill beneath it
   * would be absent from the built plugin while the build reported success.
   * The refusal is a `readdirSync` spy (every platform, root included); the
   * fixture has no repository, so the walk route — the one that lists
   * directories — is what runs.
   */
  it('refuses by name, against the plugin source dir, when a skills/ subdirectory cannot be listed', async () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'locked-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, 'open-skill');
    const locked = safePath.join(skillsDir, 'group');
    writeSkillDir(locked, 'locked-skill');

    let thrown: unknown;
    try {
      await withReaddirSyncRefused(locked, 'EACCES', () => listPluginSourceSkillDirs(pluginSourceDir));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DirectoryListingRefusedError);
    const message = (thrown as Error).message;
    expect(message).toContain("'skills/group'");
    expect(message).toContain('EACCES');
    expect(message).not.toContain(pluginSourceDir);
    expect(message).not.toContain('`unreadable`');
  });

  it('returns a single skill dir when only one is present', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'single-skill-plugin');
    writeSkillDir(safePath.join(pluginSourceDir, 'skills'), 'only-skill');

    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual(['only-skill']);
  });

  it('omits directories that hold no SKILL.md — they are not skills', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'helper-dirs-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, REAL_SKILL);
    // A shared helper dir and a template dir: no packager produces these, so the
    // plugin build's tree-copy is their only route into the bundle. Listing them
    // here is what once got them excluded from the tree-copy AND skipped by the
    // packager — shipping nowhere.
    mkdirSyncReal(safePath.join(skillsDir, 'shared'), { recursive: true });
    writeFileSync(safePath.join(skillsDir, 'shared', 'helper.md'), '# helper\n');
    mkdirSyncReal(safePath.join(skillsDir, '_templates'), { recursive: true });

    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual([REAL_SKILL]);
  });

  it('finds NESTED skills and reports them as paths, not bare names', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'nested-skill-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, 'flat');
    writeSkillDir(skillsDir, 'group/nested');

    // Claude Code loads `skills/<group>/<skill>/SKILL.md`, so it is a real skill and
    // must be packaged. A non-recursive listing left it to the verbatim tree-copy,
    // which shipped its eval suite (answer key included) and produced it twice when
    // the same skill was also selected from the pool.
    expect([...listPluginSourceSkillDirs(pluginSourceDir)].sort((a, b) => a.localeCompare(b)))
      .toEqual(['flat', 'group/nested']);
  });

  it('returns only the OUTERMOST skill when one skill dir contains another', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'skill-in-skill-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, 'outer');
    writeSkillDir(skillsDir, 'outer/inner');

    // The inner dir is part of the outer skill's own tree; packaging both would have
    // the inner packager write into a directory the outer packager owns.
    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual(['outer']);
  });

  it('ignores a SKILL.md sitting directly in skills/ rather than treating the whole tree as one skill', () => {
    const pluginSourceDir = safePath.join(getTempDir(), 'stray-skillmd-plugin');
    const skillsDir = safePath.join(pluginSourceDir, 'skills');
    writeSkillDir(skillsDir, REAL_SKILL);
    mkdirSyncReal(skillsDir, { recursive: true });
    writeFileSync(safePath.join(skillsDir, 'SKILL.md'), '# stray\n');

    expect(listPluginSourceSkillDirs(pluginSourceDir)).toEqual([REAL_SKILL]);
  });
});

// ---------------------------------------------------------------------------
// computeTreeCopiedSkillLocations
// ---------------------------------------------------------------------------

describe('computeTreeCopiedSkillLocations', () => {
  const { getTempDir } = setupTempDir('vat-plugin-layout-compute-');

  it('returns [] when config has no claude section', () => {
    const config: ProjectConfig = {};
    expect(computeTreeCopiedSkillLocations(config, getTempDir())).toEqual([]);
  });

  it('returns [] when config has no marketplaces', () => {
    const config: ProjectConfig = { claude: {} };
    expect(computeTreeCopiedSkillLocations(config, getTempDir())).toEqual([]);
  });

  it('pool-only plugin with no source skills/ dir contributes no locations', () => {
    const tempDir = getTempDir();
    const config = makeTwoPluginConfig();

    // Create pool plugin source dir without skills/ subdir
    mkdirSyncReal(safePath.join(tempDir, 'plugins', POOL_PLUGIN), { recursive: true });
    // Do NOT create vendors/tree/skills/ → tree-plugin also contributes nothing

    const result = computeTreeCopiedSkillLocations(config, tempDir);
    expect(result).toEqual([]);
  });

  it('tree-copy plugin with two source skill dirs emits two locations', () => {
    const tempDir = getTempDir();
    const config = makeTwoPluginConfig();

    // Pool plugin: source dir exists but no skills/ → no locations
    mkdirSyncReal(safePath.join(tempDir, 'plugins', POOL_PLUGIN), { recursive: true });

    // Tree-copy plugin: source dir with two skill dirs + stray file
    createPluginSourceTree(tempDir, TREE_SOURCE, [SKILL_ONE, SKILL_TWO]);

    const result = computeTreeCopiedSkillLocations(config, tempDir);
    expect(result).toHaveLength(2);

    const expectedOutputBase = toForwardSlash(
      safePath.join(
        tempDir, 'dist', '.claude', 'plugins', 'marketplaces', MARKET, 'plugins', TREE_PLUGIN,
      ),
    );

    const expectedSourceBase = toForwardSlash(safePath.join(tempDir, TREE_SOURCE));

    const one = result.find(loc => loc.skillDirPath === SKILL_ONE) as DistributedSkillLocation;
    expect(one).toBeDefined();
    expect(one.marketplaceName).toBe(MARKET);
    expect(one.pluginName).toBe(TREE_PLUGIN);
    expect(toForwardSlash(one.skillOutputDir)).toBe(`${expectedOutputBase}/skills/${SKILL_ONE}`);
    expect(toForwardSlash(one.skillSourceDir)).toBe(`${expectedSourceBase}/skills/${SKILL_ONE}`);

    const two = result.find(loc => loc.skillDirPath === SKILL_TWO) as DistributedSkillLocation;
    expect(two).toBeDefined();
    expect(two.marketplaceName).toBe(MARKET);
    expect(two.pluginName).toBe(TREE_PLUGIN);
    expect(toForwardSlash(two.skillOutputDir)).toBe(`${expectedOutputBase}/skills/${SKILL_TWO}`);
    expect(toForwardSlash(two.skillSourceDir)).toBe(`${expectedSourceBase}/skills/${SKILL_TWO}`);
  });

  it('stray files under skills/ are excluded from locations', () => {
    const tempDir = getTempDir();
    const config: ProjectConfig = {
      claude: {
        marketplaces: {
          test: {
            owner: { name: 'Tester' },
            plugins: [{ name: 'my-plugin', skills: [], source: 'src/my-plugin' }],
          },
        },
      },
    };

    // One skill dir + one stray file; only the skill should yield a location
    const skillsDir = safePath.join(tempDir, 'src', 'my-plugin', 'skills');
    writeSkillDir(skillsDir, REAL_SKILL);
    writeFileSync(safePath.join(skillsDir, 'NOTES.md'), '# notes\n');

    const result = computeTreeCopiedSkillLocations(config, tempDir);
    expect(result).toHaveLength(1);
    expect(result[0]?.skillDirPath).toBe(REAL_SKILL);
  });
});

// ---------------------------------------------------------------------------
// skillNameToFsPath
// ---------------------------------------------------------------------------

describe('skillNameToFsPath', () => {
  it('replaces colons with double underscores', () => {
    expect(skillNameToFsPath('pkg:sub')).toBe('pkg__sub');
  });

  it('replaces every colon in a multi-segment name', () => {
    expect(skillNameToFsPath('a:b:c')).toBe('a__b__c');
  });

  it('leaves a plain name unchanged', () => {
    expect(skillNameToFsPath('plain')).toBe('plain');
  });
});

// ---------------------------------------------------------------------------
// indexPluginLocalSkills
// ---------------------------------------------------------------------------

describe('indexPluginLocalSkills', () => {
  const { getTempDir } = setupTempDir('vat-plugin-layout-index-');

  /** The `SKILL.md` path of a skill dir under the tree plugin's source `skills/`. */
  const skillMd = (tempDir: string, dirPath: string, skillsDir = 'skills'): string =>
    safePath.join(tempDir, TREE_SOURCE, skillsDir, dirPath, 'SKILL.md');

  it('locates a skill by the directory holding its SKILL.md', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir, [SKILL_ONE, SKILL_TWO]);

    const match = indexPluginLocalSkills(config, tempDir).locationOf(skillMd(tempDir, SKILL_ONE));

    expect(match?.skillDirPath).toBe(SKILL_ONE);
    expect(match?.pluginName).toBe(TREE_PLUGIN);
    expect(toForwardSlash(match?.skillSourceDir ?? '')).toBe(toForwardSlash(safePath.join(tempDir, TREE_SOURCE, 'skills', SKILL_ONE)));
  });

  it('carries exactly the locations the plugin build packages', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir, [SKILL_ONE, SKILL_TWO]);

    expect(indexPluginLocalSkills(config, tempDir).locations).toEqual(computeTreeCopiedSkillLocations(config, tempDir));
  });

  it('matches across path forms (resolves before comparing)', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir);

    const unnormalized = safePath.join(tempDir, TREE_SOURCE, 'skills', '.', SKILL_ONE, 'SKILL.md');

    expect(indexPluginLocalSkills(config, tempDir).locationOf(unnormalized)?.skillDirPath).toBe(SKILL_ONE);
  });

  it('does not locate a SKILL.md in a directory that is not a plugin skill dir', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir);

    expect(indexPluginLocalSkills(config, tempDir).locationOf(skillMd(tempDir, 'not-a-skill'))).toBeUndefined();
  });

  it('does not locate a skill under a look-alike `skills-extra/` sibling', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir);
    writeSkillDir(safePath.join(tempDir, TREE_SOURCE, 'skills-extra'), SKILL_ONE);

    expect(indexPluginLocalSkills(config, tempDir).locationOf(skillMd(tempDir, SKILL_ONE, 'skills-extra'))).toBeUndefined();
  });

  it('locates only the OUTERMOST of a skill nested inside another skill dir', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir, ['outer', 'outer/inner']);
    const index = indexPluginLocalSkills(config, tempDir);

    expect(index.locationOf(skillMd(tempDir, 'outer'))?.skillDirPath).toBe('outer');
    expect(index.locationOf(skillMd(tempDir, 'outer/inner'))).toBeUndefined();
  });

  it('locates the FIRST-declared location when one plugin is listed in two marketplaces', () => {
    const { tempDir, config } = setupTreeFixture(getTempDir);
    const first = config.claude?.marketplaces?.[MARKET];
    if (first === undefined) throw new Error('fixture config has no marketplace');
    const withSecond: ProjectConfig = {
      ...config,
      claude: { marketplaces: { [MARKET]: first, second: { ...first, plugins: first.plugins } } },
    };

    const index = indexPluginLocalSkills(withSecond, tempDir);

    expect(index.locations.map((loc) => loc.marketplaceName)).toEqual([MARKET, 'second']);
    expect(index.locationOf(skillMd(tempDir, SKILL_ONE))?.marketplaceName).toBe(MARKET);
  });

  it('locates nothing when no plugin has a skills/ dir (pool-only)', () => {
    const tempDir = getTempDir();
    const config = makeTwoPluginConfig();
    mkdirSyncReal(safePath.join(tempDir, 'plugins', POOL_PLUGIN), { recursive: true });

    const index = indexPluginLocalSkills(config, tempDir);

    expect(index.locations).toEqual([]);
    expect(index.locationOf(safePath.join(tempDir, 'plugins', POOL_PLUGIN, 'skills', 'x', 'SKILL.md'))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// indexSkillLocations — the pure half, over in-memory locations
// ---------------------------------------------------------------------------

/** Index `locations`, counting how often the untracked listing is taken. */
function indexed(
  locations: readonly DistributedSkillLocation[],
  untracked: readonly UntrackedPluginSkillDir[] = [],
): { index: ReturnType<typeof indexSkillLocations>; listings: () => number } {
  let listings = 0;
  const index = indexSkillLocations(locations, () => {
    listings += 1;
    return untracked;
  });
  return { index, listings: () => listings };
}

describe('indexSkillLocations', () => {
  const root = safePath.resolve('/project');
  const skillsDir = safePath.join(root, 'plugins', TREE_PLUGIN, 'skills');

  /** A location for `skillDirPath` under {@link TREE_PLUGIN}, listed through `marketplaceName`. */
  const locationFor = (skillDirPath: string, marketplaceName = MARKET): DistributedSkillLocation => ({
    marketplaceName,
    pluginName: TREE_PLUGIN,
    skillDirPath,
    skillSourceDir: safePath.join(skillsDir, skillDirPath),
    skillOutputDir: safePath.join(getPluginOutputDir(root, marketplaceName, TREE_PLUGIN), 'skills', skillDirPath),
  });
  const mdOf = (dirPath: string): string => safePath.join(skillsDir, dirPath, 'SKILL.md');

  it('keeps the FIRST listing of one skill dir for locationOf, and every listing for locationsOf', () => {
    const { index } = indexed([locationFor(SKILL_ONE), locationFor(SKILL_ONE, 'second')]);

    expect(index.locationOf(mdOf(SKILL_ONE))?.marketplaceName).toBe(MARKET);
    expect(index.locationsOf(mdOf(SKILL_ONE)).map((loc) => loc.marketplaceName)).toEqual([MARKET, 'second']);
    expect(index.locationsOf(mdOf(SKILL_TWO))).toEqual([]);
  });

  it('has no exclusion for a plugin-local skill, and never lists the disk to say so', () => {
    const { index, listings } = indexed([locationFor(SKILL_ONE)]);

    expect(index.exclusionOf(mdOf(SKILL_ONE))).toBeUndefined();
    expect(listings()).toBe(0);
  });

  it('names the outer skill for a skill nested inside a plugin-local one, before listing the disk', () => {
    const outer = locationFor('outer');
    const { index, listings } = indexed([outer]);

    expect(index.exclusionOf(mdOf('outer/inner'))).toEqual({
      kind: 'nested',
      outer: { pluginName: TREE_PLUGIN, skillSourceDir: outer.skillSourceDir },
    });
    expect(listings()).toBe(0);
    expect(index.exclusionOf(mdOf('outer-sibling'))).toBeUndefined();
  });

  it('names an outer skill at the filesystem root', () => {
    const outer: DistributedSkillLocation = { ...locationFor('outer'), skillSourceDir: safePath.resolve('/') };

    expect(indexed([outer]).index.exclusionOf(mdOf('outer/inner'))).toMatchObject({ kind: 'nested', outer: { skillSourceDir: outer.skillSourceDir } });
  });

  it('names the plugin for an untracked skill dir — listing the disk once', () => {
    const untracked: UntrackedPluginSkillDir = { pluginName: TREE_PLUGIN, skillSourceDir: safePath.join(skillsDir, 'fresh') };
    const { index, listings } = indexed([], [untracked]);

    expect(index.exclusionOf(mdOf('fresh'))).toEqual({ kind: 'untracked', ...untracked });
    expect(index.exclusionOf(mdOf('fresh-look-alike'))).toBeUndefined();
    expect(listings()).toBe(1);
  });

  it('a skill inside an UNTRACKED outer skill is nested, not untracked: git add on the outer dir would not ship it', () => {
    const untracked: UntrackedPluginSkillDir = { pluginName: TREE_PLUGIN, skillSourceDir: safePath.join(skillsDir, 'fresh') };
    const { index } = indexed([], [untracked]);

    expect(index.exclusionOf(mdOf('fresh/inner'))).toEqual({ kind: 'nested', outer: untracked });
  });
});
