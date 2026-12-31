/**
 * Unit tests for `vat skill test run` CLI orchestration.
 *
 * These tests mock `runSkillTestHarness` entirely so no real binary, staging,
 * or filesystem work runs. The goal is to verify that:
 *   - exit 0  on happy-path success
 *   - exit 2 with `Reason: bootstrap`  when BootstrapNeededError is thrown
 *   - exit 2  when a preflight-class error is thrown (HarnessLocationError)
 *   - exit 1  when an internal/parse-failure error is thrown (InternalHarnessError)
 */

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import * as harness from '@vibe-agent-toolkit/agent-skills';
import { createRegistryIssue, ExitCode, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { classifyFsFault, safePath, toForwardSlash, VatError } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal, findProjectRoot } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';

// Imported from SOURCE, not through the `@vibe-agent-toolkit/agent-skills` barrel
// the rest of this file uses. That barrel resolves through the package's `exports`
// map to `dist/`, so a domain change made in the same commit as its CLI-visible
// consequence would be invisible here until someone rebuilt — and an `instanceof`
// against a dist copy of the class can never match a src instance anyway. These
// three modules are asserted about DIRECTLY (their contract is the exit code and
// the published schema), so they come from src, exactly as agent-skills' own unit
// tests import them.
import { skillTestFailureReason } from '../../agent-skills/src/skill-test/failure-reason.js';
import { GradingReportJsonSchema, GradingSummarySchema } from '../../agent-skills/src/skill-test/grading-schema.js';
import { HarnessLockBusyError } from '../../agent-skills/src/skill-test/lock.js';
import * as pluginBuild from '../src/commands/claude/plugin/build.js';
import { buildKnobs, createSkillTestConfigureCommand } from '../src/commands/skill/test/configure.js';
import {
  buildMemoKey,
  createSkillTestRunCommand,
  deriveDeclaredExecutableNames,
  descriptorsToRecord,
  isPathSourceTarget,
  parseWithFlags,
  resolveBaseline,
  resolveCappedKnob,
  resolveCompanionSources,
  resolveCompanionSpec,
  resolveSubjectForTest,
  runSkillTestRun,
  type BuildFlags,
  type BuildMemo,
} from '../src/commands/skill/test/run.js';
import { findDeclaredSkillForSourceDir, resetSkillDiscoveryCache } from '../src/skill-resolution/index.js';

import {
  setupReferenceFixture,
  type NestedProjectFixture,
  type ReferenceFixture,
  type ReferenceFixtureSpec,
} from './skill-resolution/helpers.js';
import { createTestTempDir } from './system/test-common.js';

/** VAT project config filename — shared constant so the literal isn't repeated 3+ times. */
const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';

/** Path-form subject so resolution returns `source` without a declared skill. */
const PATH_SUBJECT = './my-skill';

/** Name of the config-declared (buildable) pool skill used across resolution tests. */
const DECLARED_POOL = 'declared-pool';

/** Pinned model string used across the #7 path-honors-config tests. */
const SONNET_MODEL = 'claude-sonnet-5';

/** A fresh per-call build memo (run.ts creates one per run; unit tests create their own). */
function newBuildMemo(): BuildMemo {
  return new Set();
}

/** The baseline A/B flag and its Commander negation — asserted by several suites below. */
const BASELINE_FLAG = '--baseline';
const NO_BASELINE_FLAG = '--no-baseline';

/** Silence + capture stderr so a one-line note is observable AND its absence assertable. */
function spyStderr() {
  return vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
}

/**
 * Parse `--baseline`/`--no-baseline` through the REAL command. `parseOptions`
 * populates `opts()` WITHOUT invoking the action, so no run is attempted.
 */
function parseBaselineFlag(argv: string[]): unknown {
  const command = createSkillTestRunCommand();
  command.parseOptions(['my-skill', ...argv]);
  return command.opts()['baseline'];
}

/**
 * The `summary` subschema as PUBLISHED, wherever toJsonSchema nested it (named
 * generation puts the root under `definitions`, anonymous generation inlines it).
 * Tolerating both means a change in that layout surfaces as the "publishes a summary
 * subschema at all" control failing, rather than as the invariant assertions
 * silently passing over an empty object.
 */
function publishedSummarySchema(): Record<string, unknown> {
  const schema = GradingReportJsonSchema as {
    definitions?: Record<string, { properties?: Record<string, unknown> }>;
    properties?: Record<string, unknown>;
  };
  const root = schema.properties ?? Object.values(schema.definitions ?? {})[0]?.properties ?? {};
  return root['summary'] as Record<string, unknown>;
}

/**
 * The `configure` analog of {@link parseBaselineFlag} — `configure` persists the
 * setting, so its own negation has to round-trip through the same Commander
 * tri-state (and the same declaration-order trap).
 */
function parseConfigureBaselineFlag(argv: string[]): unknown {
  const command = createSkillTestConfigureCommand();
  command.parseOptions(['my-skill', ...argv]);
  return command.opts()['baseline'];
}

/**
 * Render the `.addHelpText('after', …)` epilogue, which `helpInformation()` alone
 * does NOT include — it is emitted by `outputHelp()`, so the writer has to be
 * captured. That epilogue is where the Artifacts/Model/Exit Codes prose lives.
 */
function renderFullHelp(command: ReturnType<typeof createSkillTestRunCommand>): string {
  let buffer = '';
  command.configureOutput({
    writeOut: (s: string) => {
      buffer += s;
    },
  });
  command.outputHelp();
  return buffer;
}

/**
 * {@link renderFullHelp} with every whitespace run collapsed to one space, so a
 * PROSE assertion pins the sentence rather than Commander's line wrapping —
 * re-wording a paragraph must not have to be mirrored into an expected `\n  `.
 */
function renderFullHelpFlat(command: ReturnType<typeof createSkillTestRunCommand>): string {
  return renderFullHelp(command).replaceAll(/\s+/g, ' ');
}

/** Write a minimal SKILL.md into a mock-built dist dir (verifyBuiltDist requires it). */
function writeDistSkillMd(distDir: string): void {
  writeFileSync(
    safePath.join(distDir, 'SKILL.md'),
    '---\nname: dist-skill\ndescription: Synthetic built SKILL.md for mock dist verification.\n---\n\nBody.\n',
  );
}

/**
 * Spy `packageSkill` with a mock that behaves like the real thing in the TWO ways
 * run.ts now depends on: it CREATES its `outputPath` AND writes a `SKILL.md` inside
 * it. run.ts verifies the dist materialized (dir + SKILL.md) after a "successful"
 * build, so a mock that omitted either would (correctly) be reported as a build
 * that produced no output / no skill.
 */
function spyPackageSkillCreatingDist(postBuildIssues: readonly ValidationIssue[] = []) {
  return vi.spyOn(harness, 'packageSkill').mockImplementation((async (
    _skillPath: string,
    options: { outputPath: string },
  ) => {
    mkdirSyncReal(options.outputPath, { recursive: true });
    writeDistSkillMd(options.outputPath);
    return { postBuildIssues };
  }) as never);
}

/**
 * Spy `runClaudePluginBuild` (the marketplace-wide build behind a plugin-local
 * skill) with a mock that creates the given skills' dist dirs (each with a
 * `SKILL.md`) — one call materializes EVERY skill in the marketplace, which is
 * exactly why the memo keys plugin-local builds by marketplace rather than by skill.
 */
function spyPluginBuildCreatingDists(distDirs: string[]) {
  return vi.spyOn(pluginBuild, 'runClaudePluginBuild').mockImplementation((async () => {
    for (const dir of distDirs) {
      mkdirSyncReal(dir, { recursive: true });
      writeDistSkillMd(dir);
    }
    return [];
  }) as never);
}

/** The `--with` alias used across companion-failure tests (deliberately != the declared skill name). */
const COMPANION_ALIAS = 'my-helper';

/** Name of the config-declared PLUGIN-LOCAL skill used in the destructive-build tests. */
const PLUGIN_LOCAL_SKILL = 'plug-solo';

/** Message a mocked build failure carries — asserted to survive into the surfaced error/note. */
const BUILD_FAILURE_MESSAGE = 'synthetic build failure';

/** Build gating with the §12 ack present and no build-skipping flags — the common case. */
const ACKED_BUILD_FLAGS: BuildFlags = { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true };

/** Spy `packageSkill` with a build that THROWS — the genuine pool build-failure path. */
function spyPackageSkillFailing() {
  return vi.spyOn(harness, 'packageSkill').mockImplementation((() => {
    throw new Error(BUILD_FAILURE_MESSAGE);
  }) as never);
}

/** Message of a caught unknown error (tests assert on the surfaced text). */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve a declared-skill companion that is EXPECTED to fail, returning the thrown
 * error (never re-throwing) so a test can assert both its class and its message.
 */
async function companionBuildError(sourceDir: string, repoRoot: string, optional: boolean): Promise<unknown> {
  return resolveCompanionSpec(
    COMPANION_ALIAS,
    { path: sourceDir },
    repoRoot,
    ACKED_BUILD_FLAGS,
    optional,
    newBuildMemo(),
  ).catch((e: unknown) => e);
}

// Fixture + spies shared by the M2 (security ack) and issue #158 (companion build)
// end-to-end tests: a DECLARED_POOL project with process.cwd() mocked to its root
// and packageSkill spied so the tests can assert whether a build actually ran.
function setupDeclaredPoolFixtureWithPkgSpy() {
  const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
  resetSkillDiscoveryCache();
  vi.spyOn(process, 'cwd').mockReturnValue(fx.root);
  const pkg = spyPackageSkillCreatingDist();
  return { fx, pkg };
}

/**
 * Real temp dirs standing in for a harness root, so the `Harness:` presence check
 * is exercised against the FILESYSTEM (what the CLI actually asks) rather than a
 * re-derived keep/--out/--workdir predicate.
 */
const harnessTempDirs: string[] = [];

/** A harness root that SURVIVED the run — the directory exists on disk. */
function liveHarnessDir(): string {
  const dir = createTestTempDir('vat-harness-live-');
  harnessTempDirs.push(dir);
  return dir;
}

/** A harness root cleanup already removed — a real path that no longer exists. */
function reapedHarnessDir(): string {
  const dir = createTestTempDir('vat-harness-reaped-');
  rmSync(dir, { recursive: true, force: true });
  return dir;
}

function cleanupHarnessTempDirs(): void {
  while (harnessTempDirs.length > 0) {
    rmSync(harnessTempDirs.pop() as string, { recursive: true, force: true });
  }
}

/** An eval suite inside the project the unit tests run in, and the location a finding publishes for it. */
const SUITE_LOCATION = 'skills/x/evals/evals.json';
const SUITE_IN_PROJECT = safePath.join(findProjectRoot(process.cwd()) ?? process.cwd(), SUITE_LOCATION);

/**
 * A harness result with the fields its branch requires filled in: a refused run
 * names its refusal, a completed one its evals — the one-eval default passing
 * exactly when the harness said OK.
 */
function completedDefaults<T extends { exitCode: number }>(result: T): T & Record<string, unknown> {
  if (result.exitCode === ExitCode.ERROR) return { reason: 'preflight', refusal: 'USAGE_INVALID', leftovers: [], ...result };
  return {
    leftovers: [],
    examined: 1,
    evals: [{ id: 'e1', passed: result.exitCode === ExitCode.OK }],
    frictionReportPath: null,
    evalsPath: SUITE_IN_PROJECT,
    ...result,
  };
}

// Mocks runSkillTestHarness with the given result, captures stdout/stderr writes
// while runSkillTestRun executes, and returns the captured write payloads.
async function runAndCaptureStreams(result: {
  harnessPath: string;
  exitCode: number;
  description: string;
  resultsPath?: string;
  workspacesPath?: string;
  reason?: string;
  refusal?: string;
  examined?: number;
  evals?: ReadonlyArray<{ id: string; passed: boolean }>;
  frictionReportPath?: string | null;
  evalsPath?: string;
  leftovers?: readonly unknown[];
}): Promise<{ stdoutCalls: string[]; stderrCalls: string[] }> {
  vi.spyOn(harness, 'runSkillTestHarness').mockResolvedValue(completedDefaults(result) as never);
  if (!vi.isMockFunction(process.exit)) vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

  await runSkillTestRun(PATH_SUBJECT, {});

  return {
    stdoutCalls: stdoutSpy.mock.calls.map((c) => String(c[0])),
    stderrCalls: stderrSpy.mock.calls.map((c) => String(c[0])),
  };
}

/** The one document the run published on stdout, parsed. */
function publishedDocument(stdoutCalls: readonly string[]): Record<string, unknown> {
  return yaml.parse(stdoutCalls.join('')) as Record<string, unknown>;
}

// The run publishes the Report envelope: a failed eval is a FINDING (exit 1 derived
// from the document), and a harness that could not run is a coded REFUSAL (exit 2).
describe('vat skill test run (the published report)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a failed eval is a findings report, exit 1', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { stdoutCalls } = await runAndCaptureStreams({
      harnessPath: '/h',
      resultsPath: '/h/results',
      exitCode: ExitCode.FINDINGS,
      description: 'FAIL 1/2',
      examined: 2,
      evals: [{ id: 'passes', passed: true }, { id: 'fails', passed: false }],
      frictionReportPath: '/h/results/friction.json',
    });
    const document = publishedDocument(stdoutCalls);

    expect(document['status']).toBe('findings');
    expect(document['examined']).toBe(2);
    // `location` is the file to open — the suite — and `field` the eval inside it.
    expect(document['findings']).toEqual([
      expect.objectContaining({ code: 'SKILL_TEST_EVAL_FAILED', severity: 'error', location: SUITE_LOCATION, field: 'fails' }),
    ]);
    expect(document['data']).toMatchObject({
      description: 'FAIL 1/2',
      evals: [{ id: 'passes', passed: true }, { id: 'fails', passed: false }],
      artifacts: { frictionReport: '/h/results/friction.json', outputDir: '/h' },
    });
    expect(exit).toHaveBeenLastCalledWith(ExitCode.FINDINGS);
  });

  // The run is DONE when a temp directory it made refuses to go: the leftover is a warning beside
  // the verdict — never a refusal hiding it, never only a stderr line.
  it('publishes a temp directory the harness could not remove as a TREE_CLEANUP_INCOMPLETE warning beside the run', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const leftover = classifyFsFault(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY', path: '/tmp/vat-skill-test-ws-abc' }),
      { side: 'environment', action: 'remove the temporary directory /tmp/vat-skill-test-ws-abc' },
    );
    const { stdoutCalls } = await runAndCaptureStreams({ harnessPath: '/h', exitCode: ExitCode.OK, description: 'PASS 1/1', leftovers: [leftover] });
    const document = publishedDocument(stdoutCalls);

    expect(document['findings']).toEqual([
      expect.objectContaining({ code: 'TREE_CLEANUP_INCOMPLETE', severity: 'warning', link: '/tmp/vat-skill-test-ws-abc' }),
    ]);
    expect(document['data']).toMatchObject({ evals: [{ id: 'e1', passed: true }] });
    expect(exit).toHaveBeenLastCalledWith(ExitCode.OK);
  });

  it('omits the location of a failed eval whose suite lies outside the project, keeping its field', async () => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { stdoutCalls } = await runAndCaptureStreams({
      harnessPath: '/h',
      exitCode: ExitCode.FINDINGS,
      description: 'FAIL 0/1',
      evals: [{ id: 'fails', passed: false }],
      evalsPath: safePath.join(normalizedTmpdir(), 'vat-held-suite', 'evals.json'),
    });
    const [finding] = publishedDocument(stdoutCalls)['findings'] as Array<Record<string, unknown>>;

    expect(finding).toMatchObject({ code: 'SKILL_TEST_EVAL_FAILED', field: 'fails' });
    expect(finding).not.toHaveProperty('location');
  });

  // A build of the subject that fails keeps the refusal its CAUSE was coded with; an
  // uncoded defect is VAT's, never the operator's; a packager refusal of the skill's
  // own content is the T19/T20 finding, on a run that stopped before any eval.
  it.each([
    ['a coded cause (a link out of the tree being copied)', () => new VatError('COPY_LINK_ESCAPES_SOURCE', 'skills/x links outside'), 'INPUT_UNREADABLE', []],
    ['an uncoded defect (a TypeError)', () => new TypeError("Cannot read properties of undefined (reading 'x')"), 'INTERNAL_ERROR', []],
    [
      'a packager refusal of the skill content',
      () => new VatError(harness.SKILL_PACKAGING_INPUT_INVALID_CODE, 'files: source scripts/tool.py does not exist'),
      'RUN_INCOMPLETE',
      ['SKILL_PACKAGING_FAILED'],
    ],
  ] as const)('a subject build failing on %s publishes the refusal its cause names', async (_label, cause, code, findingCodes) => {
    const { pkg } = setupDeclaredPoolFixtureWithPkgSpy();
    pkg.mockRejectedValue(cause());
    const harnessSpy = vi.spyOn(harness, 'runSkillTestHarness');
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await runSkillTestRun(DECLARED_POOL, { iUnderstandThisRunsSkillCode: true });
    const document = publishedDocument(stdout.mock.calls.map((c) => String(c[0])));

    expect(harnessSpy).not.toHaveBeenCalled();
    expect(document['error']).toMatchObject({ code });
    expect((document['findings'] as Array<{ code: string }>).map((f) => f.code)).toEqual(findingCodes);
  });

  it('--allow-eval-failure publishes the failed eval at warning, exit 0', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(harness, 'runSkillTestHarness').mockResolvedValue({
      leftovers: [],
      harnessPath: '/h', exitCode: ExitCode.OK, description: 'FAIL 0/1', examined: 1,
      evals: [{ id: 'fails', passed: false }], frictionReportPath: null, evalsPath: SUITE_IN_PROJECT,
    } as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await runSkillTestRun(PATH_SUBJECT, { allowEvalFailure: true });
    const document = publishedDocument(stdout.mock.calls.map((c) => String(c[0])));

    expect(document['findings']).toEqual([expect.objectContaining({ code: 'SKILL_TEST_EVAL_FAILED', severity: 'warning' })]);
    expect(exit).toHaveBeenLastCalledWith(ExitCode.OK);
  });

  it('a preflight failure refuses with its code, exit 2', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { stdoutCalls, stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/h',
      exitCode: ExitCode.ERROR,
      reason: 'preflight',
      refusal: 'BACKEND_UNAVAILABLE',
      description: 'Preflight failed:\n  ✗ claude binary: not reachable',
    });
    const document = publishedDocument(stdoutCalls);

    expect(document['status']).toBe('error');
    expect(document['error']).toMatchObject({ code: 'BACKEND_UNAVAILABLE' });
    expect(stderrCalls).toContain('Reason: preflight\n');
    expect(exit).toHaveBeenLastCalledWith(ExitCode.ERROR);
  });

  it.each([
    ['a missing evals.json (bootstrap)', 'BootstrapNeededError', ['/h/evals/evals.json'], 'INPUT_UNREADABLE', 'bootstrap'],
    ['a --no-build with no dist (SkillBuildError)', 'SkillBuildError', ['no built dist'], 'USAGE_INVALID', 'preflight'],
    ['a held harness lock', 'HarnessLockBusyError', ['/h/.lock'], 'USAGE_INVALID', 'preflight'],
    ['an internal harness error', 'InternalHarnessError', ['grading.json missing'], 'INTERNAL_ERROR', 'internal'],
  ] as const)('a thrown error for %s refuses with its code', async (_label, className, args, code, reason) => {
    const classes = await import('@vibe-agent-toolkit/agent-skills');
    const Ctor = classes[className] as new (...a: string[]) => Error;
    vi.spyOn(harness, 'runSkillTestHarness').mockRejectedValue(new Ctor(...args));
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await runSkillTestRun(PATH_SUBJECT, {});

    expect(publishedDocument(stdout.mock.calls.map((c) => String(c[0])))['error']).toMatchObject({ code });
    expect(stderr.mock.calls.map((c) => String(c[0]))).toContain(`Reason: ${reason}\n`);
  });

  // A `workspace:` companion is packaged INSIDE the harness, so its packager refusal reaches the
  // command unwrapped (no SkillBuildError). It is still the author's broken skill, never a defect.
  it.each([
    ['a files: source that does not exist', harness.SKILL_PACKAGING_INPUT_INVALID_CODE],
    ['a package its post-build checks failed', harness.SKILL_PACKAGE_CHECKS_FAILED_CODE],
  ] as const)('a packager refusal thrown out of the harness (%s) is the packaging finding, never INTERNAL_ERROR', async (_label, code) => {
    vi.spyOn(harness, 'runSkillTestHarness').mockRejectedValue(new VatError(code, "skill 'dep': guide.md links to missing.md, which does not exist"));
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await runSkillTestRun(PATH_SUBJECT, {});
    const document = publishedDocument(stdout.mock.calls.map((c) => String(c[0])));

    expect(document['error']).toMatchObject({ code: 'RUN_INCOMPLETE' });
    expect(document['findings']).toEqual([expect.objectContaining({ code: 'SKILL_PACKAGING_FAILED', message: expect.stringContaining('missing.md') })]);
    expect(stderr.mock.calls.map((c) => String(c[0]))).toContain('Reason: preflight\n');
  });
});

describe('vat skill test run (orchestration)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('exits 0 and prints the harness path on success', async () => {
    vi.spyOn(harness, 'runSkillTestHarness').mockResolvedValue(completedDefaults({
      harnessPath: '/h',
      exitCode: 0,
      description: 'PASS 3/3',
    }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await runSkillTestRun(PATH_SUBJECT, {});
    expect(exit).toHaveBeenCalledWith(0);
  });

  // The three ways the harness cannot run all end on ERROR; the `Reason:` line on
  // stderr is where a CI author reads them apart. This used to be three codes
  // (3 bootstrap, 2 preflight, 1 internal).
  it.each([
    ['guided bootstrap', 'BootstrapNeededError', ['/h/evals/evals.json'], 'bootstrap'],
    ['a preflight-class error (HarnessLocationError)', 'HarnessLocationError', ['harness root is unsafe'], 'preflight'],
    ['an internal harness error (InternalHarnessError)', 'InternalHarnessError', ['grading.json missing'], 'internal'],
  ] as const)('exits ERROR on %s and says Reason: %s', async (_label, className, args, reason) => {
    const classes = await import('@vibe-agent-toolkit/agent-skills');
    const Ctor = classes[className] as new (...a: string[]) => Error;
    vi.spyOn(harness, 'runSkillTestHarness').mockRejectedValue(new Ctor(...args));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    await runSkillTestRun(PATH_SUBJECT, {});
    expect(exit).toHaveBeenCalledWith(ExitCode.ERROR);
    expect(stderr.mock.calls.map((c) => String(c[0]))).toContain(`Reason: ${reason}\n`);
  });

  it('derives FINDINGS from a failed eval in the document — never an OK', async () => {
    vi.spyOn(harness, 'runSkillTestHarness').mockResolvedValue(completedDefaults({
      harnessPath: '/h',
      exitCode: ExitCode.FINDINGS,
      description: 'FAIL 1/2',
    }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await runSkillTestRun(PATH_SUBJECT, {});
    expect(exit).toHaveBeenCalledWith(ExitCode.FINDINGS);
  });

  // A bad usage flag is validated BEFORE the async harness work. Without the
  // preflight guard these surfaced as an unhandled promise rejection (raw stack,
  // exit 1); they must now exit 2 (preflight) with a clean message and never
  // reach the harness. process.exit is mocked to throw so control actually stops.
  it('exits 2 on an unrecognized --auth value (never reaches the harness)', async () => {
    await expectPreflightExit2({ auth: 'bogus' });
  });

  it('exits 2 on a non-numeric --max-turns (never reaches the harness)', async () => {
    await expectPreflightExit2({ maxTurns: 'abc' });
  });

  it('exits 2 on a non-numeric --concurrency (never reaches the harness)', async () => {
    await expectPreflightExit2({ concurrency: 'abc' });
  });

  it('exits 2 on a non-positive --concurrency (never reaches the harness)', async () => {
    await expectPreflightExit2({ concurrency: '0' });
  });
});

// resolveCappedKnob encodes the security-critical asymmetry: a committed config
// value may only LOWER a built-in cost/runtime cap, while a CLI flag (explicit
// operator intent) may raise it. A stderr note is emitted when a config value is
// clamped — asserted here so the clamp is never silent.
describe('resolveCappedKnob (config may lower a cap but never raise it)', () => {
  const CAP = 50;
  const FLAG = '--max-turns';

  afterEach(() => vi.restoreAllMocks());

  it('lets a CLI flag exceed the built-in cap (explicit operator intent)', () => {
    expect(resolveCappedKnob(500, undefined, CAP, FLAG)).toBe(500);
  });

  it('clamps a config value that tries to exceed the cap, and warns', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    expect(resolveCappedKnob(undefined, 999, CAP, FLAG)).toBe(CAP);
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0])).toContain('exceeds the built-in safety cap');
  });

  it('passes a config value that is at or below the cap through unchanged (no warn)', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    expect(resolveCappedKnob(undefined, 10, CAP, FLAG)).toBe(10);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('lets a flag win over config even when the config value is higher', () => {
    expect(resolveCappedKnob(5, 999, CAP, FLAG)).toBe(5);
  });

  it('returns undefined when neither source set the knob (domain default applies)', () => {
    expect(resolveCappedKnob(undefined, undefined, CAP, FLAG)).toBeUndefined();
  });
});

// `baseline` is the LARGEST cost multiplier in the command — every eval runs twice,
// an executor AND a grader spawn per arm — and it is the one cost knob with no cap
// to clamp, so resolveCappedKnob's asymmetry cannot apply to it. resolveBaseline
// applies the same threat model (a COMMITTED config rides along in an untrusted
// subject repo) the only way a boolean allows: the config-sourced ENABLE is
// announced rather than silent, and an explicit flag wins in BOTH directions so
// `--no-baseline` can turn a committed `test.baseline: true` back off.
describe('resolveBaseline (a committed config may not silently double the spend)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns undefined when neither flag nor config set it (harness default applies)', () => {
    expect(resolveBaseline(undefined, undefined)).toBeUndefined();
  });

  it('announces on stderr when the CONFIG, not a flag, turned baseline on', () => {
    const stderr = spyStderr();
    expect(resolveBaseline(undefined, true)).toBe(true);
    expect(stderr).toHaveBeenCalledOnce();
    const note = String(stderr.mock.calls[0]?.[0]);
    expect(note).toContain('committed config');
    expect(note).toContain(NO_BASELINE_FLAG);
  });

  it('lets --no-baseline override a config that enabled it, with no note', () => {
    const stderr = spyStderr();
    expect(resolveBaseline(false, true)).toBe(false);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('lets --baseline win over a config that disabled it', () => {
    expect(resolveBaseline(true, false)).toBe(true);
  });

  it('passes a config `false` through silently (it costs nothing, so nothing to announce)', () => {
    const stderr = spyStderr();
    expect(resolveBaseline(undefined, false)).toBe(false);
    expect(stderr).not.toHaveBeenCalled();
  });
});

// Asserts a usage-level flag fails preflight: runSkillTestRun rejects with the
// preflight exit code (2, via a process.exit mock that throws) and the harness
// is never invoked.
async function expectPreflightExit2(
  options: Parameters<typeof runSkillTestRun>[1],
): Promise<void> {
  const harnessSpy = vi.spyOn(harness, 'runSkillTestHarness');
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit:${String(code)}`);
  }) as never);
  await expect(runSkillTestRun(PATH_SUBJECT, options)).rejects.toThrow('exit:2');
  expect(harnessSpy).not.toHaveBeenCalled();
}

/**
 * Install the standard run mocks (harness, process.exit, stdout, stderr) and hand
 * BOTH spies back. One installation point on purpose: re-spying an already-spied
 * method shadows the earlier spy, so a test that installs its own stderr spy around
 * a helper that installs another records nothing and silently asserts on an empty
 * call list.
 */
function installRunSpies() {
  const harnessSpy = vi
    .spyOn(harness, 'runSkillTestHarness')
    .mockResolvedValue(completedDefaults({ harnessPath: '/h', exitCode: 0, description: 'PASS 1/1' }) as never);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  return { harnessSpy, stderrSpy: spyStderr() };
}

// Mocks runSkillTestHarness, runs runSkillTestRun, and returns the RunHarnessOptions
// the mock received so tests can assert env/passEnv plumbing.
async function runAndCaptureOpts(
  subject: string,
  options: Parameters<typeof runSkillTestRun>[1],
): Promise<harness.RunHarnessOptions> {
  const { harnessSpy } = installRunSpies();
  await runSkillTestRun(subject, options);
  // 🪤 The LAST call, not the first. `installRunSpies` may have already run in
  // this test — the `--no-baseline` case installs spies, runs once, then calls
  // this helper for a second run — and under vitest 4 `vi.spyOn` on an
  // already-mocked method RETURNS THE EXISTING MOCK rather than a fresh one
  // (vitest 3 replaced it, which is why `calls[0]` used to be this run's).
  // Reading `calls[0]` therefore handed back the FIRST run's options, so the
  // override assertion silently examined the un-overridden call and read
  // `baseline: true`. `.at(-1)` is this run's call whether the spy was fresh
  // or reused.
  const opts = harnessSpy.mock.calls.at(-1)?.[0];
  if (opts === undefined) throw new Error('runSkillTestHarness was never called');
  return opts;
}

const ENV_TEST_SKILL = './acme-skill';

/** Grader model values used across the top-level `test:` config precedence tests. */
const CONFIG_GRADER_MODEL = 'config-grader';
const FLAG_GRADER_MODEL = 'flag-grader';

/** Write a throwaway project config with a top-level `test:` node and point VAT_TEST_CONFIG at it. */
function stubGlobalTestConfig(testNode: Record<string, unknown>): void {
  const dir = createTestTempDir('vat-global-test-config-');
  const configPath = safePath.join(dir, CONFIG_FILENAME);
  writeFileSync(configPath, yaml.stringify({ test: testNode }));
  process.env['VAT_TEST_CONFIG'] = configPath;
}

describe('vat skill test run (env plumbing)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('parses --env KEY=VALUE into an env record (literal ${...} preserved)', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      env: ['CUSTOMER_SNAPSHOT_PATH=${fixturesDir}/snap.json'],
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.env).toEqual({ CUSTOMER_SNAPSHOT_PATH: '${fixturesDir}/snap.json' });
  });

  it('splits an --env value on the first = only', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      env: ['FOO=a=b'],
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.env).toEqual({ FOO: 'a=b' });
  });

  it('unions and de-duplicates --pass-env names', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      passEnv: ['VENDOR_LICENSE_KEY', 'VENDOR_LICENSE_KEY', 'OTHER'],
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.passEnv).toEqual(['VENDOR_LICENSE_KEY', 'OTHER']);
  });

  it('leaves env and passEnv undefined when no env flags are given', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.env).toBeUndefined();
    expect(opts.passEnv).toBeUndefined();
  });

  // The CLI decides a failed eval's severity; the harness reports verdicts, never a tolerance.
  it('never hands --allow-eval-failure to the harness', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      allowEvalFailure: true,
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts).not.toHaveProperty('tolerateEvalFailure');
  });
});

// `--evals` is what makes an installed skill testable at all: a correctly
// packaged skill ships no suite (it is the answer key), so the suite has to come
// from outside its tree. The flag resolves against the CURRENT DIRECTORY, unlike
// config `test.evals`, which resolves against the skill source — an operator
// typing a shell path means the path they typed.
describe('vat skill test run (--evals resolves against the cwd)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resolves a relative --evals to an absolute path before it reaches the harness', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      evals: './audit-corpus/their-skill.json',
      iUnderstandThisRunsSkillCode: true,
    });
    // Absolute, because the harness anchors a *relative* value at the skill
    // source — which for an out-of-tree suite is the wrong base entirely.
    expect(toForwardSlash(opts.evalsSubpath ?? '')).toBe(
      toForwardSlash(safePath.resolve(process.cwd(), 'audit-corpus/their-skill.json')),
    );
  });

  it('passes an absolute --evals through unchanged', async () => {
    const absolute = safePath.resolve('/corpora/their-skill.json');
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      evals: absolute,
      iUnderstandThisRunsSkillCode: true,
    });
    expect(toForwardSlash(opts.evalsSubpath ?? '')).toBe(toForwardSlash(absolute));
  });

  it('leaves evalsSubpath undefined without the flag, so the convention still applies', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.evalsSubpath).toBeUndefined();
  });

  // Taken for a path, it would make a directory whose name is the login.
  it.each([
    ['--out', { out: 'https://operator:s3cret@host.invalid/out' }],
    ['--workdir', { workdir: './HTTP://operator:s3cret@host.invalid/work' }],
    ['--workdir', { workdir: 'https:/operator:s3cret@host.invalid/work' }],
  ])('refuses a URL given as %s, without repeating it', async (flag, flags) => {
    const { harnessSpy, stderrSpy } = installRunSpies();
    const stdout = vi.spyOn(process.stdout, 'write');
    await runSkillTestRun(ENV_TEST_SKILL, { ...flags, iUnderstandThisRunsSkillCode: true });
    expect(harnessSpy).not.toHaveBeenCalled();
    const printed = stdout.mock.calls.map((c) => String(c[0]));
    expect(publishedDocument(printed)['error']).toMatchObject({ code: 'USAGE_INVALID', message: expect.stringContaining(flag) as unknown });
    expect([...printed, ...stderrSpy.mock.calls.map((c) => String(c[0]))].join('')).not.toContain('s3cret');
  });

  // A reference on the command line that names nothing is the invocation's mistake,
  // refused before the harness runs — never an INTERNAL_ERROR out of staging.
  it.each([
    ['--evals', { evals: '@vat-absent-fixture/pkg/evals.json' }],
    ['a --with npm source', { with: ['dep=npm:@vat-absent-fixture/pkg@1.0.0/skill'] }],
    ['a --with npm source with no version pin', { with: ['dep=npm:@vat-absent-fixture/pkg'] }],
  ])('refuses %s that names nothing as USAGE_INVALID, never reaching the harness', async (_label, flags) => {
    const { harnessSpy } = installRunSpies();
    const stdout = vi.spyOn(process.stdout, 'write');
    await runSkillTestRun(ENV_TEST_SKILL, { ...flags, iUnderstandThisRunsSkillCode: true });
    expect(harnessSpy).not.toHaveBeenCalled();
    expect(publishedDocument(stdout.mock.calls.map((c) => String(c[0])))['error']).toMatchObject({
      code: 'USAGE_INVALID',
      message: expect.stringContaining('@vat-absent-fixture/pkg') as unknown,
    });
  });
});

describe('vat skill test run (output routing)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanupHarnessTempDirs();
  });

  it('publishes the report on stdout, and the human Summary: and Harness: lines on stderr', async () => {
    const { stdoutCalls, stderrCalls } = await runAndCaptureStreams({
      harnessPath: liveHarnessDir(),
      exitCode: 0,
      description: 'PASS 2/2',
    });

    expect(publishedDocument(stdoutCalls)['status']).toBe('ok'); // the document → stdout, and nothing else
    expect(stdoutCalls.some((s) => s.includes('Summary:'))).toBe(false);
    expect(stderrCalls.some((s) => s.includes('Harness:'))).toBe(true); // Harness debug → stderr
    expect(stderrCalls).toContain('Summary: PASS 2/2\n'); // the human line → stderr
  });

  // The `Workspaces:` line above is guarded by a presence check because "a populated
  // value is a promise that the path is still there". `Harness:` was not, and the
  // harness's own cleanup runs in its `finally` BEFORE the result reaches this
  // command: a run that ends before Step 7 creates `results/` (the security-ack
  // refusal, a preflight failure reachable from an auth mismatch) has its harness
  // root removed OUTRIGHT, and the CLI then printed the dead path.
  it('omits the Harness: line when cleanup already removed the harness root', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: reapedHarnessDir(),
      exitCode: 2,
      description: 'Security acknowledgment required.',
    });

    expect(stderrCalls.some((s) => s.includes('Harness:'))).toBe(false);
  });

  // The other direction: a run whose harness root survived (a default run that
  // produced results/, --keep, or a user-owned --out/--workdir location) still
  // names it. Asked of the PATH itself rather than re-derived from keep/out/workdir,
  // so this can never drift from the retention rule in cleanupHarness.
  it('names the harness root when it survived the run', async () => {
    const dir = liveHarnessDir();
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: dir,
      resultsPath: safePath.join(dir, 'results'),
      exitCode: 0,
      description: 'PASS 2/2',
    });

    expect(stderrCalls.some((s) => s.includes(`Harness: ${dir}`))).toBe(true);
  });

  // On a default run the harness root holds nothing but `results/` by the time the
  // operator reads this — everything else was staged untrusted bytes that cleanup
  // evicts. The `Harness:` line alone therefore points at a directory whose useful
  // contents the operator has to guess at, so the artifact dir is named outright.
  it('names the results dir on stderr when the harness reports one', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      resultsPath: '/tmp/h/results',
      exitCode: 0,
      description: 'PASS 2/2',
    });

    expect(stderrCalls.some((s) => s.includes('Results: /tmp/h/results'))).toBe(true);
  });

  // Absent for a run that ended before the results dir existed (a preflight
  // refusal, a bootstrap scaffold) — an empty `Results:` line would send the
  // operator to a path that was never created.
  it('omits the results line when the run reported no results dir', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      exitCode: 2,
      description: 'Security acknowledgment required.',
    });

    expect(stderrCalls.some((s) => s.includes('Results:'))).toBe(false);
  });

  // The executor's working directories sit outside the harness root under an
  // unguessable token, so nothing else in the output leads an operator to them.
  // Under --keep they survive holding everything the evals produced.
  it('names the workspaces dir on stderr when the harness reports one', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      workspacesPath: '/tmp/vat-skill-test-ws-abc',
      exitCode: 0,
      description: 'PASS 2/2',
    });

    expect(stderrCalls.some((s) => s.includes('Workspaces: /tmp/vat-skill-test-ws-abc'))).toBe(true);
  });

  // The other direction, and the one that regressed: on a default run (no --keep)
  // the harness DELETES the workspaces in its own finally, before the result ever
  // reaches this command — so it reports no path, and printing a `Workspaces:` line
  // anyway would send the operator to a directory that no longer exists.
  it('omits the workspaces line when the run reported no workspaces dir', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      resultsPath: '/tmp/h/results',
      exitCode: 0,
      description: 'PASS 2/2',
    });

    expect(stderrCalls.some((s) => s.includes('Workspaces:'))).toBe(false);
  });

  it('keeps the human Summary: line off stdout on a failed eval too', async () => {
    const { stdoutCalls, stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      exitCode: 1,
      description: 'FAIL 1/3',
    });

    expect(publishedDocument(stdoutCalls)['status']).toBe('findings');
    expect(stdoutCalls.some((s) => s.includes('Summary:'))).toBe(false);
    expect(stderrCalls).toContain('Summary: FAIL 1/3\n');
  });
});

// isPathSourceTarget flags a CONFIG-BLIND path target (staged as-is, mapping to no
// declared skill) — distinct from a NAME target (buildable) and from a path that DOES
// map to a declared skill (linkedToDeclaredSkill). The warning fires only for the blind case.
describe('deriveDeclaredExecutableNames (Phase T grader recognition aid)', () => {
  /** The worked example throughout: one declaration, in both of its spellings. */
  const CSVSUM_PATH = 'scripts/csvsum.py';
  const CSVSUM_INVOKED = 'uv run csvsum.py';

  it('returns undefined for absent or empty executables', () => {
    expect(deriveDeclaredExecutableNames(undefined)).toBeUndefined();
    expect(deriveDeclaredExecutableNames([])).toBeUndefined();
  });

  it('maps each executable to { name: basename-without-ext, howInvoked, kind, path }', () => {
    const out = deriveDeclaredExecutableNames([
      { path: CSVSUM_PATH, kind: 'python', howInvoked: CSVSUM_INVOKED },
      { path: 'dist/csvsum.mjs', kind: 'node', howInvoked: 'node dist/csvsum.mjs' },
      { path: 'bin/csvsum', kind: 'binary', howInvoked: './csvsum' },
    ]);
    expect(out).toEqual([
      { name: 'csvsum', howInvoked: CSVSUM_INVOKED, kind: 'python', path: CSVSUM_PATH },
      { name: 'csvsum', howInvoked: 'node dist/csvsum.mjs', kind: 'node', path: 'dist/csvsum.mjs' },
      { name: 'csvsum', howInvoked: './csvsum', kind: 'binary', path: 'bin/csvsum' },
    ]);
  });

  /**
   * ⛔ THE PATH IS THE CONTAMINATION SIGNAL, and this function used to THROW IT AWAY.
   *
   * `name` is the grader's recognition aid and the eval-lint typo target — an
   * extension-stripped basename, which is what those two want. The baseline
   * contamination detector wants the opposite: matching an escaping reach on the
   * STEM convicted a clean control arm for `cat /tmp/summary.txt` (a skill shipping
   * `scripts/summary.py`) and for `cat /etc/hosts` (one shipping `scripts/hosts.sh`).
   * An ambient copy preserves the skill's layout, so the relative PATH separates a
   * real reach from the arm's own scratch file and the stem cannot.
   *
   * These rows are the reviewer's confirmed false positives, asserted at the
   * derivation: three declarations whose stems are IDENTICAL and whose paths are not.
   */
  it('keeps the declared path distinct even when every stem collides', () => {
    const out = deriveDeclaredExecutableNames([
      { path: 'scripts/summary.py', kind: 'python', howInvoked: 'uv run summary.py' },
      { path: 'scripts/hosts.sh', kind: 'shell', howInvoked: './hosts.sh' },
    ]);

    expect(out?.map((e) => e.path)).toEqual(['scripts/summary.py', 'scripts/hosts.sh']);
    expect(out?.map((e) => e.name), 'the grader aid still gets the short name').toEqual(['summary', 'hosts']);
  });

  // A Windows-spelled declaration must not reach the detector with `\` separators:
  // every needle and every resolved reach in the detector is `/`-normalized, so a
  // backslash path would end with nothing it can match and the signal goes silent.
  it('forward-slashes a Windows-spelled declaration', () => {
    const out = deriveDeclaredExecutableNames([
      { path: String.raw`scripts\csvsum.py`, kind: 'python', howInvoked: CSVSUM_INVOKED },
    ]);

    expect(out?.[0]?.path).toBe(CSVSUM_PATH);
  });
});

describe('isPathSourceTarget', () => {
  it('is true for a plain {path} source that would NOT be built and maps to no declared skill', () => {
    expect(isPathSourceTarget({ wouldBuild: false, subjectSource: { path: './my-skill' } })).toBe(true);
  });

  it('is false for a config-declared (buildable) NAME target', () => {
    expect(isPathSourceTarget({ wouldBuild: true, subjectSource: { path: '/built/dist/my-skill' } })).toBe(false);
  });

  it('is false for a path that maps back to a declared skill (config IS honored)', () => {
    expect(
      isPathSourceTarget({ wouldBuild: false, subjectSource: { path: '/p/dist/skills/x' }, linkedToDeclaredSkill: true }),
    ).toBe(false);
  });

  it('is false for a non-path source (e.g. npm) even when not built', () => {
    expect(isPathSourceTarget({ wouldBuild: false, subjectSource: { npm: '@scope/s@1.0.0' } })).toBe(false);
  });
});

describe('vat skill test run (path-target config-blind warning — #7)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns on stderr that a config-blind path maps to no declared skill', async () => {
    const { stderrCalls } = await runAndCaptureStreams({
      harnessPath: '/tmp/h',
      exitCode: 0,
      description: 'PASS 1/1',
    });
    expect(stderrCalls.some((s) => s.includes('maps to no declared skill'))).toBe(true);
    expect(stderrCalls.some((s) => s.includes('Pass the skill NAME'))).toBe(true);
  });
});

describe('vat skill test run (path target honors declared test: config — #7)', () => {
  afterEach(() => vi.restoreAllMocks());

  const CONFIGURED = 'configured-skill';

  it('a path at a declared skill\'s dist honors its model/evals/timeout and anchors evals at the source', async () => {
    const fx = setupReferenceFixture({
      // timeout stays UNDER the 300s built-in cap: a committed config may only lower it,
      // so a sub-cap value passes through unclamped and proves the knob is honored.
      pool: [CONFIGURED],
      poolTest: { [CONFIGURED]: { evals: 'evals/suite.json', model: SONNET_MODEL, timeout: 240 } },
    });
    resetSkillDiscoveryCache();
    // An ABSOLUTE dist path keys entirely off itself (the reverse-lookup walks up from
    // the path, config-first), so it honors config regardless of the process cwd.
    const opts = await runAndCaptureOpts(fx.poolDistDir(CONFIGURED), { iUnderstandThisRunsSkillCode: true });
    expect(opts.model).toBe(SONNET_MODEL);
    expect(opts.evalsSubpath).toBe('evals/suite.json');
    expect(opts.timeout).toBe(240);
    expect(toForwardSlash(String(opts.subjectScaffoldDir))).toBe(safePath.join(fx.root, 'skills', CONFIGURED));
  });

  it('a path at a declared PLUGIN-LOCAL skill\'s dist also honors its test config', async () => {
    const PL = 'pl-configured';
    const fx = setupReferenceFixture({ pluginLocal: [PL], poolTest: { [PL]: { model: SONNET_MODEL } } });
    resetSkillDiscoveryCache();
    const opts = await runAndCaptureOpts(fx.pluginDistDir(PL), { iUnderstandThisRunsSkillCode: true });
    expect(opts.model).toBe(SONNET_MODEL);
    expect(opts.subjectScaffoldDir).toBeDefined(); // anchored at the plugin skill's source
  });

  it('a committed test.baseline: true reaches the harness, and --no-baseline turns it back off', async () => {
    const BASELINED = 'baselined-skill';
    const fx = setupReferenceFixture({ pool: [BASELINED], poolTest: { [BASELINED]: { baseline: true } } });
    resetSkillDiscoveryCache();
    const { harnessSpy, stderrSpy } = installRunSpies();
    await runSkillTestRun(fx.poolDistDir(BASELINED), { iUnderstandThisRunsSkillCode: true });
    expect(harnessSpy.mock.calls[0]?.[0].baseline).toBe(true);
    // ...and the doubling is ANNOUNCED, not silent — the merge must route through
    // resolveBaseline, not a bare `??`.
    expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes('committed config'))).toBe(true);

    resetSkillDiscoveryCache();
    // `--no-baseline` reaches the action as `baseline: false` (Commander's negation),
    // and false must BEAT the config — a `??` merge would have let the config win.
    const overridden = await runAndCaptureOpts(fx.poolDistDir(BASELINED), {
      baseline: false,
      iUnderstandThisRunsSkillCode: true,
    });
    expect(overridden.baseline).toBe(false);
  });

  it('a config-blind path (matches no declared skill) applies NO test config', async () => {
    const fx = setupReferenceFixture({ pool: [CONFIGURED], poolTest: { [CONFIGURED]: { model: SONNET_MODEL } } });
    resetSkillDiscoveryCache();
    // Absolute path under the same config but NOT any declared skill's dist → config-blind.
    const ghost = safePath.join(fx.root, 'dist', 'skills', 'ghost-not-declared');
    const opts = await runAndCaptureOpts(ghost, { iUnderstandThisRunsSkillCode: true });
    expect(opts.model).toBeUndefined();
    expect(opts.evalsSubpath).toBeUndefined();
  });
});

describe('resolveSubjectForTest (run.ts subject resolution)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('name-miss → throws a SkillBuildError listing known skills', async () => {
    const fx = setupReferenceFixture({ pool: ['declared'] });
    resetSkillDiscoveryCache();
    await expect(
      resolveSubjectForTest('undeclared', fx.root, { noBuild: false, dryRun: false, acknowledged: false, explicitAck: false }, newBuildMemo(), undefined),
    ).rejects.toThrow(/no skill named 'undeclared'/);
  });

  it('--no-build with no built dist → an exit-2 build error', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    await expect(
      resolveSubjectForTest(DECLARED_POOL, fx.root, { noBuild: true, dryRun: false, acknowledged: false, explicitAck: false }, newBuildMemo(), undefined),
    ).rejects.toThrow(/no built dist/);
  });

  it('source-arm path → returns { subjectSource: { path } } without building', async () => {
    const out = await resolveSubjectForTest('./some/dist', process.cwd(), {
      noBuild: false,
      dryRun: false,
      acknowledged: false,
      explicitAck: false,
    }, newBuildMemo(), undefined);
    expect(out.subjectSource).toEqual({ path: './some/dist' });
    expect(out.rebuilt).toBe(false);
  });

  it('path AT a declared skill\'s dist → linked, scaffold anchored at the AUTHORED source (#7)', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const out = await resolveSubjectForTest(fx.poolDistDir(DECLARED_POOL), fx.root, {
      noBuild: false,
      dryRun: false,
      acknowledged: false,
      explicitAck: false,
    }, newBuildMemo(), undefined);
    expect(out.wouldBuild).toBe(false); // staged as-is, never rebuilt
    expect(out.linkedToDeclaredSkill).toBe(true);
    // Scaffold dir is the skill's source dir (dirname of SKILL.md), NOT the dist path,
    // so the authored eval suite resolves + overlays from there.
    expect(toForwardSlash(String(out.subjectScaffoldDir))).toBe(safePath.join(fx.root, 'skills', DECLARED_POOL));
  });

  it('path AT a declared skill\'s SOURCE dir → buildable (wouldBuild=true), routed through the buildable branch not the source branch', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const out = await resolveSubjectForTest(dirname(fx.poolSkillMd(DECLARED_POOL)), fx.root, {
      noBuild: false,
      dryRun: false,
      acknowledged: true,
      explicitAck: true,
    }, newBuildMemo(), undefined);
    // This is the new #159/#158-parity contract: a path AT the SOURCE dir is NOT
    // staged as-is like the dist-path case above — it resolves `buildable` and is
    // actually built, exactly like the bare name would be.
    expect(out.wouldBuild).toBe(true);
    expect(out.rebuilt).toBe(true);
    expect(pkg).toHaveBeenCalled();
    expect(toForwardSlash(String(out.subjectSource && 'path' in out.subjectSource ? out.subjectSource.path : ''))).toBe(
      toForwardSlash(fx.poolDistDir(DECLARED_POOL)),
    );
  });
});

/** The staged `{ path }` of a resolved subject, forward-slashed (empty when not a path source). */
function stagedPath(subject: { subjectSource: unknown }): string {
  const source = subject.subjectSource as { path?: string };
  return toForwardSlash(source.path ?? '');
}

// `publish: false` names an IN-PLACE skill: `vat build` never bundles it, so a test
// must not invent the bundle. It stages the authored directory — what is actually used
// in place — and the harness reports the fidelity gap as friction.
describe('resolveSubjectForTest (an in-place subject — publish: false — is staged from source, never bundled)', () => {
  afterEach(() => vi.restoreAllMocks());

  const IN_PLACE = { skillsDefaults: { publish: false } };

  it('positive control: a published pool subject is built, and is not in-place', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const out = await resolveSubjectForTest(DECLARED_POOL, fx.root, ACKED_BUILD_FLAGS, newBuildMemo(), undefined);
    expect(pkg).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ inPlace: false, wouldBuild: true, rebuilt: true });
  });

  it('skills.defaults.publish: false → stages the authored dir: no packageSkill, no dist, inPlace', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL], ...IN_PLACE });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const out = await resolveSubjectForTest(DECLARED_POOL, fx.root, ACKED_BUILD_FLAGS, newBuildMemo(), undefined);
    expect(pkg).not.toHaveBeenCalled();
    expect(out).toMatchObject({ inPlace: true, wouldBuild: false, rebuilt: false, linkedToDeclaredSkill: true });
    expect(stagedPath(out)).toBe(toForwardSlash(dirname(fx.poolSkillMd(DECLARED_POOL))));
    expect(toForwardSlash(String(out.subjectScaffoldDir))).toBe(toForwardSlash(dirname(fx.poolSkillMd(DECLARED_POOL))));
    expect(existsSync(fx.poolDistDir(DECLARED_POOL))).toBe(false);
  });

  it('--no-build on an in-place subject stages source instead of demanding a dist that never exists', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL], ...IN_PLACE });
    resetSkillDiscoveryCache();
    const out = await resolveSubjectForTest(
      DECLARED_POOL, fx.root, { ...ACKED_BUILD_FLAGS, noBuild: true }, newBuildMemo(), undefined,
    );
    expect(out.inPlace).toBe(true);
    expect(stagedPath(out)).toBe(toForwardSlash(dirname(fx.poolSkillMd(DECLARED_POOL))));
  });

  it('a publish: false PLUGIN-LOCAL subject is not in-place — it ships with its plugin and still builds there', async () => {
    const fx = setupReferenceFixture({ pluginLocal: [PLUGIN_LOCAL_SKILL], ...IN_PLACE });
    resetSkillDiscoveryCache();
    const build = spyPluginBuildCreatingDists([fx.pluginDistDir(PLUGIN_LOCAL_SKILL)]);
    const out = await resolveSubjectForTest(PLUGIN_LOCAL_SKILL, fx.root, ACKED_BUILD_FLAGS, newBuildMemo(), undefined);
    expect(build).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ inPlace: false, wouldBuild: true });
  });

  it('an in-place COMPANION is staged from source too — never bundled for a test', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL], ...IN_PLACE });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const sourceDir = dirname(fx.poolSkillMd(DECLARED_POOL));
    const spec = await resolveCompanionSpec(COMPANION_ALIAS, { path: sourceDir }, fx.root, ACKED_BUILD_FLAGS, false, newBuildMemo());
    expect(pkg).not.toHaveBeenCalled();
    expect(toForwardSlash((spec as { path: string }).path)).toBe(toForwardSlash(sourceDir));
  });

  it('runSkillTestRun hands the harness subjectInPlace from the resolved subject', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL], ...IN_PLACE });
    resetSkillDiscoveryCache();
    vi.spyOn(process, 'cwd').mockReturnValue(fx.root);
    const opts = await runAndCaptureOpts(DECLARED_POOL, { iUnderstandThisRunsSkillCode: true });
    expect(opts.subjectInPlace).toBe(true);
  });
});

// Stage a declared-pool fixture, spy packageSkill, and resolve the buildable
// subject for the given gate inputs — shared by the ack-present / dry-run cases.
async function resolveBuildableWithPkgSpy(opts: { dryRun: boolean; acknowledged: boolean; explicitAck: boolean }) {
  const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
  resetSkillDiscoveryCache();
  const pkg = spyPackageSkillCreatingDist();
  const out = await resolveSubjectForTest(DECLARED_POOL, fx.root, {
    noBuild: false,
    dryRun: opts.dryRun,
    acknowledged: opts.acknowledged,
    explicitAck: opts.explicitAck,
  }, newBuildMemo(), undefined);
  return { out, pkg };
}

describe('resolveSubjectForTest (security ack gates the build — M2)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('buildable subject + ack ABSENT + non-dry-run → SecurityAckError BEFORE any build/pre-stage command runs', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const preStage = vi.spyOn(harness, 'runPreStageBuild').mockImplementation((() => undefined) as never);
    const pkg = spyPackageSkillCreatingDist();

    await expect(
      resolveSubjectForTest(
        DECLARED_POOL,
        fx.root,
        { noBuild: false, dryRun: false, acknowledged: false, explicitAck: false },
        newBuildMemo(),
        // An ARBITRARY committed shell command — must NOT run without the ack.
        'echo pwned > /tmp/pwned',
      ),
    ).rejects.toThrow(/Security acknowledgment required\. Pass --i-understand-this-runs-skill-code to proceed\./);

    expect(preStage).not.toHaveBeenCalled();
    expect(pkg).not.toHaveBeenCalled();
  });

  it('buildable subject + ack PRESENT → build proceeds (packageSkill invoked, rebuilt=true)', async () => {
    const { out, pkg } = await resolveBuildableWithPkgSpy({ dryRun: false, acknowledged: true, explicitAck: true });
    expect(pkg).toHaveBeenCalledTimes(1);
    expect(out.rebuilt).toBe(true);
  });

  it('names on standard error each document the packager left unread', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const said = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    spyPackageSkillCreatingDist([createRegistryIssue('DOCUMENT_WITHHELD', 'It was left unread.', { location: 'docs/.env.md' }), createRegistryIssue('LINK_TO_GITIGNORED_FILE', 'Another finding.')]);

    await resolveSubjectForTest(DECLARED_POOL, fx.root, ACKED_BUILD_FLAGS, newBuildMemo(), undefined);

    const text = said.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(text).toContain('docs/.env.md: warning: It was left unread.');
    expect(text).not.toContain('Another finding.');
  });

  it('--dry-run with ack ABSENT does NOT trigger SecurityAckError (no build runs)', async () => {
    const { out, pkg } = await resolveBuildableWithPkgSpy({ dryRun: true, acknowledged: false, explicitAck: false });
    expect(pkg).not.toHaveBeenCalled();
    expect(out.wouldBuild).toBe(true);
  });
});

describe('runSkillTestRun (security ack gates the build end-to-end — M2)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('buildable subject + ack ABSENT + non-dry-run → exit 2 and neither build nor harness runs', async () => {
    const { pkg } = setupDeclaredPoolFixtureWithPkgSpy();
    const harnessSpy = vi
      .spyOn(harness, 'runSkillTestHarness')
      .mockResolvedValue(completedDefaults({ harnessPath: '/h', exitCode: 0, description: '' }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await runSkillTestRun(DECLARED_POOL, {});

    expect(exit).toHaveBeenCalledWith(2);
    expect(pkg).not.toHaveBeenCalled();
    expect(harnessSpy).not.toHaveBeenCalled();
  });
});

// Issue #158: a --with/--with-optional companion given as `path:<source-dir>` was
// staged as a raw tree-copy, silently skipping the declared skill's `files:`
// injection (e.g. a build-artifact executable) that the SUBJECT always gets.
// resolveCompanionSpec/resolveCompanionSources give a companion the SAME
// buildable treatment as resolveSubjectForTest, gated by the same flags.
describe('resolveCompanionSpec (companion build resolution — issue #158)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a path AT a declared skill\'s source dir + ack PRESENT → builds and rewrites to the dist path', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();

    const spec = await resolveCompanionSpec(
      'companion',
      { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(pkg).toHaveBeenCalledTimes(1);
    expect(spec).toEqual({ path: fx.poolDistDir(DECLARED_POOL) });
  });

  it('a path AT a declared skill\'s source dir + ack ABSENT + REQUIRED → throws SecurityAckError, no build', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const { SecurityAckError } = await import('@vibe-agent-toolkit/agent-skills');

    await expect(
      resolveCompanionSpec(
        'companion',
        { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
        fx.root,
        { noBuild: false, dryRun: false, acknowledged: false, explicitAck: false },
        false,
        newBuildMemo(),
      ),
    ).rejects.toBeInstanceOf(SecurityAckError);
    expect(pkg).not.toHaveBeenCalled();
  });

  it('a path matching NO declared skill → returned unchanged, no build attempted', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const outsidePath = safePath.join(fx.root, 'not-a-skill-dir');

    const spec = await resolveCompanionSpec(
      'companion',
      { path: outsidePath },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(pkg).not.toHaveBeenCalled();
    expect(spec).toEqual({ path: outsidePath });
  });

  it('a non-path spec (npm:) is left untouched, no lookup performed', async () => {
    const spec = await resolveCompanionSpec(
      'companion',
      { npm: '@scope/s@1.2.3' },
      process.cwd(),
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );
    expect(spec).toEqual({ npm: '@scope/s@1.2.3' });
  });

  it('--no-build with no existing dist + REQUIRED → throws SkillBuildError', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();

    await expect(
      resolveCompanionSpec(
        'companion',
        { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
        fx.root,
        { noBuild: true, dryRun: false, acknowledged: false, explicitAck: false },
        false,
        newBuildMemo(),
      ),
    ).rejects.toThrow(/no built dist/);
  });

  it('OPTIONAL companion: --no-build with no existing dist falls back to the raw spec (no throw)', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const sourceDir = dirname(fx.poolSkillMd(DECLARED_POOL));

    const spec = await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: sourceDir },
      fx.root,
      { noBuild: true, dryRun: false, acknowledged: false, explicitAck: false },
      true,
      newBuildMemo(),
    );

    expect(spec).toEqual({ path: sourceDir });
  });
});

// The byte-identical stale-dist fact (a preview staged an EXISTING built dist
// WITHOUT rebuilding) warned for the SUBJECT (buildDryRunSummary) but silently
// dropped for a COMPANION — resolveCompanionSpec discarded dryRunStagedExistingDist
// entirely. It must warn, naming the companion so two stale warnings in one run are
// distinguishable, reusing buildStaleDistWarningLines (the subject's own
// warning-construction code) rather than a copied string.
//
// `--dry-run` BUILDS now, so the stale path is reached only by pairing it with
// `--no-build` — which is the point: the warning fires exactly when the user asked
// not to rebuild, and never when VAT rebuilt for them.
describe('resolveCompanionSpec (dry-run stale-dist warning propagates to a companion)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('--no-build --dry-run + an EXISTING companion dist → warns on stderr, naming the companion and its declared skill', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    mkdirSyncReal(fx.poolDistDir(DECLARED_POOL), { recursive: true });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    const spec = await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
      fx.root,
      { noBuild: true, dryRun: true, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(spec).toEqual({ path: fx.poolDistDir(DECLARED_POOL) });
    const written = stderrSpy.mock.calls.map((c) => String(c[0])).join('\n');
    const expectedLines = harness.buildStaleDistWarningLines(
      `companion '${COMPANION_ALIAS}' (declared skill '${DECLARED_POOL}')`,
    );
    for (const line of expectedLines) expect(written).toContain(line);
  });

  it('--no-build --dry-run + NO existing companion dist (fell back to source) → no stale warning', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
      fx.root,
      { noBuild: true, dryRun: true, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    const written = stderrSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(written).not.toContain('STALE');
  });

  it('a real (non-dry-run) build never warns, even though a dist dir already existed', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    mkdirSyncReal(fx.poolDistDir(DECLARED_POOL), { recursive: true });
    spyPackageSkillCreatingDist();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

    await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    const written = stderrSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(written).not.toContain('STALE');
  });
});

// The OPTIONAL branch is a NARROW degradation, not a catch-all. Only a genuine
// SkillBuildError from a NON-destructive `pool` build may fall back to raw-source
// staging; every other failure (missing security ack, broken config, build-hook
// failure) is a user-fixable preflight problem whose actionable message must not be
// replaced by a misleading "failed to build" note — and a `plugin-local` build has
// already `rm -rf`d the marketplace tree by the time it fails, so continuing would
// stage from an inconsistent dist and report SUCCESS with the user's output deleted.
describe('resolveCompanionSpec (the OPTIONAL catch is narrow, and failures name the alias)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('OPTIONAL + POOL build failure: falls back to the raw spec AND writes the degraded-companion note', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    spyPackageSkillFailing();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const sourceDir = dirname(fx.poolSkillMd(DECLARED_POOL));

    const spec = await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: sourceDir },
      fx.root,
      ACKED_BUILD_FLAGS,
      true,
      newBuildMemo(),
    );

    expect(spec).toEqual({ path: sourceDir });
    // The note is MANDATORY, not decorative: a silently-degraded companion means the
    // run tests an UNBUILT skill (no `files:` injection — the #158 symptom) while
    // reporting success. Asserted here so deleting the warning fails a unit test.
    const note = stderr.mock.calls.map((c) => String(c[0])).find((m) => m.includes('failed to build'));
    expect(note).toContain(`companion '${COMPANION_ALIAS}'`);
    expect(note).toContain(DECLARED_POOL);
    expect(note).toContain(BUILD_FAILURE_MESSAGE);
  });

  it('OPTIONAL + missing security ack: PROPAGATES SecurityAckError (never degraded to a build note)', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const { SecurityAckError } = await import('@vibe-agent-toolkit/agent-skills');

    await expect(
      resolveCompanionSpec(
        COMPANION_ALIAS,
        { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
        fx.root,
        { noBuild: false, dryRun: false, acknowledged: false, explicitAck: false },
        true,
        newBuildMemo(),
      ),
    ).rejects.toBeInstanceOf(SecurityAckError);
    expect(pkg).not.toHaveBeenCalled();
  });

  it('OPTIONAL + DESTRUCTIVE plugin-local build failure: PROPAGATES (the marketplace tree is already wiped)', async () => {
    const fx = setupReferenceFixture({ pluginLocal: [PLUGIN_LOCAL_SKILL] });
    resetSkillDiscoveryCache();
    vi.spyOn(pluginBuild, 'runClaudePluginBuild').mockImplementation((() => {
      throw new Error(BUILD_FAILURE_MESSAGE);
    }) as never);
    const { SkillBuildError } = await import('@vibe-agent-toolkit/agent-skills');

    const error = await companionBuildError(dirname(fx.pluginSkillMd(PLUGIN_LOCAL_SKILL)), fx.root, true);

    expect(error).toBeInstanceOf(SkillBuildError);
    expect(errorMessage(error)).toContain(BUILD_FAILURE_MESSAGE);
  });

  it('REQUIRED + build failure: the error names the --with ALIAS as well as the declared skill', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    spyPackageSkillFailing();
    const { SkillBuildError } = await import('@vibe-agent-toolkit/agent-skills');

    const error = await companionBuildError(dirname(fx.poolSkillMd(DECLARED_POOL)), fx.root, false);

    // Same class (so skillTestFailureReason still reads preflight) — only the message is prefixed.
    expect(error).toBeInstanceOf(SkillBuildError);
    expect(errorMessage(error)).toContain(`companion '${COMPANION_ALIAS}'`);
    expect(errorMessage(error)).toContain(DECLARED_POOL);
  });

  it('OPTIONAL + plugin-local companion under --no-build with no dist: DEGRADES (nothing was ever attempted, so nothing could have been wiped)', async () => {
    const fx = setupReferenceFixture({ pluginLocal: [PLUGIN_LOCAL_SKILL] });
    resetSkillDiscoveryCache();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const sourceDir = dirname(fx.pluginSkillMd(PLUGIN_LOCAL_SKILL));

    const spec = await resolveCompanionSpec(
      COMPANION_ALIAS,
      { path: sourceDir },
      fx.root,
      { noBuild: true, dryRun: false, acknowledged: false, explicitAck: false },
      true,
      newBuildMemo(),
    );

    // --no-build never reaches runClaudePluginBuild, so the marketplace tree was
    // never touched — a plugin-local companion degrades here exactly like a pool
    // one does, instead of hard-failing the run over a build that never happened.
    expect(spec).toEqual({ path: sourceDir });
    const note = stderr.mock.calls.map((c) => String(c[0])).find((m) => m.includes('failed to build'));
    expect(note).toContain(`companion '${COMPANION_ALIAS}'`);
    expect(note).toContain(PLUGIN_LOCAL_SKILL);
  });
});

describe('resolveCompanionSources', () => {
  afterEach(() => vi.restoreAllMocks());

  it('undefined sources → undefined (no-op)', async () => {
    const out = await resolveCompanionSources(undefined, process.cwd(), {
      noBuild: false,
      dryRun: false,
      acknowledged: true,
      explicitAck: true,
    }, false, newBuildMemo());
    expect(out).toBeUndefined();
  });

  it('resolves each entry independently: a declared-skill path builds, an unrelated one passes through', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    spyPackageSkillCreatingDist();

    const out = await resolveCompanionSources(
      {
        builds: { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
        passthrough: { npm: '@scope/other@2.0.0' },
      },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(out).toEqual({
      builds: { path: fx.poolDistDir(DECLARED_POOL) },
      passthrough: { npm: '@scope/other@2.0.0' },
    });
  });
});

// End-to-end: runSkillTestRun actually rewrites --with's path spec to the built
// dist before calling runSkillTestHarness (not just the unit-level helpers above).
describe('runSkillTestRun (--with companion build resolution end-to-end — issue #158)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a --with path pointing at a declared skill\'s source dir is staged from its BUILT dist', async () => {
    const { fx, pkg } = setupDeclaredPoolFixtureWithPkgSpy();

    const sourceDir = dirname(fx.poolSkillMd(DECLARED_POOL));
    const opts = await runAndCaptureOpts(PATH_SUBJECT, {
      with: [`companion=path:${sourceDir}`],
      iUnderstandThisRunsSkillCode: true,
    });

    // Once for the companion (the subject here is a plain source, never built).
    expect(pkg).toHaveBeenCalledTimes(1);
    const withSources = opts.withSources as Record<string, { path?: string }>;
    expect(withSources['companion']).toEqual({ path: fx.poolDistDir(DECLARED_POOL) });
  });
});

// The per-run build memo: one declared skill never builds twice in a run, and a
// plugin-local build (which rebuilds its WHOLE marketplace) runs once per
// marketplace, not once per skill. Plus the post-build verification that the dist
// actually materialized — a "successful" build that writes nothing must be an error,
// not a path handed onward to staging.
describe('buildDeclaredSkill memoization + dist verification', () => {
  afterEach(() => vi.restoreAllMocks());

  it('subject AND a companion pointing at the SAME declared skill build exactly ONCE', async () => {
    const { fx, pkg } = setupDeclaredPoolFixtureWithPkgSpy();

    const opts = await runAndCaptureOpts(DECLARED_POOL, {
      with: [`companion=path:${dirname(fx.poolSkillMd(DECLARED_POOL))}`],
      iUnderstandThisRunsSkillCode: true,
    });

    expect(pkg).toHaveBeenCalledTimes(1);
    // Both arms still resolve to the built dist — memoized, not skipped.
    expect(opts.subjectSource).toEqual({ path: fx.poolDistDir(DECLARED_POOL) });
    const withSources = opts.withSources as Record<string, { path?: string }>;
    expect(withSources['companion']).toEqual({ path: fx.poolDistDir(DECLARED_POOL) });
  });

  it('two DIFFERENT pool companions each build (the memo must not over-collapse)', async () => {
    const other = 'declared-pool-b';
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL, other] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();

    const out = await resolveCompanionSources(
      {
        first: { path: dirname(fx.poolSkillMd(DECLARED_POOL)) },
        second: { path: dirname(fx.poolSkillMd(other)) },
      },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(pkg).toHaveBeenCalledTimes(2);
    expect(out).toEqual({
      first: { path: fx.poolDistDir(DECLARED_POOL) },
      second: { path: fx.poolDistDir(other) },
    });
  });

  it('two plugin-local companions in the SAME marketplace trigger ONE marketplace build', async () => {
    const [first, second] = ['plug-a', 'plug-b'];
    const fx = setupReferenceFixture({ pluginLocal: [first, second] });
    resetSkillDiscoveryCache();
    const build = spyPluginBuildCreatingDists([fx.pluginDistDir(first), fx.pluginDistDir(second)]);

    const out = await resolveCompanionSources(
      {
        a: { path: dirname(fx.pluginSkillMd(first)) },
        b: { path: dirname(fx.pluginSkillMd(second)) },
      },
      fx.root,
      { noBuild: false, dryRun: false, acknowledged: true, explicitAck: true },
      false,
      newBuildMemo(),
    );

    expect(build).toHaveBeenCalledTimes(1);
    // The memo HIT must still yield THIS skill's dist, never the sibling's.
    expect(out).toEqual({
      a: { path: fx.pluginDistDir(first) },
      b: { path: fx.pluginDistDir(second) },
    });
  });

  // The real packager, a previous dist on disk, and a skill whose package now fails its own
  // post-build checks: the build must FAIL naming the findings — never test the previous bytes
  // while reporting them rebuilt, and never "produced no output" over the real reason.
  it('a package that fails its own checks fails the build naming the findings, the previous dist untouched and never reported rebuilt', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const previous = safePath.join(fx.poolDistDir(DECLARED_POOL), 'SKILL.md');
    mkdirSyncReal(fx.poolDistDir(DECLARED_POOL), { recursive: true });
    writeFileSync(previous, 'PREVIOUS BUILD\n');
    writeFileSync(fx.poolSkillMd(DECLARED_POOL), `${readFileSync(fx.poolSkillMd(DECLARED_POOL), 'utf-8')}\nSee [the guide](./missing-guide.md).\n`);
    const { SkillBuildError, SkillPackageChecksFailedError } = await import('@vibe-agent-toolkit/agent-skills');

    const error = await companionBuildError(dirname(fx.poolSkillMd(DECLARED_POOL)), fx.root, false);

    expect(error).toBeInstanceOf(SkillBuildError);
    expect((error as Error).cause).toBeInstanceOf(SkillPackageChecksFailedError);
    expect(errorMessage(error)).toContain('missing-guide.md');
    expect(errorMessage(error)).not.toContain('reported success');
    expect(readFileSync(previous, 'utf-8')).toBe('PREVIOUS BUILD\n');
  });

  it('a build that reports success but writes nothing → SkillBuildError naming the skill and the missing dist', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    // A build that resolves without creating its outputPath — the silent-no-op case.
    vi.spyOn(harness, 'packageSkill').mockResolvedValue({} as never);
    const { SkillBuildError } = await import('@vibe-agent-toolkit/agent-skills');

    const error = await companionBuildError(dirname(fx.poolSkillMd(DECLARED_POOL)), fx.root, false);

    expect(error).toBeInstanceOf(SkillBuildError);
    const message = errorMessage(error);
    expect(message).toContain(DECLARED_POOL);
    expect(message).toContain(fx.poolDistDir(DECLARED_POOL));
    expect(message).toContain('reported success but produced no output');
    // The verification error is raised OUTSIDE the build try/catch, so it is never
    // re-wrapped into a doubled "Skill build failed for 'x': Skill build for 'x'…".
    expect(message).not.toContain('Skill build failed for');
  });

  it('a build that creates the dist dir but no SKILL.md → SkillBuildError distinguishing an empty shell', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    // A build that creates the output directory (unlike the fully-silent no-op
    // above) but never writes SKILL.md into it — an empty/incomplete shell, the
    // #158 symptom class this check exists to catch.
    vi.spyOn(harness, 'packageSkill').mockImplementation((async (
      _skillPath: string,
      options: { outputPath: string },
    ) => {
      mkdirSyncReal(options.outputPath, { recursive: true });
      return {};
    }) as never);
    const { SkillBuildError } = await import('@vibe-agent-toolkit/agent-skills');

    const error = await companionBuildError(dirname(fx.poolSkillMd(DECLARED_POOL)), fx.root, false);

    expect(error).toBeInstanceOf(SkillBuildError);
    const message = errorMessage(error);
    expect(message).toContain(DECLARED_POOL);
    expect(message).toContain('no SKILL.md');
    // Distinct from the "no output at all" message above — this is the
    // dir-exists-but-empty-shell case, not the fully-silent-no-op case.
    expect(message).not.toContain('reported success but produced no output at');
  });
});

// The per-run build memo is a Set of OPERATION keys, consulted only AFTER the
// security-ack gate (buildDeclaredSkill checks `flags.acknowledged` BEFORE
// `memo.has(key)`). A reviewer once moved the memo lookup ABOVE the ack check and
// every other test still passed — this pins the ordering directly: pre-seeding the
// memo with the key this companion would use must NOT let an unacknowledged call
// slip through as a "cached" build.
describe('buildDeclaredSkill security-ack ordering (memo lookup must never precede the ack check)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a memo HIT does not bypass the security-ack check', async () => {
    const fx = setupReferenceFixture({ pool: [DECLARED_POOL] });
    resetSkillDiscoveryCache();
    const pkg = spyPackageSkillCreatingDist();
    const { SecurityAckError } = await import('@vibe-agent-toolkit/agent-skills');

    const sourceDir = dirname(fx.poolSkillMd(DECLARED_POOL));
    const declared = await findDeclaredSkillForSourceDir(sourceDir, fx.root);
    if (declared === undefined) throw new Error('fixture setup: expected a declared skill for the source dir');
    // Pre-seed the memo with the EXACT key this companion's build operation uses.
    const memo: BuildMemo = new Set([buildMemoKey(declared)]);

    await expect(
      resolveCompanionSpec(
        'companion',
        { path: sourceDir },
        fx.root,
        { noBuild: false, dryRun: false, acknowledged: false, explicitAck: false },
        false,
        memo,
      ),
    ).rejects.toBeInstanceOf(SecurityAckError);
    expect(pkg).not.toHaveBeenCalled();
  });
});

// The `test.build` PRE-STAGE HOOK is per-SKILL, not per-run: it belongs to the skill
// that DECLARED it and must run with THAT skill's config root as cwd. Before this fix
// the subject's command rode along in the shared build flags and was re-executed for
// every declared-skill companion — with the COMPANION's config root as cwd (wrong
// command AND wrong cwd in a monorepo), N+1 times, breaking runPreStageBuild's
// documented "runs that shell command ONCE before staging" contract.
const SUBJECT_HOOK = 'echo subject-hook';
const COMPANION_HOOK = 'echo companion-hook';
const SIBLING_SKILL = 'companion-skill';
const NESTED_DIR = 'packages/nested';
const NESTED_SKILL = 'nested-companion';

/** Spy `runPreStageBuild` (no-op) and expose the (command, cwd) pairs it was invoked with. */
function spyPreStageBuild() {
  const spy = vi.spyOn(harness, 'runPreStageBuild').mockImplementation((() => undefined) as never);
  return () =>
    spy.mock.calls.map((call) => {
      const opts = call[0] as { buildCommand: string | undefined; configRoot: string };
      return { buildCommand: opts.buildCommand, configRoot: toForwardSlash(opts.configRoot) };
    });
}

/** Fixture + the spies every hook-scoping case needs (cwd pinned at the fixture root). */
function setupHookFixture(spec: ReferenceFixtureSpec) {
  const fx = setupReferenceFixture(spec);
  resetSkillDiscoveryCache();
  vi.spyOn(process, 'cwd').mockReturnValue(fx.root);
  return { fx, pkg: spyPackageSkillCreatingDist(), pairs: spyPreStageBuild() };
}

/** The `--with` flag value staging `dir` as a required companion named "companion". */
function withCompanionAt(dir: string): string[] {
  return [`companion=path:${dir}`];
}

/** The nested sub-project of a fixture, asserted present (its absence is a fixture bug). */
function nestedOf(fx: ReferenceFixture): NestedProjectFixture {
  const nested = fx.nested;
  if (nested === undefined) throw new Error('fixture setup: expected a nested project');
  return nested;
}

describe('test.build hook scoping (per-declaring-skill command + cwd, memoized once)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('subject declares the hook, companion (same config root) declares none → ONE call, the SUBJECT pair', async () => {
    const { fx, pairs } = setupHookFixture({
      pool: [DECLARED_POOL, SIBLING_SKILL],
      poolTest: { [DECLARED_POOL]: { build: SUBJECT_HOOK } },
    });

    await runAndCaptureOpts(DECLARED_POOL, {
      with: withCompanionAt(dirname(fx.poolSkillMd(SIBLING_SKILL))),
      iUnderstandThisRunsSkillCode: true,
    });

    expect(pairs()).toEqual([{ buildCommand: SUBJECT_HOOK, configRoot: fx.root }]);
  });

  it('a companion in a NESTED config runs ITS OWN hook, with the NESTED config root as cwd', async () => {
    const { fx, pairs } = setupHookFixture({
      pool: [DECLARED_POOL],
      nested: { dir: NESTED_DIR, pool: [NESTED_SKILL], poolTest: { [NESTED_SKILL]: { build: COMPANION_HOOK } } },
    });
    const nested = nestedOf(fx);

    // PATH_SUBJECT maps to no declared skill, so the companion's is the ONLY hook in play.
    await runAndCaptureOpts(PATH_SUBJECT, {
      with: withCompanionAt(nested.skillDir(NESTED_SKILL)),
      iUnderstandThisRunsSkillCode: true,
    });

    expect(pairs()).toEqual([{ buildCommand: COMPANION_HOOK, configRoot: nested.root }]);
  });

  it('regression: the SUBJECT\'s command is never invoked with a COMPANION\'s config root', async () => {
    const { fx, pairs } = setupHookFixture({
      pool: [DECLARED_POOL],
      poolTest: { [DECLARED_POOL]: { build: SUBJECT_HOOK } },
      nested: { dir: NESTED_DIR, pool: [NESTED_SKILL], poolTest: { [NESTED_SKILL]: { build: COMPANION_HOOK } } },
    });
    const nested = nestedOf(fx);

    await runAndCaptureOpts(DECLARED_POOL, {
      with: withCompanionAt(nested.skillDir(NESTED_SKILL)),
      iUnderstandThisRunsSkillCode: true,
    });

    // Each hook ran exactly once, each against the root of the config that declares it.
    expect(pairs()).toEqual([
      { buildCommand: SUBJECT_HOOK, configRoot: fx.root },
      { buildCommand: COMPANION_HOOK, configRoot: nested.root },
    ]);
    expect(pairs()).not.toContainEqual({ buildCommand: SUBJECT_HOOK, configRoot: nested.root });
  });

  it('subject + companion declaring the SAME command in the SAME config root → the hook runs ONCE', async () => {
    const { fx, pkg, pairs } = setupHookFixture({
      pool: [DECLARED_POOL, SIBLING_SKILL],
      poolTest: { [DECLARED_POOL]: { build: SUBJECT_HOOK }, [SIBLING_SKILL]: { build: SUBJECT_HOOK } },
    });

    await runAndCaptureOpts(DECLARED_POOL, {
      with: withCompanionAt(dirname(fx.poolSkillMd(SIBLING_SKILL))),
      iUnderstandThisRunsSkillCode: true,
    });

    expect(pairs()).toEqual([{ buildCommand: SUBJECT_HOOK, configRoot: fx.root }]);
    // ...while BOTH skills still built: the memo collapses the shared HOOK only,
    // never the two distinct build operations.
    expect(pkg).toHaveBeenCalledTimes(2);
  });
});

// loadTestConfig's basename fallback (run.ts) is a LAST RESORT: a source-dir-path
// subject must resolve its `test:` config through the EXACT declared-skill link
// (findDeclaredSkillForSourceDir → declaredSkillTestConfig), not through a directory
// BASENAME that happens to coincide with the skill's declared name. This fixture
// deliberately gives the skill a declared NAME different from its directory's
// basename, so a basename-keyed lookup misses it entirely.
const MISMATCH_DIR_NAME = 'weird-directory-name';
const MISMATCH_SKILL_NAME = 'actual-declared-skill-name';

/** A pool project whose one skill's directory basename != its declared frontmatter name. */
function setupNameBasenameMismatchFixture(buildHook: string): { root: string; skillDir: string } {
  const root = safePath.resolve(createTestTempDir('vat-skill-name-mismatch-'));
  const skillDir = safePath.join(root, 'skills', MISMATCH_DIR_NAME);
  mkdirSyncReal(skillDir, { recursive: true });
  writeFileSync(
    safePath.join(skillDir, 'SKILL.md'),
    `---\nname: ${MISMATCH_SKILL_NAME}\ndescription: Synthetic skill whose declared name differs from its directory basename.\n---\n\n# ${MISMATCH_SKILL_NAME}\n\nBody.\n`,
  );
  const config = {
    skills: {
      include: ['skills/*/SKILL.md'],
      config: { [MISMATCH_SKILL_NAME]: { test: { build: buildHook } } },
    },
  };
  writeFileSync(safePath.join(root, CONFIG_FILENAME), yaml.stringify(config));
  return { root, skillDir };
}

describe('loadTestConfig (source-dir subject resolves test: config by the EXACT declared-skill link, not by basename)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a source-dir path subject whose declared NAME differs from its directory basename still picks up its test.build hook', async () => {
    const { root, skillDir } = setupNameBasenameMismatchFixture(SUBJECT_HOOK);
    resetSkillDiscoveryCache();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    spyPackageSkillCreatingDist();
    const pairs = spyPreStageBuild();

    await runAndCaptureOpts(skillDir, { iUnderstandThisRunsSkillCode: true });

    expect(pairs()).toEqual([{ buildCommand: SUBJECT_HOOK, configRoot: root }]);
  });
});

// Reason symmetry between the two phases of runSkillTestRun. A ConfigLoadError is
// a user-fixable PREFLIGHT problem, but skillTestFailureReason has no case for it
// and falls through to internal — the SUBJECT arm special-cased it, the COMPANION
// arm did not. That gap is reachable precisely because a companion's governing config
// root can differ from the subject's: here the subject resolves against the (valid)
// outer config while the companion's NESTED config is broken.
describe('runSkillTestRun (a broken COMPANION config exits 2, not 1)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('maps a ConfigLoadError raised during companion resolution to the preflight code', async () => {
    const fx = setupReferenceFixture({
      pool: [DECLARED_POOL],
      nested: { dir: NESTED_DIR, pool: [NESTED_SKILL] },
    });
    resetSkillDiscoveryCache();
    const nested = nestedOf(fx);
    // Break ONLY the nested config (unparseable YAML: an unterminated flow sequence).
    writeFileSync(safePath.join(nested.root, CONFIG_FILENAME), 'skills: [unclosed\n');
    vi.spyOn(process, 'cwd').mockReturnValue(fx.root);
    const harnessSpy = vi.spyOn(harness, 'runSkillTestHarness');
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    // PATH_SUBJECT maps to no declared skill, so the ONLY config load that can fail
    // is the companion's — the error therefore surfaces in the SECOND try block.
    await runSkillTestRun(PATH_SUBJECT, {
      with: withCompanionAt(nested.skillDir(NESTED_SKILL)),
      iUnderstandThisRunsSkillCode: true,
    });

    expect(exit).toHaveBeenCalledWith(2);
    expect(harnessSpy).not.toHaveBeenCalled();
  });
});

// The same symmetry for the OTHER user-fixable preflight condition discovery can
// raise: a directory the companion's `skills.include` reaches that the crawl cannot
// list. Discovery refuses it (`DirectoryListingRefusedError`) so the test never runs
// against a shorter skill list — but `skillTestFailureReason` has no case for that class
// either, so it fell through to internal and told the operator a harness bug had
// occurred when the fix was `chmod` or a narrower include pattern.
//
// `chmod 000` denies nothing to uid 0 and means nothing on Windows — the same guard
// `audit-unreadable-path.integration.test.ts` carries, for the same reason.

describe.skipIf(CANNOT_DENY_READS)('runSkillTestRun (a refused directory under a COMPANION config exits 2, not 1)', () => {
  let lockedDir: string | undefined;

  afterEach(() => {
    if (lockedDir !== undefined) chmodSync(lockedDir, 0o755);
    lockedDir = undefined;
    vi.restoreAllMocks();
  });

  it('maps a DirectoryListingRefusedError raised during companion resolution to the preflight code', async () => {
    const fx = setupReferenceFixture({
      pool: [DECLARED_POOL],
      nested: { dir: NESTED_DIR, pool: [NESTED_SKILL] },
    });
    resetSkillDiscoveryCache();
    const nested = nestedOf(fx);
    // A sibling the nested config's `skills/*/SKILL.md` reaches and cannot list.
    lockedDir = safePath.join(nested.root, 'skills', 'locked');
    mkdirSyncReal(lockedDir, { recursive: true });
    chmodSync(lockedDir, 0o000);
    vi.spyOn(process, 'cwd').mockReturnValue(fx.root);
    const harnessSpy = vi.spyOn(harness, 'runSkillTestHarness');
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await runSkillTestRun(PATH_SUBJECT, {
      with: withCompanionAt(nested.skillDir(NESTED_SKILL)),
      iUnderstandThisRunsSkillCode: true,
    });

    expect(exit).toHaveBeenCalledWith(2);
    expect(harnessSpy).not.toHaveBeenCalled();
    // The operator is told which directory and which knob, not that the harness broke.
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('skills/locked');
  });
});

// --grader-model / --concurrency (issue #145): GLOBAL knobs resolved from the
// TOP-LEVEL `test:` config node (SkillTestGlobalConfigSchema), never the
// per-skill `skills.config.<skill>.test` block. Precedence: flag > top-level
// config > built-in default (left undefined so the harness applies
// DEFAULT_GRADER_MODEL / DEFAULT_CONCURRENCY). VAT_TEST_CONFIG overrides the
// config file `loadConfig` reads, independent of the resolved project root.
describe('vat skill test run (--grader-model / --concurrency — global test: config, issue #145)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['VAT_TEST_CONFIG'];
  });

  it('a --grader-model flag wins over top-level config', async () => {
    stubGlobalTestConfig({ graderModel: CONFIG_GRADER_MODEL });
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      graderModel: FLAG_GRADER_MODEL,
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.graderModel).toBe(FLAG_GRADER_MODEL);
  });

  it('reads graderModel from the top-level test: config when no flag is set', async () => {
    stubGlobalTestConfig({ graderModel: CONFIG_GRADER_MODEL });
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.graderModel).toBe(CONFIG_GRADER_MODEL);
  });

  it('a --concurrency flag wins over top-level config', async () => {
    stubGlobalTestConfig({ concurrency: 2 });
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      concurrency: '9',
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.concurrency).toBe(9);
  });

  it('reads concurrency from the top-level test: config when no flag is set', async () => {
    stubGlobalTestConfig({ concurrency: 7 });
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.concurrency).toBe(7);
  });

  it('leaves graderModel and concurrency undefined when neither flag nor top-level config sets them', async () => {
    const opts = await runAndCaptureOpts(ENV_TEST_SKILL, {
      iUnderstandThisRunsSkillCode: true,
    });
    expect(opts.graderModel).toBeUndefined();
    expect(opts.concurrency).toBeUndefined();
  });
});

// The command takes a SINGLE subject skill (companions are staged separately via
// --with/--with-optional) — asserted directly against the Commander option/argument
// metadata so a regression to the old multi-subject phrasing fails a fast unit test.
describe('createSkillTestRunCommand (single-subject argument + companion help text)', () => {
  it('declares a single (non-variadic) <skill> argument', () => {
    const command = createSkillTestRunCommand();
    expect(command.registeredArguments).toHaveLength(1);
    expect(command.registeredArguments[0]?.variadic).toBe(false);
    expect(command.registeredArguments[0]?.name()).toBe('skill');
  });

  it('describes --with as staging a REQUIRED companion (fails if unresolved)', () => {
    const command = createSkillTestRunCommand();
    const withOption = command.options.find((o) => o.long === '--with');
    expect(withOption?.description).toContain('REQUIRED companion skill');
    expect(withOption?.description).toContain('fails if a source cannot be resolved');
  });

  it('describes --with-optional as staging an OPTIONAL companion (raw source with a warning)', () => {
    const command = createSkillTestRunCommand();
    const withOptionalOption = command.options.find((o) => o.long === '--with-optional');
    expect(withOptionalOption?.description).toContain('OPTIONAL companion skill');
    expect(withOptionalOption?.description).toContain('Staged from its raw (unbuilt) source with a warning');
  });
});

// --baseline must stay TRI-state (undefined / true / false) so an explicit flag beats
// a committed `skills.config.<skill>.test.baseline` in BOTH directions. Commander only
// gives that shape because `--baseline` is declared BEFORE `--no-baseline`; declaring
// the negated form alone would default the value to `true` and make every run a
// baseline run. Parsed through the REAL command so a reordering regresses here.
describe('createSkillTestRunCommand (--baseline / --no-baseline tri-state)', () => {
  it('leaves baseline undefined when neither flag is typed (config decides)', () => {
    expect(parseBaselineFlag([])).toBeUndefined();
  });

  it('sets baseline true on --baseline', () => {
    expect(parseBaselineFlag([BASELINE_FLAG])).toBe(true);
  });

  it('sets baseline FALSE on --no-baseline (not true — the Commander negation trap)', () => {
    expect(parseBaselineFlag([NO_BASELINE_FLAG])).toBe(false);
  });

  it('declares --no-baseline as a negated option pointing at the committed config', () => {
    const command = createSkillTestRunCommand();
    const negated = command.options.find((o) => o.long === NO_BASELINE_FLAG);
    expect(negated?.negate).toBe(true);
    expect(negated?.description).toContain('committed');
  });

  it("warns in --baseline's own description that it roughly DOUBLES the spend", () => {
    const command = createSkillTestRunCommand();
    const baselineOption = command.options.find((o) => o.long === BASELINE_FLAG);
    expect(baselineOption?.description).toContain('TWICE');
    expect(baselineOption?.description).toContain('DOUBLES');
    expect(baselineOption?.description).toContain('--max-budget-usd is per-spawn');
  });
});

// The Artifacts epilogue used to promise results/ "SURVIVES every run" and the staged
// bytes "removed unless you pass --keep" — both false under --out/--workdir, where
// cleanup does not touch the harness ROOT (it only removes a dir vat itself created).
// The scope the skill-testing guide always carried is now in --help too.
describe('createSkillTestRunCommand (Artifacts help is scoped to a DEFAULT run)', () => {
  it('scopes the results/-survives + cleanup claim to a run with no --out/--workdir/--keep', () => {
    const help = renderFullHelpFlat(createSkillTestRunCommand());
    expect(help).toContain('On a DEFAULT run (no --out, --workdir or --keep)');
  });

  // The replaced claim said `--out`/`--workdir` made cleanup "a complete no-op" and
  // that NOTHING is removed. Three vat-only directories live OUTSIDE the harness root
  // — the grader out dir, the eval-suite hold dir, and the per-eval workspaces root —
  // and are reaped on a rule that ignores both flags. The workspaces one is
  // operator-visible: an `--out` run without `--keep` returns no `workspacesPath` and
  // the directory is gone, so the evals' own output cannot be inspected.
  it('does not claim --out/--workdir removes NOTHING', () => {
    const help = renderFullHelpFlat(createSkillTestRunCommand());
    expect(help).not.toContain('NOTHING is removed');
  });

  it('says --out/--workdir spares only the harness ROOT, and that --keep alone retains the workspaces', () => {
    const help = renderFullHelpFlat(createSkillTestRunCommand());
    expect(help).toContain('--out or --workdir spares only the harness ROOT');
    expect(help).toContain('--keep is the only flag that retains the workspaces');
  });

  // provenance.json is written into results/ and survives cleanup exactly like the
  // other four, so an Artifacts list that omits it under-reports what the operator
  // can go read.
  it('lists provenance.json among the artifacts', () => {
    const help = renderFullHelpFlat(createSkillTestRunCommand());
    expect(help).toContain('provenance.json');
  });
});

// `--max-budget-usd` is a PER-SPAWN cap, and both the `--baseline` flag description
// and the dry-run output say so. Its OWN help said "Hard USD budget cap", which reads
// as a whole-run ceiling — the one reading that makes a --baseline run cost twice what
// the operator budgeted.
describe('--max-budget-usd help states the per-spawn scope', () => {
  it('says per-spawn on `run`', () => {
    const option = createSkillTestRunCommand().options.find((o) => o.long === '--max-budget-usd');
    expect(option?.description).toContain('Per-spawn');
    expect(option?.description).not.toContain('Hard USD budget cap');
  });

  it('says per-spawn on `configure`', () => {
    const option = createSkillTestConfigureCommand().options.find((o) => o.long === '--max-budget-usd');
    expect(option?.description).toContain('Per-spawn');
    expect(option?.description).not.toContain('Hard USD budget cap');
  });
});

// `--refresh` is declared, threaded into RunHarnessOptions, and read by nothing:
// staging is a full re-stage every run, so there is no existing staged content for
// the flag to ignore. Deleting a shipped flag is a breaking change for another PR;
// until then the help must not promise behaviour the flag does not have.
describe('--refresh help tells the truth about the flag being inert', () => {
  it('says the flag currently changes nothing', () => {
    const option = createSkillTestRunCommand().options.find((o) => o.long === '--refresh');
    expect(option?.description).toContain('No-op');
    expect(option?.description).toContain('full re-stage');
  });
});

// A stale lockfile (SIGKILL, OOM, a crash — none of which reach the release path)
// bricks a skill's deterministic harness root forever. The staleness protocol is a
// separate lane; what must not ALSO be wrong is the exit code, because the published
// CI recipe reads 1 as "the harness broke, fail the build" while this is the most
// user-correctable preflight condition there is: delete the file.
describe('HarnessLockBusyError is a preflight condition, not an internal failure', () => {
  const LOCK_PATH = '/var/folders/xy/vat-skill-test/my-skill/.vat-skill-test.lock';

  it('declares the preflight reason like every other user-correctable preflight error', () => {
    expect(new HarnessLockBusyError(LOCK_PATH).reason).toBe('preflight');
  });

  it('reads as preflight rather than falling through to internal', () => {
    expect(skillTestFailureReason(new HarnessLockBusyError(LOCK_PATH))).toBe('preflight');
  });

  it('names the lock path and how to clear it, so the operator can act without reading the source', () => {
    const message = new HarnessLockBusyError(LOCK_PATH).message;
    expect(message).toContain(LOCK_PATH);
    expect(message).toContain('delete');
  });
});

// toJsonSchema DISCARDS `.refine()`, so the published JSON Schema accepted
// `{passed: 9, total: 3}` — the exact shape the Zod validator rejects, and the exact
// shape that produced a confident `delta: -8`. JSON Schema cannot express a
// cross-property comparison in any draft, so the emitted artifact must at minimum
// CARRY the invariant rather than silently dropping it.
describe('GradingReportJsonSchema records the passed <= total invariant', () => {
  it('publishes a summary subschema at all', () => {
    expect(publishedSummarySchema()).toBeDefined();
  });

  it('states the cross-field invariant in the emitted schema, not only in the Zod refine', () => {
    expect(JSON.stringify(publishedSummarySchema())).toContain('summary.passed must not exceed summary.total');
  });

  it('says the constraint is not machine-enforceable by JSON Schema, so a consumer knows to check it', () => {
    expect(JSON.stringify(publishedSummarySchema())).toContain('cannot express');
  });

  it('still rejects passed > total through the Zod schema the artifact is generated from', () => {
    expect(GradingSummarySchema.safeParse({ passed: 9, total: 3 }).success).toBe(false);
  });
});

// `configure --baseline` could turn the committed setting ON and never OFF: the one
// command that writes `baseline: true` had no way to write `baseline: false`, so the
// only way back was hand-editing the YAML. The declaration ORDER carries the same
// Commander trap as `run` — a lone `--no-baseline` defaults the value to `true`.
describe('createSkillTestConfigureCommand (--baseline / --no-baseline tri-state)', () => {
  it('leaves baseline undefined when neither flag is typed (the knob is left alone)', () => {
    expect(parseConfigureBaselineFlag([])).toBeUndefined();
  });

  it('sets baseline true on --baseline', () => {
    expect(parseConfigureBaselineFlag([BASELINE_FLAG])).toBe(true);
  });

  it('sets baseline FALSE on --no-baseline, so a committed true can be turned off', () => {
    expect(parseConfigureBaselineFlag([NO_BASELINE_FLAG])).toBe(false);
  });

  it('declares --baseline BEFORE --no-baseline (order is load-bearing for the tri-state)', () => {
    const command = createSkillTestConfigureCommand();
    const longs = command.options.map((o) => o.long);
    expect(longs.indexOf(BASELINE_FLAG)).toBeGreaterThanOrEqual(0);
    expect(longs.indexOf(BASELINE_FLAG)).toBeLessThan(longs.indexOf(NO_BASELINE_FLAG));
  });

  /**
   * The three tests above pin the option DECLARATION, and `upsertTestConfig` writes
   * `false` correctly on its own — but nothing pinned the step BETWEEN them, which is
   * where the value is either carried into the YAML writer or dropped. Both the
   * "`--no-baseline` silently does nothing" mutation (`options.baseline === true`)
   * and deleting the branch entirely left this whole file green.
   */
  it.each([
    ['--no-baseline (false must reach the writer, or a committed true can never be turned off)', false],
    ['--baseline (true, the case the feature was originally built for)', true],
  ])('carries baseline into the knob patch: %s', (_label, baseline) => {
    expect(buildKnobs({ baseline })).toEqual({ baseline });
  });

  it('omits the baseline knob entirely when neither flag is typed, leaving a committed value alone', () => {
    // `toEqual({})` would pass on `{ baseline: undefined }`, which `upsertTestConfig`
    // would read as a typed flag — pin the KEY LIST, not the shape.
    expect(Object.keys(buildKnobs({}))).toEqual([]);
  });
});

/**
 * `buildKnobs` was exported to close the baseline assembly gap — but the same
 * diagnosis applies verbatim to every OTHER flag `configure` declares: the option
 * declarations are pinned and `upsertTestConfig` writes what it is given, while
 * the step that decides which typed flags become knobs at all was pinned for
 * `baseline` alone. Deleting the `model` branch makes `configure --model opus`
 * silently write nothing, with the whole CLI suite green.
 */
type ConfigureOptions = Parameters<typeof buildKnobs>[0];

const EVALS_PATH = 'evals/suite.yaml';

/** Every flag `configure` declares, typed the way Commander hands them over. */
const ALL_CONFIGURE_OPTIONS = {
  auth: 'subscription',
  maxTurns: '40',
  maxBudgetUsd: '2.5',
  timeout: '600',
  stall: '90',
  model: 'opus',
  baseline: true,
  evals: EVALS_PATH,
} satisfies ConfigureOptions;

/** Order-insensitive comparison of key lists (locale-aware, per sonarjs/no-alphabetical-sort). */
function sortedStrings(values: readonly string[]): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

describe('buildKnobs (every declared flag reaches the config writer)', () => {
  it.each<[string, ConfigureOptions, ReturnType<typeof buildKnobs>]>([
    ['auth', { auth: 'subscription' }, { auth: 'subscription' }],
    ['maxTurns, parsed to a number', { maxTurns: '40' }, { maxTurns: 40 }],
    ['maxBudgetUsd, parsed to a float', { maxBudgetUsd: '2.5' }, { maxBudgetUsd: 2.5 }],
    ['timeout, parsed to a number', { timeout: '600' }, { timeout: 600 }],
    ['stall, parsed to a number', { stall: '90' }, { stall: 90 }],
    ['model, passed through verbatim', { model: 'opus' }, { model: 'opus' }],
    ['evals, recorded as-is', { evals: EVALS_PATH }, { evals: EVALS_PATH }],
  ])('carries %s into the knob patch', (_label, options, expected) => {
    expect(buildKnobs(options)).toEqual(expected);
  });

  it('assembles a knob for EVERY declared flag — a new flag without a branch fires this', () => {
    // The drift guard for the table above: a flag added to the command and to the
    // options type but never wired into the assembly produces no knob, so its key is
    // simply missing here. Pinning the KEY LIST (not the values) is what makes that a
    // red test rather than a silent no-op the operator discovers in production.
    expect(sortedStrings(Object.keys(buildKnobs(ALL_CONFIGURE_OPTIONS)))).toEqual([
      'auth',
      'baseline',
      'evals',
      'maxBudgetUsd',
      'maxTurns',
      'model',
      'stall',
      'timeout',
    ]);
  });
});

// `configure` is the surface that makes --baseline PERMANENT for every future operator
// of the skill, so the cost and the instructions-not-capability caveat matter more here
// than on `run`, where the operator typed the flag themselves for one run.
describe('createSkillTestConfigureCommand (--baseline carries the run-surface caveat)', () => {
  it('describes the persisted baseline as doubling every later run and pointing at baselineIntegrity', () => {
    const command = createSkillTestConfigureCommand();
    const baselineOption = command.options.find((o) => o.long === BASELINE_FLAG);
    expect(baselineOption?.description).toContain('PERMANENT');
    expect(baselineOption?.description).toContain('TWICE');
    expect(baselineOption?.description).toContain('INSTRUCTIONS');
    expect(baselineOption?.description).toContain('baselineIntegrity');
    expect(baselineOption?.description).toContain(NO_BASELINE_FLAG);
  });
});

describe('companion-name deduplication (fail-closed, not last-wins)', () => {
  it('parseWithFlags throws DuplicateStagedSkillError on a repeated --with name', () => {
    expect(() => parseWithFlags(['dup=path:one', 'dup=path:two'])).toThrow(harness.DuplicateStagedSkillError);
  });

  it('parseWithFlags accepts distinct --with names', () => {
    const record = parseWithFlags(['a=path:one', 'b=path:two']);
    expect(Object.keys(record ?? {})).toEqual(['a', 'b']);
  });

  it('descriptorsToRecord throws when two config descriptors derive the same name', () => {
    // Both `path:` basenames derive the name "router" — a silent overwrite before
    // buildStageItems ever saw it (the #153 no-op class, one layer up).
    expect(() => descriptorsToRecord([{ path: 'helpers/foo/router' }, { path: 'helpers/bar/router' }])).toThrow(
      harness.DuplicateStagedSkillError,
    );
  });

  it.each([
    ['a path', { path: 'https://host.invalid/a.zip?sig=s3cret' }],
    ['an npm package', { npm: 'https://operator:s3#cret@host.invalid/r.git' }],
  ])('descriptorsToRecord names a url given for %s without its login or query', (_what, descriptor) => {
    expect(Object.keys(descriptorsToRecord([descriptor]) ?? {}).join()).not.toMatch(/s3|cret|operator/);
  });

  it('descriptorsToRecord accepts descriptors with distinct derived names', () => {
    const record = descriptorsToRecord([{ workspace: 'alpha' }, { workspace: 'beta' }]);
    expect(Object.keys(record ?? {})).toEqual(['alpha', 'beta']);
  });
});
