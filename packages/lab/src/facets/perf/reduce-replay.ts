/**
 * The reduce-replay arm: does a store carried through a subject's history answer
 * exactly what a run with no store answers, and how much does it recompute?
 *
 * The subject's last N first-parent commits are replayed oldest first in one
 * lab-owned clone (`replayCommits`). At each commit one `resources query` runs
 * on the carried store (the warm arm), and, at every `--compare-every`th
 * commit, the same query runs again in a second arm (the cold arm) whose
 * cache directory is emptied first and deleted after: a cold run with the store
 * ON, in a fresh `VAT_CACHE_DIR`. Store off is not used: it holds every row in
 * memory and refuses a large adopter at the 64 MiB row cap.
 *
 * **The query reads every row of every relation the two reduce steps produce** (asked of
 * the build under test, so the list is the build's own), one `json_array` per
 * row, joined by `UNION ALL` and closed by `ORDER BY relation, row_json`. A
 * count alone would hide a wrong row, and without the `ORDER BY` SQLite may
 * return a compound select in any order, so two equal states would compare
 * unequal. Physical row order is the store's own proof, not this arm's.
 *
 * **Equal is not enough.** Two runs that both refuse, both return no rows, or
 * both report no demanded subject would compare equal and prove nothing, so a
 * commit where either run exits non-zero, returns no rows, or demands zero
 * subjects fails. A build whose work dumps carry no `reduce.*` counter is
 * refused, never reported as zero.
 *
 * The documents compared have their timing and population fields removed: those
 * are what a store changes by design.
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { mapInOrder, safePath, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { WORK_COUNTERS_ENV, REDUCE_OUTCOMES_ENV, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { ROOT_DEPENDENCE_ORDER, SUBJECT_OUTCOMES } from '@vibe-agent-toolkit/utils/reduce-outcomes';
import { z } from 'zod';

import { type ArmDirectories, armRefusal, armStepEnvironment, resetColdArm } from '../../harness/arm-dirs.js';
import type { ArmEnvironment } from '../../harness/arm-env.js';
import { MEASURABLE_COMMANDS } from '../../harness/commands.js';
import { readDumpFiles } from '../../harness/dumps.js';
import { runCommand } from '../../harness/run.js';
import { STDERR_EXCERPT_CHARS } from '../../harness/sequence.js';
import { countOf, readWorkDumps } from '../work/dump.js';
import type { WorkCounterReading } from '../work/types.js';

import { type CommitReplayOptions, replayCommits, storeBytes, type DatabaseSyncClass } from './commit-replay.js';
import { armGitOrRefuse, openScratchArm, type ScratchArm, type ScratchBuild } from './scratch-arm.js';

/** `--compare-every`'s default: compare every commit. */
export const DEFAULT_COMPARE_EVERY = 1;

/** The arm's directory segments: the carried store, and the run that starts from an empty one. */
const WARM_ARM = 'reduce-replay';
const COLD_ARM = 'reduce-replay-cold';

/**
 * The producers whose relations the arm compares: the stored reduce's two steps. Every other relation
 * either carries a content key (a git object name on a store run, a checksum on a store-off one, by
 * design: `blob_references`, `ts__routes`), so it differs between the two runs without being wrong, or
 * is no reduce step's output.
 */
const COMPARED_PRODUCERS: ReadonlySet<string> = new Set(['tsconfig', 'tsResolve']);

/** The step that primes the clone before the first commit: a query that names the TypeScript graph. */
const WARMUP = MEASURABLE_COMMANDS['resources-query-graph-count'];

/** The build's own package, asked for the relations a statement can name. */
const RESOURCES_PACKAGE = '@vibe-agent-toolkit/resources';

/** Imports the build's resources entry (argv[1]) and prints every queryable relation and its columns. */
const PRINT_RELATIONS =
  'const m = await import(process.argv[1]); process.stdout.write(JSON.stringify(m.queryableRelationSpecs().map((s) => ({ name: s.name, columns: s.columns, producer: s.producer ?? null }))));';

/** How long asking a build for its relations may take. */
const ASK_TIMEOUT_MS = 60_000;

/** Characters of a row a failure quotes. */
const ROW_EXCERPT_CHARS = 300;

/** The fields of a query document a store moves by design: timing and which population answered. */
const TOP_LEVEL_TIMING = ['durationMs'] as const;
const DATA_TIMING = ['populationSecs', 'lensSecs', 'population', 'lensPopulation'] as const;

/** The two stored-reduce steps. */
const STEPS = ['tsconfig', 'tsResolve'] as const;
type ReduceStep = (typeof STEPS)[number];

/** One step's counts for one commit. */
interface StepReduces {
  readonly served: number;
  readonly recomputed: number;
  readonly rootDependent: number;
  readonly callsValidated: number;
}

/** One replayed commit. */
interface ReduceReplayRow {
  readonly commit: string;
  /** The carried-store query's wall time. */
  readonly wallMs: number;
  /** The carried-store query's exit. */
  readonly exitCode: number;
  readonly storeBytes: number;
  readonly reduces: Readonly<Record<ReduceStep, StepReduces>>;
  readonly equalsCold: boolean | 'not-compared';
  /** The cold query's wall time, `null` where it did not run. */
  readonly coldWallMs: number | null;
}

/** One subject a commit did not serve. */
interface RecomputedSubject {
  readonly step: ReduceStep;
  readonly subject: string;
  readonly outcome: string;
  readonly rootDependence: string | null;
}

/** A commit that recomputed something, and what. */
interface RecomputingCommit {
  readonly commit: string;
  readonly subjects: readonly RecomputedSubject[];
}

/** A commit the arm holds against the build. */
interface ReplayFailure {
  readonly commit: string;
  readonly reason: string;
}

/** The arm's result. */
interface ReduceReplayReport {
  /** Oldest first. */
  readonly perCommit: readonly ReduceReplayRow[];
  /** Every commit that recomputed anything, oldest first. */
  readonly recomputing: readonly RecomputingCommit[];
  /** Empty when every commit passed. */
  readonly failures: readonly ReplayFailure[];
}

/** How the arm runs. */
interface ReduceReplayOptions extends CommitReplayOptions {
  readonly compareEvery: number;
}

/** One row of the replay's query. */
const QueryRowSchema = z.object({ relation: z.string(), row_json: z.string() }).passthrough();
type QueryRow = z.infer<typeof QueryRowSchema>;

/** The least of a `resources query --format json` document this arm reads. */
const QueryDocumentSchema = z
  .object({ data: z.object({ rows: z.array(QueryRowSchema) }).passthrough() })
  .passthrough();

/** One query run, as far as comparing it needs. */
interface QueryRun {
  readonly exitCode: number;
  /** `null` when stdout was not a query document. */
  readonly rows: readonly QueryRow[] | null;
  /** The document beside its rows, timing and population fields removed. */
  readonly rest: string | null;
}

/** What comparing the carried run with the cold run decided. */
interface Judgement {
  readonly equal: boolean | 'not-compared';
  readonly failures: readonly string[];
}

/** A commit's runs, judged, and where its dumps are. */
export interface CapturedCommit {
  readonly commit: string;
  readonly wallMs: number;
  readonly exitCode: number;
  readonly storeBytes: number;
  readonly equalsCold: boolean | 'not-compared';
  readonly coldWallMs: number | null;
  readonly failures: readonly string[];
  /** The carried run's work-counter dump directory. */
  readonly workDir: string;
  /** The carried run's reduce-outcomes dump directory. */
  readonly outcomesDir: string;
}

/** One relation a statement can name. */
interface RelationColumns {
  readonly name: string;
  readonly columns: readonly string[];
  /** What fills a derived relation; `null` for a stored one. */
  readonly producer: string | null;
}

/**
 * @param relations - The build's queryable relations
 * @returns One statement reading every row of every relation a reduce step produces, in a total order
 */
export function relationQuery(relations: readonly RelationColumns[]): string {
  const compared = relations.filter((relation) => relation.producer !== null && COMPARED_PRODUCERS.has(relation.producer));
  if (compared.length === 0) {
    throw armRefusal(`the build names no relation produced by ${[...COMPARED_PRODUCERS].join(' or ')}, so there is nothing to compare (it names: ${relations.map((relation) => relation.name).join(', ') || 'none'})`);
  }
  const selects = compared.map((relation) => {
      const columns = relation.columns.map((column) => `"${column}"`).join(', ');
      return `SELECT '${relation.name}' AS relation, json_array(${columns}) AS row_json FROM ${relation.name}`;
    });
  return `${selects.join(' UNION ALL ')} ORDER BY relation, row_json`;
}

/**
 * @param index - The commit's place in the replay, 0-based
 * @param every - `--compare-every`
 * @returns Whether the cold run is made at this commit
 */
export function comparesAt(index: number, every: number): boolean {
  return index % every === 0;
}

/**
 * @param stdout - A query's stdout
 * @param exitCode - Its exit
 * @returns The run, its document reduced to what a comparison reads
 */
export function parseQueryRun(stdout: string, exitCode: number): QueryRun {
  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch (error) {
    // Not a document at all: a refusal's text. Anything else is not this case's to absorb.
    if (error instanceof SyntaxError) return { exitCode, rows: null, rest: null };
    throw error;
  }
  const parsed = QueryDocumentSchema.safeParse(document);
  if (!parsed.success) return { exitCode, rows: null, rest: null };
  const { data, ...top } = parsed.data;
  const { rows, ...dataRest } = data;
  for (const field of TOP_LEVEL_TIMING) delete top[field];
  for (const field of DATA_TIMING) delete dataRest[field];
  return { exitCode, rows, rest: JSON.stringify({ ...top, data: dataRest }) };
}

/**
 * Judge a commit's carried run against its cold run.
 *
 * @param warm - The carried-store run
 * @param cold - The cold run, or `null` where this commit is not compared
 * @returns Whether they are equal, and every reason the commit fails
 */
export function judgeRuns(warm: QueryRun, cold: QueryRun | null): Judgement {
  const failures = [...runFailures(warm, 'store-on'), ...(cold === null ? [] : runFailures(cold, 'cold'))];
  if (cold === null) return { equal: 'not-compared', failures };
  if (failures.length > 0 || warm.rows === null || cold.rows === null) return { equal: false, failures };
  const difference = firstDifference(warm.rows, cold.rows) ?? (warm.rest === cold.rest ? null : 'the store-on and cold documents differ outside the rows');
  return difference === null ? { equal: true, failures } : { equal: false, failures: [...failures, difference] };
}

/**
 * @param run - One query run
 * @param label - Which run
 * @returns Why the run cannot stand as an answer
 */
function runFailures(run: QueryRun, label: string): string[] {
  const failures: string[] = [];
  if (run.exitCode !== 0) failures.push(`the ${label} query exited ${String(run.exitCode)}`);
  if (run.rows === null || run.rows.length === 0) failures.push(`the ${label} query returned no rows`);
  return failures;
}

/**
 * @param warm - The carried run's rows
 * @param cold - The cold run's rows
 * @returns The first place they differ, or `null`
 */
function firstDifference(warm: readonly QueryRow[], cold: readonly QueryRow[]): string | null {
  const shared = Math.min(warm.length, cold.length);
  for (let index = 0; index < shared; index++) {
    const left = warm[index] as QueryRow;
    const right = cold[index] as QueryRow;
    if (left.relation !== right.relation || left.row_json !== right.row_json) {
      return `store-on and cold differ at row ${String(index + 1)}: store-on ${show(left)}, cold ${show(right)}`;
    }
  }
  if (warm.length === cold.length) return null;
  const extra = warm.length > cold.length ? (warm[shared] as QueryRow) : (cold[shared] as QueryRow);
  return `store-on has ${count(warm.length)}, cold has ${count(cold.length)}; first extra row ${show(extra)}`;
}

/** @returns `n row` or `n rows` */
function count(n: number): string {
  return `${String(n)} ${n === 1 ? 'row' : 'rows'}`;
}

/** @returns A row, shortened */
function show(row: QueryRow): string {
  return `${row.relation} ${row.row_json}`.slice(0, ROW_EXCERPT_CHARS);
}

/** The counter names a step's {@link StepReduces} reads. */
function counterNames(step: ReduceStep): Record<keyof StepReduces, WorkCounter> {
  return {
    served: `reduce.${step}.subjectsServed`,
    recomputed: `reduce.${step}.subjectsRecomputed`,
    rootDependent: `reduce.${step}.recomputed.rootDependent`,
    callsValidated: `reduce.${step}.callsValidated`,
  };
}

/**
 * @param counters - A run's merged work counters
 * @param commit - The commit, for the refusal
 * @returns Each step's counts
 * @throws {VatError} `LAB_ARM_REFUSED` naming the first counter the build did not emit
 */
export function reducesOf(counters: readonly WorkCounterReading[], commit: string): Record<ReduceStep, StepReduces> {
  const read = (step: ReduceStep): StepReduces => {
    const names = counterNames(step);
    const value = (field: keyof StepReduces): number => {
      const found = countOf({ counters }, names[field]);
      if (found === undefined) {
        throw armRefusal(`commit ${commit}: the measured vat emitted no '${names[field]}' counter, so it has no stored reduce to measure; a missing counter is never reported as zero`);
      }
      return found;
    };
    return { served: value('served'), recomputed: value('recomputed'), rootDependent: value('rootDependent'), callsValidated: value('callsValidated') };
  };
  return { tsconfig: read('tsconfig'), tsResolve: read('tsResolve') };
}

/** The outcome dump, as the build writes it (the lab does not import the build's schema, but shares its two enumerations from utils). */
const COUNT = z.number().int().nonnegative();
const SubjectSchema = z.object({
  subject: z.string(),
  outcome: z.enum(SUBJECT_OUTCOMES),
  rootDependence: z.enum(ROOT_DEPENDENCE_ORDER).nullable(),
  callsValidated: COUNT,
  walkedFiles: COUNT.nullable(),
  outsideAsked: z.object({ first: z.array(z.string()), total: COUNT }).strict().nullable(),
}).strict();
const RootSchema = z.object({ root: z.string(), subjects: z.array(SubjectSchema) }).strict();
const OutcomesDumpSchema = z.object({
  pid: z.number().int(),
  runs: z.array(z.object({ tsconfig: z.array(RootSchema), tsResolve: z.array(RootSchema) }).strict()),
}).strict();
type OutcomesDump = z.infer<typeof OutcomesDumpSchema>;

/**
 * @param dumps - The reduce-outcomes dumps of one run
 * @returns Every subject that was not served, in dump order
 */
export function recomputedSubjects(dumps: readonly OutcomesDump[]): RecomputedSubject[] {
  const stepRoots = (run: OutcomesDump['runs'][number], step: ReduceStep): SubjectOf[] =>
    run[step].flatMap((root) => root.subjects).map((each) => ({ step, each }));
  return dumps
    .flatMap((dump) => dump.runs)
    .flatMap((run) => STEPS.flatMap((step) => stepRoots(run, step)))
    .filter(({ each }) => each.outcome !== 'served')
    .map(({ step, each }) => ({ step, subject: each.subject, outcome: each.outcome, rootDependence: each.rootDependence }));
}

/** One subject of one step, as the dump holds it. */
interface SubjectOf {
  readonly step: ReduceStep;
  readonly each: z.infer<typeof SubjectSchema>;
}

/** What a commit's carried run dumped. */
interface CommitDumps {
  readonly counters: readonly WorkCounterReading[];
  readonly outcomes: readonly OutcomesDump[];
}

/**
 * Fold the captured commits into the report.
 *
 * @param captured - Each commit, oldest first
 * @param read - Reads one commit's dumps
 * @returns The report
 * @throws {VatError} `LAB_ARM_REFUSED` when a commit's dumps carry no `reduce.*` counter
 */
export async function reportOf(
  captured: readonly CapturedCommit[],
  read: (commit: CapturedCommit) => Promise<CommitDumps>,
): Promise<ReduceReplayReport> {
  const entries = await mapInOrder(captured, (each) => entryOf(each, read));
  return {
    perCommit: entries.map((entry) => entry.row),
    recomputing: entries.flatMap((entry) => (entry.subjects.length > 0 ? [{ commit: entry.row.commit, subjects: entry.subjects }] : [])),
    failures: entries.flatMap((entry) => entry.reasons.map((reason) => ({ commit: entry.row.commit, reason }))),
  };
}

/** One commit's share of the report. */
interface CommitEntry {
  readonly row: ReduceReplayRow;
  readonly subjects: readonly RecomputedSubject[];
  readonly reasons: readonly string[];
}

/**
 * @param each - A captured commit
 * @param read - Reads its dumps
 * @returns Its row, the subjects it recomputed, and every reason it fails
 * @throws {VatError} `LAB_ARM_REFUSED` when its dumps carry no `reduce.*` counter
 */
async function entryOf(each: CapturedCommit, read: (commit: CapturedCommit) => Promise<CommitDumps>): Promise<CommitEntry> {
  const dumps = await read(each);
  const reduces = reducesOf(dumps.counters, each.commit);
  const demandedNothing = STEPS.every((step) => reduces[step].served + reduces[step].recomputed === 0);
  return {
    row: {
      commit: each.commit,
      wallMs: each.wallMs,
      exitCode: each.exitCode,
      storeBytes: each.storeBytes,
      reduces,
      equalsCold: each.equalsCold,
      coldWallMs: each.coldWallMs,
    },
    subjects: recomputedSubjects(dumps.outcomes),
    reasons: demandedNothing ? [...each.failures, 'the query demanded zero tsconfig or resolve subjects'] : each.failures,
  };
}

// ── The real runner ─────────────────────────────────────────────────────────

/** One query run's raw output and where its dumps went. */
interface RawRun {
  readonly exitCode: number;
  readonly wallMs: number;
  readonly stdout: string;
  readonly workDir: string;
  readonly outcomesDir: string;
}

/**
 * The environment one query runs under: the arm's own cache directory, its work-counter and
 * outcome dump directories, and nothing that turns the store off. The carried arm and the
 * cold arm differ only in the directories they own, so the comparison arm is a store-on run.
 *
 * @param dirs - The arm's directories
 * @param workDir - Where the run writes its work counters
 * @param outcomesDir - Where the run writes its reduce outcomes
 * @returns The environment
 */
export function queryEnvironment(dirs: ArmDirectories, workDir: string, outcomesDir: string): ArmEnvironment {
  return armStepEnvironment(dirs, { set: { [WORK_COUNTERS_ENV]: workDir, [REDUCE_OUTCOMES_ENV]: outcomesDir }, unset: [] }).env;
}

/**
 * Run the query under an arm, its dumps in fresh directories.
 *
 * @param arm - The arm
 * @param clone - The clone, the query's cwd
 * @param sql - The statement
 * @param label - A directory-name segment for this run's dumps
 * @returns The run, whatever its exit
 * @throws {VatError} `LAB_ARM_REFUSED` when the process never exited
 */
function runQuery(arm: ScratchArm, clone: string, sql: string, label: string): RawRun {
  const base = safePath.join(arm.dirs.tmp, 'reduce-replay', label);
  const workDir = safePath.join(base, 'work');
  const outcomesDir = safePath.join(base, 'outcomes');
  mkdirSyncReal(workDir, { recursive: true });
  mkdirSyncReal(outcomesDir, { recursive: true });
  const ran = runCommand(arm.instrument, ['resources', 'query', sql, '--format', 'json'], {
    cwd: clone,
    env: queryEnvironment(arm.dirs, workDir, outcomesDir),
    ...(arm.timeoutMs === undefined ? {} : { timeoutMs: arm.timeoutMs }),
  });
  if (ran.exitCode === null) {
    throw armRefusal(`vat resources query in '${clone}' never exited (${ran.spawnError ?? 'killed'}): ${ran.stderr.slice(0, STDERR_EXCERPT_CHARS)}`);
  }
  return { exitCode: ran.exitCode, wallMs: ran.wallMs, stdout: ran.stdout, workDir, outcomesDir };
}

/**
 * @param stdout - What the build's relation listing printed
 * @returns The relations it names, or `null` when it is not the listing
 */
export function parseRelationListing(stdout: string): RelationColumns[] | null {
  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = z.array(z.object({ name: z.string(), columns: z.array(z.string()), producer: z.string().nullable() }).strict()).safeParse(document);
  return parsed.success ? parsed.data : null;
}

/**
 * Ask the build under test which relations a statement can name.
 *
 * @param arm - The arm whose environment the build is asked under
 * @returns Every queryable relation and its columns
 * @throws {VatError} `LAB_ARM_REFUSED` when the build cannot be asked
 */
function askRelations(arm: ScratchArm): RelationColumns[] {
  const entry = arm.instrument.command === process.execPath ? arm.instrument.leadingArgs[0] : undefined;
  if (entry === undefined) throw armRefusal('the build does not run as `node <entry>`, so its relations cannot be asked of its own resources package');
  const resources = createRequire(entry).resolve(RESOURCES_PACKAGE);
  const ran = runCommand({ command: process.execPath, leadingArgs: [] }, ['--input-type=module', '-e', PRINT_RELATIONS, pathToFileURL(resources).href], {
    cwd: arm.dirs.tmp,
    env: armStepEnvironment(arm.dirs, { set: {}, unset: [] }).env,
    timeoutMs: ASK_TIMEOUT_MS,
  });
  const parsed = ran.exitCode === 0 ? parseRelationListing(ran.stdout) : null;
  if (parsed === null) throw armRefusal(`asking the build for its queryable relations failed (${String(ran.spawnError ?? ran.exitCode)}): ${ran.stderr.slice(0, STDERR_EXCERPT_CHARS)}`);
  return parsed;
}

/** Everything the per-commit capture holds. */
interface Capture {
  readonly warm: ScratchArm;
  readonly cold: ScratchArm;
  readonly sql: string;
  readonly compareEvery: number;
  readonly database: DatabaseSyncClass;
}

/**
 * The comparison run: store on, in a cache directory emptied before it and deleted after, so
 * it is the cold answer whatever the subject's size.
 *
 * @param capture - The arm's state
 * @param clone - The clone, at the commit
 * @param index - The commit's place in the replay
 * @returns The run, whatever its exit
 * @throws {VatError} `LAB_ARM_REFUSED` when the cold arm cannot be emptied, or the process never exited
 */
async function runCold(capture: Capture, clone: string, index: number): Promise<RawRun> {
  const before = await resetColdArm(capture.cold.dirs);
  if (before !== null) throw armRefusal(before);
  const run = runQuery(capture.cold, clone, capture.sql, `${String(index)}-cold`);
  const after = await resetColdArm(capture.cold.dirs);
  if (after !== null) throw armRefusal(after);
  return run;
}

/**
 * Check one commit out and run its queries; keep only what the report needs, so the
 * documents (which grow with the subject) are gone when the next commit starts.
 *
 * @param capture - The arm's state
 * @param clone - The prepared clone
 * @param commit - The commit
 * @param index - Its place in the replay
 * @returns The commit, judged
 */
async function captureCommit(capture: Capture, clone: string, commit: string, index: number): Promise<CapturedCommit> {
  armGitOrRefuse(capture.warm, ['checkout', '--quiet', '--detach', commit], clone);
  const warm = runQuery(capture.warm, clone, capture.sql, `${String(index)}-on`);
  const cold = comparesAt(index, capture.compareEvery) ? await runCold(capture, clone, index) : null;
  const judged = judgeRuns(parseQueryRun(warm.stdout, warm.exitCode), cold === null ? null : parseQueryRun(cold.stdout, cold.exitCode));
  return {
    commit,
    wallMs: warm.wallMs,
    exitCode: warm.exitCode,
    storeBytes: warm.exitCode === 0 ? storeBytes(capture.warm.dirs.store, capture.database) : 0,
    equalsCold: judged.equal,
    coldWallMs: cold?.wallMs ?? null,
    failures: judged.failures,
    workDir: warm.workDir,
    outcomesDir: warm.outcomesDir,
  };
}

/**
 * @param commit - A captured commit
 * @returns Its carried run's counters and outcome dumps
 * @throws {VatError} `LAB_ARM_REFUSED` when a dump is missing, unreadable, or the build emits no `reduce.*` counter
 */
async function readCommitDumps(commit: CapturedCommit): Promise<CommitDumps> {
  const work = await readWorkDumps(commit.workDir);
  if (!work.ok) throw armRefusal(`commit ${commit.commit}: ${work.refusal}`);
  // Refused here, before the outcome dump is asked for, so a build that has neither says it has no counters.
  reducesOf(work.merged.counters, commit.commit);
  const outcomes = await readDumpFiles(commit.outcomesDir, {
    noun: 'reduce-outcomes dump',
    producer: 'vat build (one that writes VAT_REDUCE_OUTCOMES)',
    schema: OutcomesDumpSchema,
    emptyDirectory: (directory) => `no reduce-outcomes dump in '${directory}': the build counts the stored reduce but wrote no outcomes, so no recomputed subject can be named`,
  });
  if (!outcomes.ok) throw armRefusal(`commit ${commit.commit}: ${outcomes.refusal}`);
  return { counters: work.merged.counters, outcomes: outcomes.dumps };
}

/**
 * Replay the subject's last `commits` first-parent commits, a carried-store query each, compared with a cold one from an empty store.
 *
 * @param subject - The subject repository
 * @param build - The build that runs the queries
 * @param options - See {@link ReduceReplayOptions}
 * @returns The report; `failures` names every commit the arm holds against the build
 * @throws {VatError} `LAB_ARM_REFUSED` when the subject has too few commits, the clone
 *   cannot be prepared, a checkout fails, the build emits no `reduce.*` counter, or a dump is unreadable
 */
export async function runReduceReplayArm(subject: string, build: ScratchBuild, options: ReduceReplayOptions): Promise<ReduceReplayReport> {
  const { DatabaseSync } = await import('node:sqlite');
  let capture: Capture | undefined;
  let index = 0;
  const captured = await replayCommits(subject, build, options, WARMUP, (commit, clone) => {
    if (capture === undefined) {
      const warm = openScratchArm(options.armsRoot, build, WARM_ARM, options.timeoutMs);
      const cold = openScratchArm(options.armsRoot, build, COLD_ARM, options.timeoutMs);
      capture = { warm, cold, sql: relationQuery(askRelations(warm)), compareEvery: options.compareEvery, database: DatabaseSync };
    }
    return captureCommit(capture, clone, commit, index++);
  });
  return reportOf(captured, readCommitDumps);
}

/**
 * @param report - What {@link runReduceReplayArm} returned
 * @returns One line per commit, then the recomputing commits and the failures
 */
export function renderReduceReplayReport(report: ReduceReplayReport): string {
  const lines = report.perCommit.map((row, index) => {
    const recomputed = row.reduces.tsconfig.recomputed + row.reduces.tsResolve.recomputed;
    return `${String(index + 1).padStart(3)}  ${row.commit.slice(0, 12)}  recomputed ${String(recomputed).padStart(4)}  equal ${String(row.equalsCold).padEnd(12)} ${row.wallMs.toFixed(1)}ms  exit ${String(row.exitCode)}`;
  });
  const named = (each: RecomputingCommit): string => each.subjects.map((s) => `${s.step}:${s.subject}`).join(', ');
  const recomputing = report.recomputing.map((each) => `  ${each.commit.slice(0, 12)}: ${named(each)}`);
  const failures = report.failures.map((each) => `  FAILED ${each.commit.slice(0, 12)}: ${each.reason}`);
  return [
    `perf reduce-replay - ${String(report.perCommit.length)} commits, oldest first`,
    ...lines,
    ...(recomputing.length > 0 ? [`${String(report.recomputing.length)} commits recomputed:`, ...recomputing] : []),
    ...failures,
  ].join('\n');
}
