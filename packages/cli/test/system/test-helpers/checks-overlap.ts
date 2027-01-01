/**
 * The same-build differential for `vat validate`'s checks overlap: ONE build run twice on the same
 * fixture, tree and store state, overlapped and sequential, with the core count the parent sees as
 * the only variable.
 *
 * - `parent-only-cores.mjs` makes the supervising process report 2 cores (overlapped: the gate may
 *   start the checks child during the resources phase) or 1 (sequential: the gate declines
 *   `cores` at once). The child is left alone.
 * - `VAT_PARSE_POOL_SIZE=1` in both processes of both modes, so the pool is the same width.
 * - `child-only-stderr-marker.mjs` in every run: the child writes its pid to a file and a known
 *   line to its stderr, so the replay of a held stderr is exercised in every arm.
 * - `VAT_VALIDATE_DEBUG_FACTS` in every run: the dump states which mode actually ran, why the gate
 *   declined, and the parent's writes from the spawn to the child's exit. Every arm asserts it, so
 *   an arm whose "overlapped" run silently ran sequential cannot pass.
 * - The store: each run starts from the same state. The cache directory is one path, removed and
 *   (warm) refilled from the seeded copy before every run, then handed to the arm's `prepare`.
 *
 * - `VAT_WORK_COUNTERS` in every run: {@link expectSameWork} holds the parent's counters equal
 *   across the modes but for the gate's own `checks.gate.rows.read` and three named io differences.
 *
 * Asserted per arm by {@link expectSameOutput}: normalized stdout and stderr equal (the one
 * normalizer, `@vibe-agent-toolkit/utils/testing`), phase order equal, and exit code or terminating
 * signal equal.
 */

import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { PROJECTION_TABLES, quoteIdentifier } from '@vibe-agent-toolkit/resources';
import { safePath, WORK_COUNTER_NAMES, type WorkCounter, type WorkCounterDump } from '@vibe-agent-toolkit/utils';
import { VALIDATE_DEBUG_FACTS_ENV, mkdirSyncReal, VAT_CACHE_DIR_ENV, normalizePath, WORK_COUNTERS_ENV } from '@vibe-agent-toolkit/utils/io';
import { normalizeCommandOutput, type NormalizeContext } from '@vibe-agent-toolkit/utils/testing';
import { expect } from 'vitest';

import type { GateDecline } from '../../../src/commands/checks-overlap-gate.js';
import { MIN_POLL_MS } from '../../../src/commands/resources/check-supervisor.js';
import { FOLLOW_INTERVAL_MS } from '../../../src/commands/resources/overlapped-supervision.js';
import { type ValidateDebugFacts } from '../../../src/commands/validate-debug-facts.js';
import { storeFilesUnder } from '../../helpers/projection-store-probe.js';
import { commitTestFixture } from '../../test-helpers.js';
import { createTestTempDir, writeFileTree } from '../test-common.js';

import { MD_ROWS, preload, writeConfig } from './checks-phase.js';
import { killStillRunning, type LiveVat, startVat } from './live-vat.js';

/** The core count the parent reports in each mode. */
const CORES = { overlapped: 2, sequential: 1 } as const;

/** Which of the two runs. */
export type Mode = keyof typeof CORES;

/** The line `child-only-stderr-marker.mjs` writes. */
export const CHILD_MARKER = 'VAT-TEST-CHILD-MARKER';
/** The bytes of the child's marker line: all a child that runs no failing check writes to stderr. */
export const MARKER_BYTES = Buffer.byteLength(`${CHILD_MARKER}\n`);
/** The resources phase's banner on the parent's stderr. */
export const RESOURCES_BANNER = '▶ Surface: resources';
/** The checks phase's banner on the parent's stderr. */
export const CHECKS_BANNER = '▶ Surface: checks';
/** The fixture's one check, and what each of its findings ends with on stderr. */
const CHECK_NAME = 'mdrows';
const CHECK_FINDING = `[CUSTOM:${CHECK_NAME}]`;

/** The VAT repository root, for the normalizer. */
const VAT_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

/** A committed project, and the scratch its store states live in. */
export interface OverlapFixture {
  /** The committed tree every run validates. */
  readonly project: string;
  /** Everything else: the cache, the seeded copy, each run's files. */
  readonly scratch: string;
  /** The one `VAT_CACHE_DIR` every run uses, reset before each. */
  readonly cache: string;
  /** The warm store state, copied into {@link cache} before a warm run. */
  readonly seeded: string;
  /** What the normalizer erases. */
  readonly context: NormalizeContext;
}

/** Per-run files a case's environment and preloads name. */
export interface RunFiles {
  /** Where the child writes its pid. */
  readonly childPid: string;
  /** Created in the child's `exit` handler. */
  readonly childExit: string;
  /** Another file in this run's own directory. */
  readonly path: (name: string) => string;
}

/** How an arm runs each mode. */
export interface ArmOptions {
  /** The store state each run starts from: none, or the seeded one. */
  readonly store: 'cold' | 'warm';
  /** Change the store state after it is reset, before the run: given the cache directory. */
  readonly prepare?: (cache: string) => void;
  /** Further test-only preloads (`test-helpers/<name>`). */
  readonly preloads?: readonly string[];
  /** Further environment, given this run's files. */
  readonly env?: (files: RunFiles) => NodeJS.ProcessEnv;
  /** Act on the running process before it ends (the liveness and interrupt arms), told which mode it is. */
  readonly during?: (running: LiveVat, files: RunFiles, mode: Mode) => Promise<void>;
  /** POSIX: start `vat` as the leader of its own process group, so a case can signal the group as a terminal's Ctrl-C does. */
  readonly ownGroup?: 'session';
}

/** One mode's run, as compared. */
export interface ModeRun {
  readonly mode: Mode;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Normalized stdout. */
  readonly stdout: string;
  /** Normalized stderr, every holder of it included. */
  readonly stderr: string;
  /** `data.phases`, as `name:status`, in order. */
  readonly phases: readonly string[];
  /** The debug-facts dump, or `undefined` when the run wrote none. */
  readonly facts: ValidateDebugFacts | undefined;
  /** Whether a checks child started at all (it wrote its pid). */
  readonly childStarted: boolean;
  /** The published document. */
  readonly document: Record<string, unknown>;
  /** Wall time from the start to the process's exit with its stdout closed. */
  readonly elapsedMs: number;
  /** The run's `VAT_WORK_COUNTERS` directory, read by {@link expectSameWork}: a killed run may write no dump. */
  readonly workCounters: string;
  /** The bytes of the debug-facts dump the parent wrote (0 for none): the dump differs by mode, so its bytes do. */
  readonly factsBytes: number;
}

/** The run a case has in flight, recorded by its `during`, so a red case leaves nothing running. */
export interface InFlight {
  readonly running: LiveVat;
  readonly files: RunFiles;
}

/**
 * Kill what a case left running: the run in flight and the checks child whose pid it wrote, each
 * only while it still runs. For an `afterEach`.
 *
 * @param inFlight - The run the case recorded, if any
 */
export function killInFlight(inFlight: InFlight | undefined): void {
  if (inFlight === undefined) return;
  const { childPid } = inFlight.files;
  const pid = existsSync(childPid) ? Number(readFileSync(childPid, 'utf-8')) : Number.NaN;
  // A pid file caught between its truncate and its write reads as 0, and pid 0 is the whole process group.
  killStillRunning(inFlight.running, Number.isInteger(pid) && pid > 0 ? pid : undefined);
}

/** Both modes of one arm. */
export interface BothModes {
  readonly overlapped: ModeRun;
  readonly sequential: ModeRun;
}

/** How an overlap fixture is built. */
interface OverlapFixtureOptions {
  /** Further committed files, by root-relative path. */
  readonly files?: Readonly<Record<string, string>>;
  /** The committed config's checks: by default one that selects both markdown files. */
  readonly checks?: Parameters<typeof writeConfig>[1];
  /** Further lines of the committed config's `resources:`, after its checks. */
  readonly resources?: string;
  /** The seed run's preloads and environment: a check that never finishes needs its bound scaled. */
  readonly seed?: SeedRun;
}

/** What a seed run adds to the plain sequential run. */
type SeedRun = Pick<ArmOptions, 'preloads' | 'env'>;

/**
 * A committed project with two markdown files and its checks (by default one that selects both, so
 * the checks phase has findings to print after the child's stderr), and a warm store state seeded
 * from it.
 *
 * @param prefix - The scratch directory's prefix
 * @param options - Further files, the checks, the seed run
 * @returns The fixture, seeded
 */
export async function createOverlapFixture(prefix: string, options: OverlapFixtureOptions = {}): Promise<OverlapFixture> {
  const scratch = createTestTempDir(prefix);
  const project = safePath.join(scratch, 'project');
  mkdirSyncReal(safePath.join(project, 'docs'), { recursive: true });
  writeFileTree(project, { 'docs/a.md': '# Alpha\n', 'docs/b.md': '# Bravo\n', ...options.files });
  writeConfig(project, options.checks ?? [[CHECK_NAME, MD_ROWS]]);
  appendFileSync(safePath.join(project, 'vibe-agent-toolkit.config.yaml'), options.resources ?? '', 'utf-8');
  commitTestFixture(project);
  const fixture: OverlapFixture = {
    project,
    scratch,
    cache: safePath.join(scratch, 'cache'),
    seeded: safePath.join(scratch, 'seeded'),
    context: { corpusRoot: normalizePath(project, { within: project }), vatRoot: VAT_ROOT, homeDir: homedir() },
  };
  await reseed(fixture, options.seed ?? {});
  return fixture;
}

/**
 * Seed (again) the warm store state from the project as it now stands: one sequential run into an
 * empty cache, kept as the seeded copy. The resources phase writes the store before the checks
 * child is spawned, so a seed run whose child is then killed seeds it all the same.
 *
 * @param fixture - The fixture
 * @param seed - The seed run's preloads and environment
 */
async function reseed(fixture: OverlapFixture, seed: SeedRun): Promise<void> {
  rmSync(fixture.seeded, { recursive: true, force: true });
  const run = await runMode(fixture, 'sequential', [], { store: 'cold', ...seed }, 'seed');
  expect(run.facts, 'the seed run').toEqual(sequentialFacts({ condition: 'cores' }));
  cpSync(fixture.cache, fixture.seeded, { recursive: true });
}

/**
 * Run `vat validate <args>` overlapped, then sequential, each from the same store state.
 *
 * @param fixture - The fixture
 * @param args - Arguments after `validate`
 * @param options - The arm
 * @returns Both runs
 */
export async function runBothModes(fixture: OverlapFixture, args: readonly string[], options: ArmOptions): Promise<BothModes> {
  const overlapped = await runMode(fixture, 'overlapped', args, options, 'overlapped');
  const sequential = await runMode(fixture, 'sequential', args, options, 'sequential');
  return { overlapped, sequential };
}

/**
 * One run in one mode, from the arm's store state.
 *
 * @param fixture - The fixture
 * @param mode - The core count the parent reports
 * @param args - Arguments after `validate`
 * @param options - The arm
 * @param label - Names this run's own directory
 * @returns The run
 */
export async function runMode(fixture: OverlapFixture, mode: Mode, args: readonly string[], options: ArmOptions, label: string): Promise<ModeRun> {
  rmSync(fixture.cache, { recursive: true, force: true });
  if (options.store === 'warm') cpSync(fixture.seeded, fixture.cache, { recursive: true });
  options.prepare?.(fixture.cache);

  const own = safePath.join(fixture.scratch, `run-${label}`);
  rmSync(own, { recursive: true, force: true });
  mkdirSyncReal(own, { recursive: true });
  const files: RunFiles = {
    childPid: safePath.join(own, 'child.pid'),
    childExit: safePath.join(own, 'child.exited'),
    path: (name) => safePath.join(own, name),
  };
  const dumps = safePath.join(own, 'facts');
  const work = safePath.join(own, 'work');
  const startedAt = Date.now();
  const running = startVat(fixture.project, ['validate', ...args], {
    nodeOptions: [preload('parent-only-cores.mjs'), preload('child-only-stderr-marker.mjs'), ...(options.preloads ?? []).map(preload)],
    env: {
      [VAT_CACHE_DIR_ENV]: fixture.cache,
      [VALIDATE_DEBUG_FACTS_ENV]: dumps,
      [WORK_COUNTERS_ENV]: work,
      VAT_PARSE_POOL_SIZE: '1',
      VAT_TEST_CORES: String(CORES[mode]),
      VAT_TEST_CHILD_PID_FILE: files.childPid,
      VAT_TEST_CHILD_EXIT_FILE: files.childExit,
      ...options.env?.(files),
    },
    ...(options.ownGroup === undefined ? {} : { ownGroup: options.ownGroup }),
  });
  await options.during?.(running, files, mode);
  const ending = await running.ended;
  const elapsedMs = Date.now() - startedAt;
  const stderr = await running.drained;
  const data = (ending.document['data'] ?? {}) as { phases?: Array<{ name: string; status: string }> };
  return {
    mode,
    code: ending.code,
    signal: ending.signal,
    stdout: normalizeCommandOutput(ending.stdout, fixture.context),
    stderr: normalizeCommandOutput(stderr, fixture.context),
    phases: (data.phases ?? []).map((phase) => `${phase.name}:${phase.status}`),
    facts: readFacts(dumps),
    factsBytes: factsBytesOf(dumps),
    childStarted: existsSync(files.childPid),
    document: ending.document,
    elapsedMs,
    workCounters: work,
  };
}

/**
 * The `vat validate` process's work counters: the one CLI dump that ran a resources phase.
 *
 * @param directory - The run's `VAT_WORK_COUNTERS`
 * @returns Its counters
 */
function parentCounters(directory: string): Readonly<Record<WorkCounter, number>> {
  const parents = readdirSync(directory)
    .map((name) => JSON.parse(readFileSync(safePath.join(directory, name), 'utf-8')) as WorkCounterDump)
    .filter((dump) => dump.role === 'cli' && 'resources' in dump.phases);
  expect(parents, `the validate process's dump in ${directory}`).toHaveLength(1);
  return (parents[0] as WorkCounterDump).counters;
}

/** The gate's own counter: the one counter an overlapped run may count and a sequential one not. */
const GATE_COUNTER: WorkCounter = 'checks.gate.rows.read';

/**
 * The io counters the two modes may count differently, each for a reason measured on the warm
 * arms (overlapped minus sequential; the warm arm: `io.fs.stat` -1, `io.place.root` -1,
 * `io.fs.writtenBytes` -25; the stat-dirty arm: `io.fs.writtenBytes` -25):
 * - the watchdog's polls of the child's progress log (`logSize` in `check-supervisor.ts`): one
 *   `io.fs.stat` each, classified against the log as its own given root, so one `io.place.root`
 *   (counting resolves no root spelling of its own). How many polls a run makes is how long its
 *   child runs, which no mode fixes, so the difference is bounded by what each run's length
 *   allows ({@link pollsAtMost}), never taken on trust;
 * - the debug-facts dump's bytes (`io.fs.writtenBytes`): the dump says which mode ran, and the
 *   difference is exactly the two dumps' sizes;
 * - the held stderr ({@link HELD_STDERR_COUNTERS}): only an overlapped run opens `stderr.log`,
 *   once for each end, and copies from it to its own (a sequential run's child writes there itself). {@link expectHeldStderrWork} holds each of them.
 */
const POLL_COUNTERS = ['io.fs.stat', 'io.place.root'] as const satisfies readonly WorkCounter[];
const DUMP_BYTES: WorkCounter = 'io.fs.writtenBytes';
const HELD_STDERR_COUNTERS = ['io.fs.open', 'io.fs.reads', 'io.fs.readBytes', 'io.place.vatState', 'io.process.outputs'] as const satisfies readonly WorkCounter[];

/**
 * The most watchdog polls a run of `elapsedMs` can make: one at every least interval
 * (`MIN_POLL_MS`), and one more for the first.
 */
function pollsAtMost(run: ModeRun): number {
  return Math.ceil(run.elapsedMs / MIN_POLL_MS) + 1;
}

/**
 * What the held `stderr.log` cost, overlapped minus sequential: its two opens; the child's bytes,
 * each read once; and the reads that copied them. A copy reads until it finds the end, so it ends
 * with one empty read, and the turn makes a first and a last copy with one every
 * {@link FOLLOW_INTERVAL_MS} between them: at least three reads for a child that wrote, and at
 * most two for each copy the run's length allows (the child's few bytes fill one read). Every one
 * of them is at the progress directory's place, VAT's own state. What the one read found is written
 * in one output.
 */
function expectHeldStderrWork(delta: (name: WorkCounter) => number, overlapped: ModeRun): void {
  expect(delta('io.fs.open'), 'stderr.log is opened once to write and once to read').toBe(2);
  expect(delta('io.fs.readBytes'), 'the child\'s stderr is read once').toBe(MARKER_BYTES);
  expect(delta('io.process.outputs'), 'the child\'s stderr is written once').toBe(1);
  const reads = delta('io.fs.reads');
  expect(reads, 'a first copy that found the child\'s bytes and a last that found none').toBeGreaterThanOrEqual(3);
  expect(reads, 'no more copies than the run\'s length allows').toBeLessThanOrEqual(2 * (Math.ceil(overlapped.elapsedMs / FOLLOW_INTERVAL_MS) + 2));
  expect(delta('io.place.vatState'), 'each open and read is at VAT\'s own state').toBe(2 + reads);
}

/**
 * The work invariant: the parent counted the same work in both modes, but for the gate's own
 * reads, which only an overlapped run that judged its members makes, and three io differences, each
 * held to its own cause: the debug-facts dump's bytes ({@link DUMP_BYTES}), the watchdog's polls
 * ({@link POLL_COUNTERS}) and the held `stderr.log` ({@link HELD_STDERR_COUNTERS}). A gate whose
 * reads leaked into any other counter (a store read, a decode, a process of its own) fails here; so
 * does a spawn, another place or an intent the modes count differently. A stray stat of the gate's own is caught only when it
 * pushes the stat difference past what the runs' lengths allow the watchdog: within that bound it
 * cannot be told from a poll.
 *
 * @param both - An arm's runs, the overlapped one having judged its members and its child having
 *   written its marker alone
 */
export function expectSameWork(both: BothModes): void {
  const overlapped = parentCounters(both.overlapped.workCounters);
  const sequential = parentCounters(both.sequential.workCounters);
  const delta = (name: WorkCounter): number => overlapped[name] - sequential[name];
  const named: ReadonlySet<WorkCounter> = new Set([GATE_COUNTER, DUMP_BYTES, ...POLL_COUNTERS, ...HELD_STDERR_COUNTERS]);
  const differs = WORK_COUNTER_NAMES.filter((counter) => !named.has(counter) && delta(counter) !== 0);
  expect(Object.fromEntries(differs.map((name) => [name, delta(name)])), 'overlapped minus sequential, past the named differences').toEqual({});
  expect({ unintended: delta('io.place.unintended'), purposeMismatch: delta('io.place.purposeMismatch') }, 'the intent counters').toEqual({ unintended: 0, purposeMismatch: 0 });
  expect(delta(DUMP_BYTES), 'the written bytes differ by the debug-facts dump\'s alone').toBe(both.overlapped.factsBytes - both.sequential.factsBytes);
  const polls = delta('io.fs.stat');
  // Each side polled at least zero times and at most its length allows: the difference is within the larger.
  expect(Math.abs(polls), 'the stat difference is the watchdog\'s polls, within what the runs\' lengths allow').toBeLessThanOrEqual(Math.max(pollsAtMost(both.overlapped), pollsAtMost(both.sequential)));
  expect(delta('io.place.root'), 'each poll\'s stat is in the root').toBe(polls);
  expectHeldStderrWork(delta, both.overlapped);
  expect(overlapped[GATE_COUNTER], 'the gate read its members\' rows').toBeGreaterThan(0);
  expect(sequential[GATE_COUNTER], 'a gate that declined at once read none').toBe(0);
}

/**
 * The bytes of the one debug-facts dump a run wrote, or 0.
 *
 * @param directory - The run's `VAT_VALIDATE_DEBUG_FACTS`
 * @returns Its size
 */
function factsBytesOf(directory: string): number {
  const [only] = existsSync(directory) ? readdirSync(directory) : [];
  return only === undefined ? 0 : statSync(safePath.join(directory, only)).size;
}

/**
 * The one dump a run wrote, if any.
 *
 * @param directory - The run's `VAT_VALIDATE_DEBUG_FACTS`
 * @returns The dump, or `undefined`
 */
function readFacts(directory: string): ValidateDebugFacts | undefined {
  const written = existsSync(directory) ? readdirSync(directory) : [];
  expect(written.length, `dumps in ${directory}`).toBeLessThanOrEqual(1);
  const [only] = written;
  return only === undefined ? undefined : JSON.parse(readFileSync(safePath.join(directory, only), 'utf-8')) as ValidateDebugFacts;
}

/**
 * The lasting invariant: the two modes are indistinguishable from outside.
 *
 * @param a - One mode's run
 * @param b - The other's
 */
export function expectSameOutput(a: ModeRun, b: ModeRun): void {
  expect(a.stderr, 'normalized stderr').toBe(b.stderr);
  expect(a.stdout, 'normalized stdout').toBe(b.stdout);
  expect(a.phases, 'phase order').toEqual(b.phases);
  expect({ code: a.code, signal: a.signal }, 'exit').toEqual({ code: b.code, signal: b.signal });
}

/**
 * What a sequential run's dump states.
 *
 * @param declinedBy - The gate's decline
 * @returns The dump
 */
export function sequentialFacts(declinedBy: GateDecline): ValidateDebugFacts {
  return {
    checksOverlapped: 0,
    gateDeclinedBy: declinedBy,
    childStderrBytesAtTurn: 0,
    parentStoreWritesUntilChildExit: 0,
    parentParseCacheWritesUntilChildExit: 0,
  };
}

/**
 * What an overlapped run's dump states when the gate admitted it: no parent writes after the spawn.
 *
 * @param childStderrBytesAtTurn - What the child had written before the turn (a matcher where the
 *   arm cannot pin it)
 * @returns The dump
 */
export function overlappedFacts(childStderrBytesAtTurn: unknown): unknown {
  return { checksOverlapped: 1, gateDeclinedBy: null, childStderrBytesAtTurn, parentStoreWritesUntilChildExit: 0, parentParseCacheWritesUntilChildExit: 0 };
}

/**
 * Both runs' dumps: the sequential one declined for its one core (the preload acted), the
 * overlapped one as the arm expects.
 *
 * @param both - The arm's runs
 * @param overlapped - What the overlapped run's dump states (asymmetric matchers allowed)
 */
export function expectFacts(both: BothModes, overlapped: unknown): void {
  expect(both.sequential.facts, 'the sequential run').toEqual(sequentialFacts({ condition: 'cores' }));
  expect(both.overlapped.facts, 'the overlapped run').toEqual(overlapped);
}

/**
 * The child's marker sits after the checks banner and before the phase's first finding.
 *
 * @param run - One mode's run
 */
export function expectMarkerInItsTurn(run: ModeRun): void {
  const banner = run.stderr.indexOf(CHECKS_BANNER);
  const marker = run.stderr.indexOf(CHILD_MARKER);
  const finding = run.stderr.indexOf(CHECK_FINDING);
  expect(banner, `${run.mode}: the checks banner\n${run.stderr}`).toBeGreaterThanOrEqual(0);
  expect(marker, `${run.mode}: the child's marker after the banner\n${run.stderr}`).toBeGreaterThan(banner);
  expect(finding, `${run.mode}: the findings after the marker\n${run.stderr}`).toBeGreaterThan(marker);
}

/**
 * Edit the one projection store under a cache directory, opened read-write, then close it.
 *
 * @param cache - The run's cache directory
 * @param edit - What to do with the open database, given it
 */
export function editStore(cache: string, edit: (database: DatabaseSync) => void): void {
  const [file, ...others] = storeFilesUnder(cache);
  if (file === undefined || others.length > 0) throw new Error(`expected one projection store under ${cache}`);
  const database = new DatabaseSync(file);
  try {
    edit(database);
  } finally {
    database.close();
  }
}

/**
 * The content key the store holds for one member.
 *
 * @param database - The open store
 * @param path - The member's root-relative path
 * @returns Its content key
 */
export function storedContentKey(database: DatabaseSync, path: string): string {
  const realizations = quoteIdentifier(PROJECTION_TABLES.resourceRealizations.name);
  const row = database.prepare(`SELECT "contentKey" AS key FROM ${realizations} WHERE path = ?`).get(path) as { key: string | null } | undefined;
  if (typeof row?.key !== 'string') throw new Error(`the store holds no content key for ${path}`);
  return row.key;
}
