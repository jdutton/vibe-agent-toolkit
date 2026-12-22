import nodeFs, { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { DeferredArtifacts } from '@vibe-agent-toolkit/resources';
import type { ResourceLink, ResourceMetadata, SkillFileEntry } from '@vibe-agent-toolkit/resources';
import { testContentKey } from '@vibe-agent-toolkit/resources/testing';
import { CRAWL_PASS_INSIDE, CRAWL_WALKER_GITIGNORE_ID, CRAWL_WALKER_ID, FS_FAULT_CODE, readWorkCounters, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { withPlaceKindSnapshot, createSymlink, mkdirSyncReal, symlinkCapability, withoutPlaceKindSnapshot } from '@vibe-agent-toolkit/utils/io';
import { __readCrawlTimingSnapshot, __setCrawlTimingForTest, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { walkerExclusionsToIssues } from '../src/validators/walker-to-issues.js';
import { walkLinkGraph, type ExcludeRule, type WalkableRegistry, type WalkLinkGraphOptions } from '../src/walk-link-graph.js';

import { setupTempDir } from './test-helpers.js';

// Mock isGitIgnored — default to false (not ignored), override in specific tests
vi.mock('@vibe-agent-toolkit/utils/git', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    isGitIgnored: vi.fn().mockReturnValue(false),
  };
});

// Import after mock setup so we get the mocked version
const { isGitIgnored } = await import('@vibe-agent-toolkit/utils/git');

// ============================================================================
// Constants
// ============================================================================

// Use path.resolve() so paths are platform-appropriate (drive letter on Windows)
const PROJECT_ROOT = safePath.resolve('/project');
const SKILL_ID = 'skill-md';
const SKILL_PATH = safePath.resolve('/project/SKILL.md');
const GUIDE_ID = 'guide-md';
const GUIDE_PATH = safePath.resolve('/project/docs/guide.md');
const GUIDE_HREF = './docs/guide.md';
const REF_ID = 'ref-md';
const REF_PATH = safePath.resolve('/project/docs/ref.md');
const DEEP_ID = 'deep-md';
const DEEP_PATH = safePath.resolve('/project/docs/deep.md');
const README_ID = 'readme-md';
const README_PATH = safePath.resolve('/project/docs/README.md');
const README_HREF = './docs/README.md';

// A well-formed content key for the mock resources
const MOCK_CONTENT_KEY = testContentKey('markdown', 'a');

// Exclude reason literals — avoid string duplication in assertions
const REASON_SKILL_DEFINITION = 'skill-definition';
const REASON_MISSING_TARGET = 'missing-target';
const REASON_AGENT_INSTRUCTION = 'agent-instruction-file';
const REASON_NON_ROUTABLE_SOURCE = 'non-routable-source';
const REASON_OUTSIDE_PROJECT = 'outside-project';
const REASON_PATTERN_MATCHED = 'pattern-matched';

/** Href whose target is never created on disk — the broken-link subject. */
const MISSING_HREF = './docs/gone.md';

// Deferred paths constants — used in "deferred files support" tests
const DEFERRED_DEST_REL = 'scripts/cli.mjs';
const DEFERRED_SRC_REL = 'dist/bin/cli.mjs';

// Filename literal used in the real-disk deferred test
const EXISTING_SOURCE_MJS = 'existing-source.mjs';

// ============================================================================
// Setup — temp dir for tests that need real on-disk files
// ============================================================================

const { getTempDir } = setupTempDir('walk-link-graph-test-');

/** The side of a fault in a tree the verb reads. */
const SOURCE_SIDE = (): 'source' => 'source';

// ============================================================================
// Module-scope helpers
// ============================================================================

/** Default deferred artifacts: one files: entry (source dist/bin/cli.mjs → dest scripts/cli.mjs). */
function makeDeferredArtifacts(): DeferredArtifacts {
  return DeferredArtifacts.from(
    [{ files: [{ source: DEFERRED_SRC_REL, dest: DEFERRED_DEST_REL }], skillDir: PROJECT_ROOT }],
    PROJECT_ROOT,
  );
}

/**
 * Build a DeferredArtifacts whose destPaths/sourcePaths are exactly the given
 * project-root-relative rel paths — used where a test wants to isolate one
 * side (e.g. dest-only) without the other side's placeholder entry
 * accidentally matching a real test link target.
 */
function makeDeferredArtifactsFromRelPaths(
  opts: { destPaths?: string[] | undefined; sourcePaths?: string[] | undefined; skillDir?: string; projectRoot?: string } = {},
): DeferredArtifacts {
  const skillDir = opts.skillDir ?? PROJECT_ROOT;
  const projectRoot = opts.projectRoot ?? PROJECT_ROOT;
  const files: SkillFileEntry[] = [
    ...(opts.destPaths ?? []).map((dest, i) => ({ dest, source: `__unused-source-${i}__` })),
    ...(opts.sourcePaths ?? []).map((source, i) => ({ dest: `__unused-dest-${i}__`, source })),
  ];
  return DeferredArtifacts.from([{ files, skillDir }], projectRoot);
}

/**
 * Walk a `SKILL.md → <one link>` graph rooted at a real on-disk temp dir.
 *
 * The single home for that walk-option block: every on-disk one-link fixture
 * varies only the link and whichever option it is pinning.
 */
function walkOnDiskLink(opts: {
  tmpDir: string;
  linkText: string;
  linkRel: string;
  overrides?: Partial<WalkLinkGraphOptions>;
}): ReturnType<typeof walkLinkGraph> {
  const skillPath = safePath.join(opts.tmpDir, 'SKILL.md');
  const skill = createMockResource(SKILL_ID, skillPath, [
    createLocalLink(opts.linkText, `./${opts.linkRel}`),
  ]);
  const registry = createMockRegistry([skill]);
  return walkLinkGraph(SKILL_ID, registry, {
    maxDepth: 5,
    excludeRules: [],
    ownOutputDir: undefined,
    faultSide: SOURCE_SIDE,
    projectRoot: opts.tmpDir,
    skillRootPath: skillPath,
    ...opts.overrides,
  });
}

/**
 * Walk a single skill→link graph rooted at a real on-disk temp dir, with the
 * given deferred dest/source sets. Shared by the on-disk deferred tests so the
 * deferred-artifacts block is written once.
 */
function walkOnDiskDeferred(opts: {
  tmpDir: string;
  linkText: string;
  linkRel: string;
  destPaths?: string[];
  sourcePaths?: string[];
}): ReturnType<typeof walkLinkGraph> {
  return walkOnDiskLink({
    tmpDir: opts.tmpDir,
    linkText: opts.linkText,
    linkRel: opts.linkRel,
    overrides: {
      deferredArtifacts: makeDeferredArtifactsFromRelPaths({
        destPaths: opts.destPaths,
        sourcePaths: opts.sourcePaths,
        skillDir: opts.tmpDir,
        projectRoot: opts.tmpDir,
      }),
    },
  });
}

/**
 * skill → docs/guide.md → docs/ref.md, with every file REALLY on disk under a
 * fresh temp root.
 *
 * The gitignore fixtures must be real. A `gitignored` exclusion is only
 * meaningful for a target that EXISTS — a path that isn't there is a broken
 * link, whatever the ignore oracle says about it. Fictional paths used to work
 * here only because the walker consulted the oracle before checking existence,
 * i.e. because of the very defect these tests now pin.
 */
function createOnDiskChain(): {
  root: string;
  skillPath: string;
  guidePath: string;
  refPath: string;
  registry: WalkableRegistry;
} {
  const root = getTempDir();
  const skillPath = safePath.resolve(root, 'SKILL.md');
  const guidePath = safePath.resolve(root, 'docs/guide.md');
  const refPath = safePath.resolve(root, 'docs/ref.md');
  mkdirSyncReal(dirname(guidePath), { recursive: true });
  writeFileSync(skillPath, '# Skill\n');
  writeFileSync(guidePath, '# Guide\n');
  writeFileSync(refPath, '# Ref\n');

  const skill = createMockResource(SKILL_ID, skillPath, [createLocalLink('guide', GUIDE_HREF, GUIDE_ID)]);
  const guide = createMockResource(GUIDE_ID, guidePath, [createLocalLink('ref', './ref.md', REF_ID)]);
  const ref = createMockResource(REF_ID, refPath);
  return { root, skillPath, guidePath, refPath, registry: createMockRegistry([skill, guide, ref]) };
}

/** Project-relative path of the on-disk agent-instruction file a `files:` entry may declare. */
const DECLARED_CLAUDE_REL = 'docs/CLAUDE.md';
const DECLARED_CLAUDE_ID = 'declared-claude-md';

/**
 * Write `docs/CLAUDE.md` for real and walk a link to it with the given `files:`
 * source declarations.
 *
 * A real on-disk fixture is mandatory here. A fictional path is `!existsSync`,
 * which makes `checkDeferred` classify it as a not-yet-built artifact BEFORE the
 * agent-instruction branch is reached — the rows would then pass without the
 * branch under test ever running.
 */
function walkDeclaredAgentInstruction(sources: string[]): ReturnType<typeof walkLinkGraph> {
  const tmpDir = getTempDir();
  const target = safePath.resolve(tmpDir, DECLARED_CLAUDE_REL);
  mkdirSyncReal(dirname(target), { recursive: true });
  writeFileSync(target, '# Repo guidance\n');

  const skillPath = safePath.resolve(tmpDir, 'SKILL.md');
  writeFileSync(skillPath, '# Skill\n');
  const skill = createMockResource(SKILL_ID, skillPath, [
    createLocalLink('guidance', `./${DECLARED_CLAUDE_REL}`, DECLARED_CLAUDE_ID),
  ]);
  const registry = createMockRegistry([skill, createMockResource(DECLARED_CLAUDE_ID, target)]);

  return walkLinkGraph(SKILL_ID, registry, {
    maxDepth: 5,
    excludeRules: [],
    ownOutputDir: undefined,
    faultSide: SOURCE_SIDE,
    projectRoot: tmpDir,
    skillRootPath: skillPath,
    deferredArtifacts: makeDeferredArtifactsFromRelPaths({
      sourcePaths: sources,
      skillDir: tmpDir,
      projectRoot: tmpDir,
    }),
  });
}

/**
 * Shared fixture for the materialized-and-gitignored dest pair: an on-disk,
 * gitignored `data/index.json`. Only whether deferredArtifacts covers it
 * (via destPaths) differs between the two tests that use it.
 */
function createGitignoredDestFixture(): { tmpDir: string; destRel: string } {
  const tmpDir = getTempDir();
  const destRel = 'data/index.json';
  const destFile = safePath.resolve(tmpDir, destRel);
  mkdirSyncReal(dirname(destFile), { recursive: true });
  writeFileSync(destFile, '{}\n');
  vi.mocked(isGitIgnored).mockImplementation((filePath: string) => filePath === destFile);
  return { tmpDir, destRel };
}

/**
 * Minimal {@link WalkLinkGraphOptions.gitTracker} stub. The walker only ever
 * calls `isIgnoredByActiveSet`, so a one-method object standing in for the real
 * tracker keeps the oracle observable without a git repo.
 */
function makeGitTrackerStub(
  isIgnoredByActiveSet: (filePath: string) => boolean,
): NonNullable<WalkLinkGraphOptions['gitTracker']> {
  return { isIgnoredByActiveSet } as unknown as NonNullable<WalkLinkGraphOptions['gitTracker']>;
}

/**
 * How many invocations the crawl-timing seam charged to one synthetic id.
 *
 * Throws with the rows that ARE present rather than returning `0`: a missing row
 * is the failure the timing suite exists to catch — the seam charging nothing —
 * and a `0` would flow into `toBe(0)`-shaped assertions that pass either way.
 *
 * @param contributorId - The synthetic id to read
 * @returns That row's call count
 */
function timedCalls(contributorId: string): number {
  const charged = __readCrawlTimingSnapshot().entries;
  const entry = charged.find((row) => row.contributorId === contributorId);
  if (entry === undefined) {
    const present = charged.map((row) => row.contributorId);
    throw new Error(
      `no crawl-timing row for '${contributorId}'; the seam charged: ` +
        `${present.join(', ') || '(nothing)'}`,
    );
  }
  return entry.calls;
}

/** Ids of the fan-in documents that all link the SAME gitignored target. */
const FAN_IN_LINKER_IDS = ['fan-in-a', 'fan-in-b', 'fan-in-c'];

/**
 * `SKILL.md → {a,b,c}.md → docs/shared.md`, every file really on disk, with
 * `docs/shared.md` the one path the caller's ignore oracle calls ignored.
 *
 * Three DISTINCT documents naming ONE target is the shape the gitignore memo
 * exists for: without it the oracle is asked three times, and on the lane with
 * no GitTracker each ask is a `git check-ignore` SPAWN.
 */
function createFanInGitignoredFixture(): {
  root: string;
  skillPath: string;
  sharedPath: string;
  registry: WalkableRegistry;
} {
  const root = getTempDir();
  const skillPath = safePath.resolve(root, 'SKILL.md');
  const sharedPath = safePath.resolve(root, 'docs/shared.md');
  mkdirSyncReal(dirname(sharedPath), { recursive: true });
  writeFileSync(skillPath, '# Skill\n');
  writeFileSync(sharedPath, '# Shared\n');

  const linkers = FAN_IN_LINKER_IDS.map((id) => {
    const linkerPath = safePath.resolve(root, `docs/${id}.md`);
    writeFileSync(linkerPath, '# Linker\n');
    return createMockResource(id, linkerPath, [createLocalLink('shared', './shared.md')]);
  });
  const skill = createMockResource(
    SKILL_ID,
    skillPath,
    FAN_IN_LINKER_IDS.map(id => createLocalLink(id, `./docs/${id}.md`, id)),
  );

  return { root, skillPath, sharedPath, registry: createMockRegistry([skill, ...linkers]) };
}

// ============================================================================
// Helpers — Resource & Registry Builders
// ============================================================================

function createMockResource(
  id: string,
  filePath: string,
  links: ResourceLink[] = [],
): ResourceMetadata {
  return {
    id,
    filePath,
    links,
    headings: [],
    sizeBytes: 100,
    estimatedTokenCount: 25,
    modifiedAt: new Date('2024-01-01'),
    contentKey: MOCK_CONTENT_KEY,
  };
}

function createLocalLink(text: string, href: string, resolvedId?: string): ResourceLink {
  return {
    text,
    href,
    type: 'local_file',
    line: 1,
    nodeType: 'link',
    ...(resolvedId === undefined ? {} : { resolvedId }),
  };
}

/** Fixture ids/paths for the non-routable-member rows. */
const HTML_ID = 'guide-html';
const HTML_REL = 'docs/guide.html';
const SVG_REL = 'assets/diagram.svg';

/**
 * Build `SKILL.md → docs/guide.html → assets/diagram.svg` with every file
 * really on disk, and `guide.html` present in the registry as a member.
 *
 * The SVG must exist for real: a missing target is classified as
 * `missing-target` before routability is ever consulted, so a fictional path
 * would make the row pass without the branch under test running.
 *
 * @param overrides - Walk options to override (e.g. a tighter `maxDepth`)
 * @returns The walk result plus the two on-disk paths the assertions name
 */
function walkThroughHtml(overrides?: Partial<WalkLinkGraphOptions>): {
  result: ReturnType<typeof walkLinkGraph>;
  htmlPath: string;
  svgPath: string;
} {
  const root = getTempDir();
  const skillPath = safePath.resolve(root, 'SKILL.md');
  const htmlPath = safePath.resolve(root, HTML_REL);
  const svgPath = safePath.resolve(root, SVG_REL);
  mkdirSyncReal(dirname(htmlPath), { recursive: true });
  mkdirSyncReal(dirname(svgPath), { recursive: true });
  writeFileSync(skillPath, '# Skill\n');
  writeFileSync(htmlPath, '<a href="../assets/diagram.svg">d</a>\n');
  writeFileSync(svgPath, '<svg/>\n');

  const skill = createMockResource(SKILL_ID, skillPath, [
    createLocalLink('guide', `./${HTML_REL}`, HTML_ID),
  ]);
  const html = createMockResource(HTML_ID, htmlPath, [
    createLocalLink('diagram', `../${SVG_REL}`),
  ]);
  const registry = createMockRegistry([skill, html]);

  const result = walkLinkGraph(SKILL_ID, registry, {
    maxDepth: 5,
    excludeRules: [],
    ownOutputDir: undefined,
    faultSide: SOURCE_SIDE,
    projectRoot: root,
    skillRootPath: skillPath,
    ...overrides,
  });
  return { result, htmlPath, svgPath };
}

function createMockRegistry(resources: ResourceMetadata[]): WalkableRegistry {
  const byId = new Map(resources.map(r => [r.id, r]));
  const byPath = new Map(resources.map(r => [r.filePath, r]));
  return {
    getResourceById: (id: string) => byId.get(id),
    getResource: (path: string) => byPath.get(path),
  };
}

function defaultOptions(overrides?: Partial<WalkLinkGraphOptions>): WalkLinkGraphOptions {
  return {
    maxDepth: 5,
    excludeRules: [],
    ownOutputDir: undefined,
    faultSide: SOURCE_SIDE,
    projectRoot: PROJECT_ROOT,
    skillRootPath: SKILL_PATH,
    ...overrides,
  };
}

// ============================================================================
// Helpers — Common Graph Topologies
// ============================================================================

/** skill → guide (basic 2-node) */
function createSkillGuideRegistry(
  guideLink: ResourceLink = createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
): WalkableRegistry {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [guideLink]);
  const guide = createMockResource(GUIDE_ID, GUIDE_PATH);
  return createMockRegistry([skill, guide]);
}

/** skill → guide → ref (3-node chain, optional extra links on ref) */
function createSkillGuideRefRegistry(refLinks: ResourceLink[] = []): WalkableRegistry {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
  ]);
  const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
    createLocalLink('ref', './ref.md', REF_ID),
  ]);
  const ref = createMockResource(REF_ID, REF_PATH, refLinks);
  return createMockRegistry([skill, guide, ref]);
}

/** skill → guide → deep (3-level depth chain) */
function createDepthChainRegistry(): WalkableRegistry {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
  ]);
  const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
    createLocalLink('deep', './deep.md', DEEP_ID),
  ]);
  const deep = createMockResource(DEEP_ID, DEEP_PATH);
  return createMockRegistry([skill, guide, deep]);
}

/**
 * skill → {guide, ref} AND guide → ref: ONE target, two routes, one of them a
 * hop deeper than the other.
 *
 * The shape `LINK_DROPPED_BY_DEPTH` used to get wrong. At `maxDepth: 1` the
 * direct edge bundles `ref`, and the edge out of `guide` is refused for depth —
 * so the finding said "this link was not bundled" about a file that is in the
 * bundle. A diamond is the minimum graph that can tell the two questions apart:
 * "was this OCCURRENCE followed?" (no) and "did the TARGET ship?" (yes).
 */
function createDiamondRegistry(): WalkableRegistry {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
    createLocalLink('ref', './docs/ref.md', REF_ID),
  ]);
  const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
    createLocalLink('ref', './ref.md', REF_ID),
  ]);
  const ref = createMockResource(REF_ID, REF_PATH);
  return createMockRegistry([skill, guide, ref]);
}

/** skill → README (navigation file scenario) */
function createReadmeRegistry(): WalkableRegistry {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('readme', README_HREF, README_ID),
  ]);
  const readme = createMockResource(README_ID, README_PATH);
  return createMockRegistry([skill, readme]);
}

/** skill → an agent-instruction file (CLAUDE.md / AGENTS.md / GEMINI.md) */
function createAgentInstructionRegistry(basename: string): WalkableRegistry {
  const id = `agent-instruction-${basename}`;
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('guidance', `./docs/${basename}`, id),
  ]);
  const target = createMockResource(id, safePath.resolve(`/project/docs/${basename}`));
  return createMockRegistry([skill, target]);
}

// ============================================================================
// Helpers — Walk & Assert
// ============================================================================

/** Walk from a lone skill (no other resources in registry) */
function walkSingleSkill(links: ResourceLink[], options?: Partial<WalkLinkGraphOptions>) {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, links);
  const registry = createMockRegistry([skill]);
  return walkLinkGraph(SKILL_ID, registry, defaultOptions(options));
}

/** Assert bundled resource IDs match expected (order-independent) */
function expectBundledIds(result: ReturnType<typeof walkLinkGraph>, expectedIds: string[]): void {
  expect(result.bundledResources).toHaveLength(expectedIds.length);
  const ids = result.bundledResources.map(r => r.id);
  for (const id of expectedIds) {
    expect(ids).toContain(id);
  }
}

/**
 * Assert a link to `docs/<basename>` is refused as an agent-instruction file:
 * nothing bundled, one exclusion with the agent-instruction reason, and — via the
 * live extraction front-end — exactly the `LINK_TO_AGENT_INSTRUCTION_FILE` the
 * author is meant to see. Both halves matter: a walker that stops refusing ships
 * the file AND goes silent, so asserting only "not bundled" would let the second
 * half regress unnoticed.
 */
function expectAgentInstructionRefused(
  basename: string,
  options?: Partial<WalkLinkGraphOptions>,
): void {
  const registry = createAgentInstructionRegistry(basename);
  const result = walkLinkGraph(SKILL_ID, registry, defaultOptions(options));

  expect(result.bundledResources).toHaveLength(0);
  expect(result.excludedReferences).toHaveLength(1);
  expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_AGENT_INSTRUCTION);
  expect(walkerExclusionsToIssues(result.excludedReferences, PROJECT_ROOT).map(i => i.code)).toEqual([
    'LINK_TO_AGENT_INSTRUCTION_FILE',
  ]);
}

/** Assert walk produced no bundled resources and no excluded references */
function expectEmptyWalkResult(result: ReturnType<typeof walkLinkGraph>): void {
  expect(result.bundledResources).toHaveLength(0);
  expect(result.excludedReferences).toHaveLength(0);
}

/**
 * Build a skill→child link graph and run walkLinkGraph with a single exclude
 * rule. Shared between exclude-pattern tests to avoid scenario duplication.
 */
function runExcludeScenario(args: {
  rule: ExcludeRule;
  childHref: string;
  childAbsPath: string;
  childId: string;
}): ReturnType<typeof walkLinkGraph> {
  const skill = createMockResource(SKILL_ID, SKILL_PATH, [
    createLocalLink('secret', args.childHref, args.childId),
  ]);
  const secret = createMockResource(args.childId, args.childAbsPath);
  const registry = createMockRegistry([skill, secret]);
  return walkLinkGraph(SKILL_ID, registry, defaultOptions({ excludeRules: [args.rule] }));
}

// ============================================================================
// Tests
// ============================================================================

afterEach(() => {
  vi.mocked(isGitIgnored).mockReturnValue(false);
});

/** A skill one directory level below `docs/`, so `../../docs/guide.md` leaves the skill dir. */
const NESTED_SKILL_PATH = safePath.resolve('/project/skills/demo/SKILL.md');
const NESTED_GUIDE_HREF = '../../docs/guide.md';
const LOCAL_ID = 'local-md';

/**
 * Walk `skills/demo/SKILL.md → [./local.md, ../../docs/guide.md, ../../../outside.md]`,
 * with `local.md` optionally linking on to the out-of-directory guide.
 */
function walkNestedSkill(opts: { localLinksGuide: boolean; maxDepth: number }): ReturnType<typeof walkLinkGraph> {
  const skillLinks = [
    createLocalLink('local', './local.md', LOCAL_ID),
    createLocalLink('escape', '../../../outside.md'),
  ];
  if (!opts.localLinksGuide) skillLinks.push(createLocalLink('guide', NESTED_GUIDE_HREF, GUIDE_ID));
  const skill = createMockResource(SKILL_ID, NESTED_SKILL_PATH, skillLinks);
  const local = createMockResource(LOCAL_ID, safePath.resolve('/project/skills/demo/local.md'),
    opts.localLinksGuide ? [createLocalLink('guide', NESTED_GUIDE_HREF, GUIDE_ID)] : []);
  const registry = createMockRegistry([skill, local, createMockResource(GUIDE_ID, GUIDE_PATH)]);
  return walkLinkGraph(SKILL_ID, registry, defaultOptions({ skillRootPath: NESTED_SKILL_PATH, maxDepth: opts.maxDepth }));
}

describe('walkLinkGraph: followed links leaving the skill directory', () => {
  it('records a followed link whose target ships from outside the skill directory, and only that one', () => {
    const result = walkNestedSkill({ localLinksGuide: false, maxDepth: 5 });

    expectBundledIds(result, [LOCAL_ID, GUIDE_ID]);
    expect(result.outsideSkillDirLinks.map(r => [r.path, r.sourcePath, r.linkHref])).toEqual([
      [GUIDE_PATH, NESTED_SKILL_PATH, NESTED_GUIDE_HREF],
    ]);
    // The project-root escape stays an exclusion and is NOT also a skill-dir record.
    expect(result.excludedReferences.map(r => r.excludeReason)).toEqual([REASON_OUTSIDE_PROJECT]);
  });

  it('does not record an out-of-directory edge whose target did not ship', () => {
    const result = walkNestedSkill({ localLinksGuide: true, maxDepth: 1 });

    expectBundledIds(result, [LOCAL_ID]);
    expect(result.outsideSkillDirLinks).toEqual([]);
  });

  it('records nothing for a skill whose links all stay inside its directory', () => {
    expect(walkLinkGraph(SKILL_ID, createSkillGuideRegistry(), defaultOptions()).outsideSkillDirLinks).toEqual([]);
  });
});

/** A skill linking `docs/guide.md` and, three times over two spellings, the unregistered `asset.png`. */
function plantedSkill(root: string): { registry: WalkableRegistry; skillPath: string } {
  const skillPath = safePath.resolve(root, 'SKILL.md');
  const guidePath = safePath.resolve(root, 'docs/guide.md');
  mkdirSyncReal(dirname(guidePath), { recursive: true });
  writeFileSync(skillPath, '# Skill\n');
  writeFileSync(guidePath, '# Guide\n');
  writeFileSync(safePath.resolve(root, 'asset.png'), 'png\n');
  // The asset is deliberately absent from the registry, so each link to it
  // reaches both the classifier and the not-in-registry existence check.
  // `../asset.png` from docs/ and `./asset.png` from the root resolve to the
  // same absolute path.
  const skill = createMockResource(SKILL_ID, skillPath, [
    createLocalLink('guide', './docs/guide.md', GUIDE_ID),
    createLocalLink('asset once', './asset.png'),
    createLocalLink('asset again', './asset.png'),
  ]);
  const guide = createMockResource(GUIDE_ID, guidePath, [
    createLocalLink('asset from docs', '../asset.png'),
  ]);
  return { registry: createMockRegistry([skill, guide]), skillPath };
}

/** `fs.lstat` and the kernel's followed `statSync` calls one walk of the planted skill costs. */
function walkCost(root: string, around: (walk: () => void) => void): { lstat: number; stat: number } {
  const { registry, skillPath } = plantedSkill(root);
  const walk = (): void => {
    walkLinkGraph(SKILL_ID, registry, { maxDepth: 5, excludeRules: [], projectRoot: root, skillRootPath: skillPath, ownOutputDir: undefined, faultSide: SOURCE_SIDE });
  };
  const stat = vi.spyOn(nodeFs, 'statSync');
  const before = readWorkCounters()['fs.lstat'];
  try {
    around(walk);
    return { lstat: readWorkCounters()['fs.lstat'] - before, stat: stat.mock.calls.length };
  } finally {
    stat.mockRestore();
  }
}

/** Walk a one-link skill whose project root the OS refuses to resolve, and return what it threw. */
function refusedRootWalk(faultSide: WalkLinkGraphOptions['faultSide']): { thrown: unknown; root: string } {
  const root = getTempDir();
  const session = installFaultFs({ within: root, faults: [{ op: 'realpath', path: (path) => path === root, errno: 'EACCES' }] });
  try {
    walkOnDiskLink({ tmpDir: root, linkText: 'guide', linkRel: 'guide.md', overrides: { faultSide } });
  } catch (error: unknown) {
    return { thrown: error, root };
  } finally {
    session.restore();
  }
  throw new Error('the walk did not throw');
}

describe('walkLinkGraph: a filesystem error out of the walk', () => {
  it.each(['source', 'destination'] as const)("is a classified fault on the caller's %s side", (side) => {
    const { thrown, root } = refusedRootWalk(() => side);
    expect(thrown).toMatchObject({
      code: FS_FAULT_CODE,
      side,
      errno: 'EACCES',
      path: root,
      action: `walk the links of ${safePath.join(root, 'SKILL.md')}`,
    });
  });

  it('asks for the side once when it throws, and never when it does not', () => {
    const faultSide = vi.fn(SOURCE_SIDE);
    // The refused walk first: a root that resolved once is never resolved again in this process.
    const { root } = refusedRootWalk(faultSide);
    expect(faultSide).toHaveBeenCalledTimes(1);
    walkOnDiskLink({ tmpDir: root, linkText: 'gone', linkRel: 'gone.md', overrides: { faultSide } });
    expect(faultSide).toHaveBeenCalledTimes(1);
  });

  it('leaves a defect as it was thrown', () => {
    const defect = new TypeError('a bug in the registry');
    const registry: WalkableRegistry = {
      getResourceById: () => {
        throw defect;
      },
      getResource: () => undefined,
    };
    expect(() => walkLinkGraph(SKILL_ID, registry, defaultOptions())).toThrow(defect);
  });
});

describe('walkLinkGraph', () => {
  describe('skill resource not found', () => {
    it('should return empty result when skill resource ID is not in registry', () => {
      const registry = createMockRegistry([]);
      const result = walkLinkGraph('nonexistent', registry, defaultOptions());

      expect(result.bundledResources).toHaveLength(0);
      expect(result.bundledAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(0);
      expect(result.maxBundledDepth).toBe(0);
    });
  });

  describe('basic graph walk', () => {
    it('should bundle directly linked markdown resources', () => {
      const registry = createSkillGuideRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID]);
      expect(result.maxBundledDepth).toBe(1);
    });

    it('should walk multi-level dependency chains', () => {
      const registry = createSkillGuideRefRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID, REF_ID]);
      expect(result.maxBundledDepth).toBe(2);
    });

    it('should skip non-local_file link types', () => {
      const result = walkSingleSkill([
        { text: 'external', href: 'https://example.com', type: 'external', line: 1, nodeType: 'link' },
        { text: 'section', href: '#heading', type: 'anchor', line: 2, nodeType: 'link' },
      ]);

      expectEmptyWalkResult(result);
    });
  });

  describe('depth limiting', () => {
    it('should exclude resources beyond maxDepth with depth-exceeded reason', () => {
      const registry = createDepthChainRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({ maxDepth: 1 }));

      expectBundledIds(result, [GUIDE_ID]);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('depth-exceeded');
      expect(result.excludedReferences[0]?.path).toBe(DEEP_PATH);
    });

    it('should bundle all levels when maxDepth is Infinity', () => {
      const registry = createDepthChainRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({ maxDepth: Infinity }));

      expectBundledIds(result, [GUIDE_ID, DEEP_ID]);
      expect(result.maxBundledDepth).toBe(2);
    });

    /**
     * `LINK_DROPPED_BY_DEPTH` answers "did the TARGET ship?", not "was THIS
     * occurrence followed?".
     *
     * The two diverge on any diamond, and a documentation corpus is nothing but
     * diamonds — the same reference cited from SKILL.md and from a page one hop
     * further in. Judging the occurrence made the finding's own message ("this
     * link was not bundled") false for a file sitting in `dist/`, which is the
     * worst shape a finding can take: it sends an author to raise
     * `linkFollowDepth` for a link that already works.
     *
     * Order-independent by construction, exactly as the `non-routable-source`
     * candidates are: the answer is taken against the FINAL bundle, so it cannot
     * depend on whether the walk met the shallow route or the deep one first.
     */
    it('does not report a depth-dropped occurrence whose target another route bundled', () => {
      const result = walkLinkGraph(SKILL_ID, createDiamondRegistry(), defaultOptions({ maxDepth: 1 }));

      expectBundledIds(result, [GUIDE_ID, REF_ID]);
      expect(result.excludedReferences).toEqual([]);
      expect(walkerExclusionsToIssues(result.excludedReferences, PROJECT_ROOT)).toEqual([]);
    });

    /**
     * The other direction, and the reason the fix above is a filter rather than
     * a deletion: a target NOTHING bundled is still reported. Without this row
     * the change could silence the code entirely and stay green.
     */
    it('still reports a depth-dropped occurrence when no route bundled the target', () => {
      const result = walkLinkGraph(SKILL_ID, createDepthChainRegistry(), defaultOptions({ maxDepth: 1 }));

      expect(walkerExclusionsToIssues(result.excludedReferences, PROJECT_ROOT).map(i => i.code)).toEqual([
        'LINK_DROPPED_BY_DEPTH',
      ]);
    });
  });

  describe('cycle detection', () => {
    it('should not revisit already-visited resources', () => {
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
      ]);
      // guide links back to skill (cycle)
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
        createLocalLink('skill', '../SKILL.md', SKILL_ID),
      ]);
      const registry = createMockRegistry([skill, guide]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      // guide is bundled, but skill is not re-bundled (it's the starting point)
      expectBundledIds(result, [GUIDE_ID]);
    });

    it('should handle mutual references between two resources', () => {
      const registry = createSkillGuideRefRegistry([
        createLocalLink('guide', '../guide.md', GUIDE_ID),
      ]);
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID, REF_ID]);
    });
  });

  describe('navigation file exclusion', () => {
    it('should exclude README.md when excludeNavigationFiles is true', () => {
      const registry = createReadmeRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({ excludeNavigationFiles: true }));

      expect(result.bundledResources).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('navigation-file');
    });

    it('should include README.md when excludeNavigationFiles is false', () => {
      const registry = createReadmeRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({ excludeNavigationFiles: false }));

      expectBundledIds(result, [README_ID]);
    });
  });

  describe('agent instruction file exclusion', () => {
    it.each(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md'])(
      'should exclude %s from the bundle',
      (basename) => {
        expectAgentInstructionRefused(basename);
      },
    );

    // A case-insensitive filesystem (APFS, NTFS) resolves `Claude.md` for the
    // `CLAUDE.md` lookup Claude Code performs, so a mis-cased file the walker
    // lets through is bundled AND loaded as live instructions exactly as the
    // shouted spelling would be. The walker is the lane that decides whether the
    // file travels at all; its two siblings — the plugin tree-copy and the
    // packaged-presence backstop — each carry their own mis-case guard, and
    // without this one an enumerate-the-spellings check reintroduces the whole
    // harm with the suite green.
    it.each([
      'Claude.md',
      'claude.md',
      'CLAUDE.MD',
      'Claude.local.md',
      'Agents.md',
      'agents.md',
      'Gemini.md',
    ])('refuses a link to %s whatever its case', (basename) => {
      expectAgentInstructionRefused(basename);
    });

    it('should exclude agent instruction files even when excludeNavigationFiles is false', () => {
      // These files are repo-internal guidance, not content at the wrong
      // granularity. The navigation-file opt-out must not reopen the door.
      expectAgentInstructionRefused('CLAUDE.md', { excludeNavigationFiles: false });
    });

    it('should not treat an ordinary doc with a similar name as agent instructions', () => {
      const registry = createAgentInstructionRegistry('CLAUDE-setup.md');
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, ['agent-instruction-CLAUDE-setup.md']);
    });

    // The precedence this pins: naming a file in `files:` is an unambiguous
    // instruction to ship it, so the link to it must be FOLLOWED (bundled through
    // the path map, which the entry re-points at the declared dest). Refusing the
    // link anyway is what made the code's own remedy unsatisfiable — the author
    // declared the file, it shipped, and the build still failed telling them to
    // declare it. A GLOB earns nothing here: it never named the file it caught.
    //
    // Real on-disk fixtures are mandatory. A fictional path is `!existsSync`, which
    // makes `checkDeferred` classify it as a not-yet-built artifact BEFORE the
    // agent-instruction branch is reached — the test would then pass without the
    // branch under test ever running.
    describe('explicit files: declaration', () => {
      it('bundles an agent-instruction file an EXPLICIT files: source names', () => {
        const result = walkDeclaredAgentInstruction([DECLARED_CLAUDE_REL]);

        expectBundledIds(result, [DECLARED_CLAUDE_ID]);
        expect(result.excludedReferences).toHaveLength(0);
      });

      it('still excludes an agent-instruction file only a files: GLOB caught', () => {
        // `docs/**/*` registers its STATIC BASE (`docs`) as the source path, so the
        // file is a prefix child of the declaration rather than the declaration.
        const result = walkDeclaredAgentInstruction(['docs/**/*']);

        expect(result.bundledResources).toHaveLength(0);
        expect(result.excludedReferences).toHaveLength(1);
        expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_AGENT_INSTRUCTION);
      });
    });
  });

  describe('pattern matching', () => {
    it('should exclude files matching exclude patterns', () => {
      const rule: ExcludeRule = { patterns: ['docs/private/**'] };
      const result = runExcludeScenario({
        rule,
        childHref: './docs/private/secret.md',
        childAbsPath: safePath.resolve('/project/docs/private/secret.md'),
        childId: 'private-md',
      });

      expect(result.bundledResources).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_PATTERN_MATCHED);
      expect(result.excludedReferences[0]?.matchedRule).toBe(rule);
    });

    // Regression guard: picomatch defaults silently exclude paths traversing
    // dotfile segments (.claude/, .worktrees/, .config/). Without dot:true on
    // the exclude matcher, rules like `**/private/**` never fire for links
    // under `.claude/...` and references aren't dropped from the bundle.
    it('should exclude files under dotfile-prefixed directories', () => {
      const result = runExcludeScenario({
        rule: { patterns: ['**/private/**'] },
        childHref: './.claude/private/secret.md',
        childAbsPath: safePath.resolve('/project/.claude/private/secret.md'),
        childId: 'private-dot-md',
      });

      expect(result.bundledResources).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_PATTERN_MATCHED);
    });
  });

  describe('link resolution fallbacks', () => {
    it('should resolve by path when resolvedId is undefined', () => {
      // No resolvedId — walkLinkGraph should fall back to getResource(targetPath)
      const registry = createSkillGuideRegistry(createLocalLink('guide', GUIDE_HREF));
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID]);
    });

    it('should record missing-target exclusion for links to files not in registry and not on disk', () => {
      const result = walkSingleSkill([
        createLocalLink('missing', './nonexistent.md', 'no-such-id'),
      ]);

      expect(result.bundledResources).toHaveLength(0);
      expect(result.bundledAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_MISSING_TARGET);
      expect(result.excludedReferences[0]?.path).toContain('nonexistent.md');
    });

    it('should skip links with empty href after anchor stripping', () => {
      // href is just an anchor but typed as local_file (edge case)
      const result = walkSingleSkill([createLocalLink('section', '#heading')]);

      expectEmptyWalkResult(result);
    });
  });

  describe('outside project boundary', () => {
    it('should exclude files outside the project root', () => {
      const result = walkSingleSkill([createLocalLink('external', '../outside/doc.md')]);

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_OUTSIDE_PROJECT);
    });

    // An absolute-path reference (RFC 3986 §4.2 — a leading `/`) resolves against
    // the PROJECT ROOT, which is what `resolveLocalHref` has always done for the
    // resources lane. The walker used to resolve every href with
    // `resolve(dirname(source), href)`, and `path.resolve` DISCARDS its base when
    // the second argument is absolute: `/docs/guide.md` came back as the
    // filesystem-root path `/docs/guide.md`, which is outside every project root
    // that is not `/`. Every root-absolute link in a walked file therefore became
    // a `LINK_OUTSIDE_PROJECT` error against a target that exists and is in the
    // registry. Measured on a real monorepo: 81 such errors, all false.
    it('resolves a root-absolute link against the project root, not the filesystem root', () => {
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', '/docs/guide.md', GUIDE_ID),
      ]);
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH);
      const registry = createMockRegistry([skill, guide]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expect(result.excludedReferences).toHaveLength(0);
      expectBundledIds(result, [GUIDE_ID]);
    });

    // The boundary must still hold for a root-absolute href: `/../escape.md`
    // resolves ABOVE the project root and must not be bundled just because the
    // resolver now honours the leading slash.
    it('still excludes a root-absolute link that escapes the project root', () => {
      const result = walkSingleSkill([createLocalLink('escape', '/../outside/doc.md')]);

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_OUTSIDE_PROJECT);
    });
  });

  describe('maxBundledDepth tracking', () => {
    it('should track depth across branches correctly', () => {
      // skill -> guide (depth 1) -> ref (depth 2)
      // skill -> ref2 (depth 1)
      const ref2Id = 'ref2-md';
      const ref2Path = safePath.resolve('/project/ref2.md');
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
        createLocalLink('ref2', './ref2.md', ref2Id),
      ]);
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
        createLocalLink('ref', './ref.md', REF_ID),
      ]);
      const ref = createMockResource(REF_ID, REF_PATH);
      const ref2 = createMockResource(ref2Id, ref2Path);
      const registry = createMockRegistry([skill, guide, ref, ref2]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID, REF_ID, ref2Id]);
      expect(result.maxBundledDepth).toBe(2);
    });
  });

  describe('cross-skill SKILL.md exclusion', () => {
    it('should exclude links to other SKILL.md files as skill-definition', () => {
      const otherSkillId = 'other-skill-md';
      const otherSkillPath = safePath.resolve('/project/other-skill/SKILL.md');
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
        createLocalLink('other skill', './other-skill/SKILL.md', otherSkillId),
      ]);
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH);
      const otherSkill = createMockResource(otherSkillId, otherSkillPath);
      const registry = createMockRegistry([skill, guide, otherSkill]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      // Guide should be bundled, other SKILL.md should NOT
      expectBundledIds(result, [GUIDE_ID]);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_SKILL_DEFINITION);
      expect(result.excludedReferences[0]?.path).toBe(otherSkillPath);
    });

    it('should exclude SKILL.md found via transitive link', () => {
      // skill -> guide -> other-skill/SKILL.md
      const otherSkillId = 'other-skill-md';
      const otherSkillPath = safePath.resolve('/project/other-skill/SKILL.md');
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
      ]);
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH, [
        createLocalLink('other skill', '../other-skill/SKILL.md', otherSkillId),
      ]);
      const otherSkill = createMockResource(otherSkillId, otherSkillPath);
      const registry = createMockRegistry([skill, guide, otherSkill]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID]);
      expect(result.excludedReferences.some(r => r.excludeReason === REASON_SKILL_DEFINITION)).toBe(true);
    });

    it('should not exclude non-SKILL.md files named similarly', () => {
      // Ensure files like "MY-SKILL.md" or "skills.md" are not caught
      const skillsDocId = 'skills-doc';
      const skillsDocPath = safePath.resolve('/project/docs/skills.md');
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('skills doc', './docs/skills.md', skillsDocId),
      ]);
      const skillsDoc = createMockResource(skillsDocId, skillsDocPath);
      const registry = createMockRegistry([skill, skillsDoc]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [skillsDocId]);
      expect(result.excludedReferences).toHaveLength(0);
    });

    it('should NOT emit skill-definition for a bundled doc linking back to the current skill\'s own SKILL.md', () => {
      // Mirrors the real adopter scenario:
      //   skill at /project/skills/repo-setup/SKILL.md
      //     links to ../../docs/platform-packages.md (bundled)
      //   that doc contains a back-link to ../../skills/repo-setup/SKILL.md
      //     (the same skill — NOT another skill)
      //
      // The walker should silently drop the self-link (already visited via cycle guard)
      // without producing a skill-definition exclusion, because it isn't a different
      // skill and bundling is not at risk — this is the skill itself.
      const ownSkillPath = safePath.resolve('/project/skills/repo-setup/SKILL.md');
      const docPath = safePath.resolve('/project/docs/platform-packages.md');
      const docId = 'platform-packages';

      const skill = createMockResource(SKILL_ID, ownSkillPath, [
        createLocalLink('platform packages', '../../docs/platform-packages.md', docId),
      ]);
      const doc = createMockResource(docId, docPath, [
        createLocalLink('repo-setup skill', '../skills/repo-setup/SKILL.md', SKILL_ID),
      ]);
      const registry = createMockRegistry([skill, doc]);

      const result = walkLinkGraph(
        SKILL_ID,
        registry,
        defaultOptions({ skillRootPath: ownSkillPath }),
      );

      // Doc bundled; no skill-definition exclusion for the self-link.
      expectBundledIds(result, [docId]);
      expect(
        result.excludedReferences.some(r => r.excludeReason === REASON_SKILL_DEFINITION),
      ).toBe(false);
    });
  });

  // ============================================================================
  // Gitignored file exclusion
  // ============================================================================

  describe('gitignored file exclusion', () => {
    it('should exclude gitignored markdown files with gitignored reason', () => {
      const { root, skillPath, guidePath, registry } = createOnDiskChain();
      vi.mocked(isGitIgnored).mockImplementation((filePath: string) => filePath === guidePath);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        projectRoot: root,
        skillRootPath: skillPath,
      }));

      expect(result.bundledResources).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('gitignored');
      expect(result.excludedReferences[0]?.path).toBe(guidePath);
      // The record carries the evidence the verdict engine gates on, so a
      // downstream front-end never has to assume existence.
      expect(result.excludedReferences[0]?.targetExists).toBe(true);
      // Verify projectRoot is passed as cwd so git checks ignore rules in the right directory
      expect(vi.mocked(isGitIgnored)).toHaveBeenCalledWith(guidePath, root);
    });

    it('should NOT exclude files that are not gitignored', () => {
      // isGitIgnored returns false by default (from mock setup)
      const registry = createSkillGuideRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expectBundledIds(result, [GUIDE_ID]);
      expect(result.excludedReferences).toHaveLength(0);
    });

    it('should exclude gitignored file found via transitive link', () => {
      // skill -> guide -> ref, where ref is gitignored
      const { root, skillPath, refPath, registry } = createOnDiskChain();
      vi.mocked(isGitIgnored).mockImplementation((filePath: string) => filePath === refPath);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        projectRoot: root,
        skillRootPath: skillPath,
      }));

      // Guide should be bundled, but ref should be excluded as gitignored
      expectBundledIds(result, [GUIDE_ID]);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('gitignored');
      expect(result.excludedReferences[0]?.path).toBe(refPath);
    });

    // ------------------------------------------------------------------
    // The ordering defect: ignore-before-existence names the wrong cause.
    // ------------------------------------------------------------------

    it('reports a MISSING target as missing-target even when the ignore oracle calls it ignored', () => {
      // Neither oracle can be trusted about a path that is not there.
      // GitTracker's active set holds only paths that DO exist, so a typo'd
      // link is trivially absent and therefore "ignored"; `git check-ignore`
      // answers from patterns, so a never-built `dist/out.js` is "ignored"
      // too. Asked before existence, either one renames every broken link to
      // LINK_TO_GITIGNORED_FILE — an accusation about a file that is not there.
      vi.mocked(isGitIgnored).mockReturnValue(true);

      const result = walkSingleSkill([createLocalLink('gone', MISSING_HREF)]);

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_MISSING_TARGET);
      expect(result.excludedReferences[0]?.targetExists).toBe(false);
    });

    it('does not consult the ignore oracle at all for a missing target', () => {
      // Stronger than the verdict: the oracle is not even asked. Keeps a future
      // refactor from reintroducing the question and papering over the answer.
      // (No clearMocks in the vitest config — call history is per-file, so
      // clear it explicitly rather than inheriting earlier tests' calls.)
      vi.mocked(isGitIgnored).mockClear().mockReturnValue(true);

      walkSingleSkill([createLocalLink('gone', MISSING_HREF)]);

      expect(vi.mocked(isGitIgnored)).not.toHaveBeenCalled();
    });

    it('never asks a GitTracker about a target that does not exist', () => {
      // The real-repo oracle. `vat audit` plumbs a pre-populated GitTracker
      // through, and its active set answers "ignored" for anything absent.
      const isIgnoredByActiveSet = vi.fn(() => true);

      const result = walkSingleSkill(
        [createLocalLink('gone', MISSING_HREF)],
        { gitTracker: makeGitTrackerStub(isIgnoredByActiveSet) },
      );

      expect(isIgnoredByActiveSet).not.toHaveBeenCalled();
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_MISSING_TARGET);
    });

    // ------------------------------------------------------------------
    // The oracle is asked ONCE per distinct target (the gitignoreFacts memo).
    // ------------------------------------------------------------------

    /**
     * The memo's ONLY observable. Every other gitignore test here asserts the
     * walk's verdict, and an always-miss memo returns identical verdicts — just
     * after N oracle calls instead of one. On the lane where no GitTracker is
     * plumbed through (`extract-skill`), each of those calls is a
     * `git check-ignore` SUBPROCESS, so the call count is the whole point.
     */
    it('asks the gitignore oracle once for a target three documents link', () => {
      const { root, skillPath, sharedPath, registry } = createFanInGitignoredFixture();
      const isIgnoredByActiveSet = vi.fn((filePath: string) => filePath === sharedPath);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        projectRoot: root,
        skillRootPath: skillPath,
        gitTracker: makeGitTrackerStub(isIgnoredByActiveSet),
      }));

      // All three links really did reach the cascade's last branch — otherwise
      // "asked once" would be satisfied by never asking at all.
      const gitignored = result.excludedReferences.filter(r => r.excludeReason === 'gitignored');
      expect(gitignored).toHaveLength(FAN_IN_LINKER_IDS.length);
      expect(gitignored.map(r => r.path)).toEqual(Array.from({ length: 3 }, () => sharedPath));

      // ...and the oracle answered for that path exactly once.
      const asksForShared = isIgnoredByActiveSet.mock.calls.filter(([p]) => p === sharedPath);
      expect(asksForShared).toHaveLength(1);
    });

    it('memoizes the NOT-ignored answer too, so a shared clean target is asked once', () => {
      // The memo stores false as readily as true (`cached !== undefined`). A
      // `if (cached)` regression would leave every clean target re-asked — the
      // common case, and invisible in any result-only assertion.
      const { root, skillPath, sharedPath, registry } = createFanInGitignoredFixture();
      const isIgnoredByActiveSet = vi.fn<(filePath: string) => boolean>(() => false);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        projectRoot: root,
        skillRootPath: skillPath,
        gitTracker: makeGitTrackerStub(isIgnoredByActiveSet),
      }));

      expect(result.excludedReferences).toHaveLength(0);
      expect(isIgnoredByActiveSet.mock.calls.filter(([p]) => p === sharedPath)).toHaveLength(1);
    });
  });

  // ============================================================================
  // Deferred files support
  // ============================================================================

  describe('deferred files support', () => {
    it.each([
      { label: 'dest', linkText: 'CLI', linkRel: DEFERRED_DEST_REL },
      { label: 'source', linkText: 'CLI src', linkRel: DEFERRED_SRC_REL },
    ])('$label missing on disk → deferred (in deferredAssets, absent from excludedReferences)', ({ linkText, linkRel }) => {
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink(linkText, `./${linkRel}`),
      ]);
      const registry = createMockRegistry([skill]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        deferredArtifacts: makeDeferredArtifacts(),
      }));

      expect(result.deferredAssets).toHaveLength(1);
      expect(result.deferredAssets[0]).toContain(linkRel);
      // Must NOT appear in excludedReferences
      expect(result.excludedReferences).toHaveLength(0);
    });

    it('source that EXISTS on disk (not in destPaths) → NOT deferred → bundled as normal asset', () => {
      // Create a real temp file to simulate a source that exists on disk (not a build artifact)
      const tmpDir = getTempDir();
      writeFileSync(safePath.join(tmpDir, EXISTING_SOURCE_MJS), '// existing source\n');

      // EXISTING_SOURCE_MJS is in sourcePaths, but the file EXISTS → must NOT defer
      const result = walkOnDiskDeferred({
        tmpDir,
        linkText: 'existing CLI src',
        linkRel: EXISTING_SOURCE_MJS,
        sourcePaths: [EXISTING_SOURCE_MJS],
      });

      // File exists on disk and is in sourcePaths → bundled as normal asset, NOT deferred
      expect(result.deferredAssets).toHaveLength(0);
      expect(result.bundledAssets).toHaveLength(1);
      expect(result.bundledAssets[0]).toContain(EXISTING_SOURCE_MJS);
      expect(result.excludedReferences).toHaveLength(0);
    });

    // Existence parity for the `checkDeferred` not-yet-exists path (carry-forward
    // #1): the destPaths branch must be guarded by !existsSync just like the
    // sourcePaths branch, same as before. But an EXISTING gitignored files:
    // target is the expected post-build state of a materialized artifact, not a
    // leak — the gitignore branch in checkExclusions carries its OWN,
    // unconditional exemption for deferredArtifacts-covered paths (existing or
    // not). See the negative-control test below for the uncovered case, which
    // must still report the leak.
    it('dest that EXISTS on disk and is gitignored, covered by deferredArtifacts → deferred (no gitignored exclusion)', () => {
      const { tmpDir, destRel } = createGitignoredDestFixture();

      const result = walkOnDiskDeferred({ tmpDir, linkText: 'index', linkRel: destRel, destPaths: [destRel] });

      expect(result.deferredAssets).toHaveLength(1);
      expect(result.deferredAssets[0]).toContain(destRel);
      expect(result.excludedReferences).toHaveLength(0);
    });

    // The gitignore exemption is DEST-only (it was once broader than the defect it
    // fixed): a files: SOURCE that EXISTS on disk and is gitignored must NOT be
    // exempted — only a DEST gets the "expected post-build state" exemption. A
    // source is a real file the author pointed at; the leak signal must survive.
    it('source (not dest) that EXISTS on disk and is gitignored, covered ONLY by sourcePaths → still excluded as gitignored', () => {
      const { tmpDir, destRel: srcRel } = createGitignoredDestFixture();

      const result = walkOnDiskDeferred({ tmpDir, linkText: 'index', linkRel: srcRel, sourcePaths: [srcRel] });

      expect(result.deferredAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('gitignored');
    });

    // Negative control: the exemption is scoped to deferredArtifacts-covered
    // paths only. An existing gitignored target that is NOT declared under
    // files: (even though a deferredArtifacts model is present, from an
    // unrelated files: entry) must still surface the leak signal.
    it('dest that EXISTS on disk and is gitignored but NOT covered by deferredArtifacts → still excluded as gitignored', () => {
      const { tmpDir, destRel } = createGitignoredDestFixture();

      // No destPaths/sourcePaths passed — deferredArtifacts is present but empty,
      // so it does not cover destRel.
      const result = walkOnDiskDeferred({ tmpDir, linkText: 'index', linkRel: destRel });

      expect(result.deferredAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('gitignored');
    });

    it('dest that EXISTS on disk as a directory → NOT deferred → excluded as directory-target', () => {
      const tmpDir = getTempDir();
      const destRel = 'assets';
      mkdirSyncReal(safePath.resolve(tmpDir, destRel), { recursive: true });

      const result = walkOnDiskDeferred({ tmpDir, linkText: 'assets', linkRel: destRel, destPaths: [destRel] });

      expect(result.deferredAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('directory-target');
    });

    it('no deferredArtifacts option → deferredAssets empty', () => {
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('guide', GUIDE_HREF, GUIDE_ID),
      ]);
      const guide = createMockResource(GUIDE_ID, GUIDE_PATH);
      const registry = createMockRegistry([skill, guide]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions());

      expect(result.deferredAssets).toEqual([]);
    });

    it('genuinely missing path not in either set → missing-target exclusion', () => {
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('missing', './nowhere/gone.txt'),
      ]);
      const registry = createMockRegistry([skill]);

      // deferredArtifacts provided but 'nowhere/gone.txt' is not in either set
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        deferredArtifacts: makeDeferredArtifacts(),
      }));

      expect(result.deferredAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_MISSING_TARGET);
    });

    // Glob prefix deferral constants
    const GLOB_DEST_DIR = 'packs';
    const GLOB_SRC_BASE = 'dist/packs';
    // Shared walk options: only the dest dir 'packs' is a deferred (glob) prefix.
    const DEST_ONLY_DEFERRED: Partial<WalkLinkGraphOptions> = {
      deferredArtifacts: makeDeferredArtifactsFromRelPaths({ destPaths: [GLOB_DEST_DIR] }),
    };

    // Glob dest-prefix deferral: a link to 'packs/ce/x.json' under a glob entry whose
    // dest dir is 'packs' must be treated as deferred when the dest doesn't exist on disk.
    it('glob dest-prefix: link under dest dir → deferred (absent build artifact)', () => {
      const result = walkSingleSkill(
        [createLocalLink('pack asset', `./${GLOB_DEST_DIR}/ce/x.json`)],
        DEST_ONLY_DEFERRED,
      );

      expect(result.deferredAssets).toHaveLength(1);
      expect(result.deferredAssets[0]).toContain(GLOB_DEST_DIR);
      expect(result.excludedReferences).toHaveLength(0);
    });

    // Glob source-base prefix deferral: a link to 'dist/packs/ce/x.json' under a glob
    // entry whose source static base is 'dist/packs' must be treated as deferred when
    // the file doesn't exist on disk.
    it('glob source-base prefix: link under source static base → deferred (absent build artifact)', () => {
      const result = walkSingleSkill(
        [createLocalLink('pack src', `./${GLOB_SRC_BASE}/ce/x.json`)],
        { deferredArtifacts: makeDeferredArtifactsFromRelPaths({ sourcePaths: [GLOB_SRC_BASE] }) },
      );

      expect(result.deferredAssets).toHaveLength(1);
      expect(result.deferredAssets[0]).toContain(GLOB_SRC_BASE);
      expect(result.excludedReferences).toHaveLength(0);
    });

    // The +/ guard: 'packsX/y.json' must NOT match a destPaths entry of 'packs'
    it('glob prefix +/ guard: sibling dir packsX does NOT match dest packs', () => {
      const result = walkSingleSkill(
        [createLocalLink('sibling', './packsX/y.json')],
        DEST_ONLY_DEFERRED,
      );

      // Not deferred — falls through to missing-target
      expect(result.deferredAssets).toHaveLength(0);
      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_MISSING_TARGET);
    });
  });

  // ==========================================================================
  // Routability — membership is not traversability
  // ==========================================================================

  /**
   * A non-markdown file may be a registry MEMBER (parsed, links known, so the
   * rewriter can reach it) without being ROUTABLE (a door the walker walks
   * through to enqueue its targets as bundle members). Before this, membership
   * implied traversability: any link target found by `getResourceById` was
   * queued and its own links walked. That made the packaging registry's
   * include set the de-facto routability policy, and the two production
   * registries disagreed — the validation view (`REGISTRY_INCLUDE`) includes HTML and so
   * routed through it, while the packager's markdown-only registry did not.
   */
  describe('non-routable members', () => {
    it('bundles an HTML member so the rewriter can reach it', () => {
      const { result, htmlPath } = walkThroughHtml();

      expect(result.bundledResources.map(r => r.filePath)).toContain(htmlPath);
    });

    it('does NOT follow links out of an HTML member', () => {
      const { result, svgPath } = walkThroughHtml();

      expect(result.bundledAssets).not.toContain(toForwardSlash(svgPath));
      expect(result.bundledResources.map(r => r.filePath)).not.toContain(svgPath);
    });

    it('reports the unfollowed link instead of dropping it silently', () => {
      const { result, htmlPath, svgPath } = walkThroughHtml();

      const unfollowed = result.excludedReferences.filter(
        r => r.excludeReason === REASON_NON_ROUTABLE_SOURCE,
      );
      expect(unfollowed).toHaveLength(1);
      // Anchored to the file CONTAINING the link, not the target.
      expect(unfollowed[0]?.sourcePath).toBe(htmlPath);
      expect(unfollowed[0]?.path).toBe(svgPath);
      expect(unfollowed[0]?.targetExists).toBe(true);
      expect(unfollowed[0]?.bundled).toBe(false);
    });

    it('surfaces the unfollowed link as LINK_FROM_NON_ROUTABLE_FILE', () => {
      const { result } = walkThroughHtml();

      const issues = walkerExclusionsToIssues(result.excludedReferences, PROJECT_ROOT);
      expect(issues.map(i => i.code)).toContain('LINK_FROM_NON_ROUTABLE_FILE');
    });

    /**
     * A non-routable member is bundled for the same reason a plain asset is —
     * it is a leaf the skill references. Assets bypass `maxDepth`, so a member
     * that behaves as a leaf must too; otherwise adding HTML to the registry
     * would silently DROP HTML files that a markdown-only registry bundled.
     */
    it('bypasses the depth limit, as a plain asset does', () => {
      const { result, htmlPath } = walkThroughHtml({ maxDepth: 0 });

      expect(result.bundledResources.map(r => r.filePath)).toContain(htmlPath);
      expect(
        result.excludedReferences.some(r => r.excludeReason === 'depth-exceeded'),
      ).toBe(false);
    });
  });

  describe('path-attribute probing (pass 1′)', () => {


    /**
     * Inside a run, every link target's components are read once, by the run's
     * place-kind snapshot, however many links and probe sites name them; the
     * kernel is never asked to stat a target, the walk of its chain is the answer.
     */
    it('reads each component of the targets once in a run, and never stats a target', () => {
      const root = getTempDir();
      // docs, docs/guide.md, asset.png.
      expect(walkCost(root, (walk) => withPlaceKindSnapshot(root, walk))).toEqual({ lstat: 3, stat: 0 });
    });

    /**
     * Outside a run — and inside one that writes, which walks afresh — the walk
     * is its own snapshot: it writes nothing while it runs, so each component is
     * read once per walk, as in a run.
     */
    it('reads each component once per walk outside a run, and inside a run that writes', () => {
      const root = getTempDir();
      expect(walkCost(root, (walk) => walk())).toEqual({ lstat: 3, stat: 0 });
      // Another walk of the same tree reads it again: nothing outlives the walk.
      expect(walkCost(root, (walk) => withoutPlaceKindSnapshot(walk))).toEqual({ lstat: 3, stat: 0 });
    });

    /** Two walks in one run share the run's snapshot: the second reads nothing. */
    it('shares the run\'s snapshot across walks', () => {
      const root = getTempDir();
      expect(walkCost(root, (walk) => withPlaceKindSnapshot(root, () => {
        walk();
        walk();
      })).lstat).toBe(3);
    });

    /**
     * A target outside the project is walked whole, from its own root: the run's snapshot keeps
     * nothing there, so the walk keeps those components itself, for its own (synchronous,
     * write-free) duration. A second link to the same outside target costs no `lstat`.
     */
    it.each([
      ['outside a run', (_root: string, walk: () => void) => walk()],
      ['inside a read-only run', (root: string, walk: () => void) => withPlaceKindSnapshot(root, walk)],
    ] as const)('reads an outside target\'s components once per walk, %s', (_where, around) => {
      const base = getTempDir();
      const root = safePath.join(base, 'project');
      mkdirSyncReal(root);
      const skillPath = safePath.join(root, 'SKILL.md');
      writeFileSync(skillPath, '# Skill\n');
      writeFileSync(safePath.join(base, 'outside.md'), '# Outside\n');
      const costOf = (links: number): number => {
        const skill = createMockResource(SKILL_ID, skillPath, Array.from({ length: links }, (_, at) => createLocalLink(`outside ${at.toString()}`, '../outside.md')));
        const registry = createMockRegistry([skill]);
        const before = readWorkCounters()['fs.lstat'];
        around(root, () => {
          walkLinkGraph(SKILL_ID, registry, { maxDepth: 5, excludeRules: [], projectRoot: root, skillRootPath: skillPath, ownOutputDir: undefined, faultSide: SOURCE_SIDE });
        });
        return readWorkCounters()['fs.lstat'] - before;
      };
      const once = costOf(1);
      expect(once).toBeGreaterThan(0);
      expect(costOf(2)).toBe(once);
    });

    /**
     * A target that `existsSync` finds but `statSync` cannot answer for used to
     * VANISH: the classifier returned `{ kind: 'skipped' }`, so the link was
     * neither bundled, nor excluded, nor reported — the report simply had one
     * fewer edge in it than the corpus did.
     *
     * The resources lane has always turned this identical read failure into a
     * `RESOURCE_UNREADABLE` finding. This lane now reports it too, so the two
     * lanes no longer disagree about the same unreadable file.
     */
    it('reports a present-but-unstattable target instead of dropping the link', () => {
      const tmpDir = getTempDir();
      const targetRel = 'docs/unreadable.md';
      const target = safePath.resolve(tmpDir, targetRel);
      mkdirSyncReal(dirname(target), { recursive: true });
      writeFileSync(target, '# Unreadable\n');

      // The OS refuses the target's own `lstat`: present (its directory lists it), with no answer.
      const session = installFaultFs({ within: tmpDir, faults: [{ op: 'lstat', path: (path) => path === target, errno: 'EACCES' }] });
      let result: ReturnType<typeof walkLinkGraph>;
      try {
        result = walkOnDiskLink({ tmpDir, linkText: 'unreadable', linkRel: targetRel });
      } finally {
        session.restore();
      }

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('unreadable-target');
      // ...and it must survive translation, not be recorded and then dropped by
      // the issue front-end — which is where the silence used to be replaced by
      // a second, quieter silence.
      const issues = walkerExclusionsToIssues(result.excludedReferences, tmpDir);
      expect(issues.map(i => i.code)).toEqual(['LINK_TARGET_UNREADABLE']);
    });

    // The walk's OWN probe (none injected) reads a target's link chain before the kernel follows
    // it: an `lstat` the OS refuses on the way is that target's fault — reported, never "absent",
    // and the kernel is never asked to follow the link.
    it('reports a linked target whose chain the OS refused, without asking the kernel to follow it', ({ skip }) => {
      const cap = symlinkCapability() ?? skip();
      const tmpDir = getTempDir();
      writeFileSync(safePath.join(tmpDir, 'real.md'), '# Real\n');
      mkdirSyncReal(safePath.join(tmpDir, 'refs'), { recursive: true });
      const link = safePath.join(tmpDir, 'refs', 'a.md');
      createSymlink(cap, '../real.md', link, 'file');

      const session = installFaultFs({ within: tmpDir, faults: [{ op: 'lstat', path: (path) => path === link, errno: 'EACCES' }] });
      let result: ReturnType<typeof walkLinkGraph>;
      try {
        result = walkOnDiskLink({ tmpDir, linkText: 'a', linkRel: 'refs/a.md' });
      } finally {
        session.restore();
      }

      expect(result.excludedReferences.map(r => r.excludeReason)).toEqual(['unreadable-target']);
      expect(session.calls.filter(c => c.op === 'stat' && c.path === toForwardSlash(link))).toEqual([]);
    });

    // Windows only: the walk reads link text by the HOST's rules, and POSIX reads `//host/share` as a
    // local absolute path (it resolves to nothing there). Under win32 it is a UNC path, the SMB leak.
    it.skipIf(process.platform !== 'win32')('reports a linked target whose link text names a network path, and never follows it', ({ skip }) => {
      const cap = symlinkCapability() ?? skip();
      const tmpDir = getTempDir();
      mkdirSyncReal(safePath.join(tmpDir, 'refs'), { recursive: true });
      const link = safePath.join(tmpDir, 'refs', 'a.md');
      createSymlink(cap, '//evil-host/share/a.md', link, 'file');

      const session = installFaultFs({ within: tmpDir });
      let result: ReturnType<typeof walkLinkGraph>;
      try {
        result = walkOnDiskLink({ tmpDir, linkText: 'a', linkRel: 'refs/a.md' });
      } finally {
        session.restore();
      }

      // Refused, not "missing": a network text is never handed to the kernel.
      expect(result.excludedReferences.map(r => r.excludeReason)).toEqual(['unreadable-target']);
      expect(session.calls.filter(c => c.op === 'stat' && c.path === toForwardSlash(link))).toEqual([]);
    });

    it('builds its own probe when the caller supplies none', () => {
      // The default path must still work: no caller in production injects one.
      const result = walkLinkGraph(SKILL_ID, createSkillGuideRegistry(), defaultOptions());

      expect(result.bundledResources.map(r => r.id)).toContain(GUIDE_ID);
    });
  });

  /**
   * The exclusion cascade is FIRST-MATCH-WINS, and the order is the behaviour —
   * not an implementation detail of how the branches happen to be stacked.
   *
   * Each row below builds a target that satisfies TWO discriminators at once and
   * pins which one reports it. Nothing else in this suite can catch a reordering:
   * every other exclusion test constructs a target that matches exactly one
   * branch, so shuffling the cascade leaves the whole file green while the
   * author-facing reason silently changes.
   */
  describe('exclusion cascade ordering (first match wins)', () => {
    it('reports a directory that is ALSO pattern-matched as directory-target', () => {
      const tmpDir = getTempDir();
      const dirRel = 'assets';
      mkdirSyncReal(safePath.resolve(tmpDir, dirRel), { recursive: true });

      const result = walkOnDiskLink({
        tmpDir,
        linkText: 'assets',
        linkRel: dirRel,
        overrides: { excludeRules: [{ patterns: [dirRel, `${dirRel}/**`] }] },
      });

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('directory-target');
      // A pattern-matched verdict would also carry the rule; directory-target must not.
      expect(result.excludedReferences[0]?.matchedRule).toBeUndefined();
    });

    it('reports a README ABOVE the project root as outside-project, not navigation-file', () => {
      const result = walkSingleSkill(
        [createLocalLink('external readme', '../outside/README.md')],
        { excludeNavigationFiles: true },
      );

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_OUTSIDE_PROJECT);
    });

    it('reports a pattern-matched README as navigation-file, not pattern-matched', () => {
      const registry = createReadmeRegistry();
      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        excludeNavigationFiles: true,
        excludeRules: [{ patterns: ['docs/**'] }],
      }));

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe('navigation-file');
      expect(result.excludedReferences[0]?.matchedRule).toBeUndefined();
    });

    it('reports a pattern-matched cross-skill SKILL.md as skill-definition', () => {
      const vendorSkillId = 'vendor-skill-md';
      const skill = createMockResource(SKILL_ID, SKILL_PATH, [
        createLocalLink('vendor', './vendor/SKILL.md', vendorSkillId),
      ]);
      const vendorSkill = createMockResource(vendorSkillId, safePath.resolve('/project/vendor/SKILL.md'));
      const registry = createMockRegistry([skill, vendorSkill]);

      const result = walkLinkGraph(SKILL_ID, registry, defaultOptions({
        excludeRules: [{ patterns: ['vendor/**'] }],
      }));

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_SKILL_DEFINITION);
    });

    // ⭐ The gitignore adjacency is the one that MATTERS most, because it is the
    // only cascade boundary the pass-1′ restructure actually relocated: the
    // first seven discriminators stayed inside one function as statement order,
    // while gitignore moved out to `classifyGitignored` and is now sequenced by
    // a `??` expression. Swapping those two operands leaves every OTHER test in
    // this file green — verified by executing that mutant — because each of them
    // builds a target that matches exactly one branch. This is the fixture that
    // makes the boundary falsifiable.
    it('reports a target that is BOTH gitignored and pattern-matched as pattern-matched', () => {
      const tmpDir = getTempDir();
      const ignoredRel = 'docs/secret.md';
      const ignoredPath = safePath.resolve(tmpDir, ignoredRel);
      mkdirSyncReal(dirname(ignoredPath), { recursive: true });
      writeFileSync(ignoredPath, '# Secret\n');

      const result = walkOnDiskLink({
        tmpDir,
        linkText: 'secret',
        linkRel: ignoredRel,
        overrides: {
          excludeRules: [{ patterns: ['docs/**'] }],
          // Ignored by the oracle AND matched by the rule: the earlier branch
          // (pattern) must win, so `gitignored` must never be the reason.
          gitTracker: makeGitTrackerStub(() => true),
        },
      });

      expect(result.excludedReferences).toHaveLength(1);
      expect(result.excludedReferences[0]?.excludeReason).toBe(REASON_PATTERN_MATCHED);
      // A pattern verdict carries its rule; the gitignore verdict never does.
      expect(result.excludedReferences[0]?.matchedRule).toBeDefined();
    });
  });

  /**
   * The crawl-timing seam, from the walker's side.
   *
   * This walker is not a projection contributor, so the merge driver never sees
   * it and it records under synthetic ids in a `crawl` stratum of its own. The
   * point of putting it in the SAME dump as the closure contributor's rows is
   * that the two crawlers become comparable — which is impossible today, and is
   * the decision the flip is waiting on.
   *
   * Every assertion below is a call count produced by real work, for the reason
   * `crawl-timing.test.ts` states: an assertion over a hand-built entry passes
   * with the instrumentation deleted.
   */
  describe('crawl timing', () => {
    afterEach(() => {
      // Module-level state shared with every other suite in this process.
      __setCrawlTimingForTest(null);
    });

    it('charges nothing when the seam is off', () => {
      const { registry } = createOnDiskChain();
      walkLinkGraph(SKILL_ID, registry, {
        maxDepth: 5,
        excludeRules: [],
        projectRoot: PROJECT_ROOT,
        skillRootPath: SKILL_PATH,
        ownOutputDir: undefined,
        faultSide: SOURCE_SIDE,
      });

      expect(__readCrawlTimingSnapshot().entries).toEqual([]);
    });

    it('charges one walk per walkLinkGraph call, under the crawl stratum', () => {
      __setCrawlTimingForTest(getTempDir());
      const { root, skillPath, registry } = createOnDiskChain();
      const options: WalkLinkGraphOptions = {
        maxDepth: 5,
        excludeRules: [],
        projectRoot: root,
        skillRootPath: skillPath,
        ownOutputDir: undefined,
        faultSide: SOURCE_SIDE,
      };

      walkLinkGraph(SKILL_ID, registry, options);
      walkLinkGraph(SKILL_ID, registry, options);

      expect(timedCalls(CRAWL_WALKER_ID)).toBe(2);
      const walkRow = __readCrawlTimingSnapshot().entries.find(
        (row) => row.contributorId === CRAWL_WALKER_ID,
      );
      // Not `base` and not `closure`: the driver never runs this, so a row that
      // claimed one of its strata would put the incumbent walker inside the
      // projection's accounting and make the two crawlers look like one.
      expect(walkRow?.stratum).toBe('crawl');
      expect(walkRow?.pass).toBe(CRAWL_PASS_INSIDE);
    });

    it('charges the walk even when the skill id resolves to nothing', () => {
      __setCrawlTimingForTest(getTempDir());
      const { registry } = createOnDiskChain();

      walkLinkGraph('no-such-resource', registry, {
        maxDepth: 5,
        excludeRules: [],
        projectRoot: PROJECT_ROOT,
        skillRootPath: SKILL_PATH,
        ownOutputDir: undefined,
        faultSide: SOURCE_SIDE,
      });

      // The early return is a real (cheap) call. A bracket repeated at each
      // `return` rather than placed in a `finally` is one a later edit drops.
      expect(timedCalls(CRAWL_WALKER_ID)).toBe(1);
    });

    it('charges the gitignore oracle per READ, not per ask', () => {
      __setCrawlTimingForTest(getTempDir());
      const { root, skillPath, registry } = createOnDiskChain();
      let asked = 0;

      walkLinkGraph(SKILL_ID, registry, {
        maxDepth: 5,
        excludeRules: [],
        projectRoot: root,
        skillRootPath: skillPath,
        ownOutputDir: undefined,
        faultSide: SOURCE_SIDE,
        gitTracker: makeGitTrackerStub(() => {
          asked += 1;
          return false;
        }),
      });

      // The chain has two existing, non-excluded targets, so the cascade reaches
      // its last branch twice — and the memo means each is asked of the oracle
      // once. The row must equal the oracle reads the stub actually served: an
      // instrument that counted memo hits would report a number no `git
      // check-ignore` spawn corresponds to.
      expect(asked).toBeGreaterThan(0);
      expect(timedCalls(CRAWL_WALKER_GITIGNORE_ID)).toBe(asked);
    });

    it('keeps the walk and its gitignore oracle in separate rows', () => {
      __setCrawlTimingForTest(getTempDir());
      const { root, skillPath, registry } = createOnDiskChain();

      walkLinkGraph(SKILL_ID, registry, {
        maxDepth: 5,
        excludeRules: [],
        projectRoot: root,
        skillRootPath: skillPath,
        ownOutputDir: undefined,
        faultSide: SOURCE_SIDE,
        gitTracker: makeGitTrackerStub(() => false),
      });

      // One walk, several oracle reads. Pooling them would hide the one cost
      // that can spawn a subprocess inside the one that cannot.
      expect(timedCalls(CRAWL_WALKER_ID)).toBe(1);
      expect(timedCalls(CRAWL_WALKER_GITIGNORE_ID)).toBeGreaterThan(1);
    });
  });
});
