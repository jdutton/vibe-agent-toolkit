/**
 * A supervised `vat resources query` child, spawned by this test as its supervisor would spawn it:
 * this process is its parent, so the `--supervised-by` it is handed names this pid.
 *
 * What the child owes its supervisor, and nothing the supervisor itself does: the progress units a
 * kill names where it landed by, and — when the supervisor is gone — its one stderr line, naming
 * the query. Then a whole supervised query whose child's report is many times what a pipe holds: it
 * arrives whole whatever else reaches the child's stdout, and whatever the child leaves running. The
 * supervisor's bound is `resources-query-budget.system.test.ts`.
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import { REPORT_OUTPUT } from '@vibe-agent-toolkit/utils/process';
import { gitExecutable, NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { __internal, SUPERVISED_BY_FLAG, supervisedByValue } from '../../src/commands/resources/check-supervisor.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir, createTestTempDir, safePath, writeFileTree } from './test-common.js';
import { BIN_PATH, expectStrayOnStderr, preload, STRAY_PRELOAD } from './test-helpers/checks-phase.js';
import { alive } from './test-helpers/live-vat.js';

// ⛔ Disposal paths: every `vat` child this suite spawns inherits the scratch TMPDIR.
const scratch = useScratchTmpdir('vat-scratch-query-child-');

/** A cheap statement over the fixture's one markdown file. */
const MD_ROWS = "SELECT path FROM resource_realizations WHERE ext = '.md'";

/** How one child ended. */
interface ChildEnding {
  status: number | null;
  report: string;
  stdout: string;
  stderr: string;
}

/**
 * Spawn the query child with this process as its supervisor.
 *
 * @param project - The root the child queries
 * @param progressLog - The progress log it appends to
 * @param supervisorGone - End the child's stdin at once, as the OS does when the supervisor dies
 * @returns How the child ended
 */
function runChild(project: string, progressLog: string, supervisorGone: boolean): Promise<ChildEnding> {
  const args = [
    BIN_PATH,
    'resources',
    'query',
    '--format=yaml',
    SUPERVISED_BY_FLAG,
    supervisedByValue({ invoker: 'standalone', progressLog }),
    '--',
    MD_ROWS,
    project,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(NODE_EXECUTABLE, args, { cwd: project, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    const said = Promise.all([child.stdio[REPORT_OUTPUT] as Readable, child.stdout, child.stderr].map((stream) => text(stream)));
    // A live supervisor holds stdin open and never writes it; a dead one's end closes.
    if (supervisorGone) child.stdin?.end();
    child.once('error', reject);
    // Node closes a supervisor's end itself once the child has exited (see `superviseRun`).
    child.once('exit', () => child.stdin?.end());
    child.once('close', (status) => {
      said.then(([report = '', stdout = '', stderr = '']) => resolve({ status, report, stdout, stderr }), reject);
    });
  });
}

/** The `kind` of every entry the child appended to its progress log. */
function progressKinds(progressLog: string): string[] {
  return readFileSync(progressLog, 'utf-8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { kind: string }).kind);
}

/** The root every query here reads, and none writes. */
let project: string;

beforeAll(() => {
  project = createTestTempDir('vat-query-child-');
  writeFileTree(project, { 'a.md': '# Alpha\n', 'vibe-agent-toolkit.config.yaml': 'resources: {}\n' });
  spawnSync(gitExecutable(), ['init', '--quiet'], { cwd: project });
});

afterAll(() => {
  cleanupTestTempDir(project);
});

describe('a supervised query child', () => {
  it('writes started, the population, then statements-complete, and publishes its document', async () => {
    const progressLog = safePath.join(scratch(), 'completed.jsonl');

    const ending = await runChild(project, progressLog, false);

    expect(ending.status, ending.stderr).toBe(0);
    // Positive control: the child ran the statement and published its answer, to its supervisor alone.
    expect(ending.report).toContain('a.md');
    expect(ending.stdout).toBe('');
    expect(progressKinds(progressLog)).toStrictEqual(['started', 'population', 'statements-complete']);
  });

  it('ends itself, naming the query, when its supervisor is gone: exit 2 and nothing published', async () => {
    const ending = await runChild(project, safePath.join(scratch(), 'orphaned.jsonl'), true);

    expect(ending.status).toBe(2);
    expect(ending.stderr).toMatch(/^vat resources query: the process supervising this query run \(pid \d+\) is gone/);
    expect([ending.report, ending.stdout]).toEqual(['', '']);
  });
});

/** Rows of 2 KiB, enough of them for a report of a few MB: many times what any pipe holds. */
const LARGE_ROWS = 2000;
const LARGE_RESULT = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(LARGE_ROWS)}) SELECT i, hex(zeroblob(1024)) AS filler FROM n`;

/** How long the process a child leaves behind runs: far past any healthy run here. */
const LEFT_RUNNING_MS = 60_000;

/** What a supervised query said, and when. */
interface SupervisedQuery {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** When its stdout AND its stderr had ended: nothing holds either any more. */
  readonly answeredAt: number;
}

/**
 * Run the large statement under a supervisor, its child given a test-only preload.
 *
 * @param project - The root it queries
 * @param childPreload - The preload, which acts in the child alone
 * @param env - What the preload reads
 * @returns What the supervisor said
 */
async function supervisedLargeQuery(project: string, childPreload: string, env: NodeJS.ProcessEnv): Promise<SupervisedQuery> {
  const supervisor = spawn(NODE_EXECUTABLE, [BIN_PATH, 'resources', 'query', '--format=json', '--budget=600', LARGE_RESULT], {
    cwd: project,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} ${preload(childPreload)}` },
  });
  const [stdout, stderr, status] = await Promise.all([
    text(supervisor.stdout),
    text(supervisor.stderr),
    once(supervisor, 'close').then(([code]) => code as number | null),
  ]);
  return { status, stdout, stderr, answeredAt: Date.now() };
}

/** How many rows a run's report holds; a report that is not one throws. */
function rowsReported(run: SupervisedQuery): number | undefined {
  return (JSON.parse(run.stdout) as { data: { rows: unknown[] } | null }).data?.rows.length;
}

/** The process a child left running, as its preload recorded it: its pid, and when the child ended. */
const left = (file: string): { pid: number; endedAt: number } => JSON.parse(readFileSync(file, 'utf-8')) as { pid: number; endedAt: number };

/**
 * Run the large statement under a supervisor, its child leaving a process running.
 *
 * @param project - The root it queries
 * @param file - Where the child records that process
 * @param holds - What of the child's that process holds
 * @returns What the supervisor said, and how long after the child's end it had all been said
 */
async function runLeaving(project: string, file: string, holds: 'stdout' | 'nothing'): Promise<{ run: SupervisedQuery; answeredAfterMs: number }> {
  const run = await supervisedLargeQuery(project, 'child-only-leaves-process-running.mjs', {
    TEST_LEFT_HOLDS: holds,
    TEST_LEFT_FILE: file,
    TEST_LEFT_MS: String(LEFT_RUNNING_MS),
  });
  expect(alive(left(file).pid), 'the process the child left is still running').toBe(true);
  return { run, answeredAfterMs: run.answeredAt - left(file).endedAt };
}

describe('a supervised query, its child\'s report large', () => {
  let leftFile: string | undefined;

  afterEach(() => {
    if (leftFile !== undefined && existsSync(leftFile) && alive(left(leftFile).pid)) process.kill(left(leftFile).pid, 'SIGKILL');
    leftFile = undefined;
  });

  it('publishes it whole while a process the child left running holds the child\'s stdout, after the one bounded wait', async () => {
    leftFile = safePath.join(scratch(), 'left-stdout.json');
    const { run, answeredAfterMs } = await runLeaving(project, leftFile, 'stdout');

    expect(run.status, run.stderr).toBe(0);
    expect(rowsReported(run)).toBe(LARGE_ROWS);
    expect(run.stderr).toBe('line from the process left running\n');
    expect(answeredAfterMs).toBeLessThan(2 * __internal.OUTPUT_GRACE_AFTER_EXIT_MS);
  });

  it('publishes it whole, without that wait, while such a process holds none of the child\'s streams', async () => {
    leftFile = safePath.join(scratch(), 'left-nothing.json');
    const { run, answeredAfterMs } = await runLeaving(project, leftFile, 'nothing');

    expect(run.status, run.stderr).toBe(0);
    expect(rowsReported(run)).toBe(LARGE_ROWS);
    expect(answeredAfterMs).toBeLessThan(__internal.OUTPUT_GRACE_AFTER_EXIT_MS);
  });

  it('publishes it whole beside something else on the child\'s stdout, the rest on stderr', async () => {
    const run = await supervisedLargeQuery(project, STRAY_PRELOAD, {});

    expect(run.status, run.stderr).toBe(0);
    expectStrayOnStderr(run);
    expect(rowsReported(run)).toBe(LARGE_ROWS);
  });
});
