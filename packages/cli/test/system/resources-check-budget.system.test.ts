/**
 * `vat resources check --budget` end to end: a statement that never finishes is
 * KILLED and REPORTED, instead of hanging the build.
 *
 * ## What only a real spawn can prove here
 *
 * The unit suite pins the reasoning — when the watchdog fires, what the log
 * reader tolerates, what the recovered document says. None of it can prove the
 * mechanism, because the mechanism is the one thing that is not a function: an
 * external `SIGKILL` reaching a real process that is genuinely wedged inside
 * synchronous native SQLite. Every in-process alternative was measured and does
 * NOT work — `worker.terminate()` never resolves against such a thread, the
 * parent's own `process.exit()` does not exit, and installing a signal handler
 * makes the process survive SIGINT that would otherwise have killed it
 * instantly. So this file is where the design is either true or not.
 *
 * ⚠️ This header used to add "SIGTERM is not delivered" to that list, and it is
 * FALSE: `kill -TERM` on a child blocked inside synchronous `node:sqlite`
 * `.all()` kills it instantly when no handler is installed. SIGKILL is still the
 * right choice, for the reason `check-supervisor.ts`'s header now gives — it
 * cannot be handled, ignored or blocked by any code the child might later gain —
 * but that is a different claim from the one that was written here.
 *
 * ## 🪤 The wall-time bound is DERIVED, never a literal
 *
 * A hardcoded "under 5 seconds" is a test that passes or fails on the machine
 * rather than on the code. The bound below is measured from a real run of the
 * same verb on the same fixture in the same process, so it scales with whatever
 * this box costs, and it is compared as a multiple rather than as a floor.
 *
 * It is also not the point. An UNBOUNDED runaway never returns at all, so the
 * decisive fact is that the process terminated; the bound only stops a
 * pathologically slow kill from passing as a prompt one.
 *
 * ## 🚨 TWO death modes, and both must be covered
 *
 * A runaway ends one of two ways and the supervisor takes a different branch for
 * each: the watchdog fires (`killed` true, exit code never consulted), or the
 * child DIES on its own — out of memory, aborted by Node or killed by the
 * runner (`killed` false, and `close` reports a signal instead of a code).
 *
 * This file originally covered only the first, and said so: it picked an
 * aggregate over the recursive CTE because "a cross join would eventually
 * exhaust memory and die on its own, which would let this test pass without the
 * watchdog doing anything". The avoided mode was where the defect lived — the
 * signal argument was unread, `?? 0` made every signal death exit 0, and the run
 * printed nothing. Steering a fixture around a mode is not the same as knowing
 * what the mode does, so both are exercised here now.
 */

import { spawnSync } from 'node:child_process';

import { BUILTIN_CHECK_NAMES } from '@vibe-agent-toolkit/resources';
import { REPORT_OUTPUT } from '@vibe-agent-toolkit/utils/process';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir, fs, getBinPath, safePath } from './test-common.js';
import { createMarkdownGitFixture, executeCli } from './test-helpers/index.js';
import { measureBudget, type MeasuredBudget, type RivalLimit } from './test-helpers/measure-check-budget.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test, and every `vat`
// child it spawns inherits them, so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-cli-8-');

const binPath = getBinPath(import.meta.url);

let projectDir: string;

/**
 * A statement that never terminates.
 *
 * `count(*)` over an unbounded recursive CTE: the row source is infinite and the
 * aggregate never has a final answer, so SQLite spins in native code with flat
 * memory — which is exactly the shape that defeats every in-process remedy. A
 * cross join would eventually exhaust memory and die on its own, which would let
 * this test pass without the watchdog doing anything.
 */
const RUNAWAY_SQL
  = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c) SELECT count(*) FROM c';

/**
 * A statement that never terminates and MATERIALISES rows while it runs.
 *
 * 🚨 The other death mode, and it must be covered BESIDE the aggregate above —
 * not instead of it. The two exercise different halves of the supervisor:
 *
 * - `count(*)` returns no rows, so memory stays flat and the run only ends when
 *   the WATCHDOG fires. That is the case where `killed` is true.
 * - This one returns a row per iteration, `.all()` materialises them, V8 hits
 *   its heap limit and Node ABORTS the process. `killed` is false, `close` fires
 *   with `code === null` and `signal === 'SIGABRT'`, and nothing outside the run
 *   was involved.
 *
 * The original file chose the aggregate deliberately — "a cross join would
 * eventually exhaust memory and die on its own, which would let this test pass
 * without the watchdog doing anything" — and so every case in it landed in the
 * one branch where the exit code is never consulted. The avoided mode was the
 * one that was broken: `close`'s signal argument was unread and `?? 0` turned
 * every signal death into `{ completed, code: 0 }`, so this input printed
 * nothing and exited 0. A CI gate reads that as a clean pass, on exactly the
 * shape the bound exists to catch.
 */
const MEMORY_DEATH_SQL
  = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c) SELECT i AS path FROM c';

/**
 * A heap cap for the spawned processes, so the abort above takes ~1 s.
 *
 * 🪤 It changes the TIME to the abort, never the mechanism — and it is what
 * stops this case depending on how much memory the machine happens to have.
 * Without it the same run aborts after minutes of paging on a large box.
 */
const CHILD_HEAP_CAP = { NODE_OPTIONS: '--max-old-space-size=192' };

/** A cheap statement that selects the fixture's markdown files. */
const MD_ROWS = "SELECT path FROM resource_realizations WHERE ext = '.md'";
/** A statement naming a claude-context relation that selects nothing, so the lens runs and passes. */
const CONTEXT_LOADS_NONE = "SELECT 'x' AS path FROM claude_context_loads WHERE 1 = 0";
/** A cheap statement that selects nothing, so a run over it is a clean pass. */
const TXT_ROWS = "SELECT path FROM resource_realizations WHERE ext = '.txt'";

/** The hidden flag a supervising parent hands its child. */
const SUPERVISED_BY_FLAG = '--supervised-by';

/**
 * A `--supervised-by` value the `vat` process this test spawns accepts: it names THIS process,
 * which is that process's parent (`executeCli` spawns the binary directly).
 */
function asOurChild(progressLog: string): string {
  return `standalone:${String(process.pid)}:${progressLog}`;
}

/**
 * How many times the measured baseline plus the budget the kill may take.
 *
 * Generous on purpose. The tight bound is not what this file is proving — an
 * unbounded runaway never returns — and a snug multiple would flake on a loaded
 * machine while catching nothing a loose one misses.
 */
const KILL_SLACK = 4;

/** Write the project's config with the given `resources.checks` entries. */
function writeChecks(...entries: readonly (readonly [string, string])[]): void {
  const checks = entries
    .map(([name, sql]) => `    ${name}:\n      description: ${name}\n      sql: "${sql}"\n`)
    .join('');
  fs.writeFileSync(
    safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'),
    `resources:\n  checks:\n${checks}`,
    'utf-8',
  );
}

/** The command's own `data`, beside the envelope's status/examined/findings/summary. */
function data(doc: Record<string, unknown>): Record<string, unknown> {
  return (doc['data'] ?? {}) as Record<string, unknown>;
}

/** What one spawn produced, and how long the whole thing took. */
interface BudgetRun {
  status: number | null;
  doc: Record<string, unknown>;
  elapsedMs: number;
}

/** Run the verb in the fixture and time it. */
function check(...args: string[]): BudgetRun {
  return checkWithEnv({}, ...args);
}

/**
 * The same run with extra environment for BOTH processes.
 *
 * `executeCli` replaces the environment when it is given one, so the ambient one
 * is spread in first — and the parent passes its own environment to the child it
 * spawns, which is how a heap cap reaches the process that actually runs the SQL.
 *
 * @param extra - Variables to add
 * @param args - The verb's arguments
 * @returns What the spawn produced
 */
function checkWithEnv(extra: NodeJS.ProcessEnv, ...args: string[]): BudgetRun {
  const startedAt = Date.now();
  const result = executeCli(binPath, ['resources', 'check', ...args], {
    cwd: projectDir,
    env: { ...process.env, ...extra },
  });
  return {
    status: result.status,
    doc: (yaml.parse(result.stdout) ?? {}) as Record<string, unknown>,
    elapsedMs: Date.now() - startedAt,
  };
}

/** One finding, as these cases read it back off the document. */
interface CheckFinding {
  code: string;
  message: string;
  severity: string;
}

/** One entry of the document's per-rule cost list. */
interface PublishedCheck {
  name: string;
  rows?: number;
}

/**
 * Probe the machine beside a killed case and derive its bound ({@link measureBudget}).
 *
 * It writes the probe's config, so a caller writes its own checks AFTER.
 *
 * @param rival - What else would end the work the run is killed in
 * @returns The baseline and the bound
 */
function measureThisBudget(rival: RivalLimit): MeasuredBudget {
  return measureBudget(() => {
    writeChecks(['quick', TXT_ROWS]);
    return check('--budget', '0').elapsedMs;
  }, rival);
}

/**
 * A bound no population can fit inside: one millisecond.
 *
 * 🔑 Deterministic without depending on load. The watchdog's first look is one
 * poll interval (50 ms) after the spawn, and by then the child has not even
 * finished loading Node and the CLI, let alone crawled a tree — so the kill lands
 * before the population on every machine, loaded or idle. That is the ending
 * that used to exit 2 with `status: error` under load and exit 1 without it.
 */
const PRE_POPULATION_BUDGET = '0.001';

describe('vat resources check --budget', () => {
  beforeAll(() => {
    projectDir = createMarkdownGitFixture('vat-check-budget-');
  });

  afterAll(() => {
    cleanupTestTempDir(projectDir);
  });

  it('passes a clean run with the bound REMOVED, entirely in this process', () => {
    // `--budget 0` is the documented escape hatch, and it has to keep working:
    // an operator who turns the bound off must not also lose the verb.
    writeChecks(['quick', TXT_ROWS]);

    const { status, doc } = check('--budget', '0');

    expect(status).toBe(0);
    expect(doc['status']).toBe('ok');
    // 🪤 The RELATIONSHIP, not a literal: one declared check plus every
    // built-in. A literal here re-types a number that lives in `BUILTIN_CHECKS`
    // and goes red the day a built-in ships — which is exactly what it did.
    expect(data(doc)['checksRun']).toBe(1 + BUILTIN_CHECK_NAMES.length);
    expect(doc['examined']).toBeGreaterThan(0);
  });

  it('KILLS a statement that never finishes, and fails the run naming it', () => {
    // 🔑 The whole point. Without the bound this case does not fail — it never
    // returns, and neither does the CI job it stands for.
    const { baselineMs, budgetSeconds } = measureThisBudget(undefined);
    writeChecks(['runaway', RUNAWAY_SQL]);

    const { status, doc, elapsedMs } = check('--budget', String(budgetSeconds));

    // ⛔ Never 0, and never a document that reads as a pass.
    expect(status).toBe(1);
    expect(doc['status']).toBe('findings');

    const [finding] = doc['findings'] as CheckFinding[];
    // The non-overridable run-integrity code, so the project whose SQL hung
    // cannot silence the news with a severity entry.
    expect(finding?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(finding?.severity).toBe('error');
    // Names the rule, which is the only fact that makes the report actionable.
    expect(finding?.message).toContain('runaway');
    expect(finding?.message).toContain(String(budgetSeconds));

    // The process ended — `executeCli` is synchronous and cannot return until it
    // does — and it ended promptly against a locally measured cost.
    expect(elapsedMs).toBeLessThan(baselineMs * 2 + budgetSeconds * 1000 * KILL_SLACK);
  });

  it('keeps the checks that COMPLETED, with the rows each selected', () => {
    // A killed run is still evidence. The cheap rule finished and was priced
    // before the runaway was entered, and that is exactly what the progress log
    // exists to preserve across a SIGKILL.
    const { budgetSeconds } = measureThisBudget(undefined);
    writeChecks(['quick', MD_ROWS], ['runaway', RUNAWAY_SQL]);

    const { status, doc } = check('--budget', String(budgetSeconds));

    expect(status).toBe(1);
    const checks = data(doc)['checks'] as PublishedCheck[];
    // Every built-in plus the cheap declared rule, and NOT the runaway: the
    // built-ins are part of the default set, so they complete and are priced
    // before the statement that hangs is ever entered.
    expect(checks.map((entry) => entry.name)).toStrictEqual([...BUILTIN_CHECK_NAMES, 'quick']);
    // Two markdown files in the fixture, so a truthful count is above zero — a
    // `rows: 0` here would mean the list was reconstructed rather than recovered.
    expect(checks.find((entry) => entry.name === 'quick')?.rows).toBeGreaterThan(0);
    // And the population the child actually reported, never a fabricated one.
    expect(doc['examined']).toBeGreaterThan(0);
  });

  it('KILLS a reduce that never finishes, naming it, what ran before it and what was refused', () => {
    const { budgetSeconds } = measureThisBudget(undefined);
    fs.writeFileSync(safePath.join(projectDir, 'one.ts'), "import { defineReduce } from 'vibe-agent-toolkit/authoring';\nexport default defineReduce({ input: { rows: { of: { n: { type: 'integer' } } } }, tables: { all: { n: { type: 'integer' } } }, reduce: ({ rows }) => ({ all: rows.of }) });\n", 'utf-8');
    const reduces = Object.entries({ ran_one: 'SELECT 1 AS n', bad_one: 'SELECT random() AS n', slow_one: RUNAWAY_SQL.replace('count(*)', 'count(*) AS n') })
      .map(([name, sql]) => `    ${name}: { module: ./one.ts, rows: { of: "${sql}" } }\n`);
    writeChecks(...['ran', 'bad', 'slow'].map((name) => [name, `SELECT n FROM ${name}_one__all`] as const));
    fs.appendFileSync(safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'), `  reduces:\n${reduces.join('')}`);

    const { status, doc } = check('--budget', String(budgetSeconds));

    expect(status).toBe(1);
    expect(data(doc)['reduces']).toMatchObject({ ran_one: { state: 'ran', rowsOut: 1 } });
    const { message } = (doc['findings'] as CheckFinding[]).find(({ code }) => code === 'RESOURCE_CHECK_BROKEN') ?? { message: '' };
    expect(message).toContain('was killed while `resources.reduces.slow_one` was running');
    expect(message).toContain('Refused before that: The reduce `bad_one` cannot be used.');
  });

  it('names the module a run was killed in as it loaded and what was refused before it, and does not blame the tree', () => {
    const { budgetSeconds } = measureThisBudget('timeMs');
    fs.writeFileSync(safePath.join(projectDir, 'slow.ts'), 'let turns = 0;\nwhile (true) turns++;\n', 'utf-8');
    fs.writeFileSync(safePath.join(projectDir, 'bad.ts'), "throw new Error('as it loads');\n", 'utf-8');
    writeChecks(['quick', TXT_ROWS], ['bad', 'SELECT n FROM bad_one__all'], ['slow', 'SELECT n FROM slow_one__all']);
    fs.appendFileSync(safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'), '  reduces:\n    bad_one: { module: ./bad.ts, rows: { of: SELECT 1 AS n } }\n    slow_one: { module: ./slow.ts, rows: { of: SELECT 1 AS n } }\n');

    const { status, doc } = check('--budget', String(budgetSeconds));

    expect(status).toBe(2);
    const { code, message } = doc['error'] as { code: string; message: string };
    expect(code).toBe('RUN_INCOMPLETE');
    expect(message).toContain('was killed while the module of `resources.reduces.slow_one` was loading');
    expect(message).toContain('Refused before that: The reduce `bad_one` cannot be used.');
    expect(message).not.toContain('Population');
  });

  it('ends a run killed BEFORE its population as an ERROR — exit 2 — and still publishes it', () => {
    // 🚨 The defect: the same kill had two exit codes decided by timing, and the
    // earlier one THREW — no document at all. The code now follows the CAUSE,
    // read off the published document: a kill during a check is a broken check
    // (exit 1, the cases above); a kill before the population examined nothing,
    // so the command could not do its job (exit 2). This case forces that landing
    // deterministically — no machine-load dependence.
    writeChecks(['quick', TXT_ROWS]);

    const { status, doc } = check('--budget', PRE_POPULATION_BUDGET);

    expect(status).toBe(2);
    expect(doc['status']).toBe('error');
    // `RUN_INCOMPLETE`: the run started and was stopped before its population finished.
    expect(doc['error']).toMatchObject({ code: 'RUN_INCOMPLETE', message: expect.stringContaining(`no progress for ${PRE_POPULATION_BUDGET}s`) });
    // The envelope's error branch: the reason is in `error`, not in `findings`.
    expect(doc['findings']).toStrictEqual([]);
    // 🔑 NULL, never a fabricated zero or a guessed origin: there was no
    // projection, and `examined: 0` is the one number that is simply true —
    // nothing was examined.
    expect(doc['examined']).toBe(0);
    expect(data(doc)['population']).toBeNull();
    expect(data(doc)['populationSecs']).toBeNull();
    expect(data(doc)['lensSecs']).toBeNull();
    expect(data(doc)['lensesEvaluated']).toBeNull();
    expect(data(doc)['checksRun']).toBe(0);
  });

  it('FAILS a run whose child died of memory, and never reports it as a pass', () => {
    // 🚨 The regression this closes, end to end. The budget here is far larger
    // than the run takes, so the watchdog is provably NOT what ends it: the
    // child aborts on its own heap limit in about a second. Before the fix this
    // printed nothing at all and exited 0.
    writeChecks(['runaway', MEMORY_DEATH_SQL]);

    const { status, doc } = checkWithEnv(CHILD_HEAP_CAP, '--budget', '30');

    // ⛔ Never 0, and never an empty document.
    expect(status).toBe(1);
    expect(doc['status']).toBe('findings');

    const [finding] = doc['findings'] as CheckFinding[];
    expect(finding?.code).toBe('RESOURCE_CHECK_BROKEN');
    // The signal, because SIGABRT and SIGKILL point at different remedies.
    expect(finding?.message).toContain('SIGABRT');
    // And the rule that was in flight, which is what makes it actionable.
    expect(finding?.message).toContain('runaway');
    // ⛔ NOT the watchdog's advice. Raising the bound does not help a run that
    // exhausted its heap, and telling this operator to do it wastes their time.
    expect(finding?.message).not.toMatch(/no progress/);
  });

  it('refuses a budget that is not a number, as an operator error', () => {
    writeChecks(['quick', TXT_ROWS]);

    const { status, doc } = check('--budget', 'soon');

    // 2, not 1: a mistyped flag is an operator error, not a content violation.
    expect(status).toBe(2);
    expect(doc['error']).toMatchObject({ code: 'USAGE_INVALID', message: expect.stringContaining('--budget') });
  });

  it('writes one progress line per unit when given --supervised-by', () => {
    // The child lane, observed directly. A supervisor that cannot see the
    // child's progress cannot tell a slow run from a hung one, so this is the
    // signal the whole bound is built on.
    // The second check names a claude-context relation, so the population line
    // carries a lens provenance a constant could not fake: not `none`, and the
    // same value the finished document publishes.
    writeChecks(['quick', MD_ROWS], ['lensed', CONTEXT_LOADS_NONE]);
    const logPath = safePath.join(projectDir, 'progress.jsonl');

    // As the supervisor this test stands in for writes it: naming this process, the child's parent.
    // ⚠️ The child ends itself at end-of-file on stdin (its supervisor gone), so it is handed THIS
    // worker's stdin — which vitest holds open as a pipe. Run from a stdin at EOF, this case would
    // end the child with exit 2 before its first line, and red loudly.
    const { status, output } = spawnSync(NODE_EXECUTABLE, [binPath, 'resources', 'check', SUPERVISED_BY_FLAG, asOurChild(logPath)], {
      cwd: projectDir,
      encoding: 'utf-8',
      stdio: ['inherit', 'pipe', 'pipe', 'pipe'],
    });
    const doc = (yaml.parse(output[REPORT_OUTPUT] ?? '') ?? {}) as Record<string, unknown>;

    expect(status).toBe(1);
    // Its document is its supervisor's alone.
    expect(output[1]).toBe('');
    const lines = fs.readFileSync(logPath, 'utf-8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { kind: string; lensPopulation?: string });
    const kinds = lines.map((line) => line.kind);
    const populationLine = lines.find((line) => line.kind === 'population');
    expect(populationLine?.lensPopulation).not.toBe('none');
    expect(populationLine?.lensPopulation).toBe(data(doc)['lensPopulation']);
    // 🔑 `statements-complete` is the LAST line and it is not decoration: after the
    // final cost the child still resolves severities and serialises the
    // document, and it used to emit nothing at all during that phase — so a
    // budget that expired there SIGKILLed a run which already had its answer.
    // This line gives serialisation a fresh window, for one append.
    //
    // 🪤 One `start`/`check` pair per UNIT, built-ins first, so their count is derived from
    // `BUILTIN_CHECK_NAMES` rather than written out. A declared check's rows are converted in
    // this process, announced by a `converting` line between the two.
    //
    // 🔑 `started` is the FIRST line, written the moment the child has booted,
    // so the watchdog stops charging Node's startup and the CLI's import to the
    // population — a loaded machine slows the boot, and that is not the tree's
    // cost to be killed for.
    expect(kinds).toStrictEqual([
      'started',
      'not-admitted',
      'population',
      ...BUILTIN_CHECK_NAMES.flatMap(() => ['start', 'check']),
      ...['quick', 'lensed'].flatMap(() => ['start', 'converting', 'check']),
      'statements-complete',
    ]);
  });

  it('refuses --budget alongside --supervised-by rather than silently ignoring the bound', () => {
    // 🚨 `--supervised-by` wins the supervise-or-work fork unconditionally, so `--budget 60` beside
    // it ran with NO bound and said nothing. An explicitly-passed, documented flag must never be
    // silently inert. The flag is otherwise VALID here (it names this process, the run's parent),
    // so the sentence asserted is this refusal's and no other's.
    writeChecks(['quick', TXT_ROWS]);

    const { status, doc } = check(
      '--budget', '60', SUPERVISED_BY_FLAG, asOurChild(safePath.join(projectDir, 'ignored.jsonl')),
    );

    expect(status).toBe(2);
    expect(doc['error']).toMatchObject({
      code: 'USAGE_INVALID',
      message: expect.stringContaining('--budget cannot be combined with --supervised-by'),
    });
  });

  it('refuses --supervised-by passed by hand: no supervisor is watching, so the run would be unbounded and silent', () => {
    // 🚨 The flag used to be tolerated by hand: an unsupervised run, none of the run's notices, a
    // log nobody read. It names its supervisor's pid now, and a process whose parent is not that
    // supervisor is refused in plain words — before anything runs.
    writeChecks(['quick', TXT_ROWS]);
    const logPath = safePath.join(projectDir, 'by-hand.jsonl');

    const { status, doc } = check(SUPERVISED_BY_FLAG, `standalone:${String(process.pid + 1)}:${logPath}`);

    expect(status).toBe(2);
    expect(doc['error']).toMatchObject({
      code: 'USAGE_INVALID',
      message: expect.stringContaining('is not an operator\'s flag'),
    });
    expect(fs.existsSync(logPath)).toBe(false);
  });
});
