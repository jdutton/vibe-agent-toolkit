/**
 * Unit tests for skill-validator.ts — transitive link traversal
 *
 * Tests BFS link graph walking, broken link detection, boundary checks,
 * unreferenced file detection, and cycle handling.
 */

import { writeFileSync } from 'node:fs';

import type { ValidationConfig } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { validateSkill } from '../../src/validators/skill-validator.js';
import type { ValidationResult } from '../../src/validators/types.js';
import {
  createAndValidateTransitiveSkill,
  createSkillContent,
  createTransitiveSkillStructure,
  setupTempDir,
  validateSkillWithUnreferencedFileCheck,
} from '../test-helpers.js';

// Constants & Helpers

const TEST_SKILL_NAME = 'test-skill';
const TEST_SKILL_DESC = 'A test skill for link traversal';
const SKILL_BODY_NO_LINKS = '\n# Skill\n\nNo links here.';

function skillFrontmatter(): { name: string; description: string } {
  return { name: TEST_SKILL_NAME, description: TEST_SKILL_DESC };
}

function findIssues(result: ValidationResult, code: string): ValidationResult['issues'] {
  return result.issues.filter(i => i.code === code);
}

function skillWithLink(href: string, text = 'link'): string {
  return createSkillContent(skillFrontmatter(), `\n# Skill\n\nSee [${text}](${href}).`);
}

/**
 * Create a multi-file skill and assert that all expected files appear in linkedFiles.
 */
async function assertLinkedFilesFound(
  tempDir: string,
  files: Record<string, string>,
  skillBody: string,
  expectedSuffixes: string[],
): Promise<ValidationResult> {
  const { result } = await createAndValidateTransitiveSkill(tempDir, files, skillBody);
  expect(result.linkedFiles).toHaveLength(expectedSuffixes.length);
  const paths = result.linkedFiles?.map(f => f.path) ?? [];
  for (const suffix of expectedSuffixes) {
    expect(paths.some(p => p.endsWith(suffix))).toBe(true);
  }
  return result;
}

/**
 * Create files in tempDir, run validateSkillWithUnreferencedFileCheck, and
 * return the SKILL_UNREFERENCED_FILE issues.
 */
async function checkUnreferencedIssues(
  tempDir: string,
  files: Record<string, string>,
  skillBody: string,
): Promise<ValidationResult['issues']> {
  const { skillPath } = createTransitiveSkillStructure(tempDir, files, skillBody);
  const result = await validateSkillWithUnreferencedFileCheck(skillPath, tempDir);
  return findIssues(result, 'SKILL_UNREFERENCED_FILE');
}

// 1. Valid local links

describe('transitive link traversal — valid links', () => {
  const { getTempDir } = setupTempDir('skill-valid-links-');

  it('should populate linkedFiles for a skill with valid local links', async () => {
    const files = { 'docs/guide.md': '# Guide\n\nSome guide content.' };
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), files, skillWithLink('./docs/guide.md', 'guide'),
    );

    expect(result.linkedFiles).toBeDefined();
    expect(result.linkedFiles).toHaveLength(1);

    const first = result.linkedFiles?.[0];
    expect(first?.path).toContain('guide.md');
    expect(first?.lineCount).toBeGreaterThan(0);
    expect(first?.linksFound).toBe(0);
    expect(first?.linksValidated).toBe(0);
    expect(first?.issues).toHaveLength(0);
  });
});

// 2. Broken links

describe('transitive link traversal — broken links', () => {
  const { getTempDir } = setupTempDir('skill-broken-links-');

  it('should report LINK_INTEGRITY_BROKEN for missing link target', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, skillWithLink('./nonexistent.md', 'missing'),
    );

    const issues = findIssues(result, 'LINK_INTEGRITY_BROKEN');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('nonexistent.md');
    expect(issues[0]?.fix).toBeDefined();
    expect(result.summary.errors).toBeGreaterThan(0);
  });

  // The target's link chain is read (`lstat`) before the kernel follows it: a probe the OS refused is
  // that one target's finding — "could not be examined" — never "not found", and never the end of the walk.
  it('reports a link target the OS would not examine as unreadable, not as missing', async () => {
    const tempDir = getTempDir();
    const { skillPath } = createTransitiveSkillStructure(tempDir, { 'refs/a.md': '# A' }, skillWithLink('./refs/a.md', 'a'));
    const target = safePath.join(tempDir, 'refs', 'a.md');

    const session = installFaultFs({ within: tempDir, faults: [{ op: 'lstat', path: (path) => path === target, errno: 'EACCES' }] });
    let result: ValidationResult;
    try {
      result = await validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, rootDir: tempDir, validation: {} });
    } finally {
      session.restore();
    }

    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
    const unreadable = findIssues(result, 'LINK_TARGET_UNREADABLE');
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]?.message).toContain('EACCES');
  });
});

// 3. Link escaping directory

/**
 * A skill whose SKILL.md links to an EXISTING sibling file one level above the
 * skill directory — inside the project, outside the skill. Returns the result
 * of validating it under `validation`, so every boundary case runs against the
 * same fixture and each silent case has its positive control right beside it.
 */
async function validateSkillLinkingOutsideItsDir(tempDir: string, validation: ValidationConfig): Promise<ValidationResult> {
  const skillDir = safePath.join(tempDir, 'skill');
  mkdirSyncReal(skillDir, { recursive: true });
  writeFileSync(safePath.join(tempDir, 'sibling.md'), '# Sibling\n');
  const skillPath = safePath.join(skillDir, 'SKILL.md');
  writeFileSync(skillPath, skillWithLink('../sibling.md', 'sibling'));
  return validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, rootDir: skillDir, validation });
}

describe('transitive link traversal — boundary escape', () => {
  const { getTempDir } = setupTempDir('skill-boundary-');

  it('is silent by default for a link leaving the skill directory to an EXISTING target', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), {});

    expect(findIssues(result, 'LINK_OUTSIDE_SKILL_DIR')).toHaveLength(0);
    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
    expect(result.summary).toMatchObject({ errors: 0, warnings: 0 });
  });

  it('validation.severity.LINK_OUTSIDE_SKILL_DIR: warning reports the boundary escape', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), { severity: { LINK_OUTSIDE_SKILL_DIR: 'warning' } });

    const issues = findIssues(result, 'LINK_OUTSIDE_SKILL_DIR');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('warning');
    expect(issues[0]?.message).toContain('../sibling.md');
    expect(issues[0]?.link).toBe('../sibling.md');
    expect(issues[0]?.reference).toBe('#link_outside_skill_dir');
    expect(result.summary).toMatchObject({ errors: 0 });
    expect(result.summary.warnings).toBeGreaterThan(0);
    // One code per boundary: the project-root escape never fires for a target inside the project.
    expect(findIssues(result, 'LINK_OUTSIDE_PROJECT')).toHaveLength(0);
  });

  it('reports findings with summary counts for a warning-only skill', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), { severity: { LINK_OUTSIDE_SKILL_DIR: 'warning' } });

    expect(result.status).toBe('findings');
    expect(result.summary).toEqual({ errors: 0, warnings: 1, info: 0 });
    // The human sentence is `description`, so `summary` has exactly one meaning.
    expect(result.description).toBe('0 errors, 1 warnings, 0 info');
    expect(result).not.toHaveProperty('issueCounts');
  });

  it('validation.severity.LINK_OUTSIDE_SKILL_DIR: error makes the boundary escape fail the validation', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), { severity: { LINK_OUTSIDE_SKILL_DIR: 'error' } });

    const issues = findIssues(result, 'LINK_OUTSIDE_SKILL_DIR');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('error');
    expect(result.summary.errors).toBeGreaterThan(0);
    expect(result.summary.errors).toBe(1);
  });

  it('validation.severity.LINK_OUTSIDE_PROJECT does not reach the skill-directory boundary', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), { severity: { LINK_OUTSIDE_PROJECT: 'error' } });

    expect(findIssues(result, 'LINK_OUTSIDE_SKILL_DIR')).toHaveLength(0);
    expect(result.summary).toMatchObject({ errors: 0, warnings: 0 });
  });

  it('validation.allow suppresses a raised boundary escape for a matching path and records nothing unused', async () => {
    const result = await validateSkillLinkingOutsideItsDir(getTempDir(), {
      severity: { LINK_OUTSIDE_SKILL_DIR: 'error' },
      allow: { LINK_OUTSIDE_SKILL_DIR: [{ paths: ['**/*'], reason: 'cross-links are intentional in this skill' }] },
    });

    expect(findIssues(result, 'LINK_OUTSIDE_SKILL_DIR')).toHaveLength(0);
    expect(findIssues(result, 'ALLOW_UNUSED')).toHaveLength(0);
    expect(result.summary).toMatchObject({ errors: 0, warnings: 0 });
  });

  it('should report LINK_INTEGRITY_BROKEN (error), not a silent boundary warning, when a link escapes the skill directory AND its target does not exist', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, skillWithLink('../missing-outside.md', 'missing'),
    );

    expect(findIssues(result, 'LINK_OUTSIDE_SKILL_DIR')).toHaveLength(0);
    const issues = findIssues(result, 'LINK_INTEGRITY_BROKEN');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('error');
    expect(issues[0]?.message).toContain('../missing-outside.md');
    expect(result.summary.errors).toBeGreaterThan(0);
  });
});

// 4. Unreferenced files — checkUnreferencedFiles=true

describe('transitive link traversal — unreferenced files', () => {
  const { getTempDir } = setupTempDir('skill-unreferenced-');

  it('should report SKILL_UNREFERENCED_FILE when checkUnreferencedFiles=true', async () => {
    const issues = await checkUnreferencedIssues(
      getTempDir(),
      { 'orphan.md': '# Orphan\n\nNot linked from SKILL.md.' },
      createSkillContent(skillFrontmatter(), SKILL_BODY_NO_LINKS),
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('info');
    expect(issues[0]?.message).toContain('orphan.md');
  });
});

// 4b. Unreferenced files — implicit references

describe('transitive link traversal — implicit references', () => {
  const { getTempDir } = setupTempDir('skill-implicit-refs-');

  it('should emit SKILL_IMPLICIT_REFERENCE instead of SKILL_UNREFERENCED_FILE for implicitly referenced files', async () => {
    const { skillPath } = createTransitiveSkillStructure(
      getTempDir(),
      { 'companion.md': '# Companion\n\nContent.' },
      createSkillContent(skillFrontmatter(), '\n# Skill\n\nSee `companion.md` for details.'),
    );
    const result = await validateSkillWithUnreferencedFileCheck(skillPath, getTempDir());

    expect(findIssues(result, 'SKILL_UNREFERENCED_FILE')).toHaveLength(0);
    expect(findIssues(result, 'SKILL_IMPLICIT_REFERENCE')).toHaveLength(1);
    expect(findIssues(result, 'SKILL_IMPLICIT_REFERENCE')[0]?.message).toContain('companion.md');
  });

  it('should still emit SKILL_UNREFERENCED_FILE for truly orphaned files', async () => {
    const { skillPath } = createTransitiveSkillStructure(
      getTempDir(),
      { 'orphan.md': '# Orphan\n\nNot mentioned anywhere.' },
      createSkillContent(skillFrontmatter(), '\n# Skill\n\nNo mentions of any files.'),
    );
    const result = await validateSkillWithUnreferencedFileCheck(skillPath, getTempDir());

    expect(findIssues(result, 'SKILL_UNREFERENCED_FILE')).toHaveLength(1);
    expect(findIssues(result, 'SKILL_IMPLICIT_REFERENCE')).toHaveLength(0);
  });

  it('should handle mixed: some implicit, some orphaned', async () => {
    const { skillPath } = createTransitiveSkillStructure(
      getTempDir(),
      {
        'referenced.md': '# Referenced\n\nContent.',
        'orphan.md': '# Orphan\n\nContent.',
      },
      createSkillContent(skillFrontmatter(), '\n# Skill\n\nSee `referenced.md` for details.'),
    );
    const result = await validateSkillWithUnreferencedFileCheck(skillPath, getTempDir());

    expect(findIssues(result, 'SKILL_IMPLICIT_REFERENCE')).toHaveLength(1);
    expect(findIssues(result, 'SKILL_UNREFERENCED_FILE')).toHaveLength(1);
  });
});

// 5. Unreferenced files — checkUnreferencedFiles=false

describe('transitive link traversal — unreferenced files disabled', () => {
  const { getTempDir } = setupTempDir('skill-no-unreferenced-');

  it('should NOT report SKILL_UNREFERENCED_FILE when checkUnreferencedFiles=false', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(),
      { 'orphan.md': '# Orphan\n\nNot linked.' },
      createSkillContent(skillFrontmatter(), SKILL_BODY_NO_LINKS),
    );

    expect(findIssues(result, 'SKILL_UNREFERENCED_FILE')).toHaveLength(0);
  });
});

// 6. Circular links

describe('transitive link traversal — circular links', () => {
  const { getTempDir } = setupTempDir('skill-circular-');

  it('should handle circular links (A->B->A) without infinite loop', async () => {
    const result = await assertLinkedFilesFound(
      getTempDir(),
      { 'a.md': '# A\n\nSee [B](./b.md).', 'b.md': '# B\n\nSee [A](./a.md).' },
      skillWithLink('./a.md', 'A'),
      ['a.md', 'b.md'],
    );
    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
  });
});

// 7. Transitive links (SKILL->A->B)

describe('transitive link traversal — transitive links', () => {
  const { getTempDir } = setupTempDir('skill-transitive-');

  it('should traverse transitive links (SKILL->A->B)', async () => {
    await assertLinkedFilesFound(
      getTempDir(),
      { 'a.md': '# A\n\nSee [B](./b.md).', 'b.md': '# B\n\nLeaf node.' },
      skillWithLink('./a.md', 'A'),
      ['a.md', 'b.md'],
    );
  });
});

// 8. CLAUDE.md and README.md never flagged as unreferenced

describe('transitive link traversal — excluded from unreferenced', () => {
  const { getTempDir } = setupTempDir('skill-excluded-');

  it('should never flag CLAUDE.md or README.md as unreferenced', async () => {
    const issues = await checkUnreferencedIssues(
      getTempDir(),
      { 'CLAUDE.md': '# Claude config', 'README.md': '# README' },
      createSkillContent(skillFrontmatter(), '\n# Skill\n\nNo links to those files.'),
    );
    expect(issues).toHaveLength(0);
  });

  it('should never flag navigation file patterns as unreferenced', async () => {
    const issues = await checkUnreferencedIssues(
      getTempDir(),
      { 'index.md': '# Index', 'toc.md': '# TOC', 'overview.md': '# Overview' },
      createSkillContent(skillFrontmatter(), SKILL_BODY_NO_LINKS),
    );
    expect(issues).toHaveLength(0);
  });
});

// 9. Non-markdown asset linked — existence check, no traversal

describe('transitive link traversal — non-markdown assets', () => {
  const { getTempDir } = setupTempDir('skill-assets-');

  it('should check existence of non-markdown assets without traversing', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), { 'image.png': 'fake-png-data' }, skillWithLink('./image.png', 'diagram'),
    );

    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
    expect(result.linkedFiles ?? []).toHaveLength(0);
  });

  it('should report LINK_INTEGRITY_BROKEN for missing non-markdown asset', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, skillWithLink('./missing-image.png', 'diagram'),
    );

    const issues = findIssues(result, 'LINK_INTEGRITY_BROKEN');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('missing-image.png');
  });
});

// 10. External URLs and anchor-only links — skipped

describe('transitive link traversal — skipped link types', () => {
  const { getTempDir } = setupTempDir('skill-skipped-');

  it('should skip external URLs and anchor-only links', async () => {
    const body =
      '\n# Skill\n\n' +
      'See [external](https://example.com).\n' +
      'See [anchor](#heading).\n' +
      'See [email](mailto:user@example.com).\n';

    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, createSkillContent(skillFrontmatter(), body),
    );

    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
    expect(findIssues(result, 'LINK_OUTSIDE_SKILL_DIR')).toHaveLength(0);
  });
});

// Edge: links with anchors to existing files

describe('transitive link traversal — links with anchors', () => {
  const { getTempDir } = setupTempDir('skill-anchors-');

  it('should resolve links with anchor fragments to the correct file', async () => {
    const files = { 'docs/guide.md': '# Guide\n\n## Section\n\nContent.' };
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), files, skillWithLink('./docs/guide.md#section', 'guide section'),
    );

    expect(result.linkedFiles).toHaveLength(1);
    expect(result.linkedFiles?.[0]?.path).toContain('guide.md');
    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
  });
});

// Edge: URL-encoded paths (%20, %26, etc.)

describe('transitive link traversal — URL-encoded paths', () => {
  const { getTempDir } = setupTempDir('skill-url-encoded-');

  it('should resolve %20-encoded spaces in link paths', async () => {
    const files = { 'My Folder/target.md': '# Target\n\nContent.' };
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), files, skillWithLink('My%20Folder/target.md', 'target'),
    );

    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
    expect(result.linkedFiles).toHaveLength(1);
    expect(result.linkedFiles?.[0]?.path).toContain('target.md');
  });

  it('should resolve %26-encoded ampersands in link paths', async () => {
    const files = { 'Fraud & Investigations/CLAUDE.md': '# Fraud\n\nContent.' };
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), files, skillWithLink('Fraud%20%26%20Investigations/CLAUDE.md', 'fraud'),
    );

    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
  });

  it('should handle invalid percent-encoding gracefully', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, skillWithLink('bad%ZZencoding.md', 'bad'),
    );

    // Should not crash — falls back to raw href, reports broken link
    const issues = findIssues(result, 'LINK_INTEGRITY_BROKEN');
    expect(issues).toHaveLength(1);
  });
});

// Edge: no rootDir provided — defaults to dirname(skillPath)

describe('transitive link traversal — rootDir default', () => {
  const { getTempDir } = setupTempDir('skill-rootdir-default-');

  it('should default rootDir to dirname(skillPath) when not provided', async () => {
    const { skillPath } = createTransitiveSkillStructure(
      getTempDir(), { 'doc.md': '# Doc\n\nContent.' }, skillWithLink('./doc.md', 'doc'),
    );

    const result = await validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, validation: {} });

    expect(result.linkedFiles).toHaveLength(1);
    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
  });
});

// I1 fix (#126): directory links in the config-less audit path

describe('transitive link traversal — directory links', () => {
  const { getTempDir } = setupTempDir('skill-directory-links-');

  it('should report LINK_INTEGRITY_BROKEN for a link to a MISSING directory', async () => {
    const { result } = await createAndValidateTransitiveSkill(
      getTempDir(), {}, skillWithLink('./missing-dir/', 'missing dir'),
    );

    const issues = findIssues(result, 'LINK_INTEGRITY_BROKEN');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('missing-dir/');
    expect(result.summary.errors).toBeGreaterThan(0);
  });

  it('should NOT report LINK_INTEGRITY_BROKEN for a link to an EXISTING directory', async () => {
    const tempDir = getTempDir();
    // Create a subdirectory (no files needed — existence is the check)
    const { skillPath } = createTransitiveSkillStructure(
      tempDir, {}, skillWithLink('./existing-dir/', 'existing dir'),
    );
    // Create the directory after the skill structure so createTransitiveSkillStructure
    // does not try to write a file into it
    mkdirSyncReal(safePath.join(tempDir, 'existing-dir'), { recursive: true });

    const result = await validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, validation: {} });
    expect(findIssues(result, 'LINK_INTEGRITY_BROKEN')).toHaveLength(0);
  });
});

// Kebab-case detection — skill

describe('kebab-case detection — skill', () => {
  const { getTempDir } = setupTempDir('skill-kebab-');

  it('emits SKILL_NAME_NOT_KEBAB_CASE alongside schema error for invalid names', async () => {
    const skillPath = safePath.join(getTempDir(), 'SKILL.md');
    writeFileSync(
      skillPath,
      [
        '---',
        'name: Bad_Name',
        'description: A test skill with non-kebab-case name (long enough to clear thresholds).',
        '---',
        '',
        '# Bad Name',
        '',
        'Body.',
      ].join('\n'),
    );
    const result = await validateSkill({ run: undefined, resourcesValidation: {}, side: 'source', unreadable: 'refuse', skillPath, validation: {} });
    const codes = result.issues.map((i) => i.code);
    expect(codes).toContain('SKILL_NAME_NOT_KEBAB_CASE');
    const kebabIssue = result.issues.find((i) => i.code === 'SKILL_NAME_NOT_KEBAB_CASE');
    expect(kebabIssue?.severity).toBe('info');
  });
});
