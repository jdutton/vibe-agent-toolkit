/**
 * System tests for the top-level `vat validate` command.
 *
 * `vat validate` runs every validator the project's config declares — and only
 * those. Surfaces are discovered from vibe-agent-toolkit.config.yaml, so a
 * project with no `skills:` block does not run skill validation, and vice
 * versa. It is source-level only and never inspects built dist artifacts.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, describe, expect, it } from 'vitest';
import * as YAML from 'yaml';

import { orchestratorReportOf, phaseDataMismatches } from '../helpers/published-phase.js';

import {
  createSkillMarkdown,
  createSkillsConfigYaml,
  createTempDirTracker,
  executeCli,
  getBinPath,
  writeTestFile,
} from './test-common.js';

const TEMP_DIR_PREFIX = 'vat-validate-test-';
const VAT_CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const SKILL_INCLUDE_GLOB = 'resources/skills/**/SKILL.md';
const SKILL_SOURCE_PATH = safePath.join('resources', 'skills', 'SKILL.md');


/** The names of the phases a published report carries. */
function phaseNames(stdout: string): string[] {
  return (orchestratorReportOf(stdout).data?.phases ?? []).map((phase) => phase.name);
}
/** A markdown file with nothing for the resources validator to complain about. */
const CLEAN_MARKDOWN = '# Title\n\nNo links here.\n';

/** A minimal resources config block (presence is what enables the surface). */
const RESOURCES_CONFIG = `resources:
  exclude:
    - "node_modules/**"
`;

function setupValidateTestSuite() {
  const binPath = getBinPath(import.meta.url);
  const { createTempDir, cleanupTempDirs } = createTempDirTracker(TEMP_DIR_PREFIX);

  const writeConfig = (dir: string, content: string) =>
    writeTestFile(safePath.join(dir, VAT_CONFIG_FILENAME), content);

  const writeSkillSource = (dir: string, skillName: string) => {
    mkdirSyncReal(safePath.join(dir, 'resources', 'skills'), { recursive: true });
    writeTestFile(safePath.join(dir, SKILL_SOURCE_PATH), createSkillMarkdown(skillName));
  };

  const runValidate = (dir: string, extraArgs: string[] = []) =>
    executeCli(binPath, ['--cwd', dir, 'validate', ...extraArgs]);

  /** The skills surface's own verb, alone: what an orchestrated `skills` phase must agree with. */
  const runSkillsValidate = (dir: string) => executeCli(binPath, ['--cwd', dir, 'skills', 'validate']);

  return { createTempDir, cleanupTempDirs, writeConfig, writeSkillSource, runValidate, runSkillsValidate };
}

describe('vat validate command (system test)', () => {
  const suite = setupValidateTestSuite();

  afterEach(() => {
    suite.cleanupTempDirs();
  });

  it('runs the resources surface when only resources is configured', async () => {
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, RESOURCES_CONFIG);
    writeTestFile(safePath.join(tempDir, 'README.md'), CLEAN_MARKDOWN);

    const result = await suite.runValidate(tempDir);

    expect(result.status).toBe(0);
    expect(orchestratorReportOf(result.stdout).status).toBe('ok');
    // skills surface must not run when no skills block is present; checks runs with resources
    expect(phaseNames(result.stdout)).toEqual(['resources', 'checks']);
  });

  it('runs the skills surface when only skills is configured', async () => {
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, createSkillsConfigYaml([SKILL_INCLUDE_GLOB]));
    suite.writeSkillSource(tempDir, 'test-skill');

    const result = await suite.runValidate(tempDir);

    expect(result.status).toBe(0);
    expect(phaseNames(result.stdout)).toEqual(['skills']);
    // Not `ok`: the fixture's `version:` frontmatter key is a
    // SKILL_FRONTMATTER_EXTRA_FIELDS warning, published on the envelope.
    expect(orchestratorReportOf(result.stdout).status).toBe('findings');
  });

  it('discovers configured surfaces when run from a subdirectory', async () => {
    // Regression: config must be read from the resolved project root, not the
    // invocation cwd — otherwise a subdirectory run finds no config and falsely
    // passes with "No configured validators".
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, RESOURCES_CONFIG);
    writeTestFile(safePath.join(tempDir, 'README.md'), CLEAN_MARKDOWN);
    const subDir = safePath.join(tempDir, 'packages', 'foo');
    mkdirSyncReal(subDir, { recursive: true });

    const result = await suite.runValidate(subDir);

    expect(result.status).toBe(0);
    expect(phaseNames(result.stdout)).toEqual(['resources', 'checks']);
  });

  it('refuses a run with no surface configured — it examined nothing — and warns on stderr', async () => {
    // A gate that checked nothing is not a pass: the writer refuses the run
    // (exit 1), and the stderr warning names the likely config typo
    // (e.g. `recources:`).
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, '{}\n');

    const result = await suite.runValidate(tempDir);

    expect(result.status).toBe(1);
    const report = orchestratorReportOf(result.stdout);
    expect([report.examined, report.findings.map((finding) => finding.code)]).toEqual([0, ['RESOURCE_CHECK_BROKEN']]);
    expect(result.stderr).toContain('nothing to validate');
  });

  // A configured surface that examined nothing is a refusal of ITS phase, whatever the others found.
  // The zero-examined check used to be made once, on the sum: a `skills.include` matching nothing
  // beside a healthy `resources:` surface was `status: ok`, exit 0 — while `vat skills validate`
  // alone, on the same config, refused.
  it('refuses a configured skills surface that matched no SKILL.md exactly as `vat skills validate` alone does, a healthy resources surface beside it', async () => {
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, `${RESOURCES_CONFIG}${createSkillsConfigYaml(['skilz/**/SKILL.md'])}`);
    writeTestFile(safePath.join(tempDir, 'README.md'), CLEAN_MARKDOWN);
    suite.writeSkillSource(tempDir, 'test-skill');

    const alone = await suite.runSkillsValidate(tempDir);
    const orchestrated = await suite.runValidate(tempDir);

    // The control: the verb alone refuses this config.
    expect(alone.status).toBe(1);
    const aloneRefusal = (YAML.parse(alone.stdout) as { findings: { code: string; severity: string; message: string }[] }).findings;
    expect(aloneRefusal.map((finding) => finding.code)).toEqual(['RESOURCE_CHECK_BROKEN']);

    const report = orchestratorReportOf(orchestrated.stdout);
    expect(orchestrated.status).toBe(alone.status);
    expect(report.status).toBe('findings');
    // The same finding, word for word — one contract for "a configured phase examined nothing".
    expect(report.findings).toEqual(aloneRefusal);
    expect((report.data?.phases ?? []).map((phase) => [phase.name, phase.status, phase.examined > 0])).toEqual([
      ['resources', 'ok', true],
      ['checks', 'ok', true],
      ['skills', 'findings', false],
    ]);
    // stderr says what the document says.
    expect(orchestrated.stderr).toContain('Nothing was examined: 0 skills');
  });

  it('fails the retired --only with an explanation, not Commander\'s unknown-option error', async () => {
    const tempDir = suite.createTempDir();
    suite.writeConfig(tempDir, RESOURCES_CONFIG);

    // End-to-end because the contract is a WIRING one and no unit can see it:
    // the flag has to still be declared on the command for our message to be
    // the one that prints. Delete the hidden Option and every unit test here
    // still passes while the real CLI regresses to `unknown option '--only'`.
    const result = await suite.runValidate(tempDir, ['--only', 'skills']);

    // ERROR: a flag the command no longer has is a usage mistake, not a finding.
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain('unknown option');
    expect(result.stderr).toContain("'--only' was removed");
    expect(result.stderr).toContain('vat build --only');
  });

  it('does not advertise the retired --only in help', async () => {
    // Hidden on purpose: a retired flag is not a feature to discover, and
    // listing it would imply it still selects something.
    const result = await suite.runValidate(suite.createTempDir(), ['--help']);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('--only <');
  });

  it('emits ONE parseable YAML document even when several surfaces run', async () => {
    // The defect: each child's document was streamed straight onto this
    // command's stdout with no `---` between them, so two surfaces produced a
    // single map carrying `status:` and `durationSecs:` twice over and
    // `YAML.parse()` threw "Map keys must be unique at line 7".
    // `vat validate | jq` — which this command's own help recommends — had
    // never worked. A bare `toContain('status: success')` could not see it:
    // that substring was present the whole time.
    const tempDir = suite.createTempDir();
    suite.writeConfig(
      tempDir,
      `${RESOURCES_CONFIG}skills:\n  include:\n    - "${SKILL_INCLUDE_GLOB}"\n`,
    );
    writeTestFile(safePath.join(tempDir, 'README.md'), CLEAN_MARKDOWN);
    suite.writeSkillSource(tempDir, 'test-skill');

    const result = await suite.runValidate(tempDir);

    const phases = orchestratorReportOf(result.stdout).data?.phases ?? [];

    expect(phases.map((p) => p.name)).toEqual(['resources', 'checks', 'skills']);
    // Each validator's own data survives under its own surface — which is
    // exactly what a flat concatenation could not represent.
    expect(phases[0]?.data).toMatchObject({ collections: expect.any(Object) });
    expect(phases[1]?.data).toMatchObject({ checks: expect.any(Array) });
    expect(phases[2]?.data).toMatchObject({ skills: expect.any(Array) });
    // ...and is exactly what that validator's own registered schema describes.
    expect(phaseDataMismatches(orchestratorReportOf(result.stdout), 'validate')).toEqual([]);
  });

  it('exits exactly 1 — not 2 — when a configured validator reports validation errors', async () => {
    const tempDir = suite.createTempDir();
    // resources configured with a markdown file containing a broken internal link
    suite.writeConfig(tempDir, RESOURCES_CONFIG);
    writeTestFile(safePath.join(tempDir, 'README.md'), '# Title\n\n[broken](./does-not-exist.md)\n');

    const result = await suite.runValidate(tempDir);

    // `not.toBe(0)` cannot express this: exit 1 (a validator found problems) and
    // exit 2 (a validator could not run) are different facts for a CI gate, and
    // the surface status must say which one happened.
    expect(result.status).toBe(1);
    const report = orchestratorReportOf(result.stdout);
    expect(report.status).toBe('findings');
    expect(report.data?.phases.map((phase) => phase.status)).toEqual(['findings', 'ok']);
  });
});
