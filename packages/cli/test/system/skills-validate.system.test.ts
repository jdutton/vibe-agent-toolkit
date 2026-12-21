/**
 * System tests for skills validate command
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as yaml from 'yaml';

import { SKILLS_VALIDATE_REPORT_SCHEMA, type SkillsValidateReport } from '../../src/commands/skills/validate-schema.js';

import {
  createSuiteContext,
  executeCli,
  executeCliAndParseYaml,
  getBinPath,
  getFixturePath,
  writeTestFile,
} from './test-common.js';
import { executeSkillsCommandAndExpectYaml } from './test-helpers/index.js';

/** The published document, parsed with the verb's own registry schema. */
function publishedDocument(stdout: string): SkillsValidateReport {
  return SKILLS_VALIDATE_REPORT_SCHEMA.parse(yaml.parse(stdout)) as SkillsValidateReport;
}

describe('skills validate command (system test)', () => {
  const binPath = getBinPath(import.meta.url);
  // Use fixture with package.json that has vat.skills
  const fixtureDir = getFixturePath(import.meta.url, 'skills-minimal');

  it('should show help text', () => {
    const result = spawnSync(NODE_EXECUTABLE, [binPath, 'skills', 'validate', '--help'], {
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Validate skills for packaging');
    expect(result.stdout).toContain('Exit Codes');
  });

  it('publishes the report envelope its registry schema describes, one row per skill validated', () => {
    const { result } = executeSkillsCommandAndExpectYaml(binPath, 'validate', fixtureDir);
    const document = publishedDocument(result.stdout);

    expect(result.status).toBe(0);
    expect(document.status).not.toBe('error');
    expect(document.examined).toBeGreaterThan(0);
    // Every validated skill has a row, clean or not: the denominator and the
    // listing can no longer disagree.
    expect(document.data?.skills).toHaveLength(document.examined);
    // The envelope's summary is exactly the findings it publishes.
    expect(document.summary.errors + document.summary.warnings + document.summary.info).toBe(document.findings.length);
    expect(document.data?.root).toBe(fixtureDir);
  });

  // A refused SKILL.md has no name to key a row by: it is examined, and a run finding.
  it('counts a SKILL.md whose parse was refused in examined, beside one row per skill validated', () => {
    const projectDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'skills-validate-refused-row-'));
    try {
      const depth = 50_000;
      for (const name of ['alpha', 'deep']) mkdirSyncReal(safePath.join(projectDir, 'skills', name), { recursive: true });
      writeTestFile(safePath.join(projectDir, 'skills', 'alpha', 'SKILL.md'), makeSkillMd('alpha'));
      writeTestFile(
        safePath.join(projectDir, 'skills', 'deep', 'SKILL.md'),
        `---\nname: deep\nnested: ${'['.repeat(depth)}${']'.repeat(depth)}\n---\n# Deep\n`,
      );
      writeTestFile(safePath.join(projectDir, VAT_CONFIG_FILENAME), 'skills:\n  include:\n    - "skills/*/SKILL.md"\n');

      const result = spawnSync(NODE_EXECUTABLE, [binPath, 'skills', 'validate', projectDir], { encoding: 'utf-8' });
      const document = publishedDocument(result.stdout);

      const rows = document.data?.skills ?? [];
      expect(rows.map((skill) => skill.name)).toEqual(['alpha']);
      expect(document.examined).toBe(rows.length + 1);
      expect(document.findings.map((finding) => finding.code)).toContain('RESOURCE_PARSE_LIMIT_EXCEEDED');
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('publishes the same document with and without --verbose — it only changes stderr', () => {
    const plain = spawnSync(NODE_EXECUTABLE, [binPath, 'skills', 'validate', fixtureDir], { encoding: 'utf-8' });
    const verbose = spawnSync(NODE_EXECUTABLE, [binPath, 'skills', 'validate', fixtureDir, '--verbose'], { encoding: 'utf-8' });
    const withoutDuration = ({ durationMs: _durationMs, ...rest }: SkillsValidateReport): Omit<SkillsValidateReport, 'durationMs'> => rest;

    expect(verbose.status).toBe(plain.status);
    expect(withoutDuration(publishedDocument(verbose.stdout))).toEqual(withoutDuration(publishedDocument(plain.stdout)));
  });
});

// ---------------------------------------------------------------------------
// Constants shared by framework exit-code tests
// ---------------------------------------------------------------------------
const TEMP_DIR_PREFIX = 'vat-validate-test-';
const VAT_CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const VALIDATE_SKILL_NAME = 'validate-test-skill';
const SKILL_INCLUDE_GLOB = '    - "skills/SKILL.md"';
const GITIGNORED_FILE_GLOB = 'skills/secret.md';
const SKILL_MD_RELATIVE = 'skills/SKILL.md';
const GITIGNORE_FILENAME = '.gitignore';

/**
 * Build a SKILL.md with valid frontmatter (description meets 50-char minimum).
 * Pass an optional body suffix for links; defaults to standalone content.
 */
const makeSkillMd = (name: string, bodySuffix = 'This is a test skill.') =>
  `---\nname: ${name}\ndescription: ${name} - comprehensive test skill for validation and packaging\nversion: 1.0.0\n---\n\n# ${name}\n\n${bodySuffix}\n`;

/**
 * Initialize a git repo in dir and stage the given files so that
 * `crawlDirectory` (which uses git ls-files) can discover them, and
 * `isGitIgnored` (which uses git check-ignore) can report ignored targets.
 */
function initGitRepo(dir: string, filesToAdd: string[]): void {
  spawnSync(gitExecutable(), ['init'], { cwd: dir, stdio: 'pipe' });
  spawnSync(gitExecutable(), ['config', 'user.email', 'test@test.com'], { cwd: dir, stdio: 'pipe' });
  spawnSync(gitExecutable(), ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  spawnSync(gitExecutable(), ['add', ...filesToAdd], { cwd: dir, stdio: 'pipe' });
}

// ---------------------------------------------------------------------------
// Fixture helpers for framework exit-code tests
// ---------------------------------------------------------------------------

/**
 * Create a project with a SKILL.md that links to a gitignored file.
 * The gitignored file is co-located in the skills/ directory so the walker
 * sees it as within-project (avoiding LINK_OUTSIDE_PROJECT) and instead
 * reports LINK_TO_GITIGNORED_FILE (default severity=error → exits 1).
 *
 * Requires an initialized git repo: crawlDirectory uses git ls-files to
 * enumerate tracked files, and isGitIgnored uses git check-ignore.
 */
function setupProjectWithGitignoreLink(tempDir: string, skillName: string): string {
  const projectDir = safePath.join(tempDir, 'gitignore-link');
  mkdirSyncReal(safePath.join(projectDir, 'skills'), { recursive: true });

  // .gitignore that excludes the co-located sensitive file
  writeTestFile(safePath.join(projectDir, GITIGNORE_FILENAME), `${GITIGNORED_FILE_GLOB}\n`);

  // The gitignored target file (must exist for walker to stat + detect it is gitignored)
  writeTestFile(safePath.join(projectDir, 'skills', 'secret.md'), '# Secret\n\nConfidential content.\n');

  // SKILL.md that links to the gitignored file (same directory → no outside-project issue)
  writeTestFile(
    safePath.join(projectDir, 'skills', 'SKILL.md'),
    makeSkillMd(skillName, 'See [secret](secret.md).'),
  );

  // Config: no validation override → LINK_TO_GITIGNORED_FILE fires at default error severity
  const configContent = [
    'skills:',
    '  include:',
    SKILL_INCLUDE_GLOB,
    '',
  ].join('\n');
  writeTestFile(safePath.join(projectDir, VAT_CONFIG_FILENAME), configContent);

  // Initialize git repo and stage SKILL.md (not secret.md — it is gitignored)
  // This makes crawlDirectory (git ls-files) discover SKILL.md, and isGitIgnored
  // (git check-ignore) correctly report secret.md as gitignored.
  initGitRepo(projectDir, [SKILL_MD_RELATIVE, GITIGNORE_FILENAME, VAT_CONFIG_FILENAME]);

  return projectDir;
}

/**
 * Same as above but with an allow entry suppressing the gitignored-link error.
 */
function setupProjectWithGitignoreLinkAllowed(tempDir: string, skillName: string): string {
  const projectDir = safePath.join(tempDir, 'gitignore-link-allow');
  mkdirSyncReal(safePath.join(projectDir, 'skills'), { recursive: true });

  writeTestFile(safePath.join(projectDir, GITIGNORE_FILENAME), `${GITIGNORED_FILE_GLOB}\n`);
  writeTestFile(safePath.join(projectDir, 'skills', 'secret.md'), '# Secret\n\nConfidential content.\n');

  writeTestFile(
    safePath.join(projectDir, 'skills', 'SKILL.md'),
    makeSkillMd(skillName, 'See [secret](secret.md).'),
  );

  // Config: allow suppresses the gitignored-link error
  const configContent = [
    'skills:',
    '  include:',
    SKILL_INCLUDE_GLOB,
    '  config:',
    `    ${skillName}:`,
    '      validation:',
    '        allow:',
    '          LINK_TO_GITIGNORED_FILE:',
    '            - paths: ["**"]',
    '              reason: reviewed, intentional link for testing purposes',
    '',
  ].join('\n');
  writeTestFile(safePath.join(projectDir, VAT_CONFIG_FILENAME), configContent);

  // Initialize git repo and stage SKILL.md (not secret.md — it is gitignored)
  initGitRepo(projectDir, [SKILL_MD_RELATIVE, GITIGNORE_FILENAME, VAT_CONFIG_FILENAME]);

  return projectDir;
}

/**
 * Create a project with a SKILL.md that links to a README.md (navigation file).
 * LINK_TO_NAVIGATION_FILE default severity = warning → validate exits 0.
 *
 * README.md is placed as a sibling of SKILL.md so the walker sees it as within
 * the project root (which falls back to the skills/ directory when no git repo
 * or package.json with workspaces exists).
 */
function setupProjectWithNavigationLink(tempDir: string, skillName: string): string {
  const projectDir = safePath.join(tempDir, 'navigation-link');
  mkdirSyncReal(safePath.join(projectDir, 'skills'), { recursive: true });

  // README.md sibling of SKILL.md — classified as navigation file
  writeTestFile(safePath.join(projectDir, 'skills', 'README.md'), '# Skills\n\nNavigation index.\n');

  // SKILL.md that links to the sibling README (navigation file, within project root)
  writeTestFile(
    safePath.join(projectDir, 'skills', 'SKILL.md'),
    makeSkillMd(skillName, 'See [index](README.md).'),
  );

  // Config: no overrides → LINK_TO_NAVIGATION_FILE fires at default warning severity
  const configContent = [
    'skills:',
    '  include:',
    SKILL_INCLUDE_GLOB,
    '',
  ].join('\n');
  writeTestFile(safePath.join(projectDir, VAT_CONFIG_FILENAME), configContent);

  return projectDir;
}

// ---------------------------------------------------------------------------
// Framework exit-code tests for vat skills validate
// ---------------------------------------------------------------------------

const frameworkCtx = createSuiteContext(TEMP_DIR_PREFIX, import.meta.url);

describe('skills validate — framework exit codes (system test)', () => {
  beforeAll(frameworkCtx.setup);
  afterEach(frameworkCtx.cleanup);

  it('exits 1 when LINK_TO_GITIGNORED_FILE fires (default severity=error)', async () => {
    const tempDir = frameworkCtx.createTempDir();
    const projectDir = setupProjectWithGitignoreLink(tempDir, VALIDATE_SKILL_NAME);

    const { result } = await executeCliAndParseYaml(frameworkCtx.binPath, ['skills', 'validate'], { cwd: projectDir });
    const document = publishedDocument(result.stdout);

    expect(result.status).toBe(1);
    // An error-severity finding is `findings` at exit 1 — `error` is reserved
    // for a run that did not finish.
    expect(document.status).toBe('findings');
    expect(document.findings.filter((f) => f.severity === 'error').map((f) => f.code)).toContain('LINK_TO_GITIGNORED_FILE');
  });

  it('exits 0 when LINK_TO_GITIGNORED_FILE error is suppressed via allow', async () => {
    const tempDir = frameworkCtx.createTempDir();
    const projectDir = setupProjectWithGitignoreLinkAllowed(tempDir, VALIDATE_SKILL_NAME);

    const { result } = await executeCliAndParseYaml(frameworkCtx.binPath, ['skills', 'validate'], { cwd: projectDir });
    const document = publishedDocument(result.stdout);

    // The gitignored-link ERROR is suppressed, which is what "exits 0" tests.
    // The fixture's frontmatter still carries a `version` field, so the run is
    // not silent. The invariant under test is zero errors, not a quiet status —
    // and the suppression is counted on the skill's row, never published.
    expect(result.status).toBe(0);
    expect(document.summary).toMatchObject({ errors: 0 });
    expect(document.data?.skills[0]?.allowed).toBeGreaterThan(0);
    expect(document.findings.map((f) => f.code)).not.toContain('LINK_TO_GITIGNORED_FILE');
  });

  it('exits 0 but reports `warning` when LINK_TO_NAVIGATION_FILE fires (default severity=warning, non-blocking)', async () => {
    const tempDir = frameworkCtx.createTempDir();
    const projectDir = setupProjectWithNavigationLink(tempDir, VALIDATE_SKILL_NAME);

    const { result } = await executeCliAndParseYaml(frameworkCtx.binPath, ['skills', 'validate'], { cwd: projectDir });
    const document = publishedDocument(result.stdout);

    // Warnings are non-blocking — should exit 0
    expect(result.status).toBe(0);
    // ...but non-blocking is not the same as absent. This lane used to publish
    // `success` here AND print "✅ All validations passed" over the warnings.
    expect(document.status).toBe('findings');
    expect(document.summary).toMatchObject({ errors: 0 });
    expect(document.summary.warnings).toBeGreaterThan(0);
    expect(result.stderr).not.toContain('All validations passed');

    // Each finding states its own code AND severity, flat on the envelope.
    expect(document.findings.filter((f) => f.severity === 'warning').map((f) => f.code)).toContain('LINK_TO_NAVIGATION_FILE');
    // Per-skill counts (`summary`) ride beside the literal per-skill status.
    expect(document.data?.skills[0]?.status).toBe('findings');
    expect(document.data?.skills[0]?.summary).toMatchObject({ errors: 0 });
  });

  it('help text uses validation framework language and not stale override language', async () => {
    const result = await executeCli(frameworkCtx.binPath, ['skills', 'validate', '--help']);

    expect(result.status).toBe(0);
    // New framework language
    expect(result.stdout).toContain('validation framework');
    expect(result.stdout).toContain('severity');
    expect(result.stdout).toContain('allow');
    expect(result.stdout).toContain('docs/validation-codes.md');
    // Exit codes section updated
    expect(result.stdout).toContain('Exit Codes');
    expect(result.stdout).toContain('error-severity finding');
    // Stale language should be gone
    expect(result.stdout).not.toContain('validation overrides with expiration checking');
    expect(result.stdout).not.toContain('ignoreValidationErrors');
  });
});
