/**
 * Integration test for the FULL `runSkillTestHarness` executor→grader pipeline
 * (issue #145 Task 9). A trivial fixture skill (2 evals) is staged into a REAL
 * temp harness; the per-eval executor and grader spawns are driven by an INJECTED
 * fake `claude` (opts.spawn) so no real install is needed. Preflight is stubbed to
 * pass (there is no `claude` binary in CI); staging runs for real.
 *
 * Asserts the load-bearing Task-9 invariants end to end:
 *  - VAT (not the model) writes grading.json + friction.json to results/;
 *  - the vat-only grader dir is OUTSIDE the skill's harness sandbox (forgery-proof);
 *  - all-pass → exit 0; an executor CLEAN failure + failing fragment → exit FINDINGS;
 *  - a forged grader-fragment nonce → exit 1 (never laundered into a verdict).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { skillTestFailureReason } from '../../src/skill-test/failure-reason.js';
import { runSkillTestHarness, type RunHarnessOptions } from '../../src/skill-test/run-harness.js';
import { isUnderRoot, makeHarnessFakeSpawn } from '../skill-test/spawn-stub.js';
import { useScratchTmpdir } from '../test-helpers.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test (and every child
// a test spawns), so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-9-');

vi.mock('../../src/skill-test/preflight.js', async (io) => (await import('../skill-test/preflight-stub.js')).passingPreflight(io));

const FIXTURE_SKILL = 'fixture-skill';
const GRADING_JSON = 'grading.json';
const SKILL_MD = '---\nname: fixture-skill\ndescription: A trivial fixture skill for the harness integration test.\n---\n\n# Fixture\n';

let tempDir: string;

/** Create the fixture skill dir (SKILL.md + a 2-eval evals.json) and return its path. */
function writeFixtureSkill(): string {
  return writeFixtureSkillWithEvals([
    { id: 'alpha', prompt: 'do alpha', expectations: ['alpha works'] },
    { id: 'beta', prompt: 'do beta', expectations: ['beta works'] },
  ]);
}

/** Create the fixture skill dir with a caller-supplied eval list; return its path. */
function writeFixtureSkillWithEvals(evals: unknown[]): string {
  const skillDir = safePath.join(tempDir, FIXTURE_SKILL);
  mkdirSyncReal(safePath.join(skillDir, 'evals'), { recursive: true });
  writeFileSync(safePath.join(skillDir, 'SKILL.md'), SKILL_MD, 'utf8');
  writeFileSync(
    safePath.join(skillDir, 'evals', 'evals.json'),
    JSON.stringify({ skill_name: FIXTURE_SKILL, evals }) + '\n',
    'utf8',
  );
  return skillDir;
}

/** Base harness options: real staging of the fixture skill into a real `out` dir. */
function harnessOpts(skillDir: string, spawn: RunHarnessOptions['spawn']): RunHarnessOptions {
  return {
    subject: FIXTURE_SKILL,
    repoRoot: tempDir,
    out: safePath.join(tempDir, 'harness'),
    subjectSource: { path: skillDir },
    subjectScaffoldDir: skillDir,
    subjectInPlace: false,
    acknowledgedRunsSkillCode: true,
    allowUnverifiedSkillSource: true,
    ...(spawn === undefined ? {} : { spawn }),
  };
}

/** Run the harness, mapping a thrown harness error to its exit code (mirrors run.ts). */
async function runToExit(opts: RunHarnessOptions): Promise<{
  exitCode: number;
  reason?: string;
  description: string;
  evals?: ReadonlyArray<{ id: string; passed: boolean }>;
}> {
  try {
    const result = await runSkillTestHarness(opts);
    return result.exitCode === ExitCode.ERROR
      ? { exitCode: result.exitCode, reason: result.reason, description: result.description }
      : { exitCode: result.exitCode, description: result.description, evals: result.evals };
  } catch (err) {
    return { exitCode: ExitCode.ERROR, reason: skillTestFailureReason(err), description: err instanceof Error ? err.message : String(err) };
  }
}

describe('runSkillTestHarness — executor→grader pipeline (integration)', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-harness-int-'));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('all-pass: VAT writes grading.json + friction.json and the grader dir is OUTSIDE the harness root', async () => {
    const skillDir = writeFixtureSkill();
    const fake = makeHarnessFakeSpawn();
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));

    expect(result.description).toBe('PASS 2/2');
    expect(result.exitCode).toBe(0);

    const resultsDir = safePath.join(tempDir, 'harness', 'results');
    expect(existsSync(safePath.join(resultsDir, GRADING_JSON))).toBe(true);
    expect(existsSync(safePath.join(resultsDir, 'friction.json'))).toBe(true);
    const grading = JSON.parse(readFileSync(safePath.join(resultsDir, GRADING_JSON), 'utf8'));
    expect(grading.summary).toEqual({ passed: 2, total: 2 });

    // Security invariant: every grader spawn ran OUTSIDE the skill's harness sandbox.
    const harnessRoot = safePath.join(tempDir, 'harness');
    expect(fake.graderSandboxDirs).toHaveLength(2);
    for (const dir of fake.graderSandboxDirs) {
      expect(isUnderRoot(dir, harnessRoot)).toBe(false);
    }
  });

  it('the vat-only grader dir name does NOT encode the integrity nonce (nonce stays stdin-only)', async () => {
    // Finding-#1 regression: the grader dir lives in the world-listable OS temp dir and its name
    // reaches the grader's --add-dir argv, so same-user skill code could `ls <tmp>` / read `ps`.
    // The dir MUST be named by an independent random token, never the integrity nonce — otherwise a
    // skill could harvest the nonce and forge a valid-nonce passing fragment.
    const skillDir = writeFixtureSkill();
    const fake = makeHarnessFakeSpawn();
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));

    expect(result.exitCode).toBe(0);
    expect(fake.graderNonces).toHaveLength(2);
    expect(fake.graderSandboxDirs).toHaveLength(2);
    for (const nonce of fake.graderNonces) {
      expect(nonce).not.toBe(''); // the nonce really was delivered (via the prompt / stdin)
      for (const dir of fake.graderSandboxDirs) {
        expect(dir).not.toContain(nonce);
      }
    }
  });

  it.each([
    ['as it is set', 'VAT_TEST_PASS_ENV'],
    // Names ignore case nowhere else.
    ...(process.platform === 'win32' ? [['set in another casing (Windows only)', 'Vat_Test_Pass_Env']] : []),
  ])('passEnv hands the executor a variable %s', async (_how, name) => {
    vi.stubEnv(name, 'forwarded');
    const seen: unknown[] = [];
    const fake = makeHarnessFakeSpawn({ onExecutorSpawn: (opts) => { seen.push(opts.env['VAT_TEST_PASS_ENV']); } });
    try {
      await runToExit({ ...harnessOpts(writeFixtureSkill(), fake.spawn), passEnv: ['VAT_TEST_PASS_ENV'] });
      expect(seen).toEqual(['forwarded', 'forwarded']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an executor CLEAN failure + failing fragment exits FINDINGS, never ERROR', async () => {
    const skillDir = writeFixtureSkill();
    const fake = makeHarnessFakeSpawn({ executorStatus: 1, graderPassed: false });
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));
    expect(result.description).toBe('FAIL 0/2');
    expect(result.exitCode).toBe(ExitCode.FINDINGS);
  });

  it('composite verdict FAILs (FINDINGS) when output passes but a tool verdict fails, and VAT writes tool-eval.json', async () => {
    // One eval declaring toolExpectations. The fake grader passes the output
    // expectation but emits a FAILING tool verdict → output all-green but the
    // COMPOSITE verdict FAILs → exit FINDINGS, with the verdict living in tool-eval.json.
    const skillDir = writeFixtureSkillWithEvals([
      { id: 'gamma', prompt: 'do gamma', expectations: ['gamma works'], toolExpectations: { mustRun: ['csvsum'] } },
    ]);
    const fake = makeHarnessFakeSpawn({ graderPassed: true, graderToolPassed: false });
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));

    // Output counts read all-green (1/1) but the tool suffix explains the composite FAIL.
    expect(result.description).toBe('FAIL 1/1 (1 tool)');
    expect(result.exitCode).toBe(ExitCode.FINDINGS);
    // The per-eval verdict is the COMPOSITE one: a green output with a red tool verdict failed.
    expect(result.evals).toEqual([{ id: 'gamma', passed: false }]);

    const resultsDir = safePath.join(tempDir, 'harness', 'results');
    const toolEvalPath = safePath.join(resultsDir, 'tool-eval.json');
    expect(existsSync(toolEvalPath)).toBe(true);
    const toolEval = JSON.parse(readFileSync(toolEvalPath, 'utf8'));
    expect(toolEval.evals).toHaveLength(1);
    expect(toolEval.evals[0]).toMatchObject({ evalId: 'gamma', passed: false });
    // Channel separation (C2): the tool verdict must NOT leak into grading.json.
    const grading = JSON.parse(readFileSync(safePath.join(resultsDir, GRADING_JSON), 'utf8'));
    expect(grading.summary).toEqual({ passed: 1, total: 1 });
    expect(JSON.stringify(grading)).not.toContain('mustRun');
  });

  it('tier-0 FAILURE gates tier 1: tier-1 evals are SKIPPED (not passed), exit 1 (FINDINGS), summary names the skipped tier', async () => {
    // Two tiers: a cheap foundational eval (tier 0) that FAILS, and an expensive
    // eval (tier 1) that WOULD pass. The gate must stop the run after tier 0 so
    // tier 1 never grades — its eval is SKIPPED (a distinct state, never passed).
    const skillDir = writeFixtureSkillWithEvals([
      { id: 'foundational', tier: 0, prompt: 'do foundational', expectations: ['foundational works'] },
      { id: 'expensive', tier: 1, prompt: 'do expensive', expectations: ['expensive works'] },
    ]);
    const fake = makeHarnessFakeSpawn({ graderPassedFor: (id) => (id === 'foundational' ? false : true) });
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));

    // Fail-fast run = eval FAILURE → exit FINDINGS, and the summary names the skipped tier.
    expect(result.exitCode).toBe(ExitCode.FINDINGS);
    expect(result.description).toContain('FAIL');
    expect(result.description).toContain('SKIPPED (fail-fast): tier 1 and above (1 eval) — gated by tier 0 failure');
    // Only what ran is listed: the skipped eval was never graded, so it is neither passed nor failed.
    expect(result.evals).toEqual([{ id: 'foundational', passed: false }]);

    // Only tier 0 was graded — the tier-1 eval was SKIPPED, never counted as passed.
    const resultsDir = safePath.join(tempDir, 'harness', 'results');
    const grading = JSON.parse(readFileSync(safePath.join(resultsDir, GRADING_JSON), 'utf8'));
    expect(grading.summary).toEqual({ passed: 0, total: 1 });
    // Only 1 grader spawn ran (tier 0); the gate stopped tier 1 before launching it.
    expect(fake.graderSandboxDirs).toHaveLength(1);
  });

  it('tier-0 all-pass: tier 1 runs and both tiers are graded (no skips, exit 0)', async () => {
    const skillDir = writeFixtureSkillWithEvals([
      { id: 'foundational', tier: 0, prompt: 'do foundational', expectations: ['foundational works'] },
      { id: 'expensive', tier: 1, prompt: 'do expensive', expectations: ['expensive works'] },
    ]);
    const fake = makeHarnessFakeSpawn();
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));

    expect(result.exitCode).toBe(0);
    expect(result.description).toBe('PASS 2/2');
    expect(result.description).not.toContain('SKIPPED');

    // Both tiers graded — the gate did not fire, so tier 1 ran too.
    const resultsDir = safePath.join(tempDir, 'harness', 'results');
    const grading = JSON.parse(readFileSync(safePath.join(resultsDir, GRADING_JSON), 'utf8'));
    expect(grading.summary).toEqual({ passed: 2, total: 2 });
    expect(fake.graderSandboxDirs).toHaveLength(2);
  });

  it('a forged grader-fragment nonce is rejected (exit 1) and a PRIOR run\'s stale friction.json is wiped first', async () => {
    const skillDir = writeFixtureSkill();
    // Simulate a reused/interrupted harness: pre-seed a stale friction.json under
    // results/ (as a prior run — or a crash before cleanup — would leave behind).
    const resultsDir = safePath.join(tempDir, 'harness', 'results');
    // 0700, as the prior run left the harness root: VAT never re-modes an --out it did not create.
    mkdirSyncReal(resultsDir, { recursive: true, mode: 0o700 });
    const frictionPath = safePath.join(resultsDir, 'friction.json');
    writeFileSync(
      frictionPath,
      JSON.stringify({ items: [{ severity: 'error', category: 'path-assumption', message: 'STALE from a prior run' }] }),
      'utf8',
    );

    // A forged nonce throws in the grader (pre-merge), so this run never writes its
    // own friction.json. The pre-pipeline wipe must still have removed the stale one
    // so the finally cannot echo a prior run's friction as if it were this run's.
    const fake = makeHarnessFakeSpawn({ forgeNonce: true });
    const result = await runToExit(harnessOpts(skillDir, fake.spawn));
    expect(result.exitCode).toBe(ExitCode.ERROR);
    expect(result.reason).toBe('internal');
    expect(existsSync(frictionPath)).toBe(false);
  });
});
