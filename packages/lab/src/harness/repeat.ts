/**
 * Running one arm's sequence N times — the loop every measurement facet needs
 * before it can compute anything.
 *
 * It lives in the harness rather than in a facet because what it gets right is
 * not facet-specific, and a second copy would get one of these wrong:
 *
 * 1. **Every arm runs in its own directories, from a cleared environment.**
 *    A REQUIRED {@link ArmDescriptor} names `<arms root>/<build>-<arm>-<state>/`,
 *    whose `store/`, `tmp/`, `home/` and `npm-cache/` are the child's
 *    `VAT_CACHE_DIR`, `TMPDIR`/`TEMP`/`TMP`,
 *    `HOME`/`CLAUDE_CONFIG_DIR` and `npm_config_cache` (see `arm-dirs.ts`), and every VAT step starts
 *    from the developer's environment minus every `VAT_*` name and the git and
 *    claude state in `CLEARED_ENV_NAMES` (see `arm-env.ts`). A developer's
 *    leftover `VAT_PROJECTION_STORE=off` would otherwise silently change a
 *    baseline arm's lane. The lab never runs `vat cache clear` and never touches
 *    the developer's default store.
 * 2. **Cold means cold on EVERY repeat**: the arm's cache directory is deleted and its
 *    `tmp/` emptied inside the loop, not once before it. **Warm means one
 *    exit-checked priming run**, then measured repeats with nothing deleted.
 *    Each state's rule is checked, and a violation fails the measurement.
 * 3. **A repeat's outcome is reported, never filtered.** {@link runRepeats}
 *    hands back every repetition, failures included; what a failure costs is
 *    the facet's call — the `perf` facet refuses to let a failed run contribute
 *    a timing, because timing a crash measures how fast vat fails.
 * 4. **A measured subject never receives anything.** An arm whose steps WRITE
 *    the tree they run in (`SequenceStep.writes`) runs in its own copy of the
 *    subject, with the written directories deleted before every run, a run that
 *    changed anything else in it failed, and the copy removed when the arm ends
 *    — see `subject-copy.ts`. The limit: in a checkout, a write to a gitignored
 *    path or under `.git/` outside the declared writes is not seen.
 *    An edit arm (`warm-edit<N>`) DOES edit the tree it runs in, so it is
 *    refused unless that tree is the lab's own prepared clone
 *    (`<arms root>/clone` under a marked arms root, `preparedCloneRefusal`):
 *    never a developer's checkout or an operator's subject. Every git it runs
 *    there is the arm's (`arm-git.ts`).
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { everywhere, forEachInOrder, isAbsolutePath, mapInOrder, safePath } from '@vibe-agent-toolkit/utils';
import { isInsideByIdentity, sameEntry, pathPresent } from '@vibe-agent-toolkit/utils/io';
import { handleTerminatingSignals } from '@vibe-agent-toolkit/utils/process';

import {
  type ArmDescriptor,
  armDirectories,
  armOwnedEnvRefusal,
  armPlacementRefusal,
  armRefusal,
  armStepEnvironment,
  clearArmSubjectOutputs,
  preparedCloneRefusal,
  prepareArmDirectories,
  removeArmSubject,
} from './arm-dirs.js';
import { type ArmEnvironment, clearedEnvironment, mergeArmEnvironments } from './arm-env.js';
import { preparationGit, type TreeOrigin } from './arm-git.js';
import { isEditState } from './arm-state.js';
import type { MeasuredCommandSpec } from './commands.js';
import { fingerprintFiles } from './fingerprint.js';
import { type ParseDirectoryResolution, resolveParseCacheDirectory } from './parse-cache.js';
import { populationExpectation } from './population-expectation.js';
import { runCommand } from './run.js';
import {
  assertCommittedExits,
  runSequence,
  type SequenceContext,
  type SequenceResult,
  type SequenceStep,
} from './sequence.js';
import { copySubject, writtenDirectories } from './subject-copy.js';
import type { CacheMode, CaptureRequest, ResolvedInstrument } from './types.js';

/** The token replaced with the subject's path in a command's arguments. */
export const SUBJECT_TOKEN = '{subject}';

/** How long a single step may run before it is killed. */
const DEFAULT_TIMEOUT_MS = 600_000;

/** One arm's sequence, repeated against one subject. */
export interface RepeatSpec {
  readonly instrument: ResolvedInstrument;
  /** Working directory for every step — the subject's root. */
  readonly cwd: string;
  /** The sequence, in order. One step for a single measured command. */
  readonly steps: readonly SequenceStep[];
  /** Measured repeats. Zero spawns nothing and creates nothing, priming included. */
  readonly runs: number;
  /** Which arm, and so which directories and which cache state. Required: an arm with no directories is the developer's. */
  readonly arm: ArmDescriptor;
  readonly timeoutMs?: number;
  /**
   * The caller's own environment (`--env`/`--unset`), layered over the arm's
   * for every VAT step, the priming run included. It may not name a variable
   * the arm's directories own.
   */
  readonly env: ArmEnvironment;
  /**
   * Variables SET for the VAT steps of MEASURED repeat `index` only, layered
   * over {@link RepeatSpec.env} — the `io` facet gives each repeat its own
   * syscall-log directory, and instrumenting the priming run with it would fold
   * setup's I/O into a repeat's measurement.
   */
  readonly envFor?: RepeatEnvFor;
  /**
   * The files an edit arm (`arm.state` an `EditState`) edits, as `--edit` names
   * them; `null`, the first N tracked markdown files with no frontmatter
   * (`edit-step.ts`). Read by edit arms only; every caller states it.
   */
  readonly editPaths: readonly string[] | null;
  /**
   * Whether every measured repetition gets its own fresh work-dump and git-trace
   * directories (`sequence.ts`, `RepetitionObservation`). The arms facet sets it;
   * a facet that sets its own `VAT_WORK_COUNTERS` per repeat through `envFor` does not.
   */
  readonly observeRepetitions: boolean;
}

/** Per-repeat variables for the measured run; see {@link RepeatSpec.envFor}. */
export type RepeatEnvFor = (index: number) => ArmEnvironment['set'] | undefined;

/** One arm's repeats, and what the arm was run under. */
export interface ArmRun {
  /** Inherited names the arm's VAT steps did not receive — recorded in the run report. */
  readonly removed: readonly string[];
  /** Inherited names the arm's tool steps did not receive (every `VAT_*` and repo-locating git name). */
  readonly removedTool: readonly string[];
  /** Inherited npm network setting names the arm's VAT steps kept — names only. */
  readonly npmNetwork: readonly string[];
  /** The warm arm's priming run, or `null` for a cold arm (or no repeats). */
  readonly priming: SequenceResult | null;
  /** One result per measured repeat, in order; empty when priming failed. */
  readonly results: readonly SequenceResult[];
}

/**
 * Substitute the subject path into a command's arguments.
 *
 * @param args - Argument template
 * @param subjectPath - Absolute path being measured
 * @returns Arguments as they will actually be run
 */
export function materializeArgs(
  args: readonly string[],
  subjectPath: string,
): readonly string[] {
  return args.map((arg) => arg.replaceAll(SUBJECT_TOKEN, subjectPath));
}

/**
 * Say whether a set of repeats can produce a measurement at all, and why not.
 *
 * Any violation poisons the whole set. A statistic over the survivors quietly
 * answers a different question — with `perf` backwards, because a failed run
 * returns fast and would read as an improvement.
 *
 * Then UNIFORMITY: every repeat must run the same steps to the same exits. An
 * `observed` commitment admits 0 or 1 for a gate, and a set where one repeat
 * exited 0 and another 1 did two different amounts of work.
 *
 * @param results - Every repeat's outcome, raw
 * @returns The failure to record, or `null` when every repeat completed alike
 */
export function summarizeRepeatFailures(results: readonly SequenceResult[]): string | null {
  const reasons = results
    .map((result) => result.violation)
    .filter((reason): reason is string => reason !== null);
  if (reasons.length > 0) {
    return `${String(reasons.length)} of ${String(results.length)} repeats failed — ${reasons[0] ?? 'unknown'}`;
  }
  const exits = [...new Set(results.map((result) => stepExits(result)))];
  if (exits.length > 1) {
    return `the repeats did not exit alike (${exits.join(' | ')}) — a set that did different amounts of work is no measurement`;
  }
  return null;
}

/**
 * @param result - One repeat
 * @returns Its steps' exits, spelled `step=code` in order — equal exactly when two repeats did the same work
 */
function stepExits(result: SequenceResult): string {
  return result.steps.map((step) => `${step.name}=${String(step.exitCode)}`).join(', ');
}

/**
 * One command's repeats, run and judged: everything a facet needs before it can
 * start computing whatever makes it that facet.
 */
export interface SpecMeasurement {
  /** The command that was measured, carried so a row can name itself. */
  readonly spec: MeasuredCommandSpec;
  /** Arguments as actually run, with `{subject}` substituted. */
  readonly args: readonly string[];
  /** Which cache state the repeats ran under. */
  readonly cache: CacheMode;
  /** Every measured repeat's outcome, raw and unfiltered. */
  readonly results: readonly SequenceResult[];
  /** A warm arm's unmeasured priming run ({@link ArmRun.priming}): what a failed one left, when it left no repeat. */
  readonly priming: SequenceResult | null;
  /** Why these repeats yield no usable measurement, or `null`. */
  readonly failure: string | null;
  /** The inherited names its VAT children ran without ({@link ArmRun.removed}). */
  readonly removed: readonly string[];
  /** The inherited npm network setting names its VAT children kept ({@link ArmRun.npmNetwork}). */
  readonly npmNetwork: readonly string[];
}

/**
 * The one step a single measured command is.
 *
 * @param spec - The command
 * @param args - Its arguments, materialized
 * @returns A timed VAT step committed to the command's one exit
 */
export function commandStep(spec: MeasuredCommandSpec, args: readonly string[]): SequenceStep {
  return {
    name: spec.name,
    command: { kind: 'vat', args },
    timed: true,
    exit: spec.exit,
    provenance: spec.provenance,
    populates: spec.populates,
    writes: spec.writes,
  };
}

/**
 * Materialize one command's arguments, run its repeats in the command's own arm,
 * and say whether they are usable — the whole preamble a measurement facet
 * performs before it measures, assembled once so no two facets can disagree
 * about which repeats they admitted.
 *
 * The arm is `<arms root>/<build>-<command>-<cache>`: each command of a capture
 * gets its own store, so one command's warm store never primes another's.
 *
 * @param request - What the capture was asked to do
 * @param spec - The command to measure
 * @param envFor - Per-repeat environment for the MEASURED run only
 * @returns The repeats and the verdict on them; see {@link SpecMeasurement}
 */
export async function measureSpec(
  request: CaptureRequest,
  spec: MeasuredCommandSpec,
  envFor?: RepeatEnvFor,
): Promise<SpecMeasurement> {
  const args = materializeArgs(spec.args, request.subject.path);
  const run = await runRepeats({
    instrument: request.instrument,
    cwd: request.subject.path,
    steps: [commandStep(spec, args)],
    runs: request.runs,
    arm: { root: request.arms.root, build: request.arms.build, arm: spec.name, state: request.cache },
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    env: request.env,
    ...(envFor === undefined ? {} : { envFor }),
    editPaths: null,
    observeRepetitions: false,
  });
  return {
    spec,
    args,
    cache: request.cache,
    results: run.results,
    priming: run.priming,
    failure: armRunFailure(run),
    removed: run.removed,
    npmNetwork: run.npmNetwork,
  };
}

/**
 * Why an arm's run yields no measurement — the one rule every facet that
 * measures an arm applies, in order: a failed priming run (a warm arm that never
 * primed measured nothing, and its empty result list is not "no repeats were
 * requested"); then {@link summarizeRepeatFailures}; then no repeats at all.
 *
 * @param run - The arm's priming run and measured repeats
 * @returns The failure to record, or `null` when the repeats are a measurement
 */
export function armRunFailure(run: Pick<ArmRun, 'priming' | 'results'>): string | null {
  const primingFailure = run.priming?.violation ?? null;
  if (primingFailure !== null) return `priming failed — ${primingFailure}`;
  return summarizeRepeatFailures(run.results) ?? (run.results.length === 0 ? 'no repeats were requested' : null);
}

/**
 * Run one arm's sequence `runs` times.
 *
 * @param spec - See {@link RepeatSpec}
 * @returns The arm's run; see {@link ArmRun}
 */
export async function runRepeats(spec: RepeatSpec): Promise<ArmRun> {
  const [run] = await runInterleaved([spec], spec.runs);
  /* c8 ignore next -- one spec in, one run out; guards noUncheckedIndexedAccess */
  if (run === undefined) throw new Error('runRepeats: no run for the one arm');
  return run;
}

/**
 * Run several arms INTERLEAVED by round — A, B, C, then the next round — never
 * as sequential blocks, so thermal drift or a background process lands on every
 * arm alike. Every warm arm is primed before round 1.
 *
 * @param specs - The arms; each one's `runs` is ignored in favour of `rounds`
 * @param rounds - Measured repetitions per arm
 * @returns One run per arm, in `specs` order
 * @throws {Error} when two arms would share directories, a caller environment
 *   names an arm-owned variable, or a step commits to exit 2
 */
export async function runInterleaved(specs: readonly RepeatSpec[], rounds: number): Promise<ArmRun[]> {
  const arms = specs.map((spec) => prepareArm(spec));
  refuseSharedDirectories(arms.map((arm) => arm.context.dirs.root));
  if (rounds === 0) return arms.map((arm) => ({ removed: arm.removed, removedTool: arm.removedTool, npmNetwork: arm.npmNetwork, priming: null, results: [] }));

  for (const arm of arms) prepareArmDirectories(arm.context.dirs);
  const removeCopies = (): Promise<void> =>
    forEachInOrder(arms, (arm) => (arm.copy === null ? undefined : removeArmSubject(arm.context.dirs)));
  // A Ctrl-C or kill mid-capture removes the copies too: each is a whole subject left on disk.
  const signals = handleTerminatingSignals({ cleanup: removeCopies, fallbackExitCode: ExitCode.ERROR });
  try {
    const copies = await mapInOrder(arms, (arm) => makeSubjectCopy(arm));
    return await runPreparedArms(arms, specs, rounds, copies);
  } finally {
    // A signal that already arrived runs the removal itself, before the process ends.
    if (signals.release()) await removeCopies();
  }
}

/**
 * The rounds of {@link runInterleaved}, over arms whose directories (and subject
 * copies) exist.
 *
 * @param arms - The prepared arms
 * @param specs - Their specs, in the same order
 * @param rounds - Measured repetitions per arm
 * @param copies - Each arm's {@link copyFingerprint} as copied, in `arms` order
 * @returns One run per arm, in `specs` order
 */
async function runPreparedArms(
  arms: readonly PreparedArm[],
  specs: readonly RepeatSpec[],
  rounds: number,
  copies: readonly (string | null)[],
): Promise<ArmRun[]> {
  // Start first: a build that does not start is refused before anything else is asked of it.
  for (const [index, arm] of arms.entries()) startBuild(arm, specs[index]?.arm.arm ?? '');
  // Before any measured child: an arm that cannot judge its population is refused whole, not after round 1.
  for (const [index, arm] of arms.entries()) parseDirectoryRefusal(arm, specs[index]?.arm.arm ?? '');
  // One sequence at a time, never concurrently: a measurement shares the machine with nothing of its own.
  // A warm arm and an edit arm prime alike: an edit arm is a warm arm that edits before each measured run.
  const priming = await mapInOrder(arms, (arm) => (arm.context.state === 'cold' ? null : primed(arm)));
  const results = arms.map((): SequenceResult[] => []);
  const roundNumbers = Array.from({ length: rounds }, (_, round) => round);
  await forEachInOrder(roundNumbers, (round) =>
    forEachInOrder(arms, async (arm, index) => {
      if ((priming[index]?.violation ?? null) !== null) return;
      await clearWrittenOutputs(arm);
      const run = await runSequence(arm.context, { kind: 'measured', vatEnv: arm.measuredEnv(round), round });
      results[index]?.push(strayWrite(arm, copies[index] ?? null, run));
    }),
  );
  return arms.map((arm, index) => ({
    removed: arm.removed,
    removedTool: arm.removedTool,
    npmNetwork: arm.npmNetwork,
    priming: priming[index] ?? null,
    results: results[index] ?? [],
  }));
}

/**
 * Make the arm's copy of the subject, when its steps write the subject: any copy
 * a previous capture left in a named arms directory goes first.
 *
 * @param arm - A prepared arm, its directories made
 * @returns The copy's {@link copyFingerprint}, or `null` when the arm runs in the subject
 * @throws {VatError} `ARM_REFUSED` when the copy cannot be made
 */
async function makeSubjectCopy(arm: PreparedArm): Promise<string | null> {
  if (arm.copy === null) return null;
  await removeArmSubject(arm.context.dirs);
  await copySubject(arm.copy.from, arm.context.dirs.subject, arm.context.git, arm.copy.origin);
  return copyFingerprint(arm.context.dirs.subject, arm.copy.writes);
}

/**
 * The copy, outside what its steps declare they write: git's population when it is a
 * checkout (so git's own bookkeeping under `.git/` is not a write), every file otherwise.
 *
 * ⚠️ git's population is its tracked files and untracked ones no ignore rule matches, so a write to
 * a GITIGNORED path (or under `.git/`) changes no fingerprint and {@link strayWrite} cannot see it.
 *
 * @param copy - The arm's copy of the subject
 * @param writes - The directories its steps declare
 * @returns The fingerprint
 */
function copyFingerprint(copy: string, writes: readonly string[]): string {
  const dotGit = safePath.join(copy, '.git');
  const fromGit = pathPresent(dotGit, { follow: dotGit }, everywhere('source'), 'probe');
  return fingerprintFiles(copy, { fromGit, exclude: writes.map((dir) => `${dir}/**`) }).fingerprint;
}

/**
 * Fail a run that changed its copy outside the declared writes: `writes` is the step's claim, checked here.
 *
 * @param arm - A prepared arm
 * @param copied - The copy's fingerprint as made, or `null`
 * @param run - The run
 * @returns The run, failed when it wrote anything else
 */
function strayWrite(arm: PreparedArm, copied: string | null, run: SequenceResult): SequenceResult {
  if (copied === null || arm.copy === null || run.violation !== null) return run;
  if (copyFingerprint(arm.context.dirs.subject, arm.copy.writes) === copied) return run;
  return { ...run, violation: `the run changed its subject copy outside what its steps declare they write (${arm.copy.writes.join(', ')})` };
}

/**
 * Delete what the arm's steps write inside its subject copy, before a run.
 *
 * @param arm - A prepared arm
 */
async function clearWrittenOutputs(arm: PreparedArm): Promise<void> {
  if (arm.copy !== null) await clearArmSubjectOutputs(arm.context.dirs, arm.copy.writes);
}

/**
 * Refuse an arm whose populating step's rule needs the build's parse directory
 * when the build cannot say where it is (no `node <entry>`, or a directory
 * outside the arm's `store/` and `tmp/`). Runs after the untimed start.
 *
 * @param arm - A prepared arm, its directories made
 * @param name - The arm's name, for the refusal
 * @throws {Error} the arm refusal naming why
 */
function parseDirectoryRefusal(arm: PreparedArm, name: string): void {
  if (!arm.context.steps.some((step) => step.populates) || !arm.context.population.parseShard) return;
  const parse = arm.context.parseDirectory();
  if (!parse.ok) throw armRefusal(`arm '${name}': ${parse.reason}`);
}

/**
 * Start the build once, untimed, before round 1 (`--version`, in the arm's
 * npm cache), so no timed repetition pays for a first start.
 *
 * @param arm - A prepared arm, its directories made
 * @param name - The arm's name, for the refusal
 * @throws {Error} the arm refusal, when the build does not start
 */
function startBuild(arm: PreparedArm, name: string): void {
  const { context } = arm;
  const started = runCommand(context.instrument, ['--version'], {
    cwd: context.dirs.npmCache,
    env: context.vatEnv,
    timeoutMs: context.timeoutMs,
  });
  if (started.exitCode !== 0) {
    throw armRefusal(`arm '${name}': the build did not start — '--version' exited ${String(started.exitCode)}: ${started.stderr.trim()}`);
  }
}

/** One arm, prepared to run. */
interface PreparedArm {
  readonly context: SequenceContext;
  /**
   * The real subject the arm's copy is made from and what its steps write in
   * it, or `null` when no step writes the subject and the arm runs in it.
   */
  readonly copy: { readonly from: string; readonly writes: readonly string[]; readonly origin: TreeOrigin } | null;
  readonly removed: readonly string[];
  readonly removedTool: readonly string[];
  readonly npmNetwork: readonly string[];
  readonly measuredEnv: (round: number) => ArmEnvironment;
}

/**
 * Build an arm's context: its directories, its two environments, and its
 * build-resolved parse directory (asked once, and only when a rule needs it).
 *
 * @param spec - The arm
 * @returns The prepared arm
 */
function prepareArm(spec: RepeatSpec): PreparedArm {
  for (const step of spec.steps) assertCommittedExits(step);
  const owned = armOwnedEnvRefusal(spec.env);
  if (owned !== null) throw armRefusal(`arm '${spec.arm.arm}': ${owned}`);
  const dirs = armDirectories(spec.arm);
  const placement = armPlacementRefusal(dirs.root, [spec.cwd]);
  if (placement !== null) throw armRefusal(`arm '${spec.arm.arm}': ${placement}`);
  // Is the subject the lab's prepared clone, checked out under the arm's git, or an operator's checkout?
  const notOurs = preparedCloneRefusal(spec.arm.root, spec.cwd);
  // An edit arm edits the tree it runs in, which is `dirs.subject` when its steps
  // also declare writes. That copy is the lab's either way, yet the guard
  // deliberately checks the SOURCE, `spec.cwd`: the edits, the candidate listing
  // and the restore all run through the arm's git, which reads a tree right only
  // when the tree was checked out under it (`arm-git.ts`). A copy of an operator's
  // checkout was checked out under the developer's config, so it is refused too.
  if (isEditState(spec.arm.state) && notOurs !== null) {
    throw armRefusal(`arm '${spec.arm.arm}' edits the tree it runs in: ${notOurs}`);
  }
  const writes = writtenDirectories(spec.steps);
  const copy = writes.length === 0 ? null : { from: spec.cwd, writes, origin: originOf(notOurs) };
  if (copy !== null) refuseSubjectArguments(spec);
  // A writing arm runs in its copy: the cwd every step and every resolution sees.
  const cwd = copy === null ? spec.cwd : dirs.subject;
  const vat = armStepEnvironment(dirs, spec.env);
  const tool = clearedEnvironment(process.env, 'tool', { set: {}, unset: [] }, process.platform);
  let parse: ParseDirectoryResolution | undefined;
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const context: SequenceContext = {
    instrument: spec.instrument,
    cwd,
    steps: spec.steps,
    dirs,
    git: preparationGit(dirs, timeoutMs),
    state: spec.arm.state,
    editPaths: spec.editPaths,
    observe: spec.observeRepetitions,
    vatEnv: vat.env,
    toolEnv: tool.env,
    timeoutMs,
    parseDirectory: () => (parse ??= resolveParseCacheDirectory(spec.instrument, dirs)),
    population: populationExpectation(vat.env, process.platform),
  };
  return {
    context,
    copy,
    removed: vat.removed,
    removedTool: tool.removed,
    npmNetwork: vat.npmNetwork,
    measuredEnv: (round) => {
      const own = spec.envFor?.(round);
      return own === undefined ? vat.env : mergeArmEnvironments(vat.env, { set: own, unset: [] });
    },
  };
}

/**
 * @param notOurs - {@link preparedCloneRefusal} of the arm's subject
 * @returns Whose config the subject was checked out under: the arm's for the lab's prepared clone, else the operator's
 */
function originOf(notOurs: string | null): TreeOrigin {
  return notOurs === null ? 'lab-clone' : 'operator';
}

/**
 * Run a warm arm's priming sequence, its violation labelled as the priming run's.
 *
 * @param arm - The arm
 * @returns The priming run
 */
async function primed(arm: PreparedArm): Promise<SequenceResult> {
  await clearWrittenOutputs(arm);
  const run = await runSequence(arm.context, { kind: 'priming' });
  return run.violation === null ? run : { ...run, violation: `priming run: ${run.violation}` };
}

/**
 * Refuse a writing arm whose steps name the real subject in their arguments: the
 * arm runs in its copy, and a step pointed back at the subject would write it.
 *
 * @param spec - An arm whose steps write the subject
 * @throws {VatError} `ARM_REFUSED` naming the step
 */
function refuseSubjectArguments(spec: RepeatSpec): void {
  const named = spec.steps.find((step) => step.command.args.some((arg) => namesSubject(arg, spec.cwd)));
  if (named !== undefined) {
    throw armRefusal(
      `arm '${spec.arm.arm}': step '${named.name}' names the subject in its arguments, but the arm writes the subject ` +
        'and so runs in a copy of it — a writing command takes the subject from its working directory only',
    );
  }
}

/**
 * @param arg - A step argument, or a `--flag=value` one's value
 * @param subject - The real subject
 * @returns Whether it is an absolute path to the subject or inside it, by identity: a link or another spelling counts
 */
function namesSubject(arg: string, subject: string): boolean {
  const path = arg.startsWith('-') ? arg.slice(arg.indexOf('=') + 1) : arg;
  if (!isAbsolutePath(path)) return false;
  return sameEntry(path, subject) === 'same' || isInsideByIdentity(path, subject) === 'inside';
}

/**
 * @param roots - Every arm's directory
 * @throws {Error} when two arms would share one
 */
function refuseSharedDirectories(roots: readonly string[]): void {
  // Folded: on a case-insensitive disk (macOS, Windows) 'old' and 'OLD' are one directory.
  const folded = roots.map((root) => root.toLowerCase());
  const shared = roots.find((_, index) => folded.indexOf(folded[index] ?? '') !== index);
  if (shared !== undefined) {
    throw armRefusal(`two arms would share '${shared}' — each (build, arm, state) runs in its own directories`);
  }
}
