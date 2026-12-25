import * as fs from 'node:fs';
import * as path from 'node:path';

import { NO_GIT_MEMBERS, ParseCache, ParseDispatcher, type ParseRoute, RunContentCache } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, createSymlink, mkdirSyncReal, type SymlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { registerScratchTmpdir, setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { z } from 'zod';

import { packageSkill, packageSkillInto, type PackageSkillOptions, type PackageSkillResult } from '../src/skill-packager.js';
import type { SkillTextRun } from '../src/skill-text-lane.js';
import {
  type PackagingValidationResult,
  type SkillPackagingConfig,
  type SkillValidationSharedContext,
  validateSkillForPackaging,
} from '../src/validators/packaging-validator.js';
import { withSkillRegistries } from '../src/validators/run-skill-registries.js';
import { validateSkill } from '../src/validators/skill-validator.js';
import type { LinkedFileValidationResult, ValidationResult } from '../src/validators/types.js';
import type * as WalkModule from '../src/walk-link-graph.js';
import { walkLinkGraph } from '../src/walk-link-graph.js';

/**
 * Setup temporary directory for tests
 * Automatically creates and cleans up temp dir before/after each test
 */
/**
 * One parse route for a whole test file: a one-thread dispatcher over a
 * DISABLED cache, shut down after the file. Every parse runs in the bounded
 * worker, as shipped code's does, and no test reads another's cache entry.
 *
 * @returns The route to pass wherever a `ParseRoute` is taken
 */
/**
 * Validate one SKILL.md source-side with no validation overrides, through a
 * stored-document source the test supplies (a fake store, or none).
 */
export function validateSkillThrough(
  skillPath: string,
  locationRoot: string,
  source: SkillTextRun['source'],
  route: RunParseRoute,
): ReturnType<typeof validateSkill> {
  return validateSkill({
    skillPath,
    locationRoot,
    validation: {},
    resourcesValidation: {},
    side: 'source', unreadable: 'refuse',
    run: { source, dispatcher: route.dispatcher, crawlOnce: (_key, crawl) => crawl() },
  });
}

/** A parse route that carries a run's dispatcher, as {@link setupParseRoute} builds. */
export type RunParseRoute = ParseRoute & { dispatcher: ParseDispatcher };

export function setupParseRoute(): RunParseRoute {
  // A run's dispatcher: it carries the run's one content reader, as a production run's does.
  const dispatcher = new ParseDispatcher(new ParseCache({ enabled: false }), { size: 1, content: new RunContentCache(NO_GIT_MEMBERS) });
  afterAll(() => dispatcher.shutdown());
  return { dispatcher };
}

/**
 * Package `skillPath` IN PLACE into `options.outputPath`: written whether or not its post-build
 * checks pass, for a test that inspects what the packager wrote. `packageSkill` lands only a
 * package that passed its own checks, so a test of what a failing package holds asks this.
 *
 * @param skillPath - The SKILL.md
 * @param options - Packaging options; `outputPath` is where the bundle is written
 */
export function packageInPlace(
  skillPath: string,
  options: Omit<TestPackageSkillOptions, 'replaceExistingOutput' | 'dryRun'> & { outputPath: string },
): Promise<PackageSkillResult> {
  return withSkillRegistries(path.dirname(skillPath), async (registries) =>
    (await packageSkillInto(skillPath, options.outputPath, { ...options, registries }, [])).result);
}

/** Packaging options as a test states them: the run's `registries` are the helper's. */
export type TestPackageSkillOptions = Omit<PackageSkillOptions, 'registries'>;

/**
 * `packageSkill` in a run of its own: the skill registries a library caller outside a verb
 * holds (`withSkillRegistries`), homed on the skill's directory.
 *
 * @param skillPath - The SKILL.md
 * @param options - Packaging options, without `registries`
 * @returns The package result
 */
export function packageSkillInRun(skillPath: string, options: TestPackageSkillOptions): Promise<PackageSkillResult> {
  return withSkillRegistries(path.dirname(skillPath), (registries) => packageSkill(skillPath, { ...options, registries }));
}

/**
 * Write a project tree under `root`, then package its `skills/demo/SKILL.md` as a directory
 * into `dist/demo`.
 *
 * @param root - The project directory
 * @param files - Each file's path relative to `root`, and its text
 * @param options - Packaging options beyond the output path and format
 * @returns The packaged SKILL.md text and the package result
 */
export async function packageDemoSkillTree(
  root: string,
  files: Readonly<Record<string, string>>,
  options: Omit<TestPackageSkillOptions, 'outputPath' | 'formats'> = {},
): Promise<{ body: string; result: PackageSkillResult }> {
  for (const [relative, text] of Object.entries(files)) {
    const filePath = safePath.join(root, relative);
    mkdirSyncReal(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  }
  const outputPath = safePath.join(root, 'dist', 'demo');
  const result = await packageSkillInRun(safePath.join(root, 'skills', 'demo', 'SKILL.md'), {
    ...options,
    outputPath,
    formats: ['directory'],
  });
  return { body: fs.readFileSync(safePath.join(outputPath, 'SKILL.md'), 'utf-8'), result };
}

/**
 * `validateSkillForPackaging` in a run of its own, with the read-only verb's shared context
 * (`'refuse'`, no outputs, no dispatcher) unless `shared` says otherwise.
 *
 * @param skillPath - The SKILL.md
 * @param resourcesValidation - The resources validation config
 * @param packagingConfig - The skill's packaging config
 * @param context - Source or built
 * @param shared - Shared-context fields that differ from the read-only verb's
 * @returns The validation result
 */
export function validateForPackagingInRun(
  skillPath: string,
  resourcesValidation: Parameters<typeof validateSkillForPackaging>[1],
  packagingConfig?: SkillPackagingConfig,
  context: 'source' | 'built' = 'source',
  shared: Partial<Omit<SkillValidationSharedContext, 'registries'>> = {},
): Promise<PackagingValidationResult> {
  return withSkillRegistries(path.dirname(skillPath), (registries) =>
    validateSkillForPackaging(skillPath, resourcesValidation, packagingConfig, context, {
      unreadable: 'refuse',
      outputs: [],
      checkUnreferencedFiles: false,
      ...shared,
      registries,
    }));
}

/** The raw errno Node throws when the OS refuses to resolve `path`. */
export function refusedRealpath(path: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, realpath '${path}'`), { code: 'EACCES', syscall: 'realpath', path });
}

/**
 * The next link walk is the real one, under its caller's own options, over a registry that
 * throws `error`. The test file mocks `walk-link-graph.js` with `walkLinkGraph` as a `vi.fn`.
 */
export async function nextWalkThrows(error: Error): Promise<void> {
  const real = await vi.importActual<typeof WalkModule>('../src/walk-link-graph.js');
  vi.mocked(walkLinkGraph).mockImplementationOnce((id, registry, options) => real.walkLinkGraph(id, {
    getResource: (resourcePath) => registry.getResource(resourcePath),
    getResourceById: () => {
      throw error;
    },
  }, options));
}

export function setupTempDir(prefix: string): { getTempDir: () => string } {
  const suite = setupSyncTempDirSuite(prefix);
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);
  return { getTempDir: suite.getTempDir };
}

/**
 * Create a 0700 target directory and a symlink pointing at it under `baseDir`.
 * Shared by harness-root safety tests that exercise the symlink-refusal path.
 * Returns both absolute paths (forward-slash via safePath).
 */
export function createSymlinkedDir(baseDir: string, cap: SymlinkCapability): { target: string; link: string } {
  const target = safePath.join(baseDir, 'target');
  mkdirSyncReal(target, { mode: 0o700 });
  const link = safePath.join(baseDir, 'link');
  createSymlink(cap, target, link, 'dir');
  return { target, link };
}

/**
 * Write the two dirs a stubbed-staging harness test needs, mirroring the real
 * post-staging layout:
 *
 *  - `authoredDir` — the AUTHORED source, carrying `evals/evals.json`. The harness
 *    reads the suite from HERE, so this is what keeps the Step-4 bootstrap (exit 2, `Reason: bootstrap`)
 *    from firing.
 *  - `stagedDir` — the staged subject, deliberately carrying NO eval suite. That is
 *    the invariant real staging now enforces: the answer key never reaches anything
 *    the executor can read (see eval-suite-isolation.ts).
 *
 * Shared by the run-harness ack-gate and grading-nonce tests, which both stub
 * `stageHarness` and drive the orchestrator to (or past) the executor spawn.
 */
export function writeHarnessSubjectDirs(parentDir: string): { authoredDir: string; stagedDir: string } {
  const stagedDir = safePath.join(parentDir, 'staged-subject');
  mkdirSyncReal(stagedDir, { recursive: true });
  const authoredDir = safePath.join(parentDir, 'authored-subject');
  mkdirSyncReal(safePath.join(authoredDir, 'evals'), { recursive: true });
  fs.writeFileSync(
    safePath.join(authoredDir, 'evals', 'evals.json'),
    JSON.stringify({ skill_name: 'demo', evals: [{ id: 1, prompt: 'p', expected_output: 'o', expectations: ['e'] }] }) + '\n',
    'utf8',
  );
  return { authoredDir, stagedDir };
}

/**
 * A minimal successful `stageHarness` result for a single staged subject dir,
 * returned as `unknown` so callers cast at the `vi.mocked(...).mockResolvedValue`
 * boundary (the real result carries more fields than these tests exercise).
 * `subjectEvalSuiteHeld: false` matches the fixture: the suite lives in the
 * authored dir, so staging had nothing to harvest out of the staged tree.
 */
export function stubStageResult(subjectStagedDir: string): unknown {
  return {
    manifest: { fingerprint: 'test', entries: [] },
    pluginDirs: [subjectStagedDir],
    subjectStagedDir,
    subjectPluginRoot: null,
    skippedOptional: [],
    subjectEvalSuiteHeld: false,
    leftovers: [],
  };
}

/**
 * Register the shared `beforeEach`/`afterEach` lifecycle for a run-harness test
 * that stubs `stageHarness`: create a fresh temp dir, write a staged subject that
 * carries `evals/evals.json`, point the (already-mocked) `stageHarness` at it, and
 * clean up afterward. Pass `vi.mocked(stageHarness)` so the wiring lives once here
 * instead of being copy-pasted into each harness test. Returns getters for the
 * per-test temp dir and staged subject dir.
 */
export function setupStubbedHarnessSubject<T>(
  prefix: string,
  stageHarnessMock: { mockResolvedValue: (value: T) => unknown },
): { getTempDir: () => string; getSubjectStagedDir: () => string; getAuthoredDir: () => string } {
  let tempDir: string;
  let dirs: { authoredDir: string; stagedDir: string };
  beforeEach(() => {
    tempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), prefix));
    dirs = writeHarnessSubjectDirs(tempDir);
    stageHarnessMock.mockResolvedValue(stubStageResult(dirs.stagedDir) as T);
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  return {
    getTempDir: () => tempDir,
    getSubjectStagedDir: () => dirs.stagedDir,
    getAuthoredDir: () => dirs.authoredDir,
  };
}

/**
 * Create a SKILL.md file with given content and validate it
 */
export function createSkillAndValidate(
  tempDir: string,
  content: string,
): Promise<ValidationResult> {
  const skillPath = safePath.join(tempDir, 'SKILL.md');
  fs.writeFileSync(skillPath, content);
  return validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, validation: {} });
}

/**
 * Create a transitive skill structure with linked markdown files
 *
 * @param tempDir - Base directory for skill
 * @param files - Map of relative paths to file contents
 * @param skillBody - Body content for SKILL.md (will auto-generate frontmatter)
 * @returns Object with paths to created files
 */
export function createTransitiveSkillStructure(
  tempDir: string,
  files: Record<string, string>,
  skillBody: string,
): { skillPath: string; filePaths: Record<string, string> } {
  // Create directories and files
  const filePaths: Record<string, string> = {};

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = safePath.join(tempDir, relativePath);
    const dir = path.dirname(fullPath);

    if (dir !== tempDir) {
      mkdirSyncReal(dir, { recursive: true });
    }

    fs.writeFileSync(fullPath, content);
    filePaths[relativePath] = fullPath;
  }

  // Create SKILL.md
  const skillPath = safePath.join(tempDir, 'SKILL.md');
  fs.writeFileSync(skillPath, skillBody);

  return { skillPath, filePaths };
}

/**
 * Validate a skill with transitive link validation enabled
 *
 * @param skillPath - Path to SKILL.md
 * @param rootDir - Root directory for resolving links
 * @returns Validation result
 */
export function validateSkillWithTransitiveChecking(
  skillPath: string,
  rootDir?: string,
): Promise<ValidationResult> {
  return validateSkill({ run: undefined, resourcesValidation: {},
    side: 'source', unreadable: 'refuse',
    skillPath,
    rootDir: rootDir ?? path.dirname(skillPath),
    validation: {},
  });
}

/**
 * Validate a skill with unreferenced file detection enabled
 *
 * @param skillPath - Path to SKILL.md
 * @param rootDir - Root directory for scanning files
 * @param unreadable - What a directory that cannot be listed does
 * @returns Validation result
 */
export function validateSkillWithUnreferencedFileCheck(
  skillPath: string,
  rootDir: string,
  unreadable: 'refuse' | 'report' = 'report',
): Promise<ValidationResult> {
  return validateSkill({ run: undefined, resourcesValidation: {},
    side: 'source', unreadable,
    skillPath,
    rootDir,
    checkUnreferencedFiles: true,
    validation: {},
  });
}

/**
 * Create and validate a transitive skill structure (convenience method)
 *
 * @param tempDir - Base directory for skill
 * @param files - Map of relative paths to file contents
 * @param skillBody - Body content for SKILL.md
 * @returns Validation result and file paths
 */
export async function createAndValidateTransitiveSkill(
  tempDir: string,
  files: Record<string, string>,
  skillBody: string,
): Promise<{ result: ValidationResult; skillPath: string; filePaths: Record<string, string> }> {
  const { skillPath, filePaths } = createTransitiveSkillStructure(tempDir, files, skillBody);
  const result = await validateSkillWithTransitiveChecking(skillPath, tempDir);
  return { result, skillPath, filePaths };
}

/**
 * Create and validate a simple single-resource skill structure
 * All of these tests follow the pattern: SKILL.md → resources/core.md
 *
 * @param tempDir - Base directory for skill
 * @param coreContent - Content for resources/core.md
 * @param skillName - Skill name (defaults to TEST_SKILL_NAME from tests)
 * @param skillDesc - Skill description (defaults to TEST_SKILL_DESC from tests)
 * @returns Validation result, first linked file result, and file paths
 */
export async function createAndValidateSingleResourceSkill(
  tempDir: string,
  coreContent: string,
  additionalFiles: Record<string, string> = {},
  skillName = 'test-skill',
  skillDesc = 'Test skill',
): Promise<{
  result: ValidationResult;
  coreResult: LinkedFileValidationResult | undefined;
  filePaths: Record<string, string>;
}> {
  const files = {
    'resources/core.md': coreContent,
    ...additionalFiles,
  };

  const skillBody = createSkillContent(
    { name: skillName, description: skillDesc },
    `\n# Test Skill\n\nSee [core](./resources/core.md).`,
  );

  const { result, filePaths } = await createAndValidateTransitiveSkill(tempDir, files, skillBody);

  return {
    result,
    coreResult: result.linkedFiles?.[0],
    filePaths,
  };
}

/**
 * Create a skill with frontmatter only (no body)
 */
/**
 * Locate one eval's staged workspace under a run's reported `workspacesPath`.
 *
 * The arm segment beneath the root is an OPAQUE token minted per run — it must not
 * be the arm's name, because that path is quoted to the executor as its working
 * directory and `…/without/e1` tells a control arm which side of the A/B it is on.
 * So a test cannot hardcode it, and hardcoding `with` is what these assertions used
 * to do. Deriving it also asserts the layout: a non-baseline run stages exactly one
 * arm, and a second directory here would mean the harness staged an arm nobody asked
 * for.
 */
export function soleArmWorkspace(workspacesRoot: string, evalId: string): string {
  const armDirs = fs.readdirSync(workspacesRoot);
  expect(armDirs, `expected exactly one arm directory under ${workspacesRoot}`).toHaveLength(1);
  expect(armDirs, 'the arm directory must not be named after the arm').not.toContain('with');
  return safePath.join(workspacesRoot, armDirs[0] ?? '', evalId);
}

export function createFrontmatter(fields: Record<string, unknown>): string {
  const yaml = Object.entries(fields)
    .map(([key, value]) => {
      if (typeof value === 'object' && value !== null) {
        return `${key}:\n${Object.entries(value)
          .map(([k, v]) => `  ${k}: ${String(v)}`)
          .join('\n')}`;
      }
      return `${key}: ${String(value)}`;
    })
    .join('\n');

  return `---\n${yaml}\n---`;
}

/**
 * Create a complete skill file (frontmatter + body)
 */
export function createSkillContent(
  frontmatter: Record<string, unknown>,
  body = '\n# My Skill',
): string {
  return `${createFrontmatter(frontmatter)}\n${body}`;
}

/**
 * Assert that validation result has specific error code
 */
export function expectError(result: ValidationResult, code: string): void {
  const found = result.issues.some((i) => i.code === code);
  if (!found) {
    throw new Error(
      `Expected error code '${code}' but found: ${result.issues.map((i) => i.code).join(', ')}`,
    );
  }
}

/**
 * Assert that validation result has specific warning code
 */
export function expectWarning(result: ValidationResult, code: string): void {
  const found = result.issues.some((i) => i.code === code && i.severity === 'warning');
  if (!found) {
    throw new Error(
      `Expected warning code '${code}' but found: ${result.issues.filter((i) => i.severity === 'warning').map((i) => i.code).join(', ')}`,
    );
  }
}

/**
 * Create a SKILL.md file with given content (for integration tests)
 */
export function createSkillFile(tempDir: string, content: string): string {
  const skillPath = safePath.join(tempDir, 'SKILL.md');
  fs.writeFileSync(skillPath, content);
  return skillPath;
}

// ============================================================================
// Schema Testing Helpers
// ============================================================================

/**
 * Load a registry fixture file from test/fixtures/registries/
 */
export function loadRegistryFixture(name: string): unknown {
	const fixturePath = safePath.resolve(__dirname, 'fixtures/registries', name);
	return JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));
}

/**
 * List to track temporary files created during tests
 */
const tempFiles: string[] = [];

/**
 * Clean up all temporary test files
 * Call this in afterEach() hooks
 */
export function cleanupTestFiles(): void {
	for (const file of tempFiles) {
		// `force` is "may not exist"; anything else (a refusal) is a real teardown failure.
		fs.rmSync(file, { force: true });
	}
	tempFiles.length = 0;
}

/**
 * Assert that a Zod schema validation fails with expected error
 *
 * @param schema - Zod schema to validate against
 * @param data - Invalid data to test
 * @param expectedPath - Expected error path (field name)
 * @param expectedMessage - Expected error message substring
 */
export function assertValidationError<T extends z.ZodTypeAny>(
	schema: T,
	data: unknown,
	expectedPath: string,
	expectedMessage: string,
): void {
	const result = schema.safeParse(data);

	expect(result.success).toBe(false);

	if (!result.success) {
		// Find error matching expected path
		const pathError = result.error.issues.find((issue) =>
			issue.path.join('.').includes(expectedPath),
		);

		expect(pathError).toBeDefined();
		expect(pathError?.message).toContain(expectedMessage);
	}
}

// ============================================================================
// Plugin Testing Helpers
// ============================================================================

/**
 * Assert that validation result is successful (no errors)
 */
export function assertValidationSuccess(result: ValidationResult): void {
	expect(result.summary).toMatchObject({ errors: 0, warnings: 0 });
	expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
}

/**
 * Assert that validation result has a single error with specified code
 */
export function assertSingleError(
	result: ValidationResult,
	code: string,
): void {
	expect(result.status).toBe('findings');
	expect(result.summary).toEqual({ errors: 1, warnings: 0, info: 0 });
	expect(result.issues).toHaveLength(1);
	expect(result.issues[0]?.code).toBe(code);
	expect(result.issues[0]?.severity).toBe('error');
}

/**
 * A manifest the OS would not read is reported as a path that was not scanned
 * (`SCAN_PATH_UNREADABLE`, naming the errno) — never as `*_INVALID_JSON`, whose
 * fix ("fix the JSON syntax") would send the reader to a file they cannot open.
 */
export function assertSingleUnreadable(
	result: ValidationResult,
	location: string,
	errno: string,
): void {
	expect(result.issues.map((issue) => issue.code)).toEqual(['SCAN_PATH_UNREADABLE']);
	expect(result.issues[0]?.severity).toBe('warning');
	expect(result.issues[0]?.location).toBe(location);
	expect(result.issues[0]?.message).toContain(errno);
	expect(result.issues[0]?.message).not.toMatch(/parse|syntax/i);
	expect(result.issues[0]?.fix).not.toMatch(/syntax/i);
}

const CLAUDE_PLUGIN_DIR = '.claude-plugin';

/**
 * Create a test plugin directory structure
 * Returns the path to the created plugin directory
 */
export function createTestPlugin(
	baseDir: string,
	pluginData: Record<string, unknown>,
	pluginName = 'test-plugin',
): string {
	const pluginDir = safePath.join(baseDir, pluginName);
	const claudePluginDir = safePath.join(pluginDir, CLAUDE_PLUGIN_DIR);

	mkdirSyncReal(claudePluginDir, { recursive: true });

	const pluginJsonPath = safePath.join(claudePluginDir, 'plugin.json');
	fs.writeFileSync(pluginJsonPath, JSON.stringify(pluginData, null, 2));

	return pluginDir;
}

/**
 * Create a test marketplace directory structure
 * Returns the path to the created marketplace directory
 */
export function createTestMarketplace(
	baseDir: string,
	marketplaceData: Record<string, unknown>,
	marketplaceName = 'test-marketplace',
): string {
	const marketplaceDir = safePath.join(baseDir, marketplaceName);
	const claudePluginDir = safePath.join(marketplaceDir, CLAUDE_PLUGIN_DIR);

	mkdirSyncReal(claudePluginDir, { recursive: true });

	const marketplaceJsonPath = safePath.join(claudePluginDir, 'marketplace.json');
	fs.writeFileSync(
		marketplaceJsonPath,
		JSON.stringify(marketplaceData, null, 2),
	);

	return marketplaceDir;
}

/**
 * Create an ambiguous directory with both plugin.json and marketplace.json
 * Returns the path to the created directory
 */
export function createAmbiguousDirectory(
	baseDir: string,
	pluginData: Record<string, unknown>,
	marketplaceData: Record<string, unknown>,
	dirName = 'ambiguous',
): string {
	const ambiguousDir = safePath.join(baseDir, dirName);
	const claudePluginDir = safePath.join(ambiguousDir, CLAUDE_PLUGIN_DIR);
	mkdirSyncReal(claudePluginDir, { recursive: true });

	// Create both plugin.json and marketplace.json
	fs.writeFileSync(
		safePath.join(claudePluginDir, 'plugin.json'),
		JSON.stringify(pluginData, null, 2),
	);
	fs.writeFileSync(
		safePath.join(claudePluginDir, 'marketplace.json'),
		JSON.stringify(marketplaceData, null, 2),
	);

	return ambiguousDir;
}

/**
 * Setup and validate skill for packaging validation tests
 *
 * Common pattern for packaging-validator tests:
 * 1. Get temp dir
 * 2. Create skill content
 * 3. Create transitive structure
 * 4. Run validateSkillForPackaging
 *
 * @param getTempDir - Function to get temp directory
 * @param contentOptions - Options for createSkillContent
 * @param bodyContent - Body content for SKILL.md
 * @param linkedFiles - Optional linked markdown files
 * @param metadata - Optional skill metadata for validation
 * @returns Validation result from validateSkillForPackaging
 */
export function setupPackagingValidationTest(
	getTempDir: () => string,
	contentOptions: { name: string; description: string },
	bodyContent: string,
	linkedFiles: Record<string, string> = {},
	metadata?: unknown
): Promise<unknown> {
	const tempDir = getTempDir();
	const content = createSkillContent(contentOptions, bodyContent);
	const { skillPath } = createTransitiveSkillStructure(tempDir, linkedFiles, content);

	return validateForPackagingInRun(skillPath, {}, metadata as never);
}

/**
 * Setup transitive validation test for total lines/file count checks
 *
 * Common pattern for tests that check totalLines metadata:
 * 1. Create files with specific line counts
 * 2. Create skill with links to those files
 * 3. Validate and return result with metadata
 *
 * @param getTempDir - Function to get temp directory
 * @param files - Map of file paths to contents
 * @param skillBody - Body content for SKILL.md
 * @param contentOptions - Options for createSkillContent
 * @returns Validation result with metadata
 */
export function setupTransitiveValidationTest(
	getTempDir: () => string,
	files: Record<string, string>,
	skillBody: string,
	contentOptions: { name: string; description: string }
): Promise<unknown> {
	const tempDir = getTempDir();
	const skillContent = createSkillContent(contentOptions, skillBody);
	const { skillPath } = createTransitiveSkillStructure(tempDir, files, skillContent);

	return validateForPackagingInRun(skillPath, {});
}

/**
 * Setup navigation validation test
 *
 * Common pattern for tests checking LINK_TO_NAVIGATION_FILE:
 * 1. Create specific files (navigation or topic)
 * 2. Create skill with links
 * 3. Validate and return result with error finder
 *
 * @param getTempDir - Function to get temp directory
 * @param files - Map of file paths to contents
 * @param skillBody - Body content for SKILL.md
 * @param contentOptions - Options for createSkillContent
 * @returns Object with result and helper to find navigation errors
 */
export async function setupNavigationValidationTest(
	getTempDir: () => string,
	files: Record<string, string>,
	skillBody: string,
	contentOptions: { name: string; description: string }
): Promise<{ result: unknown; findNavWarn: () => unknown }> {
	const tempDir = getTempDir();
	const skillContent = createSkillContent(contentOptions, skillBody);
	const { skillPath } = createTransitiveSkillStructure(tempDir, files, skillContent);

	const result = await validateForPackagingInRun(skillPath, {});

	return {
		result,
		findNavWarn: () => (result as { allErrors: Array<{ code: string; severity: string }> }).allErrors.find(
			(e) => e.code === 'LINK_TO_NAVIGATION_FILE' && e.severity === 'warning'
		),
	};
}


/**
 * ⛔ DESTRUCTIVE CODE: make a fresh scratch THE temp directory (`TMPDIR` / `TEMP` / `TMP`) for
 * each test (`scratchTmpdirEnv`). Everything the harness derives under the temp directory — and
 * every child it spawns — lands there, so no test, and no mutation of the disposal code under
 * test, can reach the real temp directory. Register it at the top of a suite.
 *
 * @param prefix - The scratch directory's prefix; neutral words only — the executor's working
 *   directory lives under it, and its prompt must not name a test
 * @returns The current test's scratch directory
 */
export function useScratchTmpdir(prefix: string): () => string {
  return registerScratchTmpdir(prefix, { beforeEach, afterEach });
}
