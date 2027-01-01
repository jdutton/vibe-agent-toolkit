import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';

import { computeContentKey, parseContentKey, ResourceRegistry, type ResourceMetadata } from '@vibe-agent-toolkit/resources';
import { allowUnusedIssues, createAllowUsageLedger, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { FS_FAULT_CODE, toForwardSlash, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability, TREE_DEST_NOT_OWNED_CODE, TREE_DEST_HOLDS_SOURCE_CODE } from '@vibe-agent-toolkit/utils/io';
import { buildHostileTree, CANNOT_DENY_READS, diffSnapshots, HOSTILE_NAMES, installFaultFs, snapshotTree, underTemp } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { getResourceSubdirForFile } from '../src/content-type-routing.js';
import { isSkillPackagingInputError, SkillPackageChecksFailedError } from '../src/packaging-errors.js';
import { buildSyntheticAssetResource, extractH1Title, findCommonAncestor, generateTargetPath, type PackageSkillResult, packageSkills, type SkillPackageOutcome, synthesizeAssetId, type SkillBuildSpec } from '../src/skill-packager.js';
import { withSkillRegistries } from '../src/validators/run-skill-registries.js';

import { createFrontmatter, packageInPlace, setupTempDir, type TestPackageSkillOptions } from './test-helpers.js';
import { packageSkillInRun } from './test-helpers.js';

// ============================================================================
// Setup
// ============================================================================

const { getTempDir } = setupTempDir('skill-packager-unit-');

// ============================================================================
// Constants - must be distinct from integration test constants
// ============================================================================

const UNIT_SKILL_NAME = 'unit-test-skill';
const DIRECTORY_FORMAT = 'directory' as const;
const DETAILS_MD = 'details.md';
const CONFIG_JSON = 'config.json';
const PRESERVE_PATH = 'preserve-path' as const;
const RESOURCE_ID = 'resource-id' as const;
const SIMPLE_SKILL_BODY = '# My Skill\n\nContent.';
const BUILD_ARTIFACT_FRAGMENT = 'build artifact';
const COLLISION_CODE = 'FILENAME_COLLISION';

// ============================================================================
// Helpers - unique to this unit test file
// ============================================================================

/** Create a minimal SKILL.md and return its path */
async function writeSkillMd(
  dir: string,
  name: string,
  body: string,
): Promise<string> {
  const skillPath = safePath.join(dir, 'SKILL.md');
  await writeFile(skillPath, `${createFrontmatter({ name })}\n\n${body}`);
  return skillPath;
}

/**
 * Package with explicit outputPath to avoid package.json lookups — IN PLACE, so a test reads what
 * the packager wrote and found whether or not its checks passed (`packageSkill` lands only a
 * package that passed them, and throws `SkillPackageChecksFailedError` for one that did not).
 */
async function packWithOutput(
  skillPath: string,
  overrides: Omit<TestPackageSkillOptions, 'replaceExistingOutput' | 'dryRun'> = {},
) {
  const dir = safePath.join(skillPath, '..');
  return packageInPlace(skillPath, {
    outputPath: safePath.join(dir, 'out'),
    ...overrides,
  });
}

// ============================================================================
// extractH1Title (exported function, not tested elsewhere)
// ============================================================================

describe('extractH1Title', () => {
  it('should extract H1 from markdown content', () => {
    expect(extractH1Title('# My Title\n\nContent')).toBe('My Title');
  });

  it('should return undefined when content has no H1', () => {
    expect(extractH1Title('No heading here\n\n## H2 only')).toBeUndefined();
  });

  it('should extract the first H1 when multiple are present', () => {
    expect(extractH1Title('# First\n\n# Second')).toBe('First');
  });

  it('should trim leading and trailing whitespace from H1 text', () => {
    expect(extractH1Title('#   Padded Title  \n')).toBe('Padded Title');
  });

  it('should not match H2 or deeper headings', () => {
    expect(extractH1Title('## H2\n### H3\n#### H4')).toBeUndefined();
  });

  it('should handle content that starts with frontmatter-like dashes', () => {
    expect(extractH1Title('---\nsome: yaml\n---\n# After Front')).toBe('After Front');
  });

  it('should handle empty string', () => {
    expect(extractH1Title('')).toBeUndefined();
  });
});

// ============================================================================
// Resource naming strategies
// These tests use different fixture shapes than resource-naming.integration.test.ts
// to avoid duplication. Integration tests use two overview.md files with project dir;
// we use single-file scenarios and unique naming patterns here.
// ============================================================================

describe('packageSkill - resource naming: basename (default)', () => {
  it('should flatten subdirectory files to root', async () => {
    const tmp = getTempDir();
    const nested = safePath.join(tmp, 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(safePath.join(nested, DETAILS_MD), '# Details');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [details](./nested/details.md).');
    const result = await packWithOutput(sp);

    expect(existsSync(safePath.join(result.outputPath, 'resources', DETAILS_MD))).toBe(true);
    expect(result.files.dependencies.some(f => toForwardSlash(f).includes(DETAILS_MD))).toBe(true);
  });
});

describe('packageSkill - resource naming: resource-id with stripPrefix', () => {
  it('should kebab-case path and strip configured prefix', async () => {
    const tmp = getTempDir();
    const deep = safePath.join(tmp, 'kb', 'section');
    await mkdir(deep, { recursive: true });
    await writeFile(safePath.join(deep, 'topic.md'), '# Topic');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [topic](./kb/section/topic.md).');
    const result = await packWithOutput(sp, {
      resourceNaming: RESOURCE_ID,
      stripPrefix: 'kb',
    });

    // After stripping 'kb', remaining path is section/topic.md -> section-topic.md
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'section-topic.md'))).toBe(true);
  });
});

describe('packageSkill - resource naming: preserve-path', () => {
  it('should keep directory structure in output', async () => {
    const tmp = getTempDir();
    const sub = safePath.join(tmp, 'articles');
    await mkdir(sub, { recursive: true });
    await writeFile(safePath.join(sub, 'welcome.md'), '# Welcome');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [welcome](./articles/welcome.md).');
    const result = await packWithOutput(sp, { resourceNaming: PRESERVE_PATH });

    expect(existsSync(safePath.join(result.outputPath, 'resources', 'articles', 'welcome.md'))).toBe(true);
  });
});

describe('packageSkill - preserve-path with stripPrefix (no false collision)', () => {
  it('should not collide on same-basename files in different directories', async () => {
    // Reproduces adopter scenario: two overview.md files at different paths
    const tmp = getTempDir();
    const kb = 'knowledge-base';
    const overview = 'overview.md';
    const dirA = safePath.join(tmp, kb, 'guides');
    const dirB = safePath.join(tmp, kb, 'guides', 'topics', 'quickstart');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(safePath.join(dirA, overview), '# Guides Overview');
    await writeFile(safePath.join(dirB, overview), '# Quickstart Overview');

    const sp = await writeSkillMd(
      tmp,
      UNIT_SKILL_NAME,
      [
        `See [guides](./${kb}/guides/${overview})`,
        `and [quickstart](./${kb}/guides/topics/quickstart/${overview}).`,
      ].join('\n'),
    );

    const result = await packWithOutput(sp, {
      resourceNaming: PRESERVE_PATH,
      stripPrefix: kb,
      excludeNavigationFiles: false,
    });

    // Both files should exist at their stripped paths (no collision)
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'guides', overview))).toBe(true);
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'guides', 'topics', 'quickstart', overview))).toBe(true);
  });
});

/**
 * Write two same-basename files under `dir` plus a SKILL.md linking both, so
 * `basename` naming maps them onto one output path. Returns the SKILL.md path.
 */
async function writeCollidingSkill(dir: string, name: string): Promise<string> {
  for (const sub of ['alpha', 'beta']) {
    await mkdir(safePath.join(dir, sub), { recursive: true });
    await writeFile(safePath.join(dir, sub, 'notes.md'), `# Notes ${sub}`);
  }
  return writeSkillMd(dir, name, 'See [a notes](./alpha/notes.md) and [b notes](./beta/notes.md).');
}

/**
 * Package the colliding skill and return the FILENAME_COLLISION issue it emits.
 *
 * Deliberately not a `.rejects` helper: a collision is a FINDING, reported on
 * the same `postBuildIssues` channel as every other packaging finding, not a
 * raw `Error` that escapes the contract every other failure honours.
 */
async function collisionIssue(dir: string): Promise<ValidationIssue | undefined> {
  const sp = await writeCollidingSkill(dir, UNIT_SKILL_NAME);
  const result = await packWithOutput(sp);
  return (result.postBuildIssues ?? []).find(i => i.code === COLLISION_CODE);
}

describe('packageSkill - filename collision detection', () => {
  it('reports the collision as a FILENAME_COLLISION issue, not a raw throw', async () => {
    const sp = await writeCollidingSkill(getTempDir(), UNIT_SKILL_NAME);

    const result = await packWithOutput(sp);

    const collision = (result.postBuildIssues ?? []).find(i => i.code === COLLISION_CODE);
    expect(collision, 'no FILENAME_COLLISION issue in postBuildIssues').toBeDefined();
    expect(collision?.severity).toBe('error');
    expect(collision?.fix).toBeTruthy();
    // The finding anchors on the file you would rename, in project coordinates.
    expect(collision?.location).toBe('beta/notes.md');
  });

  it('does not report a collision that a files: remap already resolves', async () => {
    // Reported by an adopter: `files:` with distinct dests is a legitimate remedy
    // for a basename collision — both copies land, links rewrite correctly, and no
    // `CLAUDE.md`-style basename is written twice. But the check ran over the
    // walker's WOULD-BE basename map (step 8) while `files:` overrides the same
    // entries one step later (step 8b), so it failed the build at `error` severity
    // for a collision that does not physically occur in the output.
    const dir = getTempDir();
    const sp = await writeCollidingSkill(dir, UNIT_SKILL_NAME);

    const result = await packWithOutput(sp, {
      files: [
        { source: 'alpha/notes.md', dest: 'resources/alpha-notes.md' },
        { source: 'beta/notes.md', dest: 'resources/beta-notes.md' },
      ],
    });

    const collision = (result.postBuildIssues ?? []).find(i => i.code === COLLISION_CODE);
    expect(collision, 'FILENAME_COLLISION reported for a remapped, non-colliding build').toBeUndefined();

    // Assert the remap actually happened — otherwise "no collision" could just mean
    // "nothing was packaged", which would pass this test for the wrong reason.
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'alpha-notes.md'))).toBe(true);
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'beta-notes.md'))).toBe(true);
  });

  it('names every files: entry it refuses in a finding, and copies none', async ({ skip }) => {
    const links = symlinkCapability() ?? skip();
    const root = safePath.join(getTempDir(), 'refused-entries');
    await mkdir(root, { recursive: true });
    // A repository that is not there: git gives no answer about anything in it.
    await writeFile(safePath.join(root, '.git'), 'gitdir: ../nowhere\n');
    await writeFile(safePath.join(root, 'b.md'), 'made-up-secret');
    createSymlink(links, 'b.md', safePath.join(root, 'a.txt'), 'file');
    const skillPath = await writeSkillMd(root, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);

    const result = await packWithOutput(skillPath, { files: [{ source: 'a.txt', dest: 'one.txt' }, { source: '*.txt', dest: 'all' }] });

    expect((result.postBuildIssues ?? []).filter(({ severity }) => severity === 'error').map(({ code, link }) => [code, link])).toEqual([['LINK_TARGET_UNREADABLE', 'a.txt'], ['LINK_TARGET_UNREADABLE', '*.txt']]);
    expect(existsSync(safePath.join(root, 'out/one.txt')) || existsSync(safePath.join(root, 'out/all'))).toBe(false);
  });

  it('still reports a collision that files: dests THEMSELVES create', async () => {
    // The check must MOVE to the final destination map, not simply be weakened.
    // Deliberately DISTINCT basenames, so the walker's basename map holds no
    // collision at all: this can only pass once the check reads the final dests.
    // (With same-basename sources it would pass against the old code too, for the
    // wrong reason — a fixture that cannot tell the two answers apart proves
    // nothing.)
    const dir = getTempDir();
    await mkdir(safePath.join(dir, 'alpha'), { recursive: true });
    await mkdir(safePath.join(dir, 'beta'), { recursive: true });
    await writeFile(safePath.join(dir, 'alpha', 'notes-a.md'), '# A');
    await writeFile(safePath.join(dir, 'beta', 'notes-b.md'), '# B');
    const sp = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      'See [a](./alpha/notes-a.md) and [b](./beta/notes-b.md).',
    );

    const result = await packWithOutput(sp, {
      files: [
        { source: 'alpha/notes-a.md', dest: 'resources/shared.md' },
        { source: 'beta/notes-b.md', dest: 'resources/shared.md' },
      ],
    });

    const collision = (result.postBuildIssues ?? []).find(i => i.code === COLLISION_CODE);
    expect(collision, 'no FILENAME_COLLISION for two files: entries sharing one dest').toBeDefined();
    expect(collision?.severity).toBe('error');
  });

  it('still fails the build — this changes HOW the failure reports, not WHETHER', async () => {
    const sp = await writeCollidingSkill(getTempDir(), UNIT_SKILL_NAME);

    const result = await packWithOutput(sp);

    expect(result.hasErrors).toBe(true);
    // And `packageSkill` — which lands a package — refuses it, coded, writing nothing.
    const out = safePath.join(sp, '..', 'landed');
    await expect(packageSkillInRun(sp, { outputPath: out })).rejects.toBeInstanceOf(SkillPackageChecksFailedError);
    expect(existsSync(out)).toBe(false);
  });

  it('names the owner without naming the machine the build ran on', async () => {
    // Two defects, one line. The message named File 1, File 2, the target name
    // and the strategy — but never the SKILL, so on a 90-skill batch whose
    // colliding files are reached by deep link traversal, brute-force bisection
    // was the only way to find the owner. Naming it by absolute path then put
    // three `/Users/<someone>/…` paths into the build's stdout payload, which
    // routes this text verbatim.
    //
    // The declared NAME is the identifier a payload can carry across machines —
    // it is what the report's per-skill rows already key on — and the colliding
    // files are stated in the project's own coordinates, like every other
    // "where" this package renders (`issueLocation`).
    const message = (await collisionIssue(getTempDir()))?.message ?? '';

    expect(message).toContain(`packaging skill: ${UNIT_SKILL_NAME}`);
    expect(message).toContain('File 1: alpha/notes.md');
    expect(message).toContain('File 2: beta/notes.md');
    // Asserted on the SHAPE of every value, not on absence of the temp root:
    // macOS resolves that root through a `/private` symlink, so a containment
    // check alone can pass over an absolute path that simply spells the prefix
    // differently.
    expect(message).not.toMatch(/:\s+\//);
  });
});

// ============================================================================
// Excluded references reporting
// ============================================================================

describe('packageSkill - excludedReferences reporting', () => {
  it('should populate excludedReferences for depth-limited files', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'far.md'), '# Far Away');
    await writeFile(safePath.join(tmp, 'near.md'), '# Near\n\nSee [far](./far.md).');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [near](./near.md).');
    const result = await packWithOutput(sp, { linkFollowDepth: 1 });

    expect(result.excludedReferences).toBeDefined();
    const excluded = result.excludedReferences ?? [];
    expect(excluded.length).toBeGreaterThan(0);
    expect(excluded.some(r => r.includes('far.md'))).toBe(true);
  });

  it('should deduplicate excluded paths when multiple files reference same excluded target', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'common.md'), '# Common');
    await writeFile(safePath.join(tmp, 'x.md'), '# X\n\nSee [common](./common.md).');
    await writeFile(safePath.join(tmp, 'y.md'), '# Y\n\nSee [common](./common.md).');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [x](./x.md) and [y](./y.md).');
    const result = await packWithOutput(sp, { linkFollowDepth: 1 });

    const excluded = result.excludedReferences ?? [];
    const commonRefs = excluded.filter(r => r.includes('common.md'));
    expect(commonRefs).toHaveLength(1);
  });

  it('should not set excludedReferences when no files are excluded', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'page.md'), '# Page');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [page](./page.md).');

    const result = await packWithOutput(sp);

    expect(result.excludedReferences).toBeUndefined();
  });
});

// ============================================================================
// Artifact generation (zip, npm, marketplace)
// ============================================================================

describe('packageSkill - artifact generation', () => {
  it('should create a zip artifact alongside the directory', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'zip-out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Zip Test Content');

    const result = await packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'zip'],
    });

    expect(result.artifacts?.directory).toBe(outDir);
    expect(result.artifacts?.zip).toBeDefined();
    const zipPath = result.artifacts?.zip ?? '';
    expect(existsSync(zipPath)).toBe(true);
    expect(zipPath.endsWith('.zip')).toBe(true);
  });

  it('should create npm package with package.json', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'npm-out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# npm Test Content');

    const result = await packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'npm'],
    });

    expect(result.artifacts?.npm).toBeDefined();

    // Verify package.json was created
    const pkgPath = safePath.join(outDir, 'package.json');
    expect(existsSync(pkgPath)).toBe(true);
    const pkgJson = JSON.parse(await readFile(pkgPath, 'utf-8'));
    expect(pkgJson.name).toContain(UNIT_SKILL_NAME);
    expect(pkgJson.keywords).toContain('vat');
    expect(pkgJson.files).toContain('**/*.md');
  });

  it('should populate npm package.json with optional metadata when present', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'npm-meta-out');
    const sp = safePath.join(tmp, 'SKILL.md');
    await writeFile(sp, `${createFrontmatter({
      name: UNIT_SKILL_NAME,
      description: 'Unit test description',
      version: '2.5.0',
      license: 'Apache-2.0',
      author: 'Unit Tester',
    })}\n\n# Metadata Test`);

    await packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'npm'],
    });

    const pkgJson = JSON.parse(await readFile(safePath.join(outDir, 'package.json'), 'utf-8'));
    expect(pkgJson.version).toBe('2.5.0');
    expect(pkgJson.description).toBe('Unit test description');
    expect(pkgJson.license).toBe('Apache-2.0');
    expect(pkgJson.author).toBe('Unit Tester');
  });

  it('should create marketplace manifest json', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'mkt-out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Marketplace Test');

    const result = await packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'marketplace'],
    });

    expect(result.artifacts?.marketplace).toBeDefined();
    const manifestPath = result.artifacts?.marketplace ?? '';
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'));
    expect(manifest.name).toBe(UNIT_SKILL_NAME);
    expect(manifest.type).toBe('skill');
    expect(manifest.entrypoint).toBe('SKILL.md');
    expect(manifest.version).toBe('1.0.0'); // default version
  });

  it('should generate all three artifact formats together', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'all-out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# All Formats');

    const result = await packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'zip', 'npm', 'marketplace'],
    });

    expect(result.artifacts?.directory).toBeDefined();
    expect(result.artifacts?.zip).toBeDefined();
    expect(result.artifacts?.npm).toBeDefined();
    expect(result.artifacts?.marketplace).toBeDefined();
  });
});

// ============================================================================
// Excluded link rewriting via templates
// ============================================================================

describe('packageSkill - excluded link rewriting', () => {
  it('should rewrite pattern-excluded links using rule template', async () => {
    const tmp = getTempDir();
    const pvtDir = safePath.join(tmp, 'private');
    await mkdir(pvtDir, { recursive: true });
    await writeFile(safePath.join(pvtDir, 'credentials.md'), '# Credentials\n\nSensitive data.');

    const sp = await writeSkillMd(
      tmp,
      UNIT_SKILL_NAME,
      'See [credentials](./private/credentials.md) for access.',
    );

    const result = await packWithOutput(sp, {
      excludeReferencesFromBundle: {
        rules: [{ patterns: ['private/**'], template: 'Search for: {{link.text}}' }],
      },
    });

    const content = await readFile(safePath.join(result.outputPath, 'SKILL.md'), 'utf-8');
    expect(content).toContain('Search for: credentials');
    expect(content).not.toContain('[credentials](');
  });

  it('should rewrite depth-exceeded links using defaultTemplate', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'chain.md'), '# Chain\n\nSee [end](./end.md).');
    await writeFile(safePath.join(tmp, 'end.md'), '# End');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [chain](./chain.md).');
    const result = await packWithOutput(sp, {
      linkFollowDepth: 1,
      excludeReferencesFromBundle: {
        defaultTemplate: 'Look up: {{link.text}}',
      },
    });

    const chainContent = await readFile(safePath.join(result.outputPath, 'resources', 'chain.md'), 'utf-8');
    expect(chainContent).toContain('Look up: end');
    expect(chainContent).not.toContain('[end](');
  });

  it('should render link.resource.fileName and link.href in template context', async () => {
    const tmp = getTempDir();
    const sub = safePath.join(tmp, 'arch');
    await mkdir(sub, { recursive: true });
    await writeFile(safePath.join(sub, 'design.md'), '# Design');

    const sp = await writeSkillMd(
      tmp,
      UNIT_SKILL_NAME,
      'See [design doc](./arch/design.md).',
    );

    const result = await packWithOutput(sp, {
      linkFollowDepth: 0,
      excludeReferencesFromBundle: {
        defaultTemplate: '{{link.resource.fileName}} ({{link.href}})',
      },
    });

    const content = await readFile(safePath.join(result.outputPath, 'SKILL.md'), 'utf-8');
    expect(content).toContain('design.md (./arch/design.md)');
  });

  it('should render skill.name in template context', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'info.md'), '# Info');

    const sp = await writeSkillMd(tmp, 'branded-skill', 'See [info](./info.md).');
    const result = await packWithOutput(sp, {
      linkFollowDepth: 0,
      excludeReferencesFromBundle: {
        defaultTemplate: 'Find in {{skill.name}} KB',
      },
    });

    const content = await readFile(safePath.join(result.outputPath, 'SKILL.md'), 'utf-8');
    expect(content).toContain('Find in branded-skill KB');
  });
});

// ============================================================================
// Output directory structure integrity
// ============================================================================

describe('packageSkill - output directory structure', () => {
  const GUIDE_MD = 'guide.md';
  const REFERENCE_MD = 'reference.md';

  it('should place bundled resources under resources/ not at root', async () => {
    const tmp = getTempDir();
    const docsDir = safePath.join(tmp, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(safePath.join(docsDir, GUIDE_MD), '# Guide\n\nContent here.');
    await writeFile(safePath.join(docsDir, REFERENCE_MD), '# Reference\n\nMore content.');

    const sp = await writeSkillMd(
      tmp,
      UNIT_SKILL_NAME,
      `See [guide](./docs/${GUIDE_MD}) and [reference](./docs/${REFERENCE_MD}).`,
    );
    const result = await packWithOutput(sp);

    // Only SKILL.md and resources/ should be at the root
    const rootEntries = await readdir(result.outputPath);
    const rootMdFiles = rootEntries.filter(e => e.endsWith('.md'));
    expect(rootMdFiles).toEqual(['SKILL.md']);

    // Bundled files should be under resources/
    expect(existsSync(safePath.join(result.outputPath, 'resources', GUIDE_MD))).toBe(true);
    expect(existsSync(safePath.join(result.outputPath, 'resources', REFERENCE_MD))).toBe(true);

    // Bundled files must NOT be at the root
    expect(existsSync(safePath.join(result.outputPath, GUIDE_MD))).toBe(false);
    expect(existsSync(safePath.join(result.outputPath, REFERENCE_MD))).toBe(false);
  });

  it('should clean stale files from output directory on rebuild', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'out');
    await writeFile(safePath.join(tmp, 'page.md'), '# Page');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [page](./page.md).');

    // First build
    await packageSkillInRun(sp, { outputPath: outDir });

    // Plant stale files
    await writeFile(safePath.join(outDir, 'stale.md'), '# Should be removed');
    await mkdir(safePath.join(outDir, 'old-dir'), { recursive: true });
    await writeFile(safePath.join(outDir, 'old-dir', 'leftover.md'), '# Also gone');

    // Rebuild into a location the caller owns — should clean stale files
    await packageSkillInRun(sp, { outputPath: outDir, replaceExistingOutput: true });

    const rootEntries = await readdir(outDir);
    expect(rootEntries).not.toContain('stale.md');
    expect(rootEntries).not.toContain('old-dir');
    expect(rootEntries).toHaveLength(2);
    expect(rootEntries).toContain('SKILL.md');
    expect(rootEntries).toContain('resources');
  });
});

// ============================================================================
// Output path ownership: VAT never removes what it did not produce
// ============================================================================

const PRECIOUS = 'precious.txt';

/** A skill in `tmp`, packaged into a sibling of its own directory. */
async function skillBeside(tmp: string): Promise<string> {
  return writeSkillMd(tmp, UNIT_SKILL_NAME, '# Owned Output');
}

describe('packageSkill - an explicit output path it does not own', () => {
  // The direct test of a refusal no fault-matrix case can be (its GOLDEN must be clean): a
  // user-named -o holding what VAT did not make, no --force — refused, the tree byte-unchanged.
  it('refuses an existing non-empty directory, naming --force, and the whole tree is byte-unchanged', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'keep');
    await mkdir(outDir, { recursive: true });
    await writeFile(safePath.join(outDir, PRECIOUS), 'keep me');
    const sp = await skillBeside(tmp);
    const before = snapshotTree(tmp);

    await expect(packageSkillInRun(sp, { outputPath: outDir, formats: [DIRECTORY_FORMAT, 'zip', 'marketplace'] })).rejects.toMatchObject({
      code: TREE_DEST_NOT_OWNED_CODE,
      message: expect.stringMatching(/keep.*--force/s) as unknown,
    });
    expect(diffSnapshots(before, snapshotTree(tmp))).toEqual([]);
  });

  it('refuses an existing FILE at the output path, and the file survives', async () => {
    const tmp = getTempDir();
    const outFile = safePath.join(tmp, 'notes.txt');
    await writeFile(outFile, 'precious');
    const sp = await skillBeside(tmp);

    await expect(packageSkillInRun(sp, { outputPath: outFile })).rejects.toMatchObject({ code: TREE_DEST_NOT_OWNED_CODE });
    expect(readFileSync(outFile, 'utf-8')).toBe('precious');
  });

  it('packages into an existing EMPTY directory', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'empty');
    await mkdir(outDir, { recursive: true });
    const sp = await skillBeside(tmp);

    const result = await packageSkillInRun(sp, { outputPath: outDir });

    expect(existsSync(safePath.join(result.outputPath, 'SKILL.md'))).toBe(true);
  });

  it('refuses an existing ZIP beside the output when a ZIP is asked for, and writes nothing', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'zipped');
    await writeFile(`${outDir}.zip`, 'not ours');
    const sp = await skillBeside(tmp);

    await expect(packageSkillInRun(sp, { outputPath: outDir, formats: [DIRECTORY_FORMAT, 'zip'] }))
      .rejects.toMatchObject({ code: TREE_DEST_NOT_OWNED_CODE });
    expect(readFileSync(`${outDir}.zip`, 'utf-8')).toBe('not ours');
    expect(existsSync(outDir)).toBe(false);
  });
});

describe('packageSkill - one plan: the output lands whole or not at all', () => {
  it('leaves a previous package byte-equal, and nothing beside it, when a --force replace fails partway', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [page](./page.md).');
    await writeFile(safePath.join(tmp, 'page.md'), '# Page');
    await packageSkillInRun(sp, { outputPath: outDir, formats: [DIRECTORY_FORMAT, 'zip'] });
    const before = snapshotTree(tmp);

    // A `files:` source that is not there refuses the package after the bundle is partly written.
    await expect(packageSkillInRun(sp, {
      outputPath: outDir,
      formats: [DIRECTORY_FORMAT, 'zip'],
      replaceExistingOutput: true,
      files: [{ source: 'absent.txt', dest: 'absent.txt' }],
    })).rejects.toThrow(/absent\.txt/);

    expect(diffSnapshots(before, snapshotTree(tmp))).toEqual([]);
  });

  it('a package that fails its own checks does not land: the previous one is byte-equal, and the coded throw carries why', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'out');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Clean');
    await packageSkillInRun(sp, { outputPath: outDir });
    // Now it links another skill's SKILL.md, which a package refuses to bundle: an error finding.
    await mkdir(safePath.join(tmp, 'other-skill'), { recursive: true });
    await writeFile(safePath.join(tmp, 'other-skill', 'SKILL.md'), `${createFrontmatter({ name: 'other-skill' })}\n\n# Other`);
    await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See the [other skill](other-skill/SKILL.md).');
    const before = snapshotTree(tmp);

    // Never a resolved result a caller could read as a build: a coded throw carrying the findings.
    const error: unknown = await packageSkillInRun(sp, { outputPath: outDir, replaceExistingOutput: true }).then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(SkillPackageChecksFailedError);
    const { result } = error as SkillPackageChecksFailedError;
    expect(result).toMatchObject({ hasErrors: true, outputPath: outDir });
    expect(result.artifacts).toBeUndefined();
    expect((error as Error).message).toContain('nothing was written');
    expect(isSkillPackagingInputError(error)).toBe(true);
    expect(diffSnapshots(before, snapshotTree(tmp))).toEqual([]);
  });

  it('refuses a skill whose own SKILL.md the crawl could not read, never packaging it as the SKILL.md alone', async () => {
    const tmp = getTempDir();
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [page](./page.md).');
    await writeFile(safePath.join(tmp, 'page.md'), '# Page');
    // The registry's read of the SKILL.md (its admission stat) is refused; the parse before it is not.
    const session = installFaultFs({ within: tmp, faults: [{ op: 'stat', path: (path) => path === sp, errno: 'EACCES' }] });
    try {
      await expect(packageSkillInRun(sp, { outputPath: safePath.join(tmp, 'out') }))
        .rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'source', path: sp });
    } finally {
      session.restore();
    }
    expect(existsSync(safePath.join(tmp, 'out'))).toBe(false);
  });

  it('a dry run decides by the same plan and writes nothing: its lines are the real run\'s', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'out');
    const sp = await skillBeside(tmp);
    const before = snapshotTree(tmp);

    const plan = await packageSkillInRun(sp, { outputPath: outDir, formats: [DIRECTORY_FORMAT, 'zip'], dryRun: true });

    expect(plan.plannedChanges).toEqual([
      `create skill '${UNIT_SKILL_NAME}' output ${outDir}`,
      `create skill '${UNIT_SKILL_NAME}' ZIP archive ${outDir}.zip`,
    ]);
    expect(diffSnapshots(before, snapshotTree(tmp))).toEqual([]);
  });

  it('replaces a read-only previous output under --force: the parked tree is made removable first', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'ro', 'out');
    await mkdir(safePath.join(outDir, 'sub'), { recursive: true });
    await writeFile(safePath.join(outDir, 'sub', 'old.md'), '# old');
    chmodSync(safePath.join(outDir, 'sub'), 0o555);
    chmodSync(outDir, 0o555);
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Stale Locked');

    const result = await packageSkillInRun(sp, { outputPath: outDir, replaceExistingOutput: true });

    expect(await readdir(outDir)).toEqual(['SKILL.md']);
    expect(result.residue).toEqual([]);
  });
});

/** A skill at `<tmp>/skills/demo/SKILL.md` beside an operator file at `<tmp>/skills/SKILL.md`. */
async function nestedSkill(tmp: string): Promise<{ sp: string; skills: string; operatorFile: string }> {
  const skills = safePath.join(tmp, 'skills');
  await mkdir(safePath.join(skills, 'demo'), { recursive: true });
  const operatorFile = safePath.join(skills, 'SKILL.md');
  await writeFile(operatorFile, 'PRECIOUS router skill');
  return { sp: await writeSkillMd(safePath.join(skills, 'demo'), UNIT_SKILL_NAME, '# Nested'), skills, operatorFile };
}

describe('packageSkill - an output that holds the source it reads', () => {
  it.each([
    // Without --force the directory is refused as one VAT did not make; with it, as the source's holder.
    ['without replaceExistingOutput', false, TREE_DEST_NOT_OWNED_CODE],
    ['even with replaceExistingOutput (--force)', true, TREE_DEST_HOLDS_SOURCE_CODE],
  ])('refuses an output directory that contains the SKILL.md, %s, and writes nothing', async (_label, force, code) => {
    const tmp = getTempDir();
    const { sp, skills, operatorFile } = await nestedSkill(tmp);
    const before = snapshotTree(tmp);

    await expect(packageSkillInRun(sp, { outputPath: skills, ...(force && { replaceExistingOutput: true }) }))
      .rejects.toMatchObject({ code });
    expect(readFileSync(operatorFile, 'utf-8')).toBe('PRECIOUS router skill');
    expect(diffSnapshots(before, snapshotTree(tmp))).toEqual([]);
  });

  it('refuses the skill\'s own directory as the output, --force or not, and the SKILL.md is untouched', async () => {
    const tmp = getTempDir();
    const { sp } = await nestedSkill(tmp);
    const sourceBefore = readFileSync(sp, 'utf-8');

    await expect(packageSkillInRun(sp, { outputPath: safePath.join(tmp, 'skills', 'demo') }))
      .rejects.toMatchObject({ code: TREE_DEST_NOT_OWNED_CODE });
    await expect(packageSkillInRun(sp, { outputPath: safePath.join(tmp, 'skills', 'demo'), replaceExistingOutput: true }))
      .rejects.toMatchObject({ code: TREE_DEST_HOLDS_SOURCE_CODE });
    expect(readFileSync(sp, 'utf-8')).toBe(sourceBefore);
  });
});

/** A write of the package's output the OS refused: the run did not finish (`RUN_INCOMPLETE`). */
const OUTPUT_FAULT = { code: FS_FAULT_CODE, side: 'destination' };

describe('packageSkill - an output the OS will not let it write', () => {
  it('codes a file in the way of the output root as an unfinished run, never as the skill\'s content', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'blocker'), 'x');
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Blocked');

    await expect(packageSkillInRun(sp, { outputPath: safePath.join(tmp, 'blocker', 'out') }))
      .rejects.toMatchObject(OUTPUT_FAULT);
  });
});

// ============================================================================
// findPackageRoot error path (no package.json found)
// ============================================================================

describe('packageSkill - findPackageRoot error path', () => {
  it('should throw when no package.json is found and outputPath is not specified', async () => {
    // Use a temp directory outside the monorepo (OS temp) which has no package.json
    const tmp = getTempDir();
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Standalone Skill');

    // packageSkill without outputPath triggers getDefaultSkillOutputPath -> findPackageRoot
    await expect(packageSkillInRun(sp, {})).rejects.toThrow(/package\.json/i);
  });
});

// ============================================================================
// Binary (non-markdown) file copy
// ============================================================================

describe('packageSkill - binary file copy', () => {
  it('should copy non-markdown files via plain binary copy', async () => {
    const tmp = getTempDir();

    // Create a binary-like file (PNG header simulation) — use regular link syntax
    // since the markdown parser does not extract image syntax (![]) as links
    const pngContent = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    writeFileSync(safePath.join(tmp, 'logo.png'), pngContent);

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [logo](./logo.png).');
    const result = await packWithOutput(sp);

    // Binary file should be copied to assets/ (content-type routing for .png)
    expect(existsSync(safePath.join(result.outputPath, 'assets', 'logo.png'))).toBe(true);

    // Verify the binary content was preserved (not mangled by text processing)
    const copiedContent = await readFile(safePath.join(result.outputPath, 'assets', 'logo.png'));
    expect(copiedContent).toEqual(pngContent);
  });

  it('should copy JSON files without link rewriting', async () => {
    const tmp = getTempDir();
    const jsonContent = '{"key": "value"}';
    await writeFile(safePath.join(tmp, 'data.json'), jsonContent);

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [data](./data.json).');
    const result = await packWithOutput(sp);

    expect(existsSync(safePath.join(result.outputPath, 'templates', 'data.json'))).toBe(true);
    const copiedJson = await readFile(safePath.join(result.outputPath, 'templates', 'data.json'), 'utf-8');
    expect(copiedJson).toBe(jsonContent);
  });
});

// ============================================================================
// Classification on the two lanes copyAndRewriteFile/registerBundledAssets
// guard: an unreadable linked asset (read side) and an unwritable output
// subdirectory (write side). Both used to surface a bare, unattributed
// EACCES with no skill named.
// ============================================================================

describe('packageSkill - unreadable/unwritable linked file attribution', () => {

  it.skipIf(CANNOT_DENY_READS)(
    'attributes an unreadable linked asset instead of a bare EACCES (registerBundledAssets)',
    async () => {
      const dir = getTempDir();
      await mkdir(safePath.join(dir, 'scripts'), { recursive: true });
      const locked = safePath.join(dir, 'scripts', 'locked.mjs');
      await writeFile(locked, 'export const secret = 1;\n');
      chmodSync(locked, 0o000);

      const sp = await writeSkillMd(dir, UNIT_SKILL_NAME, 'Run the [locked script](scripts/locked.mjs).');

      try {
        await expect(packWithOutput(sp)).rejects.toMatchObject({
          code: FS_FAULT_CODE,
          side: 'source',
          faultClass: 'refused',
          message: expect.stringMatching(/linked file[\s\S]*locked\.mjs while collecting the files this skill links to/) as unknown,
        });
      } finally {
        chmodSync(locked, 0o644);
      }
    },
  );

  it.skipIf(CANNOT_DENY_READS)(
    'attributes an unwritable output subdirectory instead of a bare EACCES (copyAndRewriteFile write)',
    async () => {
      const dir = getTempDir();
      // Packaged in place into the directory it is given (`packageSkillInto`), so our
      // locked resources/ dir is the one the guarded write meets.
      const outputPath = safePath.join(dir, 'out');
      await mkdir(outputPath, { recursive: true });
      await writeFile(safePath.join(outputPath, 'guide.md'), '# Guide\n\nContent.');
      const sp = safePath.join(outputPath, 'SKILL.md');
      await writeFile(sp, `${createFrontmatter({ name: UNIT_SKILL_NAME })}\n\nSee [guide](guide.md).`);

      // Markdown links route to resources/ — pre-create it read-only so the
      // guarded WRITE fails, not the (no-op-on-existing-dir) mkdir before it.
      const lockedResourcesDir = safePath.join(outputPath, 'resources');
      await mkdir(lockedResourcesDir, { recursive: true });
      chmodSync(lockedResourcesDir, 0o500); // r-x: traversable, not writable

      try {
        // A refused write says nothing about the bundle's layout: the output's, never the skill's.
        await expect(packageInPlace(sp, { outputPath })).rejects.toMatchObject({
          ...OUTPUT_FAULT,
          faultClass: 'refused',
          message: expect.stringMatching(/write linked file[\s\S]*guide\.md into the bundle/) as unknown,
        });
      } finally {
        chmodSync(lockedResourcesDir, 0o755);
      }
    },
  );

  it('names the entry SKILL.md as the entry file, never as a "linked file", when it cannot be written', async () => {
    const dir = getTempDir();
    const sp = await writeSkillMd(dir, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);
    const outputPath = safePath.join(dir, 'out');
    // The bundle is written into the plan's staged tree beside `out`: refuse its SKILL.md there.
    const session = installFaultFs({
      within: dir,
      faults: [{ family: 'write', path: (path) => path.includes('/.out.vat-staged-') && path.endsWith('/SKILL.md'), errno: 'EACCES' }],
    });
    try {
      const error: unknown = await packageSkillInRun(sp, { outputPath }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toMatchObject({
        ...OUTPUT_FAULT,
        faultClass: 'refused',
        message: expect.stringMatching(/write entry file [^(]*SKILL\.md into the bundle/) as unknown,
      });
      expect((error as Error).message).not.toMatch(/linked file/);
    } finally {
      session.restore();
    }
    expect(existsSync(outputPath)).toBe(false);
  });
});

// ============================================================================
// copyAndRewriteFile fallback (markdown not in registry)
// ============================================================================

describe('packageSkill - markdown not in registry fallback', () => {
  it('should write markdown content as-is when file is not in the registry', async () => {
    const tmp = getTempDir();
    // Create a markdown file that has content with links
    const linkedContent = '# Details\n\nSome [external](https://example.com) content.';
    await writeFile(safePath.join(tmp, DETAILS_MD), linkedContent);

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, `See [details](./${DETAILS_MD}).`);

    // When the resource registry is provided but doesn't contain the linked file,
    // the fallback path writes content as-is. We can test this indirectly by
    // verifying that the file is written successfully with its original content.
    const result = await packWithOutput(sp);

    const copiedContent = await readFile(safePath.join(result.outputPath, 'resources', DETAILS_MD), 'utf-8');
    // Content should be preserved (external links are untouched either way)
    expect(copiedContent).toContain('# Details');
    expect(copiedContent).toContain('https://example.com');
  });
});

// ============================================================================
// buildRewriteRules catch-all (excluded IDs without custom rules)
// ============================================================================

describe('packageSkill - catch-all rewrite rule for excluded resources', () => {
  it('should apply default strip template to depth-exceeded links when no custom rules', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'deep.md'), '# Deep\n\nSee [deeper](./deeper.md).');
    await writeFile(safePath.join(tmp, 'deeper.md'), '# Deeper');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [deep](./deep.md).');
    // linkFollowDepth=1 means deep.md is bundled, but deeper.md is excluded
    // No excludeReferencesFromBundle config means the catch-all uses DEFAULT_STRIP_TEMPLATE
    const result = await packWithOutput(sp, { linkFollowDepth: 1 });

    // The catch-all rule should strip the link to deeper.md, leaving just the link text
    const deepContent = await readFile(safePath.join(result.outputPath, 'resources', 'deep.md'), 'utf-8');
    expect(deepContent).toContain('deeper');
    // The link should be stripped (not a clickable link anymore)
    expect(deepContent).not.toContain('[deeper](');
  });

  it('should apply catch-all with custom defaultTemplate when excludedIds exist', async () => {
    const tmp = getTempDir();
    await writeFile(safePath.join(tmp, 'chain.md'), '# Chain\n\nSee [leaf](./leaf.md).');
    await writeFile(safePath.join(tmp, 'leaf.md'), '# Leaf');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [chain](./chain.md).');
    const result = await packWithOutput(sp, {
      linkFollowDepth: 1,
      excludeReferencesFromBundle: {
        // defaultTemplate but no rules — catch-all should use this template
        defaultTemplate: 'EXCLUDED: {{link.text}}',
      },
    });

    const chainContent = await readFile(safePath.join(result.outputPath, 'resources', 'chain.md'), 'utf-8');
    expect(chainContent).toContain('EXCLUDED: leaf');
  });
});

// ============================================================================
// generateTargetPath - stripPrefix edge cases
// ============================================================================

describe('packageSkill - stripPrefix edge cases', () => {
  it('should handle stripPrefix that matches without trailing slash', async () => {
    const tmp = getTempDir();
    // Create a file where the prefix exactly matches a path segment
    const sub = safePath.join(tmp, 'docs-v2');
    await mkdir(sub, { recursive: true });
    await writeFile(safePath.join(sub, 'guide.md'), '# Guide');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [guide](./docs-v2/guide.md).');
    const result = await packWithOutput(sp, {
      resourceNaming: RESOURCE_ID,
      stripPrefix: 'docs-v2',
    });

    // After stripping 'docs-v2', remaining path is guide.md -> guide.md
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'guide.md'))).toBe(true);
  });

  it('should handle stripPrefix with trailing slash', async () => {
    const tmp = getTempDir();
    const sub = safePath.join(tmp, 'kb');
    await mkdir(sub, { recursive: true });
    await writeFile(safePath.join(sub, 'topic.md'), '# Topic');

    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, 'See [topic](./kb/topic.md).');
    const result = await packWithOutput(sp, {
      resourceNaming: PRESERVE_PATH,
      stripPrefix: 'kb/',
    });

    // Trailing slash on prefix should be normalized — file should appear directly
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'topic.md'))).toBe(true);
  });
});

// ============================================================================
// Excluded resource filtering (directory-target, outside-project)
// ============================================================================

describe('packageSkill - excluded resource filtering', () => {
  it('should skip directory-target exclusions from output registry', async () => {
    const tmp = getTempDir();
    const sub = safePath.join(tmp, 'docs');
    await mkdir(sub, { recursive: true });
    await writeFile(safePath.join(sub, 'page.md'), '# Page');

    // Link to a directory — should be excluded with 'directory-target' reason
    const sp = await writeSkillMd(
      tmp,
      UNIT_SKILL_NAME,
      'See [docs](./docs/) and [page](./docs/page.md).',
    );

    const result = await packWithOutput(sp);

    // page.md should be bundled, but directory link should be excluded
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'page.md'))).toBe(true);
    // The skill should still package without errors
    expect(result.files.root).toBe('SKILL.md');
  });
});

// Note: ZipSizeLimitError and validateZipSize tests live in
// zip-size-validation.test.ts (separate file required for vi.mock() scoping)

// ============================================================================
// Source-in-output check (skip cleanup when SKILL.md is inside output dir)
// ============================================================================

describe('packageSkill - source-in-output check', () => {
  it('should replace an owned output dir when SKILL.md is outside it', async () => {
    const tmp = getTempDir();
    const outDir = safePath.join(tmp, 'out');
    await mkdir(outDir, { recursive: true });

    // Place a stale file in output
    await writeFile(safePath.join(outDir, 'stale.md'), '# Stale');

    // SKILL.md is outside the output dir
    const sp = await writeSkillMd(tmp, UNIT_SKILL_NAME, '# Normal Skill');
    await packageSkillInRun(sp, { outputPath: outDir, replaceExistingOutput: true });

    // Stale file should be gone
    expect(existsSync(safePath.join(outDir, 'stale.md'))).toBe(false);
  });

  // The library-reachable sink: no `outputPath`, no frontmatter `name`, so the
  // H1 title names the directory that is then `rm -rf`'d. `# ../../../canary`
  // used to delete `<package-root>/canary` with issues empty and exit 0.
  it.each(HOSTILE_NAMES.filter((n) => n.trim() !== '' && !n.includes(String.fromCodePoint(0))))(
    'refuses to derive a default output directory from the hostile title %j, and the victim survives',
    async (title) => {
      const tmp = getTempDir();
      const tree = buildHostileTree(tmp);
      try {
        const skillDir = safePath.join(tree.root, 'pkg', 'skills', 'x');
        await mkdir(skillDir, { recursive: true });
        await writeFile(safePath.join(tree.root, 'pkg', 'package.json'), '{"name":"pkg"}');
        const sp = safePath.join(skillDir, 'SKILL.md');
        await writeFile(sp, `# ${title}\n\nA skill with no frontmatter name.`);
        // The path a bare `join(<pkg>/dist/skills, title)` would reach — the
        // one an escaped `rm -rf` lands on. Planted with a secret when it is
        // somewhere this test may write (an absolute spelling is not), so the
        // survival assertion is on the directory the sink would actually hit,
        // not on a decorative `outside/victim` no title resolves to.
        const reached = safePath.resolve(safePath.join(underTemp(tree.root, tmp), 'pkg', 'dist', 'skills'), title);
        const plantable = reached.startsWith(`${tmp}/`);
        if (plantable) {
          await mkdir(reached, { recursive: true });
          await writeFile(safePath.join(reached, 'secret.txt'), 'TOKEN=abc\n');
        }
        await expect(packageSkillInRun(sp, {})).rejects.toMatchObject({ code: 'SKILL_NAME_NOT_A_SEGMENT' });
        if (plantable) expect(existsSync(safePath.join(reached, 'secret.txt'))).toBe(true);
      } finally {
        tree.cleanup();
      }
    },
  );
});

describe('packageSkill - nested SKILL.md integrity check', () => {
  it('should exclude cross-skill SKILL.md links and not bundle them', async () => {
    const dir = getTempDir();

    // Create another skill's SKILL.md at a sibling path
    const otherSkillDir = safePath.join(dir, 'other-skill');
    await mkdir(otherSkillDir, { recursive: true });
    await writeFile(
      safePath.join(otherSkillDir, 'SKILL.md'),
      `${createFrontmatter({ name: 'other-skill' })}\n\n# Other Skill\n\nSome content.`,
    );

    // Create main skill that links to other skill's SKILL.md
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee the [other skill](other-skill/SKILL.md) for details.',
    );

    // In place: the excluded cross-skill link fails the package's own checks, so `packageSkill`
    // would land nothing; what the packager WROTE is the subject here.
    const result = await packageInPlace(skillPath, { outputPath: safePath.join(dir, 'out') });

    // The other SKILL.md should NOT appear in the output
    const outputFiles = await readdir(result.outputPath, { recursive: true });
    const skillMdFiles = outputFiles.filter(
      (f: string) => f === 'SKILL.md' || f.endsWith('/SKILL.md'),
    );
    // Only the root SKILL.md should exist
    expect(skillMdFiles).toEqual(['SKILL.md']);

    // Should be reported as excluded
    expect(result.excludedReferences).toBeDefined();
    expect(result.excludedReferences?.some(r => r.includes('SKILL.md'))).toBe(true);
  });
});

// ============================================================================
// Content-type routing in packaging
// ============================================================================

describe('content-type routing in packaging', () => {
  it('should route .mjs assets to scripts/ subdirectory', async () => {
    const dir = getTempDir();
    const scriptPath = safePath.join(dir, 'helper.mjs');
    writeFileSync(scriptPath, '// helper script');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nRun the [helper script](helper.mjs).',
    );
    const result = await packWithOutput(skillPath);
    const outputFiles = await readdir(safePath.join(result.outputPath, 'scripts'));
    expect(outputFiles).toContain('helper.mjs');
  });

  it('should route .json assets to templates/ subdirectory', async () => {
    const dir = getTempDir();
    const configPath = safePath.join(dir, CONFIG_JSON);
    writeFileSync(configPath, '{"key": "value"}');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee [config](config.json).',
    );
    const result = await packWithOutput(skillPath);
    const outputFiles = await readdir(safePath.join(result.outputPath, 'templates'));
    expect(outputFiles).toContain(CONFIG_JSON);
  });

  it('should route .png assets to assets/ subdirectory', async () => {
    const dir = getTempDir();
    const imgPath = safePath.join(dir, 'logo.png');
    writeFileSync(imgPath, 'fake-png-data');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee [logo](logo.png).',
    );
    const result = await packWithOutput(skillPath);
    const outputFiles = await readdir(safePath.join(result.outputPath, 'assets'));
    expect(outputFiles).toContain('logo.png');
  });

  it('should keep .md resources in resources/ subdirectory', async () => {
    const dir = getTempDir();
    const guidePath = safePath.join(dir, 'guide.md');
    writeFileSync(guidePath, '# Guide\n\nSome content.');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee the [guide](guide.md).',
    );
    const result = await packWithOutput(skillPath);
    const outputFiles = await readdir(safePath.join(result.outputPath, 'resources'));
    expect(outputFiles).toContain('guide.md');
  });

  it('should route unknown extensions to resources/', async () => {
    const dir = getTempDir();
    const csvPath = safePath.join(dir, 'data.csv');
    writeFileSync(csvPath, 'a,b,c\n1,2,3');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee [data](data.csv).',
    );
    const result = await packWithOutput(skillPath);
    const outputFiles = await readdir(safePath.join(result.outputPath, 'resources'));
    expect(outputFiles).toContain('data.csv');
  });

  it('should place script files in scripts/ not resources/', async () => {
    const dir = getTempDir();
    const scriptPath = safePath.join(dir, 'tool.mjs');
    writeFileSync(scriptPath, '// tool');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nRun the [tool](tool.mjs).',
    );
    const result = await packWithOutput(skillPath);
    // The file should be in scripts/, not resources/
    const scriptsFiles = await readdir(safePath.join(result.outputPath, 'scripts'));
    expect(scriptsFiles).toContain('tool.mjs');
    expect(existsSync(safePath.join(result.outputPath, 'resources', 'tool.mjs'))).toBe(false);
  });
});

// ============================================================================
// Files config in packaging
// ============================================================================

describe('files config in packaging', () => {
  it('should copy files entry source to dest in output', async () => {
    const dir = getTempDir();
    // Simulate build step: create artifact in dist/ (matches real-world usage)
    const artifactDir = safePath.join(dir, 'dist', 'bin');
    await mkdir(artifactDir, { recursive: true });
    writeFileSync(safePath.join(artifactDir, 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("cli");');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nRun the [CLI](scripts/cli.mjs).',
    );
    const result = await packWithOutput(skillPath, {
      files: [{ source: 'dist/bin/cli.mjs', dest: 'scripts/cli.mjs' }],
    });
    expect(existsSync(safePath.join(result.outputPath, 'scripts', 'cli.mjs'))).toBe(true);
  });

  it('should throw when files source does not exist', async () => {
    const dir = getTempDir();
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      SIMPLE_SKILL_BODY,
    );
    await expect(
      packWithOutput(skillPath, {
        files: [{ source: 'nonexistent/tool.mjs', dest: 'scripts/tool.mjs' }],
      })
    ).rejects.toThrow(/does not exist/i);
  });

  it('throws with build-artifact hint when missing files source looks like a build product', async () => {
    const dir = getTempDir();
    const skillPath = await writeSkillMd(dir, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);
    await expect(
      packWithOutput(skillPath, {
        files: [{ source: 'dist/bin/missing.mjs', dest: 'scripts/missing.mjs' }],
      }),
    ).rejects.toThrow(new RegExp(BUILD_ARTIFACT_FRAGMENT));
  });

  it('throws WITHOUT build-artifact hint when missing files source is a plain reference file', async () => {
    const dir = getTempDir();
    const skillPath = await writeSkillMd(dir, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);
    await expect(
      packWithOutput(skillPath, {
        files: [{ source: 'references/data.json', dest: 'data.json' }],
      }),
    ).rejects.toThrow(/does not exist/i);
    await expect(
      packWithOutput(skillPath, {
        files: [{ source: 'references/data.json', dest: 'data.json' }],
      }),
    ).rejects.not.toThrow(new RegExp(BUILD_ARTIFACT_FRAGMENT));
  });

  it('should throw when a files entry dest escapes the skill output dir (joinUnderRoot guard)', async () => {
    const dir = getTempDir();
    // Source must exist so we reach the dest-join guard rather than the
    // "does not exist" check.
    writeFileSync(safePath.join(dir, CONFIG_JSON), '{"key":"value"}');
    const skillPath = await writeSkillMd(dir, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);
    await expect(
      packWithOutput(skillPath, {
        files: [{ source: CONFIG_JSON, dest: '../../escape.json' }],
      }),
    ).rejects.toThrow(/escapes root|joinUnderRoot/);
  });

  it('should let files entry override auto-discovered routing', async () => {
    const dir = getTempDir();
    // Create a .json file that would normally go to templates/
    writeFileSync(safePath.join(dir, CONFIG_JSON), '{"key":"value"}');
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nSee [config](config.json).',
    );
    // Override: put it in scripts/ instead of templates/
    const result = await packWithOutput(skillPath, {
      files: [{ source: CONFIG_JSON, dest: 'scripts/config.json' }],
    });
    expect(existsSync(safePath.join(result.outputPath, 'scripts', CONFIG_JSON))).toBe(true);
  });
});

// ============================================================================
// Deferred dest links (files: config)
// ============================================================================

describe('packageSkill - deferred dest link emits info, not LINK_MISSING_TARGET', () => {
  it('should copy dest to output and emit LINK_DEFERRED_ARTIFACT info when SKILL.md links a files: dest missing on disk', async () => {
    const dir = getTempDir();
    const artifactDir = safePath.join(dir, 'dist', 'bin');
    await mkdir(artifactDir, { recursive: true });
    writeFileSync(safePath.join(artifactDir, 'cli.mjs'), '#!/usr/bin/env node');

    // Skill links to 'scripts/cli.mjs' (the dest), which doesn't exist at source time
    const skillPath = await writeSkillMd(
      dir,
      UNIT_SKILL_NAME,
      '# My Skill\n\nRun the [CLI](scripts/cli.mjs).',
    );

    const result = await packWithOutput(skillPath, {
      files: [{ source: 'dist/bin/cli.mjs', dest: 'scripts/cli.mjs' }],
    });

    // Dest artifact should be copied to output
    expect(existsSync(safePath.join(result.outputPath, 'scripts', 'cli.mjs'))).toBe(true);

    // The built SKILL.md must PRESERVE the dest link (href not stripped to empty ()).
    const builtSkillMd = await readFile(safePath.join(result.outputPath, 'SKILL.md'), 'utf-8');
    expect(builtSkillMd).toContain('](scripts/cli.mjs)');

    // No LINK_MISSING_TARGET in the pre-build link issues
    const missingIssue = (result.postBuildIssues ?? []).find(i => i.code === 'LINK_MISSING_TARGET');
    expect(missingIssue).toBeUndefined();

    // The shipped artifact is referenced — no PACKAGED_UNREFERENCED_FILE for the dest.
    const unreferencedIssue = (result.postBuildIssues ?? []).find(
      i => i.code === 'PACKAGED_UNREFERENCED_FILE',
    );
    expect(unreferencedIssue).toBeUndefined();

    // LINK_DEFERRED_ARTIFACT info should be present in pre-build link issues
    const deferredIssue = (result.postBuildIssues ?? []).find(i => i.code === 'LINK_DEFERRED_ARTIFACT');
    expect(deferredIssue).toBeDefined();
    expect(deferredIssue?.severity).toBe('info');
  });
});

// ============================================================================
// gitignored files: source — build path (packageSkill)
// The gitignored-source warning was retired in issue #129: a files: source
// already declares full publish intent, so no warning fires.
// ============================================================================

describe('packageSkill - gitignored files: source (build path)', () => {
  it('does NOT emit any warning for an existing gitignored files: source via injected gitTracker', async () => {
    const gitIgnoredSource = 'secret.env';
    const dir = getTempDir();
    writeFileSync(safePath.join(dir, gitIgnoredSource), 'SECRET=hunter2');

    const skillPath = await writeSkillMd(dir, UNIT_SKILL_NAME, SIMPLE_SKILL_BODY);

    const tracker = {
      isIgnoredByActiveSet: (p: string) => p.endsWith(gitIgnoredSource),
    };

    const result = await packWithOutput(skillPath, {
      files: [{ source: gitIgnoredSource, dest: 'config/secret.env' }],
      gitTracker: tracker as any,
    });

    // No warning — the files: entry already declares full publish intent.
    const issues = (result.postBuildIssues ?? []).filter(i => i.location === gitIgnoredSource);
    expect(issues).toHaveLength(0);
  });
});

// ============================================================================
// ALLOW_UNUSED is a verdict about the whole BUILD RUN, not about one of its lanes
//
// `packageSkill` validates twice: the build-receipt lane (link exclusions +
// post-build file checks -> `postBuildIssues`) and the built-SKILL.md lane
// (-> `postBuildValidation.allErrors`). One `validation.allow` list governs
// both. An entry that matched in one lane is USED for the run, so neither lane
// may call it unused; an entry that matched in NEITHER must still be reported
// exactly once. The control pair below is the point: absence alone would also
// be satisfied by never emitting ALLOW_UNUSED at all.
// ============================================================================

const RECEIPT_LANE_FIELD = 'validation.allow.LINK_MISSING_TARGET';
const BUILT_LANE_FIELD = 'validation.allow.SKILL_TIME_SENSITIVE_CONTENT';
const DEAD_ALLOW_FIELD = 'validation.allow.SKILL_TOO_MANY_FILES';

/** Every issue a built package reported, on both channels; a build without post-build validation is a failure here. */
function bothChannelIssues(result: PackageSkillResult): ValidationIssue[] {
  if (result.postBuildValidation === undefined) {
    throw new Error('expected the build to run post-build validation');
  }
  return [...(result.postBuildIssues ?? []), ...result.postBuildValidation.allErrors];
}

/**
 * Package a skill carrying three allow entries, one per case, and return every
 * ALLOW_UNUSED the build emitted on EITHER channel:
 *  - LINK_MISSING_TARGET — a real `error` raised ONLY by the build-receipt lane
 *    (the link target does not exist); the entry suppresses it.
 *  - SKILL_TIME_SENSITIVE_CONTENT — raised ONLY by the built-SKILL.md lane.
 *  - SKILL_TOO_MANY_FILES — matches nothing anywhere (the positive control).
 *
 * Covering BOTH directions is the point: a ledger shared one way only still
 * mislabels the other lane's live entry.
 */
async function allowUnusedFromBothBuildLanes() {
  const dir = getTempDir();
  const skillPath = await writeSkillMd(
    dir,
    UNIT_SKILL_NAME,
    '# My Skill\n\nAs of January 2024 this is current. See [gone](./gone.md).',
  );
  const result = await packWithOutput(skillPath, {
    validation: {
      allow: {
        LINK_MISSING_TARGET: [{ paths: ['./gone.md'], reason: 'intentionally absent' }],
        SKILL_TIME_SENSITIVE_CONTENT: [{ paths: ['SKILL.md'], reason: 'dated on purpose' }],
        SKILL_TOO_MANY_FILES: [{ paths: ['nowhere/**'], reason: 'matches nothing' }],
      },
    },
  });
  return bothChannelIssues(result).filter(i => i.code === 'ALLOW_UNUSED');
}

describe('packageSkill - one allow-usage ledger across both build lanes', () => {
  it('does not report an entry the build-receipt lane matched as unused', async () => {
    const unused = await allowUnusedFromBothBuildLanes();
    expect(unused.filter(i => i.field === RECEIPT_LANE_FIELD)).toEqual([]);
  });

  it('does not report an entry the built-output lane matched as unused', async () => {
    const unused = await allowUnusedFromBothBuildLanes();
    expect(unused.filter(i => i.field === BUILT_LANE_FIELD)).toEqual([]);
  });

  it('still reports — exactly once — an entry NO lane matched', async () => {
    const unused = await allowUnusedFromBothBuildLanes();
    expect(unused.filter(i => i.field === DEAD_ALLOW_FIELD)).toHaveLength(1);
  });
});

// ============================================================================
// ALLOW_UNUSED spans every SKILL in the batch, not just every lane of one
//
// `validation.allow` is declared once for the package, so an entry matched
// while building skill A is USED for the run — reporting it unused while
// building skill B is the same defect one level up from the lane case above.
// `packageSkills` therefore takes the RUN's ledger and never drains it; the
// caller does, once, after the last skill.
// ============================================================================

const BATCH_MATCHED_FIELD = 'validation.allow.LINK_MISSING_TARGET';
const BATCH_DEAD_FIELD = 'validation.allow.SKILL_TOO_MANY_FILES';

/** Same allow list for both skills — one package-level declaration. */
const BATCH_VALIDATION: NonNullable<TestPackageSkillOptions['validation']> = {
  allow: {
    LINK_MISSING_TARGET: [{ paths: ['./gone.md'], reason: 'intentionally absent' }],
    SKILL_TOO_MANY_FILES: [{ paths: ['nowhere/**'], reason: 'matches nothing' }],
  },
};

/** Write `skills/<name>/SKILL.md` under `root` and return its build spec. */
async function batchSpec(root: string, name: string, body: string): Promise<SkillBuildSpec> {
  const dir = safePath.join(root, 'skills', name);
  await mkdir(dir, { recursive: true });
  const skillPath = await writeSkillMd(dir, name, body);
  return {
    skillPath,
    options: {
      outputPath: safePath.join(root, 'out', name),
      validation: structuredClone(BATCH_VALIDATION),
    },
  };
}

/**
 * Build two skills in ONE run and return every ALLOW_UNUSED the run produced,
 * on any channel — the per-skill result channels AND the run-level drain.
 *
 * Reading both is what makes these assertions non-vacuous: a run that still
 * drains per skill publishes its false verdicts on the per-skill channels, so
 * looking only at the drained ledger would report zero and pass either way.
 */
async function allowUnusedAcrossBatch() {
  const root = getTempDir();
  const specs = [
    // Only skill `alpha` links at the missing target, so only alpha's build can
    // match the LINK_MISSING_TARGET entry.
    await batchSpec(root, 'alpha', '# Alpha\n\nSee [gone](./gone.md).'),
    await batchSpec(root, 'beta', '# Beta\n\nNothing to see.'),
  ];

  const ledger = createAllowUsageLedger();
  const outcomes = await packageSkillsInRun(specs, root, ledger);
  // Every skill here is expected to build; a `failed` outcome would silently
  // shrink the population these assertions read, so assert the population first.
  expect(outcomes.map(o => o.status)).toEqual(['built', 'built']);
  const results = outcomes.flatMap(o => (o.status === 'built' ? [o.result] : []));

  return [
    ...results.flatMap(r => bothChannelIssues(r)),
    ...allowUnusedIssues(ledger),
  ].filter(i => i.code === 'ALLOW_UNUSED');
}

describe('packageSkills - one allow-usage ledger across every skill in the run', () => {
  it('does not report an entry another skill in the same run matched as unused', async () => {
    const unused = await allowUnusedAcrossBatch();
    expect(unused.filter(i => i.field === BATCH_MATCHED_FIELD)).toEqual([]);
  });

  it('still reports an entry NO skill matched — once for the run, not once per skill', async () => {
    const unused = await allowUnusedAcrossBatch();
    expect(unused.filter(i => i.field === BATCH_DEAD_FIELD)).toHaveLength(1);
  });
});

// ============================================================================
// One skill's failure must not discard the batch
//
// `packageSkills` loops. A skill that fails by RETURNING a result with errors
// already degrades gracefully — the caller reports it per skill and the rest
// still build. A skill that failed by THROWING used to escape the loop and take
// every other skill's work with it: two failure paths through one contract,
// opposite behaviour. Measured on a 90-skill adopter, one filename collision
// discarded 89 successful builds and collapsed the report to one bare string.
//
// A filename collision no longer throws — it is a FILENAME_COLLISION issue on
// the ordinary channel, which is one fewer way to hit this. The containment is
// still load-bearing for every throw that remains, so this suite keeps testing
// it through one of those: an absent `files:` source.
// ============================================================================

/** Build three skills where the middle one throws: its `files:` source is absent. */
async function batchWithOneThrowingSkill() {
  const root = getTempDir();
  const twoDir = safePath.join(root, 'skills', 'two');
  await mkdir(twoDir, { recursive: true });
  const specs: SkillBuildSpec[] = [
    await batchSpec(root, 'one', '# One\n\nNothing to see.'),
    {
      skillPath: await writeSkillMd(twoDir, 'two', '# Two\n\nNothing to see.'),
      options: {
        outputPath: safePath.join(root, 'out', 'two'),
        files: [{ source: 'skills/two/never-written.txt', dest: 'never-written.txt' }],
      },
    },
    await batchSpec(root, 'three', '# Three\n\nNothing to see.'),
  ];
  return packageSkillsInRun(specs, root, createAllowUsageLedger());
}

describe('packageSkills - a skill that throws does not discard the batch', () => {
  it('still builds the skills either side of the failure', async () => {
    const outcomes = await batchWithOneThrowingSkill();
    expect(outcomes.map((o) => o.status)).toEqual(['built', 'failed', 'built']);
  });

  it('writes the surviving skills output instead of discarding it', async () => {
    const outcomes = await batchWithOneThrowingSkill();
    const built = outcomes.filter((o) => o.status === 'built');
    expect(built).toHaveLength(2);
    for (const outcome of built) {
      expect(existsSync(safePath.join(outcome.result.outputPath, 'SKILL.md'))).toBe(true);
    }
  });

  it('reports WHICH skill failed and why, rather than one bare string for the run', async () => {
    const outcomes = await batchWithOneThrowingSkill();
    const failed = outcomes.find((o) => o.status === 'failed');
    expect(failed?.skillPath).toContain('two');
    expect(failed?.error.message).toMatch(/does not exist/i);
    // The message names its owner — by declared NAME, which the outcome's
    // absolute `skillPath` (an internal identity, not a published one)
    // deliberately does not duplicate.
    expect(failed?.error.message).toContain("for skill 'two'");
  });
});

// ============================================================================
// generateTargetPath (pure) — naming strategies + stripPrefix tail-preserve
// ============================================================================

describe('generateTargetPath', () => {
  const BASE = '/proj';
  const NESTED = '/proj/kb/sec/topic.md';

  it('basename returns just the filename, ignoring base and stripPrefix', () => {
    expect(generateTargetPath(NESTED, BASE, 'basename')).toBe('topic.md');
    expect(generateTargetPath(NESTED, BASE, 'basename', 'kb')).toBe('topic.md');
  });

  it('preserve-path keeps the full relative path when no prefix is stripped', () => {
    expect(generateTargetPath(NESTED, BASE, PRESERVE_PATH)).toBe('kb/sec/topic.md');
  });

  it('preserve-path strips a matching prefix and preserves the tail', () => {
    expect(generateTargetPath(NESTED, BASE, PRESERVE_PATH, 'kb')).toBe('sec/topic.md');
  });

  it('preserve-path normalizes a trailing slash on the prefix', () => {
    expect(generateTargetPath(NESTED, BASE, PRESERVE_PATH, 'kb/')).toBe('sec/topic.md');
  });

  it('preserve-path normalizes backslash separators in the prefix', () => {
    expect(generateTargetPath(NESTED, BASE, PRESERVE_PATH, String.raw`kb\sec`)).toBe('topic.md');
  });

  it('preserve-path leaves the path unchanged when the prefix is absent', () => {
    expect(generateTargetPath(NESTED, BASE, PRESERVE_PATH, 'docs')).toBe('kb/sec/topic.md');
  });

  it('preserve-path strips a partial (non-slash-delimited) prefix match', () => {
    expect(generateTargetPath('/proj/kbextra/topic.md', BASE, PRESERVE_PATH, 'kb')).toBe('extra/topic.md');
  });

  it('resource-id flattens the relative path to a kebab-case filename', () => {
    expect(generateTargetPath(NESTED, BASE, RESOURCE_ID)).toBe('kb-sec-topic.md');
  });

  it('resource-id flattens after stripping the prefix', () => {
    expect(generateTargetPath(NESTED, BASE, RESOURCE_ID, 'kb')).toBe('sec-topic.md');
  });

  it('resource-id lowercases, replaces spaces/underscores, and preserves the extension case', () => {
    expect(generateTargetPath('/proj/My Folder/Sub_Topic.MD', BASE, RESOURCE_ID)).toBe('my-folder-sub-topic.MD');
  });

  it('resource-id collapses repeated hyphens and trims leading/trailing hyphens', () => {
    expect(generateTargetPath('/proj/__weird--name__.md', BASE, RESOURCE_ID)).toBe('weird-name.md');
  });
});

// ============================================================================
// findCommonAncestor (pure) — common-prefix computation + edge cases
// ============================================================================

describe('findCommonAncestor', () => {
  const fwd = (p: string) => toForwardSlash(p);
  // The inputs are POSIX-absolute literals; findCommonAncestor resolves them via
  // safePath.resolve, which on Windows prepends the current drive letter (D:/proj).
  // Anchor expectations on the same resolve so the assertions hold on both the
  // POSIX and windows-latest CI gates. exp() yields the resolved path; ROOT_SEG is
  // the filesystem-root segment ('' on POSIX, 'D:' on Windows).
  const exp = (p: string) => fwd(safePath.resolve(p));
  // Root segment = text before the first '/' of a resolved+normalized path:
  // '' on POSIX (resolve('/x') === '/x'), 'D:' on Windows (resolve === 'D:/x').
  const resolvedRoot = fwd(safePath.resolve('/x'));
  const ROOT_SEG = resolvedRoot.slice(0, resolvedRoot.indexOf('/'));

  it('returns the parent directory for a single file', () => {
    expect(fwd(findCommonAncestor(['/proj/docs/a.md']))).toBe('/proj/docs');
  });

  it('returns the shared ancestor for files in sibling directories', () => {
    expect(findCommonAncestor(['/proj/a/x.md', '/proj/b/y.md'])).toBe(exp('/proj'));
  });

  it('includes the shared directory when files live in the same directory', () => {
    expect(findCommonAncestor(['/proj/a/x.md', '/proj/a/y.md'])).toBe(exp('/proj/a'));
  });

  it('returns the filesystem root when files share no named ancestor', () => {
    expect(findCommonAncestor(['/aaa/x.md', '/bbb/y.md'])).toBe(ROOT_SEG);
  });
});

// ============================================================================
// getResourceSubdirForFile + synthesizeAssetId (pure)
// ============================================================================

describe('getResourceSubdirForFile', () => {
  it('routes by content type for the claude-code target', () => {
    expect(getResourceSubdirForFile('/x/guide.md', 'claude-code')).toBe('resources');
    expect(getResourceSubdirForFile('/x/logo.png', 'claude-code')).toBe('assets');
  });

  it('always routes to references/ for the claude-web target, ignoring extension', () => {
    expect(getResourceSubdirForFile('/x/logo.png', 'claude-web')).toBe('references');
    expect(getResourceSubdirForFile('/x/guide.md', 'claude-web')).toBe('references');
  });
});

describe('synthesizeAssetId', () => {
  it('prefixes the forward-slashed absolute path with asset::', () => {
    const id = synthesizeAssetId('/a/b/c.yaml');
    expect(id.startsWith('asset::')).toBe(true);
    // synthesizeAssetId resolves via safePath.resolve, which prepends the current
    // drive letter on Windows (asset::D:/a/b/c.yaml). Anchor on the same resolve.
    expect(id).toBe(`asset::${toForwardSlash(safePath.resolve('/a/b/c.yaml'))}`);
  });
});

describe('buildSyntheticAssetResource', () => {
  it('is never a duplicate of a real empty file nothing parses (.gitkeep)', () => {
    // The synthetic asset was not read, so its key must be one no bytes can produce:
    // a placeholder equal to the zero-byte key would group it with every real empty file.
    const root = safePath.resolve('/pkg');
    const synthetic = buildSyntheticAssetResource(safePath.resolve('/src/data.yaml'), safePath.join(root, 'data.yaml'));
    const gitkeep: ResourceMetadata = {
      ...synthetic,
      id: 'gitkeep',
      filePath: safePath.join(root, '.gitkeep'),
      contentKey: computeContentKey(new Uint8Array(), 'none'),
    };

    // Still a well-formed content key: the output registry's schema holds every key to that shape.
    expect(parseContentKey(synthetic.contentKey)).toBe(synthetic.contentKey);
    expect(ResourceRegistry.fromResources(root, [synthetic, gitkeep]).getDuplicates()).toEqual([]);
  });
});

// ============================================================================
// LINK_OUTSIDE_SKILL_DIR — the packager's own link receipt, so a lane with no
// pre-build source pass (a plugin-local skill) still honours a raised severity
// ============================================================================

const OUTSIDE_CODE = 'LINK_OUTSIDE_SKILL_DIR';

/** A skill in `<tmp>/skill/` linking `../shared.md`, packaged at `severity` (undefined = registry default). */
async function packOutsideLink(severity: 'error' | 'warning' | undefined) {
  const tmp = getTempDir();
  // The project root the packager bounds `LINK_OUTSIDE_PROJECT` by — without it the skill dir is the root.
  await writeFile(safePath.join(tmp, 'vibe-agent-toolkit.config.yaml'), '{}\n');
  await writeFile(safePath.join(tmp, 'shared.md'), '# Shared');
  const skillDir = safePath.join(tmp, 'skill');
  await mkdir(skillDir, { recursive: true });
  const sp = await writeSkillMd(skillDir, UNIT_SKILL_NAME, 'See [shared](../shared.md).');
  const result = await packWithOutput(sp, severity === undefined ? {} : { validation: { severity: { [OUTSIDE_CODE]: severity } } });
  return { result, issues: (result.postBuildIssues ?? []).filter(i => i.code === OUTSIDE_CODE) };
}

describe('packageSkill - LINK_OUTSIDE_SKILL_DIR receipt', () => {

  it.each([
    ['error', true],
    ['warning', false],
  ] as const)('emits it at %s (hasErrors %s) and still bundles the target', async (severity, hasErrors) => {
    const { result, issues } = await packOutsideLink(severity);

    expect(issues.map(i => i.severity)).toEqual([severity]);
    expect(toForwardSlash(issues[0]?.location ?? '')).toBe('skill/SKILL.md');
    expect(result.hasErrors).toBe(hasErrors);
    expect(result.files.dependencies.some(d => d.endsWith('shared.md'))).toBe(true);
  });

  it('emits nothing at the registry default', async () => {
    const { result, issues } = await packOutsideLink(undefined);

    expect(issues).toEqual([]);
    expect(result.hasErrors).toBe(false);
  });
});

/** What a batch writes: each spec's declared output, the run's one declaration of it. */
function batchOutputs(specs: readonly SkillBuildSpec[]): string[] {
  return specs.map(({ options }) => options.outputPath);
}

/** `packageSkills` over `specs` in a run of its own, writing each spec's output. */
function packageSkillsInRun(specs: SkillBuildSpec[], root: string, ledger: ReturnType<typeof createAllowUsageLedger>): Promise<SkillPackageOutcome[]> {
  return withSkillRegistries(root, (registries) => packageSkills(specs, root, ledger, { registries, outputs: batchOutputs(specs) }));
}
