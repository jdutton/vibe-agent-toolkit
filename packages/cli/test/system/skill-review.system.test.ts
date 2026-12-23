/**
 * System tests for `vat skill review <path>`.
 *
 * Verifies the end-to-end command: it runs, prints the expected sections,
 * and exits with the expected code for clean vs. problematic fixtures.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  createSuiteContext,
  executeCli,
  writeTestFile,
} from './test-common.js';

const TEMP_DIR_PREFIX = 'vat-skill-review-';

/** SKILL.md with clean frontmatter and no issues worth reporting. */
function makeCleanSkill(name: string): string {
  // Description starts with a verb phrase, is specific, >=50 chars, <=250 chars.
  const description =
    `Reviews widgets for quality. Use when a reviewer wants a checklist walkthrough of a widget in depth.`;
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nPurpose statement goes here.\n\nDoes one thing well.\n`;
}

/** SKILL.md that will trigger at least one quality finding. */
function makeProblemSkill(name: string): string {
  // Filler opener "This skill..." triggers SKILL_DESCRIPTION_FILLER_OPENER.
  const description =
    `This skill is used for when you need to review widgets for quality and completeness of the widget content.`;
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody.\n`;
}

function setupCleanSkillDir(tempDir: string): string {
  const skillDir = safePath.join(tempDir, 'clean-skill');
  mkdirSyncReal(skillDir, { recursive: true });
  writeTestFile(safePath.join(skillDir, 'SKILL.md'), makeCleanSkill('clean-skill'));
  return skillDir;
}

function setupProblemSkillDir(tempDir: string): string {
  const skillDir = safePath.join(tempDir, 'problem-skill');
  mkdirSyncReal(skillDir, { recursive: true });
  writeTestFile(safePath.join(skillDir, 'SKILL.md'), makeProblemSkill('problem-skill'));
  return skillDir;
}

const ctx = createSuiteContext(TEMP_DIR_PREFIX, import.meta.url);

describe('vat skill review (system test)', () => {
  beforeAll(ctx.setup);
  afterEach(ctx.cleanup);

  it('exits 0 and prints manual checklist for a clean skill', async () => {
    const tempDir = ctx.createTempDir();
    const skillDir = setupCleanSkillDir(tempDir);

    const result = await executeCli(ctx.binPath, ['skill', 'review', skillDir]);

    expect(result.status).toBe(0);
    // Manual checklist always rendered
    expect(result.stderr).toContain('Manual review checklist');
    // Human report identifies the skill
    expect(result.stderr).toContain('Reviewing skill: clean-skill');
    // Summary line is present
    expect(result.stderr).toMatch(/Summary: \d+ error/);
  });

  it('accepts a path to SKILL.md directly', async () => {
    const tempDir = ctx.createTempDir();
    const skillDir = setupCleanSkillDir(tempDir);
    const skillPath = safePath.join(skillDir, 'SKILL.md');

    const result = await executeCli(ctx.binPath, ['skill', 'review', skillPath]);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Reviewing skill: clean-skill');
  });

  it('exits 0 on warnings alone (1 under --strict) and reports findings under the correct section', async () => {
    const tempDir = ctx.createTempDir();
    const skillDir = setupProblemSkillDir(tempDir);

    const result = await executeCli(ctx.binPath, ['skill', 'review', skillDir]);

    // Warnings are in the report, not the exit code — the same contract as
    // every sibling. `--strict` is the dial that promotes them.
    expect(result.status).toBe(0);
    expect((await executeCli(ctx.binPath, ['skill', 'review', skillDir, '--strict'])).status).toBe(1);
    // Filler-opener warning should be emitted in the Description section
    expect(result.stderr).toContain('SKILL_DESCRIPTION_FILLER_OPENER');
    expect(result.stderr).toContain('Description');
    // Manual checklist still printed for reviewer walkthrough
    expect(result.stderr).toContain('Manual review checklist');
  });

  it('emits YAML on stdout when --yaml is passed', async () => {
    const tempDir = ctx.createTempDir();
    const skillDir = setupCleanSkillDir(tempDir);

    const result = await executeCli(ctx.binPath, ['skill', 'review', skillDir, '--yaml']);

    expect(result.status).toBe(0);
    // YAML block begins with the document marker
    expect(result.stdout.startsWith('---\n')).toBe(true);
    expect(result.stdout).toContain('skill: clean-skill');
    expect(result.stdout).toContain('manual:');
    // A clean skill publishes `ok` WITH the denominator and the distribution
    // beside it, so `ok` reads as "one skill looked at, nothing found" rather
    // than "nothing was looked at".
    expect(result.stdout).toContain('status: ok');
    expect(result.stdout).toContain('examined: 1');
    expect(result.stdout).toContain('summary:');
    expect(result.stdout).toContain('errors: 0');
    expect(result.stdout).toContain('warnings: 0');
  });

  it('--yaml status names the findings a warning-bearing review carries, beside exit 0', async () => {
    // Two channels, one run, two questions: `status: findings` says the list
    // is non-empty (a warning is a finding), and `$?` says whether the gate
    // failed (it did not — warnings need `--strict`). A CI job reads the
    // number it needs from `summary` rather than decoding the word.
    const tempDir = ctx.createTempDir();
    const skillDir = setupProblemSkillDir(tempDir);
    writeTestFile(safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml'), 'version: 1\nskills:\n  include: ["*/SKILL.md"]\n  defaults:\n    validation:\n      severity:\n        SKILL_DESCRIPTION_FILLER_OPENER: info\n');

    const result = await executeCli(ctx.binPath, ['skill', 'review', skillDir, '--yaml']);

    expect(result.status).toBe(0);
    // Found the other way round: the milder one is listed last.
    expect(result.stdout).toMatch(/- SKILL_DESCRIPTION_WRONG_PERSON\s+- SKILL_DESCRIPTION_FILLER_OPENER/);
    expect(result.stdout).toContain('status: findings');
    expect(result.stdout).not.toContain('status: ok');
    // The distribution rides beside the status, so `findings` is readable as
    // "N warnings" rather than an unquantified mood.
    expect(result.stdout).toContain('summary:');
    expect(result.stdout).toMatch(/warnings: [1-9]/);
  });

  it('exits 2 when the path does not exist', async () => {
    const tempDir = ctx.createTempDir();
    const missing = safePath.join(tempDir, 'nope', 'SKILL.md');

    const result = await executeCli(ctx.binPath, ['skill', 'review', missing]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Path does not exist');
  });

  it('exits 2 when the directory has no SKILL.md', async () => {
    const tempDir = ctx.createTempDir();
    const emptyDir = safePath.join(tempDir, 'empty');
    mkdirSyncReal(emptyDir, { recursive: true });

    const result = await executeCli(ctx.binPath, ['skill', 'review', emptyDir]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('No SKILL.md found');
  });

  it('help text documents input, exit codes, and yaml mode', async () => {
    const result = await executeCli(ctx.binPath, ['skill', 'review', '--help']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Description:');
    expect(result.stdout).toContain('Exit Codes:');
    expect(result.stdout).toContain('--yaml');
    expect(result.stdout).toContain('Example:');
  });
});
