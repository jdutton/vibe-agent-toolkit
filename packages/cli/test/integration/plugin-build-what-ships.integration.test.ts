/**
 * What a plugin build is allowed to ship — the two halves of one question, kept in
 * one file because they share a fixture shape and are read together.
 *
 * **Part 1 — which directories under `skills/` each phase produces**, and which the
 * verbatim tree-copy is left to ship. Three regressions, all of the same shape: two
 * phases disagreeing about what a directory under `skills/` is.
 *
 * **Part 2 — the never-package defaults and the `exclude:` knob** (second `describe`).
 *
 * Part 1's regressions:
 *
 *  1. **Content loss.** The tree-copy's exclusion list was once EVERY directory under
 *     `skills/`, while the packager only produced the ones holding a SKILL.md. A
 *     non-skill directory (`shared/`, `_templates/`) was excluded by one phase and
 *     skipped by the other — it shipped NOWHERE, with no diagnostic.
 *  2. **Answer-key leak + double production.** A NESTED skill
 *     (`skills/<group>/<skill>/SKILL.md`) was invisible to a non-recursive listing, so
 *     it fell to the verbatim tree-copy: its eval suite shipped (`expected_output`
 *     included), and when the same skill was ALSO selected from the pool it shipped a
 *     SECOND time at a different depth in the same plugin.
 *  3. **Publishing gitignored content.** The packager listed skill dirs with a raw
 *     `readdirSync` while the tree-copy honored git visibility, so a gitignored /
 *     untracked skill directory — content the author kept out of the repo, and which
 *     `vat skills build` never discovers — was packaged into the published bundle.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';

import { countBySeverity } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, createSymlink, symlinkCapability, direntKindFollowingSync } from '@vibe-agent-toolkit/utils/io';
import { afterEach, describe, expect, it } from 'vitest';

import { runClaudePluginBuild } from '../../src/commands/claude/plugin/build.js';
import { cleanupTestTempDir, createTestTempDir, writeTestFile } from '../system/test-common.js';
import { commitTestFixture, marketplacePluginOutDir, silentLogger } from '../test-helpers.js';

const MARKETPLACE = 'mp';
const SKILLS_DIR = 'skills';
const SKILL_FILE = 'SKILL.md';

const PACKAGED_SKILL = 'real-skill';
const NESTED_SKILL = 'nested-skill';
const GITIGNORED_SKILL = 'wip-skill';
/** A pool-only skill: never present in the plugin's own skills/ tree. */
const POOL_ONLY_SKILL = 'pool-only-skill';
const PLUGIN = 'full-plugin';

/** Marker written into every eval suite; must never appear in a shipped bundle. */
const ANSWER_KEY = 'THE-EXPECTED-OUTPUT-ANSWER-KEY';

/** Minimal valid SKILL.md — no links, so the packaged output is just this file. */
function skillMd(name: string): string {
  return `---
name: ${name}
description: Synthetic fixture skill used to exercise plugin-local skill packaging.
---

# ${name}

Body text with no links, so nothing else is bundled.
`;
}

/** A skill dir plus a declared eval suite carrying the answer key. */
function writeSkillWithEvals(skillsDir: string, dirPath: string, name: string): void {
  const dir = safePath.join(skillsDir, dirPath);
  mkdirSyncReal(safePath.join(dir, 'evals'), { recursive: true });
  writeTestFile(safePath.join(dir, SKILL_FILE), skillMd(name));
  writeTestFile(
    safePath.join(dir, 'evals', 'evals.json'),
    JSON.stringify({ evals: [{ id: 'e1', prompt: 'do it', expected_output: ANSWER_KEY }] }),
  );
}

function configYaml(poolSelector: string): string {
  return `skills:
  include: ["plugins/*/skills/**/SKILL.md"]
  config:
    ${PACKAGED_SKILL}:
      test:
        evals: evals/evals.json
    ${NESTED_SKILL}:
      test:
        evals: evals/evals.json
    ${GITIGNORED_SKILL}:
      test:
        evals: evals/evals.json
claude:
  marketplaces:
    ${MARKETPLACE}:
      owner:
        name: Test Org
      plugins:
        - name: ${PLUGIN}
          description: Plugin whose skills/ tree holds non-skill directories
          skills: ${poolSelector}
`;
}

/**
 * Write the fixture; returns the plugin's built output dir.
 *
 * `extra` runs against the plugin's `skills/` source dir BEFORE the fixture commits,
 * so anything it writes is git-tracked like the rest — discovery is tracked-files-only,
 * so a case that adds content afterwards would be testing invisibility by accident.
 */
function writeFixture(tempDir: string, poolSelector = '[]', extra?: (skillsDir: string) => void): string {
  writeTestFile(safePath.join(tempDir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }));
  writeTestFile(safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml'), configYaml(poolSelector));
  writeTestFile(
    safePath.join(tempDir, '.gitignore'),
    `dist/\nplugins/${PLUGIN}/${SKILLS_DIR}/${GITIGNORED_SKILL}/\n`,
  );

  const plugin = safePath.join(tempDir, 'plugins', PLUGIN);
  const skills = safePath.join(plugin, SKILLS_DIR);

  // A flat plugin-local skill and a NESTED one: the packager must produce both.
  writeSkillWithEvals(skills, PACKAGED_SKILL, PACKAGED_SKILL);
  writeSkillWithEvals(skills, `group/${NESTED_SKILL}`, NESTED_SKILL);
  // A gitignored skill: neither producer may ship it.
  writeSkillWithEvals(skills, GITIGNORED_SKILL, GITIGNORED_SKILL);

  // Two shapes that no phase packages, and which must therefore tree-copy.
  mkdirSyncReal(safePath.join(skills, 'shared'), { recursive: true });
  writeTestFile(safePath.join(skills, 'shared', 'helper.md'), '# Shared helper\n');
  mkdirSyncReal(safePath.join(skills, '_templates'), { recursive: true });
  writeTestFile(safePath.join(skills, '_templates', 'skeleton.md'), '# Skeleton\n');

  extra?.(skills);

  // Git visibility is the file set BOTH producers must agree on, so the fixture has
  // to be a real repo with a real commit — `.gitignore` alone proves nothing.
  commitTestFixture(tempDir);

  return marketplacePluginOutDir(tempDir, MARKETPLACE, PLUGIN);
}

/** Every file under `root`, as forward-slash paths relative to it. */
function walkFiles(root: string, prefix = '', within = root): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = safePath.join(root, entry.name);
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (direntKindFollowingSync(root, entry, within) === 'directory') out.push(...walkFiles(abs, rel, within));
    else out.push(rel);
  }
  return out;
}

describe('plugin build — what each phase produces under skills/ (integration)', () => {
  let tempDir: string;

  afterEach(() => {
    cleanupTestTempDir(tempDir);
  });

  it('packages every skill (flat AND nested), tree-copies only non-skill dirs, and ships no answer key', async () => {
    tempDir = createTestTempDir('vat-plugin-skills-dirs-');
    const outDir = writeFixture(tempDir);

    const results = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    // Two skills packaged: the flat one and the NESTED one. The nested skill used to
    // be invisible to the packager and fell through to the verbatim tree-copy.
    const plugin = results[0]?.plugins[0];
    expect(plugin?.localSkillsPackaged).toBe(2);

    expect(existsSync(safePath.join(outDir, SKILLS_DIR, PACKAGED_SKILL, SKILL_FILE))).toBe(true);
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, 'group', NESTED_SKILL, SKILL_FILE))).toBe(true);

    // The non-skill directories still ship — this is the content-loss regression.
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, 'shared', 'helper.md'))).toBe(true);
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, '_templates', 'skeleton.md'))).toBe(true);

    // No eval suite anywhere in the bundle, at any depth — the headline invariant.
    const shipped = walkFiles(outDir);
    expect(shipped.filter((p) => p.includes('/evals/'))).toEqual([]);
    for (const rel of shipped) {
      expect(readFileSync(safePath.join(outDir, rel), 'utf-8')).not.toContain(ANSWER_KEY);
    }
  });

  it('never ships a gitignored skill directory — the packager honors the same git visibility as the tree-copy', async () => {
    tempDir = createTestTempDir('vat-plugin-skills-gitignored-');
    const outDir = writeFixture(tempDir);

    const results = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    // Only the two tracked skills are packaged; the gitignored one is not a skill
    // this project publishes (`vat skills build` cannot discover it either).
    expect(results[0]?.plugins[0]?.localSkillsPackaged).toBe(2);
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, GITIGNORED_SKILL))).toBe(false);
    expect(walkFiles(outDir).some((p) => p.includes(GITIGNORED_SKILL))).toBe(false);
  });

  it('refereeing a pool collision matches on the declared NAME, so a nested skill is not produced twice', async () => {
    tempDir = createTestTempDir('vat-plugin-skills-collision-');
    const outDir = writeFixture(tempDir, '"*"');

    // Stand in for `vat skills build` output: the pool copy the selector resolves to.
    const poolDist = safePath.join(tempDir, 'dist', 'skills', NESTED_SKILL);
    mkdirSyncReal(poolDist, { recursive: true });
    writeTestFile(safePath.join(poolDist, SKILL_FILE), skillMd(NESTED_SKILL));

    await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    // The pool copy is the sole source; the plugin-local nested copy is neither
    // packaged nor tree-copied. Two definitions of one skill, at two depths in one
    // plugin, is exactly what the referee exists to prevent — and a dirname-only
    // comparison never saw this one, because `group` is not `nested-skill`.
    //
    // It lands at the skill's OWN authored path, not the default `skills/<fsName>`:
    // `DistributedSkillLocation.skillOutputDir` (and therefore `vat skill test` and
    // `vat verify`) says a plugin-local skill ships where it was authored, and that
    // has to hold whether the referee kept the local copy or the pool one. Landing
    // it at `skills/nested-skill` made `vat skill test nested-skill` hard-fail
    // looking for a dist at `skills/group/nested-skill` the build never wrote.
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, 'group', NESTED_SKILL, SKILL_FILE))).toBe(true);
    expect(existsSync(safePath.join(outDir, SKILLS_DIR, NESTED_SKILL, SKILL_FILE))).toBe(false);
  });

  // The refereed pool copy lands at the plugin-local skill's NESTED path (`skills/group/<skill>`).
  // A pool skill named `group`, copied first with its links kept, can hold a link at that very
  // name: the nested copy then took the link for its root and wrote the skill where it pointed.
  it('never copies a refereed pool skill THROUGH a link an earlier pool copy left at its nested destination', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    tempDir = createTestTempDir('vat-plugin-skills-nested-link-');
    // `group` — and its link — is copied before the skill that lands on it: pool skills go by destination path.
    writeFixture(tempDir, `["group", "${NESTED_SKILL}"]`);
    const outside = safePath.join(tempDir, 'outside');
    mkdirSyncReal(outside, { recursive: true });
    writeTestFile(safePath.join(outside, 'kept.md'), 'kept');

    const pool = safePath.join(tempDir, 'dist', 'skills');
    mkdirSyncReal(safePath.join(pool, NESTED_SKILL), { recursive: true });
    writeTestFile(safePath.join(pool, NESTED_SKILL, SKILL_FILE), skillMd(NESTED_SKILL));
    // Its link is named as the nested skill's directory is.
    mkdirSyncReal(safePath.join(pool, 'group'), { recursive: true });
    writeTestFile(safePath.join(pool, 'group', SKILL_FILE), skillMd('group'));
    createSymlink(cap, outside, safePath.join(pool, 'group', NESTED_SKILL), 'dir');

    const failure: unknown = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] }).catch((error: unknown) => error);

    expect(readdirSync(outside)).toEqual(['kept.md']);
    expect(failure, String(failure)).toMatchObject({ code: 'FS_FAULT', side: 'source', origin: 'content', faultClass: 'occupied' });
    expect(String((failure as Error).message)).toContain(`group/${NESTED_SKILL}`);
  });

  // One segment deeper: the link is not AT the refereed copy's destination but ABOVE it
  // (`skills/group/sub -> outside`, the skill authored at `skills/group/sub/<skill>`). Looking only at
  // the destination's own name went through `sub` and made the skill's directory outside the build.
  //
  // In either selection order: pool skills are copied by destination path, so `group` — and
  // its link — is always there before the skill that lands under it, and the refusal is one code.
  // Copied in selection order, the deep skill went first, made `skills/group/sub` a real directory,
  // and `group`'s own link was then refused as the build's own half-written output.
  const DEEP_SKILL = 'deep-skill';
  it.skipIf(!symlinkCapability()).each([
    ['before', ['group', NESTED_SKILL, DEEP_SKILL]],
    ['after', [DEEP_SKILL, NESTED_SKILL, 'group']],
  ])('never copies a refereed pool skill through a link standing ABOVE its nested destination (its holder selected %s it)', async (_order, selected) => {
    const cap = symlinkCapability();
    if (!cap) throw new Error('gated by skipIf');
    tempDir = createTestTempDir('vat-plugin-skills-ancestor-link-');
    writeFixture(tempDir, JSON.stringify(selected), (skillsDir) => {
      mkdirSyncReal(safePath.join(skillsDir, 'group', 'sub', DEEP_SKILL), { recursive: true });
      writeTestFile(safePath.join(skillsDir, 'group', 'sub', DEEP_SKILL, SKILL_FILE), skillMd(DEEP_SKILL));
    });
    const outside = safePath.join(tempDir, 'outside');
    mkdirSyncReal(outside, { recursive: true });

    const pool = safePath.join(tempDir, 'dist', 'skills');
    for (const name of [NESTED_SKILL, DEEP_SKILL, 'group']) {
      mkdirSyncReal(safePath.join(pool, name), { recursive: true });
      writeTestFile(safePath.join(pool, name, SKILL_FILE), skillMd(name));
    }
    createSymlink(cap, outside, safePath.join(pool, 'group', 'sub'), 'dir');

    const failure: unknown = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] }).catch((error: unknown) => error);

    expect(readdirSync(outside)).toEqual([]);
    expect(failure, String(failure)).toMatchObject({ code: 'FS_FAULT', side: 'source', origin: 'content', faultClass: 'occupied' });
    expect(String((failure as Error).message)).toContain('skills/group/sub');
    expect(String((failure as Error).message)).toContain(`dist/skills/${DEEP_SKILL}`);
  });

  it('fails the build when two DIFFERENT skills claim one output directory', async () => {
    tempDir = createTestTempDir('vat-plugin-skills-dirclash-');

    // A plugin-local skill whose DIRECTORY leaf happens to match an unrelated pool
    // skill's name. Name-matching correctly says these are different skills, so the
    // referee has no winner to pick — but the packager and the pool copy-in would
    // both write `skills/<POOL_ONLY_SKILL>`. Matching the dir leaf as well as the
    // name used to "resolve" this by dropping the plugin-local skill silently: it
    // shipped NOWHERE, under a warning claiming it had been selected from the pool.
    writeFixture(tempDir, `["${POOL_ONLY_SKILL}"]`, (skillsDir) => {
      const clashDir = safePath.join(skillsDir, POOL_ONLY_SKILL);
      mkdirSyncReal(clashDir, { recursive: true });
      writeTestFile(safePath.join(clashDir, SKILL_FILE), skillMd('a-different-skill'));
    });

    // Stand in for `vat skills build` output: the pool copy the selector resolves to.
    const poolDist = safePath.join(tempDir, 'dist', 'skills', POOL_ONLY_SKILL);
    mkdirSyncReal(poolDist, { recursive: true });
    writeTestFile(safePath.join(poolDist, SKILL_FILE), skillMd(POOL_ONLY_SKILL));

    await expect(runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] })).rejects.toThrow(
      /two DIFFERENT skills claim the same output directory/,
    );
  });

  it('warns — rather than silently dropping — when a skill dir exists but git does not track it', async () => {
    tempDir = createTestTempDir('vat-plugin-skills-untracked-');
    writeFixture(tempDir);

    // Created AFTER the fixture's commit: never `git add`ed, and not gitignored.
    // Tracked-files-only discovery is correct (the tree-copy has always worked that
    // way), but a build that reports success while omitting a skill the author can
    // see on disk reads as one that shipped it.
    const brandNew = safePath.join(tempDir, 'plugins', PLUGIN, SKILLS_DIR, 'brand-new');
    mkdirSyncReal(brandNew, { recursive: true });
    writeTestFile(safePath.join(brandNew, SKILL_FILE), skillMd('brand-new'));

    const warnings: string[] = [];
    await runClaudePluginBuild(tempDir, {
      runOutputs: [],
      logger: { ...silentLogger, info: (m: string) => { warnings.push(m); } },
    });

    expect(warnings.some((m) => m.includes('skills/brand-new/SKILL.md') && m.includes('not tracked by git'))).toBe(true);
    // The deliberately GITIGNORED skill gets no such warning — ignoring it IS the
    // instruction, and warning every build would train authors to ignore warnings.
    expect(warnings.some((m) => m.includes(GITIGNORED_SKILL) && m.includes('not tracked by git'))).toBe(false);
  });

  it('warns of the other plugin files git does not track, once, and only of those it leaves out', async () => {
    tempDir = createTestTempDir('vat-plugin-files-untracked-');
    const outDir = writeFixture(tempDir);
    const plugin = safePath.join(tempDir, 'plugins', PLUGIN);
    const untracked = {
      'hooks/hooks.json': '{}',
      '.mcp.json': '{}',
      // Named by the warnings of their own: a skill directory, and what ships whatever git says.
      'skills/brand-new/SKILL.md': skillMd('brand-new'),
      'skills/brand-new/reference.md': '# Reference',
      '.claude-plugin/plugin.json': '{"name":"x"}',
      'CHANGELOG.md': '# Changelog',
      // Never shipped, tracked or not.
      'CLAUDE.md': '# How to work on this repo',
      [`skills/${GITIGNORED_SKILL}/more.md`]: '# Ignored',
    };
    for (const [file, text] of Object.entries(untracked)) {
      mkdirSyncReal(safePath.resolve(plugin, file, '..'), { recursive: true });
      writeTestFile(safePath.join(plugin, file), text);
    }

    const warnings: string[] = [];
    const logger = { ...silentLogger, info: (m: string) => { if (m.includes('not tracked by git')) warnings.push(m); } };
    await runClaudePluginBuild(tempDir, { runOutputs: [], logger });

    expect(existsSync(safePath.join(outDir, '.mcp.json'))).toBe(false);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('skills/brand-new/SKILL.md');
    expect(warnings[1]).toContain('".mcp.json", "hooks/hooks.json": not tracked by git');
    for (const quiet of ['brand-new', 'plugin.json', 'CHANGELOG.md', 'CLAUDE.md', GITIGNORED_SKILL]) {
      expect(warnings[1]).not.toContain(quiet);
    }
  });

  it('names a skill directory once when git ignores its SKILL.md alone', async () => {
    tempDir = createTestTempDir('vat-plugin-skill-md-ignored-');
    writeFixture(tempDir);
    const plugin = safePath.join(tempDir, 'plugins', PLUGIN);
    writeTestFile(safePath.join(plugin, '.gitignore'), 'skills/half/SKILL.md\n');
    mkdirSyncReal(safePath.join(plugin, SKILLS_DIR, 'half'));
    writeTestFile(safePath.join(plugin, SKILLS_DIR, 'half', SKILL_FILE), skillMd('half'));
    writeTestFile(safePath.join(plugin, SKILLS_DIR, 'half', 'reference.md'), '# Reference');

    const lines: string[] = [];
    await runClaudePluginBuild(tempDir, { runOutputs: [], logger: { ...silentLogger, info: (m: string) => lines.push(m) } });

    expect(lines.filter((line) => line.includes('not tracked by git') && line.includes('half'))).toEqual([expect.stringContaining('"skills/half/SKILL.md" exists')]);
  });

  it.skipIf(process.platform === 'win32')('shows the control characters of an untracked name, and sends none to the terminal', async () => {
    tempDir = createTestTempDir('vat-plugin-untracked-name-');
    writeFixture(tempDir);
    writeTestFile(safePath.join(tempDir, 'plugins', PLUGIN, 'a\u001B[31m\nb.md'), 'x');

    const lines: string[] = [];
    await runClaudePluginBuild(tempDir, { runOutputs: [], logger: { ...silentLogger, info: (m: string) => lines.push(m) } });

    const warning = lines.find((line) => line.includes('not tracked by git'));
    expect(warning).toContain('b.md"');
    expect(warning).not.toContain('\u001B');
    expect(warning).not.toContain('\n');
  });
});

// ---------------------------------------------------------------------------
// Part 2 — never-package defaults and the `exclude:` knob
// ---------------------------------------------------------------------------

const GUIDED_PLUGIN = 'guided-plugin';

/** The live pattern every guided fixture declares: it really does catch `scratch/`. */
const LIVE_EXCLUDE = 'scratch/**';

function guidedConfig(
  excludePatterns: readonly string[],
  extraPluginKeys: readonly string[] = [],
): string {
  const extra = extraPluginKeys.map((line) => `\n          ${line}`).join('');
  return `skills:
  include: ["plugins/*/skills/**/SKILL.md"]
claude:
  marketplaces:
    ${MARKETPLACE}:
      owner:
        name: Test Org
      plugins:
        - name: ${GUIDED_PLUGIN}
          description: Plugin whose source dir holds guidance, a front page, and scratch
          skills: []
          exclude: [${excludePatterns.map((p) => JSON.stringify(p)).join(', ')}]${extra}
`;
}

/**
 * The project files a guided fixture needs, WITHOUT the plugin's source tree —
 * so a case can choose whether that tree exists at all.
 */
function writeGuidedProjectFiles(
  tempDir: string,
  excludePatterns: readonly string[],
  extraPluginKeys: readonly string[] = [],
): void {
  writeTestFile(safePath.join(tempDir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }));
  writeTestFile(
    safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml'),
    guidedConfig(excludePatterns, extraPluginKeys),
  );
  writeTestFile(safePath.join(tempDir, '.gitignore'), 'dist/\n');
}

/** Fixture with one of every never-package shape; returns the built plugin dir. */
function writeGuidedFixture(tempDir: string, excludePatterns: readonly string[] = [LIVE_EXCLUDE]): string {
  writeGuidedProjectFiles(tempDir, excludePatterns);

  const plugin = safePath.join(tempDir, 'plugins', GUIDED_PLUGIN);
  for (const dir of ['docs', 'scratch', 'commands']) {
    mkdirSyncReal(safePath.join(plugin, dir), { recursive: true });
  }

  // Tier 1: repo-internal guidance, at the root and at depth.
  writeTestFile(safePath.join(plugin, 'CLAUDE.md'), '# How to work on this repo\n');
  writeTestFile(safePath.join(plugin, 'AGENTS.md'), '# Portable agent guidance\n');
  writeTestFile(safePath.join(plugin, 'docs', 'CLAUDE.md'), '# Nested guidance\n');

  // Tier 2 must NOT apply here: the plugin's front page and its navigation.
  writeTestFile(safePath.join(plugin, 'README.md'), '# Guided Plugin\n\nThe front page.\n');
  writeTestFile(safePath.join(plugin, 'docs', 'index.md'), '# Docs index\n');

  // Tier 3: project-specific junk, named by the entry's `exclude:`.
  writeTestFile(safePath.join(plugin, 'scratch', 'notes.md'), '# Scratch\n');

  // Ordinary content that must survive all three.
  writeTestFile(safePath.join(plugin, 'commands', 'go.md'), '# go\n');

  commitTestFixture(tempDir);

  return marketplacePluginOutDir(tempDir, MARKETPLACE, GUIDED_PLUGIN);
}

describe('plugin build — never-package defaults and the exclude knob (integration)', () => {
  let tempDir: string;

  afterEach(() => {
    cleanupTestTempDir(tempDir);
  });

  it('drops agent-instruction files and excluded globs, and keeps the plugin front page', async () => {
    tempDir = createTestTempDir('vat-plugin-never-package-');
    const outDir = writeGuidedFixture(tempDir);

    await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    // Tier 1 — no agent-instruction file at any depth. A `CLAUDE.md` beside
    // `plugin.json` used to ship verbatim to every consumer.
    expect(existsSync(safePath.join(outDir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(safePath.join(outDir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(safePath.join(outDir, 'docs', 'CLAUDE.md'))).toBe(false);

    // Tier 2 is skill-bundle-only — the plugin keeps its front page and nav. 57 of
    // 94 installed plugins ship a plugin-root README; merging the skill-bundle
    // never-package list into this lane would strip three in five front pages.
    // This assertion is what fails if a later "simplification" merges them.
    expect(existsSync(safePath.join(outDir, 'README.md'))).toBe(true);
    expect(existsSync(safePath.join(outDir, 'docs', 'index.md'))).toBe(true);

    // Tier 3 — the configured exclude reached the tree-copy.
    expect(existsSync(safePath.join(outDir, 'scratch', 'notes.md'))).toBe(false);

    // ...and ordinary content is untouched by all of it.
    expect(existsSync(safePath.join(outDir, 'commands', 'go.md'))).toBe(true);
  });

  it('says nothing of an untracked file that `exclude:` leaves out, or that `files:` ships', async () => {
    tempDir = createTestTempDir('vat-plugin-untracked-excluded-');
    writeGuidedFixture(tempDir);
    const plugin = safePath.join(tempDir, 'plugins', GUIDED_PLUGIN);
    writeTestFile(safePath.join(plugin, 'scratch', 'new.md'), '# New');
    writeTestFile(safePath.join(plugin, 'generated.js'), '// built');
    const config = safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml');
    writeTestFile(config, guidedConfig([LIVE_EXCLUDE], [`files: [{ source: plugins/${GUIDED_PLUGIN}/generated.js, dest: hooks/run.js }]`]));

    const lines: string[] = [];
    await runClaudePluginBuild(tempDir, { runOutputs: [], logger: { ...silentLogger, info: (m: string) => lines.push(m) } });

    expect(lines.filter((line) => line.includes('not tracked by git'))).toEqual([]);
  });

  // The whole point of the finding: an `exclude:` pattern that no-oped has to
  // reach the plugin's PUBLISHED findings. It used to be a bare stderr line beside
  // `issueCounts: {errors: 0, warnings: 0, info: 0}` — so a CI consumer read
  // "clean" for a build whose exclusions demonstrably changed what shipped.
  it('publishes a dead exclude pattern in the plugin issues, and only the dead ones', async () => {
    tempDir = createTestTempDir('vat-plugin-dead-exclude-');
    const outDir = writeGuidedFixture(tempDir, [LIVE_EXCLUDE, 'no-such-dir/**', '*.nope']);

    const lines: string[] = [];
    const results = await runClaudePluginBuild(tempDir, {
      runOutputs: [],
      logger: { ...silentLogger, info: (m: string) => lines.push(m) },
    });

    const plugin = results[0]?.plugins[0];
    // Two dead patterns, one live — the live one must NOT be accused, or the
    // author is sent to delete a line of config that is doing work.
    expect(countBySeverity(plugin?.issues ?? [])).toEqual({ errors: 0, warnings: 2, info: 0 });

    // ...and the live pattern really did exclude, so this is not a build that
    // no-oped everything. A fixture where the exclusion did nothing could not
    // tell a working report from a broken one.
    expect(existsSync(safePath.join(outDir, 'scratch', 'notes.md'))).toBe(false);
    expect(existsSync(safePath.join(outDir, 'commands', 'go.md'))).toBe(true);

    // The human channel keeps the detail at DEFAULT verbosity: these findings are
    // bounded by the size of the author's exclude: list, so collapsing them into a
    // count would re-hide the only evidence a typo'd pattern exists.
    const rendered = lines.join('\n');
    expect(rendered).toContain('PLUGIN_EXCLUDE_PATTERN_UNUSED');
    expect(rendered).toContain("'no-such-dir/**'");
    expect(rendered).toContain("'*.nope'");
    expect(rendered).not.toContain(`'${LIVE_EXCLUDE}'`);
  });

  /**
   * The one configuration in which `exclude:` is UNAMBIGUOUSLY dead: no source
   * directory, so the tree-copy never runs and not one pattern can have matched.
   *
   * Guarded here because the happy-path lane's guard cannot speak for it — that
   * lane reads `treeResult.unusedExcludePatterns` from a tree-copy that RAN, while
   * this one is a hand-built result in the `else` branch of `pluginSourceExists`.
   * Reporting `[]` there restored perfect silence with the whole suite green.
   *
   * The plugin still needs CONTENT — a source-less plugin with no `files:` and no
   * pool skills is rejected outright ("has no content"), so that shape could never
   * reach the branch. One `files:` mapping is the smallest thing that makes the
   * plugin buildable while leaving its source directory genuinely absent.
   */
  it('publishes every exclude pattern as dead when the plugin source dir does not exist', async () => {
    tempDir = createTestTempDir('vat-plugin-no-source-exclude-');
    writeGuidedProjectFiles(tempDir, [LIVE_EXCLUDE, 'no-such-dir/**'], [
      'files: [{ source: "front.md", dest: "README.md" }]',
    ]);
    writeTestFile(safePath.join(tempDir, 'front.md'), '# Guided Plugin\n\nThe front page.\n');
    commitTestFixture(tempDir);

    const lines: string[] = [];
    const results = await runClaudePluginBuild(tempDir, {
      runOutputs: [],
      logger: { ...silentLogger, info: (m: string) => lines.push(m) },
    });

    // BOTH patterns, including the one that is live in every other fixture: with
    // no tree to walk, "live" is not a property any pattern can have here.
    expect(countBySeverity(results[0]?.plugins[0]?.issues ?? [])).toEqual({ errors: 0, warnings: 2, info: 0 });
    const rendered = lines.join('\n');
    expect(rendered).toContain('PLUGIN_EXCLUDE_PATTERN_UNUSED');
    expect(rendered).toContain(`'${LIVE_EXCLUDE}'`);
    expect(rendered).toContain("'no-such-dir/**'");
  });

  it('publishes zero findings when every exclude pattern matched', async () => {
    tempDir = createTestTempDir('vat-plugin-live-exclude-');
    writeGuidedFixture(tempDir);

    const results = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    expect(countBySeverity(results[0]?.plugins[0]?.issues ?? [])).toEqual({ errors: 0, warnings: 0, info: 0 });
    // No symlink in the fixture, so the tell is empty — and PRESENT, never undefined.
    expect(results[0]?.plugins[0]?.symlinksCopied).toEqual([]);
  });

  // The tree-copy computed `symlinksCopied` and the build read every other count
  // off the result and dropped this one: a link copied by content published as
  // `treeFilesCopied: N, warnings: 0`, indistinguishable from a tree with no
  // symlinks. The tell has to reach the plugin's published row.
  it.skipIf(!symlinkCapability())('carries the in-tree file symlinks copied by content up to the plugin result', async () => {
    const cap = symlinkCapability();
    if (!cap) throw new Error('gated by skipIf');
    tempDir = createTestTempDir('vat-plugin-symlink-tell-');
    writeGuidedProjectFiles(tempDir, []);
    const plugin = safePath.join(tempDir, 'plugins', GUIDED_PLUGIN);
    mkdirSyncReal(safePath.join(plugin, 'hooks'), { recursive: true });
    writeTestFile(safePath.join(plugin, 'hooks', 'hooks.json'), '{"events":{}}');
    createSymlink(cap, 'hooks.json', safePath.join(plugin, 'hooks', 'alias.json'), 'file');
    commitTestFixture(tempDir);

    const results = await runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] });

    const row = results[0]?.plugins[0];
    expect(row?.symlinksCopied).toEqual(['hooks/alias.json']);
    expect(row?.treeFilesCopied).toBe(2);
  });

  it.skipIf(!symlinkCapability())('takes no version from a package.json that is a link to a file git ignores', async () => {
    const cap = symlinkCapability();
    if (!cap) throw new Error('gated by skipIf');
    tempDir = createTestTempDir('vat-plugin-private-version-');
    writeGuidedFixture(tempDir);
    writeTestFile(safePath.join(tempDir, '.gitignore'), 'dist/\nhidden/\n');
    mkdirSyncReal(safePath.join(tempDir, 'hidden'));
    writeTestFile(safePath.join(tempDir, 'hidden/package.json'), '{"version":"made-up-secret"}');
    rmSync(safePath.join(tempDir, 'package.json'));
    createSymlink(cap, 'hidden/package.json', safePath.join(tempDir, 'package.json'), 'file');
    commitTestFixture(tempDir);

    await expect(runClaudePluginBuild(tempDir, { logger: silentLogger, runOutputs: [] })).rejects.toThrow(/package\.json is reached by a symbolic link that leads to hidden\/package\.json, a file git ignores/);
  });
});
