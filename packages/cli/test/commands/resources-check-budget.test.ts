/**
 * The time bound on `vat resources check`, and what a run KILLED by it reports.
 *
 * ## The defect this closes
 *
 * This verb runs adopter-authored SQL as an unattended CI gate. An accidental
 * cross join, or a `WITH RECURSIVE` with no termination, runs forever — and
 * nothing in-process can stop it. Measured on Node 24.13.1: the query is
 * synchronous and holds the event loop, `node:sqlite` exposes no interrupt,
 * `worker.terminate()` never resolves against a thread blocked in native SQLite,
 * and the parent's own `process.exit()` does not exit either. An external
 * `SIGKILL` is the only lever there is.
 *
 * So the bound is enforced from OUTSIDE the process doing the work, and the two
 * halves of that live here: deciding when to pull the trigger, and turning what
 * the corpse left on disk into a report that fails the build honestly.
 *
 * ## 🔑 The budget is ABSENCE OF PROGRESS, not a total stopwatch
 *
 * A total-runtime bound would have to be set above the slowest legitimate run on
 * the largest adopter tree, which makes it useless as a hang detector; and it
 * would kill a healthy run that is merely large. The clock resets on every unit
 * the child completes, so a run of forty rules over a huge repository is never
 * at risk while its rules keep finishing, and a single rule that stops finishing
 * is caught in one budget. That distinction is the property
 * {@link pollWatchdog}'s cases exist to pin, and it is the one a total stopwatch
 * would silently lose.
 *
 * ⚠️ It is a property of the CHECKS, and only of them. The population emits ONE
 * line, at its end, so for the longest single unit in a cold run the budget IS
 * the total-runtime bound — see `check-supervisor.ts`'s header for the measured
 * reason instrumenting it further would look like an improvement and not be one.
 */

import { ExitCode, exitCodeForReport } from '@vibe-agent-toolkit/schema';
import { describe, expect, it } from 'vitest';

import type { ProgressEntry } from '../../src/commands/resources/check-progress.js';
import { parseProgressLog, unitInFlight } from '../../src/commands/resources/check-progress.js';
import { CHECK_REPORT_SCHEMA } from '../../src/commands/resources/check-schema.js';
import {
  type AbnormalDeath,
  type CheckInvocation,
  freshWatchdog,
  NODE_FATAL_ABORT_EXIT_CODE,
  parseBudgetSeconds,
  pollIsLate,
  pollWatchdog,
  readCompletedDocument,
  requireSupervisableFlags,
  resolveChildEnding,
  resolveSilentCompletion,
  runsInThisProcess,
  type WatchdogState,
} from '../../src/commands/resources/check-supervisor.js';
import {
  buildCheckOutputData,
  buildInterruptedCheckInput,
  type CheckPayloadInput,
  runProjectChecks,
} from '../../src/commands/resources/check.js';
import { NO_COLUMNS } from '../helpers/no-columns.js';
import { reportData, reportError } from '../report-envelope.js';

/** The log lines a run writes before it hangs on its second rule. */
const POPULATION: ProgressEntry = {
  kind: 'population',
  population: 'store',
  // NOT the default, and not the run's own `population` either: a rebuild that
  // dropped the field or copied its neighbour into it would still read 'none'
  // or 'store' and pass.
  lensPopulation: 'derived',
  populationMs: 1180,
  lensMs: 340,
  lensesEvaluated: ['claude-context'],
  maps: {},
  membersEnumerated: 8123,
};
const FIRST_COST: ProgressEntry = { kind: 'check', name: 'no-markdown', durationMs: 4.25, rows: 3 };
const HUNG_START: ProgressEntry = { kind: 'start', name: 'runaway' };
/** A check whose statement THREW before the hang — priced, and with no rows. */
const BROKEN_COST: ProgressEntry = {
  kind: 'check',
  name: 'stale-column',
  durationMs: 0.9,
  broken: true,
};

/** A check whose statement FINISHED and whose rows were still being converted when the run stopped. */
const CONVERTING_START: ProgressEntry = { kind: 'start', name: 'big-select' };
const CONVERTING: ProgressEntry = { kind: 'converting', name: 'big-select', durationMs: 2.5, rows: 40_000 };

/** A check whose violations statement FINISHED and whose declared `examined` statement was running when the run stopped. */
const EXAMINING_START: ProgressEntry = { kind: 'start', name: 'counted' };
const EXAMINING: ProgressEntry = { kind: 'examining', name: 'counted', durationMs: 1.5, rows: 2 };

/** The line the child writes the moment it has booted, before any work. */
const STARTED: ProgressEntry = { kind: 'started' };

/** The line that says every statement is done and the document is being built. */
const CHECKS_DONE: ProgressEntry = { kind: 'statements-complete' };

/** A watchdog that has seen nothing yet, at time zero. */
const FRESH: WatchdogState = freshWatchdog(0);

/** What a supervising parent — THIS process, as the child's parent — hands its child as `--supervised-by`. */
const supervisedBy = (invoker: CheckInvocation, pid = process.ppid): string => `${invoker}:${String(pid)}:progress.jsonl`;
/** Node's own heap abort — the signal a runaway that SELECTS rows dies of. */
const ABORTED = 'SIGABRT';
/** A binary that is not there, for the spawn-failure cases. */
const MISSING_BIN = '/nope/vat';
const MISSING_BIN_DETAIL = `spawn ${MISSING_BIN} ENOENT`;
/** That binary's death, as the supervisor resolves it. */
const NOT_INSTALLED: AbnormalDeath = {
  kind: 'spawn-failed',
  binary: MISSING_BIN,
  detail: MISSING_BIN_DETAIL,
};
/**
 * A spawn that failed because the RUNNER had nothing left, not because anything
 * is misinstalled. `EAGAIN` is "no free process slot" and arrives on exactly the
 * saturated, memory-pressured machine this whole feature is about.
 */
const SATURATED_DETAIL = 'spawn EAGAIN';
/** What Node's `ChildProcess.kill()` reports when the kernel REFUSES the signal. */
const KILL_REFUSED = 'kill EPERM';
/** The child a refused kill leaves running, so the operator has a handle on it. */
const ORPHAN_PID = 4242;
/**
 * The sentence that admits to knowing nothing.
 *
 * 🪤 Its own words are why the SIGKILL guard was blind: it contains "outside",
 * so `/outside|OOM/i` matched the FALL-THROUGH and deleting the SIGKILL branch
 * left the assertion green. Every remedy case below therefore asserts this
 * phrase is ABSENT as well as asserting what is present.
 */
const NO_INFORMATION = 'The cause is outside anything this command can observe';

describe('parseBudgetSeconds', () => {
  it('defaults to 300 seconds when the flag is not passed', () => {
    // 🔑 The number is a judgement, not a round figure: population alone is
    // ~1.2 s warm on this repository but 33-35 s with a cold parse cache, and a
    // FALSE kill on a big adopter tree is far worse than a slow honest failure.
    // 300 s still converts an infinite hang into a bounded one.
    expect(parseBudgetSeconds(undefined)).toBe(300);
  });

  it('takes the operator\'s number, including a fractional one', () => {
    expect(parseBudgetSeconds('2')).toBe(2);
    expect(parseBudgetSeconds('0.5')).toBe(0.5);
  });

  it('accepts 0 as the documented escape hatch', () => {
    // 0 means NO bound, and the run stays in-process. It is a real choice — a
    // developer at the keyboard has Ctrl-C — so it must not be mistaken for a
    // missing value and silently defaulted.
    expect(parseBudgetSeconds('0')).toBe(0);
  });

  it('refuses a value that is not a number', () => {
    // An operator error, thrown so it exits 2. Silently defaulting a typo would
    // mean `--budget 2O` (letter O) ran with a five-minute bound while the
    // operator believed they had set two seconds.
    expect(() => parseBudgetSeconds('soon')).toThrow(/--budget/);
  });

  it('refuses a negative budget', () => {
    // A negative bound would breach on its first poll and kill every run
    // instantly — a gate that always fails teaches operators to bypass it.
    expect(() => parseBudgetSeconds('-1')).toThrow(/--budget/);
  });
});

describe('runsInThisProcess — the fork', () => {
  it('does the work HERE when it is a supervised child', () => {
    // 🚨 The recursion guard, and the reason it is a named function rather than
    // a condition inline in the command. `--supervised-by` is what a supervising
    // parent passes its child; a child that read the budget instead would spawn
    // a child of its own, and so on. Note the budget is the DEFAULT here — the
    // flag has to win against it, not merely alongside it.
    expect(runsInThisProcess({ supervisedBy: supervisedBy('standalone'), budgetSecs: 300 })).toBe(true);
  });

  it('does the work HERE when the operator removed the bound', () => {
    // `--budget 0` buys nothing from a child: there is nothing to supervise, and
    // a spawn would cost a second process startup for no bound at all.
    expect(runsInThisProcess({ supervisedBy: undefined, budgetSecs: 0 })).toBe(true);
  });

  it('supervises a child when there is a bound and it is not a supervised child', () => {
    expect(runsInThisProcess({ supervisedBy: undefined, budgetSecs: 300 })).toBe(false);
  });
});

describe('pollWatchdog', () => {
  it('resets the clock when the log has grown', () => {
    const { state, breach } = pollWatchdog(FRESH, { bytes: 120, now: 5000, continuedSincePoll: false, budgetMs: 2000 });

    expect(breach).toBe(false);
    expect(state).toStrictEqual({ bytesSeen: 120, quietSince: 5000, polledAt: 5000, stoppedMs: 0 });
  });

  it('does not breach while the budget still has room', () => {
    expect(silentPolls(FRESH, 1999).breach).toBe(false);
  });

  it('breaches once the budget has passed with no new line', () => {
    expect(silentPolls(FRESH, 2000).breach).toBe(true);
  });

  it('judges on the clock, not on how many polls ran: one late poll with no SIGCONT still breaches', () => {
    // A loaded machine runs the first poll ten budgets late, and no SIGCONT arrived: the silence
    // is twenty seconds, and the kill lands now, not a further budget's worth of polls later.
    expect(silentAt(FRESH, 20_000, { continued: false }).breach).toBe(true);
  });

  it('a long SIGCONT-less gap under load counts in full, after any number of on-time polls', () => {
    const onTime = silentPolls(FRESH, 1000);
    expect(onTime.breach).toBe(false);
    expect(silentAt(onTime.state, 1000 + 1500, { continued: false }).breach).toBe(true);
  });

  it('NEVER breaches while units keep COMPLETING, however long the run takes', () => {
    // 🔑 The property that distinguishes this from a total stopwatch. Twenty
    // budgets' worth of wall time elapses; every poll sees a new line; nothing
    // is killed.
    //
    // ⚠️ The name used to say "a run that keeps making progress", which
    // overclaimed. This function is only ever as good as the lines it is fed,
    // and the POPULATION emits exactly one, at its end — so for that unit the
    // budget really is the total-runtime bound the design argues against. The
    // per-unit property is true of the CHECKS. See `check-supervisor.ts`'s
    // header for why instrumenting the population further would be worse than
    // saying so: ~88% of a cold one is a single blob stage that emits nothing.
    let state = FRESH;
    for (let poll = 1; poll <= 20; poll += 1) {
      const result = pollWatchdog(state, { bytes: poll * 60, now: poll * 2000, continuedSincePoll: false, budgetMs: 2000 });
      expect(result.breach).toBe(false);
      state = result.state;
    }
  });

  it('breaches after the last line, not after the run started', () => {
    // The same run as above, then silence. The budget is counted from the last
    // line — a bound measured from the spawn would have fired long before.
    const after = silentPolls({ bytesSeen: 1200, quietSince: 40_000, polledAt: 40_000, stoppedMs: 0 }, 42_000);
    expect(after.breach).toBe(true);
  });
});

describe('pollWatchdog — a gap a SIGCONT landed in (Ctrl-Z, then fg)', () => {
  it('excludes the gap: half a budget, a stop of ten budgets, then the run goes on', () => {
    const beforeStop = silentPolls(FRESH, 1000);
    const afterFg = silentAt(beforeStop.state, 21_000, { continued: true });

    expect(afterFg.breach).toBe(false);
    // The silence after the stop is counted again, from the 1000 ms already watched.
    expect(silentPolls(afterFg.state, 21_999).breach).toBe(false);
    expect(silentPolls(afterFg.state, 22_000).breach).toBe(true);
  });

  it('the same gap with no SIGCONT is counted and kills', () => {
    const beforeStop = silentPolls(FRESH, 1000);
    expect(silentAt(beforeStop.state, 21_000, { continued: false }).breach).toBe(true);
  });

  it('a SIGCONT to a run that was not stopped excludes one on-time gap, never more', () => {
    const before = silentPolls(FRESH, 1000);
    const stray = silentAt(before.state, 1200, { continued: true });

    expect(stray.state.stoppedMs).toBe(200);
    expect(silentPolls(stray.state, 2199).breach).toBe(false);
    expect(silentPolls(stray.state, 2200).breach).toBe(true);
  });

  it('a stop before the last line does not lengthen the silence after it', () => {
    const afterFg = silentAt(silentPolls(FRESH, 1000).state, 21_000, { continued: true });
    const reset = pollWatchdog(afterFg.state, { bytes: 60, now: 21_200, continuedSincePoll: false, budgetMs: 2000 });

    expect(silentPolls(reset.state, 23_199).breach).toBe(false);
    expect(silentPolls(reset.state, 23_200).breach).toBe(true);
  });
});

describe('pollIsLate — when a poll leaves the judgment to the next, for a pending SIGCONT', () => {
  it('is late past two poll intervals (200 ms each at a 2 s budget), and on time within them', () => {
    expect(pollIsLate(1000, 1400, 2000)).toBe(false);
    expect(pollIsLate(1000, 1401, 2000)).toBe(true);
  });
});

/**
 * One poll of a silent log at `now`.
 *
 * @param from - The state to poll from
 * @param now - The clock at the poll
 * @param options - The gap
 * @param options.continued - Whether a SIGCONT arrived since the previous poll
 * @returns The poll's reading
 */
function silentAt(from: WatchdogState, now: number, options: { continued: boolean }): { state: WatchdogState; breach: boolean } {
  return pollWatchdog(from, { bytes: from.bytesSeen, now, continuedSincePoll: options.continued, budgetMs: 2000 });
}

/**
 * Poll a silent log every 200 ms — the supervisor's interval for a 2 s budget — up to `until`, with
 * no SIGCONT.
 *
 * @param from - The state to poll from
 * @param until - The clock at the last poll
 * @returns The last poll's reading
 */
function silentPolls(from: WatchdogState, until: number): { state: WatchdogState; breach: boolean } {
  let reading = { state: from, breach: false };
  for (let now = from.polledAt + 200; now < until; now += 200) {
    reading = silentAt(reading.state, now, { continued: false });
  }
  return silentAt(reading.state, until, { continued: false });
}

/**
 * The recovered payload for a run killed while `runaway` was in flight.
 *
 * @param entries - What the child's log held, defaulting to the hang above
 * @param invocation - Who ran the checks, defaulting to the operator's own `vat resources check`
 * @returns The input the document is built from
 */
function killed(
  entries: readonly ProgressEntry[] = [POPULATION, FIRST_COST, HUNG_START],
  invocation: CheckInvocation = 'standalone',
): CheckPayloadInput {
  return buildInterruptedCheckInput({
    entries,
    root: '/corpus',
    ending: { kind: 'budget', budgetSecs: 2, invocation },
    durationMs: 3400,
  });
}

/**
 * The recovered payload for a run whose child DIED — no watchdog involved.
 *
 * @param signal - What killed the child
 * @param entries - What the child's log held, defaulting to the hang above
 * @returns The input the document is built from
 */
function died(
  signal: string,
  entries: readonly ProgressEntry[] = [POPULATION, FIRST_COST, HUNG_START],
): CheckPayloadInput {
  return diedOf({ kind: 'signal', signal }, entries);
}

/**
 * The same, for a death that is not a signal at all.
 *
 * Separate from {@link died} rather than folded into it because three of the
 * four death kinds carry fields a signal name cannot express — and each of them
 * earns DIFFERENT advice, which is the whole reason `AbnormalDeath` is a union.
 *
 * @param death - How the child ended
 * @param entries - What the child's log held, defaulting to the hang above
 * @returns The input the document is built from
 */
function diedOf(
  death: AbnormalDeath,
  entries: readonly ProgressEntry[] = [POPULATION, FIRST_COST, HUNG_START],
): CheckPayloadInput {
  return buildInterruptedCheckInput({
    entries,
    root: '/corpus',
    ending: { kind: 'abnormal', death, invocation: 'standalone' },
    durationMs: 3400,
  });
}

describe('buildInterruptedCheckInput', () => {
  it('carries the population the child actually reported, never a fabricated one', () => {
    const { populated } = killed();

    expect(populated?.population).toBe('store');
    expect(populated?.lensPopulation).toBe('derived');
    expect(populated?.lensesEvaluated).toStrictEqual(['claude-context']);
    expect(populated?.populationMs).toBe(1180);
    expect(populated?.membersEnumerated).toBe(8123);
  });

  it('still reports the files the population did not admit, as resolved before the checks ran', () => {
    // The population's not-admitted findings are computed before any check runs
    // and carried on their own line, so a run killed mid-check still fails on them —
    // at the severity `resources.validation` resolved them to, never re-defaulted.
    const notAdmitted = [
      { code: 'RESOURCE_UNREADABLE', severity: 'warning', message: "'docs/locked.md' was enumerated but could not be read, so no check saw its rows.", location: 'docs/locked.md' },
    ] as const;
    const input = killed([{ kind: 'not-admitted', findings: [...notAdmitted] }, POPULATION, FIRST_COST, HUNG_START]);

    expect(input.issues.filter((issue) => issue.code === 'RESOURCE_UNREADABLE')).toStrictEqual([...notAdmitted]);
    expect(input.issues[0]?.code).toBe('RESOURCE_UNREADABLE');
  });

  it('keeps them as findings when the run stopped before its population line: RUN_INCOMPLETE, the finding beside it', () => {
    // The not-admitted line is written immediately BEFORE the population's, so a kill between the
    // two leaves a run with no population and a finding. The refusal's message is the run-integrity
    // sentence alone; the unadmitted file stays a finding, with its code and its location.
    const unreadable = {
      code: 'RESOURCE_UNREADABLE', severity: 'warning', message: "'docs/locked.md' could not be read.", location: 'docs/locked.md',
    } as const;
    const report = buildCheckOutputData(killed([STARTED, { kind: 'not-admitted', findings: [unreadable] }]));

    expect(report.status).toBe('error');
    expect(reportError(report).code).toBe('RUN_INCOMPLETE');
    expect(reportError(report).message).toContain('before its population completed');
    expect(reportError(report).message).not.toContain('docs/locked.md');
    expect(report.findings.map((finding) => finding.code)).toStrictEqual(['RESOURCE_UNREADABLE']);
    expect(report.findings[0]?.location).toBe('docs/locked.md');
  });

  it('keeps the checks that COMPLETED, with the rows each selected', () => {
    // A killed run is still evidence: the rules that finished were measured, and
    // dropping them would throw away the only per-rule cost data the operator
    // has for narrowing down what to fix.
    const input = killed();

    expect(input.costs).toStrictEqual([{ name: 'no-markdown', durationMs: 4.25, rows: 3 }]);
  });

  it('recovers a BROKEN completed check with no row count at all', () => {
    // 🪤 `rows: 0` on a statement that never returned would read as "selected
    // nothing and passed" — the exact confusion `RESOURCE_CHECK_BROKEN` exists
    // to prevent, and the completed path is careful about. A `?? 0` default here
    // left every other case in this file green, so this is the case that pins it.
    const input = killed([POPULATION, BROKEN_COST, HUNG_START]);

    expect(input.costs).toStrictEqual([{ name: 'stale-column', durationMs: 0.9, broken: true }]);
  });

  it('reports the breach under the non-overridable run-integrity code', () => {
    // 🔑 `RESOURCE_CHECK_BROKEN`, not a code of its own, and for the reason
    // `emptyCorpusFinding` gives: it is the same claim — these assertions did
    // not execute, so the green means nothing — and it needs the identical
    // non-overridability, which `ValidationConfigSchema` grants by refusing that
    // code as a `severity` key.
    const [finding] = killed().issues;

    expect(finding?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(finding?.severity).toBe('error');
  });

  it('names the check that was in flight and the budget it blew', () => {
    // 🪤 `toContain('2')` was the assertion here, and it guarded nothing a digit
    // could not satisfy. The budget is asserted with the words around it.
    const [finding] = killed().issues;

    expect(finding?.message).toContain('runaway');
    expect(finding?.message).toContain('no progress for 2s');
  });

  it('says the completed checks\' VIOLATIONS are missing from this document', () => {
    // 🪤 The log records COSTS, not findings. A reader who took this issue list
    // as the complete account would conclude the finished rules found nothing —
    // and act on a green that was never claimed.
    const [finding] = killed().issues;

    expect(finding?.message).toMatch(/violation/i);
  });

  it('fails the run: the document it builds is an error', () => {
    // ⛔ A killed run must NEVER exit 0 and must NEVER look like a pass. This is
    // the seam that decides it — the same builder a completed run uses, fed an
    // error-severity finding.
    const payload = buildCheckOutputData(killed());

    expect(payload.summary.errors).toBeGreaterThan(0);
  });

  it('gets ONE run-integrity report when it died before any check completed', () => {
    // 🪤 The interrupted lane recovers ZERO costs when the kill landed before the
    // first statement finished, and `buildCheckOutputData` refuses a document
    // whose denominator is zero — that refusal is what stops a project with no
    // `checks:` block reading as a pass. Both claims are true here at once, and
    // the operator must get ONE report about one situation, not two. The
    // interrupted finding is the more specific of the two, so it is the one that
    // survives; the builder's derived refusal stands down when a run-integrity
    // finding is already on the document.
    const payload = buildCheckOutputData(killed([POPULATION]));
    const issues = payload.findings;

    expect(reportData(payload).checksRun).toBe(0);
    expect(payload.summary.errors).toBeGreaterThan(0);
    expect(issues.map((issue) => issue.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN']);
  });

  it('says so when the run was killed between the population and the first check', () => {
    // Real, and not the same as "a rule hung": the child had populated and had
    // not entered a statement. Naming a rule here would blame one that never ran.
    const [finding] = killed([POPULATION]).issues;

    expect(finding?.message).toContain('no check was running');
  });

  it('never claims an EMPTY `checks` list "DID complete"', () => {
    // 🚨 The notice about missing violations was appended unconditionally, so a
    // run that completed no check told the operator the checks it listed — none —
    // had completed. It must say there is nothing missing instead.
    const [finding] = killed([POPULATION]).issues;

    expect(finding?.message).not.toContain('DID complete');
    expect(finding?.message).toContain('No check completed');
  });

  it('still says what is missing when some checks DID complete', () => {
    const [finding] = killed().issues;

    expect(finding?.message).toContain('DID complete');
  });

  it('HEDGES that window, because a run that finished every rule also lands in it', () => {
    // 🚨 The hedge ("or after the last one") was deleted on the strength of
    // `statements-complete` — but the last check's cost is filed BEFORE its rows are
    // turned into issues, and `statements-complete` is written after that. A kill in
    // between leaves a log of nothing but completed checks, which reads as
    // `idle` — and the unhedged sentence then tells an operator whose run
    // completed forty rules that it died "between the population and the first
    // statement". The window is narrow, not absent, so the sentence must cover it.
    const [finding] = killed([POPULATION, FIRST_COST]).issues;

    expect(finding?.message).toContain('after the last one');
  });

  it('is an ERROR document — exit 2 — when the population never completed', () => {
    // 🔑 The exit code follows the CAUSE. Nothing was examined, so this is a
    // command that could not do its job (`status: error`, exit 2), not a gate
    // that failed. It used to THROW here, which lost the document; it is now
    // published, and the code is derived from it rather than chosen by the caller.
    const payload = buildCheckOutputData(killed([STARTED]));

    expect(payload.status).toBe('error');
    expect(exitCodeForReport(payload)).toBe(ExitCode.ERROR);
    expect(reportError(payload).code).toBe('RUN_INCOMPLETE');
    expect(reportError(payload).message).toContain('before its population completed');
    // The envelope's error branch: the reason is in `error`, not in `findings`.
    expect(payload.findings).toStrictEqual([]);
    // No refusal document carries `durationMs`.
    expect(payload).not.toHaveProperty('durationMs');
    expect(CHECK_REPORT_SCHEMA.safeParse(payload).success).toBe(true);
  });

  it('is a FINDINGS document — exit 1 — when a check was in flight', () => {
    // The other cause: the tree was examined and a rule would not return, so
    // that rule is broken and the gate fails.
    const payload = buildCheckOutputData(killed());

    expect(payload.status).toBe('findings');
    expect(exitCodeForReport(payload)).toBe(ExitCode.FINDINGS);
  });

  it('publishes the population as NULL, never as a fabricated value', () => {
    // 🔑 There is no projection, so `population`, `populationSecs`, `lensSecs`
    // and `lensesEvaluated` have no honest value. `[]` would claim "no check
    // asked for a lens" and `0` would claim "free" — both are statements about a
    // population that never happened. `examined: 0` is the one number that is
    // simply TRUE here: nothing was examined, and the finding says why.
    const payload = buildCheckOutputData(killed([STARTED]));

    expect(payload.examined).toBe(0);
    expect(reportData(payload).population).toBeNull();
    // `null`, not `'none'`: no population happened at all, lens or otherwise.
    expect(reportData(payload).lensPopulation).toBeNull();
    expect(reportData(payload).populationSecs).toBeNull();
    expect(reportData(payload).lensSecs).toBeNull();
    expect(reportData(payload).lensesEvaluated).toBeNull();
    expect(reportData(payload).checksRun).toBe(0);
  });

  it('names the budget and the population in that error, so the operator can raise it', () => {
    // 🚨 Asserted with the words, not a digit: the sentence beside it quotes
    // measured timings, and a bare `/2/` was once satisfied by one of those.
    const error = reportError(buildCheckOutputData(killed([STARTED])));

    expect(error.message).toContain('no progress for 2s');
    expect(error.message).toContain('before its population completed');
  });

  it('says the child had not finished STARTING when the log is empty — also exit 2', () => {
    // 🔑 A different unit with a different remedy. Before the `started` line the
    // child is still loading Node and the CLI — no tree has been touched — so
    // sizing the budget against the population would be the wrong advice.
    const payload = buildCheckOutputData(killed([]));

    expect(exitCodeForReport(payload)).toBe(ExitCode.ERROR);
    expect(reportError(payload).message).toContain('before the child process had finished starting');
    expect(reportError(payload).message).not.toContain('before its population completed');
  });
});

describe('parseBudgetSeconds — the EMPTY value', () => {
  // 🚨 The defect: `Number('')` is 0, and 0 is this flag's documented escape
  // hatch — "no bound, may hang forever". So `--budget "$BUDGET"` with the
  // variable unset did not shorten the bound and did not refuse; it silently
  // REMOVED the bound, on the one flag whose whole job is to stop an unattended
  // job hanging. An unset shell variable is a far more common CI accident than
  // the typo'd `2O` the guard was originally written for.
  it.each([
    ['the empty string', ''],
    ['a space', ' '],
    ['a newline', '\n'],
    ['a tab', '\t'],
  ])('refuses %s rather than reading it as --budget 0', (_label, raw) => {
    expect(() => parseBudgetSeconds(raw)).toThrow(/--budget/);
  });

  it('names a neutral variable in that refusal, since `query` refuses it too', () => {
    expect(() => parseBudgetSeconds('')).toThrow(/--budget "\$BUDGET"/);
    expect(() => parseBudgetSeconds('')).not.toThrow(/CHECK_/);
  });

  it('still accepts hex, deliberately', () => {
    // `Number('0x10')` is 16, and that is KEPT. Hex is unambiguous, it cannot
    // arise from an unset variable, and refusing it would buy nothing. Recorded
    // as a decision so the next reader does not "fix" it into a refusal.
    expect(parseBudgetSeconds('0x10')).toBe(16);
  });
});

describe('requireSupervisableFlags', () => {
  // 🚨 The defect: `--supervised-by` wins the fork unconditionally, so
  // `--budget 60` beside it ran UNBOUNDED and said nothing. An
  // explicitly-passed, documented flag must never be silently inert.
  it('refuses an explicit budget alongside --supervised-by', () => {
    expect(() => requireSupervisableFlags({
      supervisedBy: supervisedBy('standalone'), budgetRaw: '60', budgetSecs: 60,
    })).toThrow(/--budget cannot be combined with --supervised-by/);
  });

  it.each(['standalone', 'phase'] as const)('reads --supervised-by %s from the parent that spawned it — the real spawn path', (invoker) => {
    // ⚠️ `childArgs` appends `--supervised-by` and does NOT forward `--budget`, so the
    // supervised lane must survive this guard — and hand back what the value carried.
    expect(requireSupervisableFlags({
      supervisedBy: supervisedBy(invoker), budgetRaw: undefined, budgetSecs: 300,
    })).toStrictEqual({ invoker, supervisorPid: process.ppid, progressLog: 'progress.jsonl' });
  });

  it('keeps a progress log whose path holds a colon (a Windows drive)', () => {
    const WINDOWS_LOG = String.raw`C:\tmp\vat-check-1\progress.jsonl`;
    expect(requireSupervisableFlags({
      supervisedBy: `phase:${String(process.ppid)}:${WINDOWS_LOG}`, budgetRaw: undefined, budgetSecs: 300,
    })?.progressLog).toBe(WINDOWS_LOG);
  });

  // 🚨 Passed by hand, the flag ran the checks unbounded and printed none of the run's notices.
  // The value names its supervisor's pid, and a process whose parent is not that pid is refused.
  it('refuses --supervised-by naming a supervisor that is not this process\'s parent', () => {
    expect(() => requireSupervisableFlags({
      supervisedBy: supervisedBy('standalone', process.ppid + 1), budgetRaw: undefined, budgetSecs: 300,
    })).toThrow(/was not spawned by the supervisor it names/);
  });

  it.each([
    ['an unknown invoker', `operator:${String(process.ppid)}:progress.jsonl`],
    ['no pid', 'phase:progress.jsonl'],
    ['no progress log', `phase:${String(process.ppid)}:`],
    ['a bare path', '/tmp/progress.jsonl'],
  ])('refuses a --supervised-by value with %s', (_label, value) => {
    expect(() => requireSupervisableFlags({
      supervisedBy: value, budgetRaw: undefined, budgetSecs: 300,
    })).toThrow(/is not a value a supervisor writes/);
  });

  it('allows --budget 0 with --supervised-by: both say "no supervision"', () => {
    expect(() => requireSupervisableFlags({
      supervisedBy: supervisedBy('standalone'), budgetRaw: '0', budgetSecs: 0,
    })).not.toThrow();
  });

  it('allows a budget in a process that is not a supervised child — the ordinary supervised run', () => {
    expect(requireSupervisableFlags({
      supervisedBy: undefined, budgetRaw: '60', budgetSecs: 60,
    })).toBeUndefined();
  });
});

describe('resolveChildEnding', () => {
  it('reports a clean exit with the code the child chose', () => {
    expect(resolveChildEnding({ code: 1, signal: null, killed: false }))
      .toStrictEqual({ kind: 'completed', code: 1 });
  });

  it('reports the watchdog kill as KILLED', () => {
    expect(resolveChildEnding({ code: null, signal: 'SIGKILL', killed: true }))
      .toStrictEqual({ kind: 'killed' });
  });

  it('reports a signal death nobody asked for as ABNORMAL, naming the signal', () => {
    // 🚨 The critical defect this closes. `close` fires with `(code, signal)`,
    // and a process that dies from a signal has `code === null`. The handler
    // read only the code and coerced it with `?? 0`, so EVERY signal death
    // became `{ outcome: 'completed', code: 0 }` — an empty document and
    // `process.exit(0)`. A CI gate reads that as a clean pass.
    //
    // This is not hypothetical and needs no external actor: a check whose
    // statement materialises an unbounded result set makes Node abort on its
    // heap limit (SIGABRT), which is exactly the runaway shape the budget
    // exists to catch. Before the supervisor existed the same input exited 134.
    expect(resolveChildEnding({ code: null, signal: ABORTED, killed: false }))
      .toStrictEqual({ kind: 'abnormal', death: { kind: 'signal', signal: ABORTED } });
  });

  it('reports a missing exit code with no signal as abnormal too', () => {
    // Neither a code nor a signal is not a shape Node documents, and `?? 0` is
    // exactly the wrong reading of it: "I cannot tell how this ended" must not
    // become "it succeeded".
    expect(resolveChildEnding({ code: null, signal: null, killed: false }))
      .toStrictEqual({ kind: 'abnormal', death: { kind: 'no-status' } });
  });

  it('reports a child that could not be SPAWNED as abnormal, naming the binary', () => {
    // Without an `error` listener Node throws `Unhandled 'error' event` and dies
    // with a stack dump. It fails closed, so this is legibility — but a stack
    // dump is not a report.
    expect(resolveChildEnding({
      code: null,
      signal: null,
      killed: false,
      spawnError: { binary: MISSING_BIN, detail: MISSING_BIN_DETAIL },
    })).toStrictEqual({
      kind: 'abnormal',
      death: NOT_INSTALLED,
    });
  });

  it('honours a NORMAL exit that beat the watchdog\'s SIGKILL', () => {
    // 🪤 A narrow ordering race, and it fails CLOSED — but it discards a correct
    // answer. libuv runs timers BEFORE the poll phase that reaps the child, so
    // the watchdog can set `killed` in the same loop turn as a child that has
    // already exited 0. The kill only counts if it LANDED: a non-null code with
    // a null signal means the child finished on its own terms, whatever the
    // supervisor believes it did.
    expect(resolveChildEnding({ code: 0, signal: null, killed: true }))
      .toStrictEqual({ kind: 'completed', code: 0 });
  });
});

/**
 * The exit code a fatal abort surfaces as.
 *
 * 🪤 **This was `128 + constants.signals.SIGABRT` and that was a BLIND
 * derivation.** The production code derived it the same way, so the round-trip
 * agreed with itself and passed on every machine — while being wrong together on
 * the one platform the branch exists for. MSVC numbers `SIGABRT` **22**, not 6,
 * so on Windows the pair computed 150; Node's measured abort code there is
 * **134**, the same as Unix, because it comes from Node's own abort path and not
 * from the platform's signal table. The value now comes from the code under
 * test, and {@link NODE_FATAL_ABORT_EXIT_CODE}'s own number is pinned separately
 * below — which is the assertion the derived version could never make.
 */
const ABORT_EXIT_CODE = NODE_FATAL_ABORT_EXIT_CODE;

/** A document, as far as the parent forwarding it is concerned. */
const A_DOCUMENT = 'status: ok\n';

describe('resolveSilentCompletion — the WINDOWS half of the signal-death defect', () => {
  it('re-reads a completion that published NOTHING as abnormal, carrying the code', () => {
    // 🚨 The defect. Windows has no signals, so Node reports its own fatal heap
    // abort as `close(134, null)` where macOS and Linux report
    // `close(null, 'SIGABRT')`. That shape is an ordinary nonzero exit to
    // `resolveChildEnding`, so the parent forwarded an EMPTY string and exited
    // 134 — no document, no finding, no remedy, on precisely the runaway the
    // bound exists to catch. Measured on `windows-latest` for six consecutive
    // pushes while macOS and Linux stayed green.
    expect(resolveSilentCompletion({ kind: 'completed', code: ABORT_EXIT_CODE }, ''))
      .toStrictEqual({
        kind: 'abnormal',
        death: { kind: 'no-output', code: ABORT_EXIT_CODE },
      });
  });

  it('reads whitespace as nothing, because a newline is not a report', () => {
    expect(resolveSilentCompletion({ kind: 'completed', code: 1 }, '\n  \n').kind)
      .toBe('abnormal');
  });

  it('leaves a completion that DID publish alone, whatever its exit code', () => {
    // ⛔ The negative control, and it is what stops this function from being
    // "always abnormal". A check that finds violations exits 1 WITH a document,
    // and that is the commonest non-zero run there is.
    expect(resolveSilentCompletion({ kind: 'completed', code: 1 }, A_DOCUMENT))
      .toStrictEqual({ kind: 'completed', code: 1 });
  });

  it('leaves a KILLED run alone — the watchdog already spoke for it', () => {
    // A killed child publishes nothing by definition; re-reading its ending as
    // `no-output` would swap the watchdog's accurate account for a worse one.
    expect(resolveSilentCompletion({ kind: 'killed' }, '')).toStrictEqual({ kind: 'killed' });
  });

  it('leaves an ending that was ALREADY abnormal alone', () => {
    const signalled = {
      kind: 'abnormal',
      death: { kind: 'signal', signal: ABORTED },
    } as const;

    expect(resolveSilentCompletion(signalled, '')).toStrictEqual(signalled);
  });
});

describe('readCompletedDocument — a completion whose document does not survive the trip', () => {
  // 🚨 One situation, one ending. A child that exits having written a document
  // cut off mid-write (or anything that is not this verb's document) is the
  // silent completion's sibling, not a VAT defect: it publishes the interrupted
  // document from the progress log, exit 1 — never INTERNAL_ERROR, exit 2.
  it('reads a truncated document as an abnormal death carrying the code', () => {
    const read = readCompletedDocument('resources check', A_DOCUMENT, 1, 'yaml');

    expect(read).toMatchObject({ death: { kind: 'unparseable-output', code: 1 } });
  });

  it('publishes the interrupted document for it — findings, exit 1, not a refusal', () => {
    const read = readCompletedDocument('resources check', `{"status": "ok", "exam`, 0, 'json');
    if (!('death' in read)) throw new Error('a truncated document was accepted');
    const report = buildCheckOutputData(diedOf(read.death));

    expect(report.status).toBe('findings');
    expect(report.findings.map((finding) => finding.code)).toContain('RESOURCE_CHECK_BROKEN');
    expect(report.findings[0]?.message).toContain('exited 0');
    expect(exitCodeForReport(report)).toBe(ExitCode.FINDINGS);
  });

  it('accepts a whole document whose exit the child agreed with', () => {
    // ⛔ The negative control: without it "always a death" passes the two above.
    const whole = buildCheckOutputData(diedOf({ kind: 'no-status' }));
    const read = readCompletedDocument('resources check', JSON.stringify(whole), exitCodeForReport(whole), 'json');

    expect(read).toMatchObject({ document: { report: { status: whole.status } } });
  });
});

describe('readCompletedDocument — a child whose exit DISAGREES with its own document', () => {
  /** A whole, clean report: the shape a child that finished every check writes. */
  const clean = (): string => JSON.stringify(buildCheckOutputData({
    root: '/corpus',
    durationMs: 1200,
    populated: {
      population: 'store',
      lensPopulation: 'none',
      populationMs: 1180,
      lensMs: 0,
      lensesEvaluated: [],
      maps: {}, reduces: {},
      membersEnumerated: 8123,
    },
    issues: [],
    costs: [{ name: 'no-markdown', durationMs: 4.25, rows: 0 }],
  }));

  // 🚨 The defect: the parent forwards the DOCUMENT's code, never the process's, so a complete `ok`
  // report followed by a non-zero exit was published as a clean pass.
  it('refuses to forward a clean report the child then exited 3 on', () => {
    const read = readCompletedDocument('resources check', clean(), 3, 'json');

    expect(read).toStrictEqual({ death: { kind: 'exit-disagrees', code: 3, documentExit: ExitCode.OK } });
  });

  it('publishes RESOURCE_CHECK_BROKEN, exit 1, naming both codes and saying the run did finish', () => {
    const read = readCompletedDocument('resources check', clean(), 3, 'json');
    if (!('death' in read)) throw new Error('a disagreeing exit was forwarded');
    const report = buildCheckOutputData(diedOf(read.death, [POPULATION, FIRST_COST, CHECKS_DONE]));
    const message = report.findings[0]?.message ?? '';

    expect(report.findings.map((finding) => finding.code)).toContain('RESOURCE_CHECK_BROKEN');
    expect(exitCodeForReport(report)).toBe(ExitCode.FINDINGS);
    expect(message).toContain('exit contradicts its own report');
    expect(message).toContain('verdict is exit 0');
    expect(message).toContain('exited 3');
    // Not the mid-run death sentence: this child finished every check.
    expect(message).not.toContain('DIED before it finished');
  });

  it('forwards a report whose non-zero exit IS the one it implies (the negative control)', () => {
    const findings = buildCheckOutputData(diedOf({ kind: 'no-status' }));

    expect(exitCodeForReport(findings)).toBe(ExitCode.FINDINGS);
    expect(readCompletedDocument('resources check', JSON.stringify(findings), ExitCode.FINDINGS, 'json')).toHaveProperty('document');
  });
});

describe('the document a SILENT completion publishes', () => {
  /** The Windows shape: exited with a code that encodes an abort, said nothing. */
  const aborted = (): CheckPayloadInput =>
    diedOf({ kind: 'no-output', code: ABORT_EXIT_CODE });

  it('fails the run, exactly as the signal death does', () => {
    expect(buildCheckOutputData(aborted()).summary.errors).toBeGreaterThan(0);
  });

  it('gives the IDENTICAL heap remedy a SIGABRT reader gets', () => {
    // 🔑 The whole point of recovering the signal from the code: the operator
    // hit the same wall, so they get the same advice. Asserting the heap
    // sentence rather than the signal NAME, because the generic fall-through
    // below also names an exit code — only this branch mentions the heap.
    const [finding] = aborted().issues;

    expect(finding?.message).toMatch(/heap|memory/i);
    expect(finding?.message).toMatch(/LIMIT|narrower/);
  });

  it('quotes the exit code, which is the only evidence the operator has left', () => {
    expect(aborted().issues[0]?.message).toContain(String(ABORT_EXIT_CODE));
  });

  it('does not blame the budget, which did not fire', () => {
    expect(aborted().issues[0]?.message).not.toMatch(/Raise it with `--budget/);
  });

  it('pins the abort code as the MEASURED 134, not as a derivation', () => {
    // 🚨 The assertion the old derived constant could not make. Deriving the
    // number in the test the same way the code derives it is a round-trip that
    // agrees with itself: it passed on Windows against 150 while Node was
    // emitting 134, and the system case failed on the real platform instead.
    // 134 is measured on macOS, Linux AND `windows-latest`.
    // eslint-disable-next-line local/no-registry-count-pin -- the literal IS the measurement; deriving it (128 + SIGABRT) is the round-trip bug this test exists to refuse
    expect(NODE_FATAL_ABORT_EXIT_CODE).toBe(134);
  });

  it('does not borrow the heap remedy for an exit code that is not the abort', () => {
    // ⛔ The other arm. `2` is a config error the child chose deliberately, and
    // this command cannot tell an unnameable external termination from a bug of
    // its own — so it must claim neither the heap nor a specific cause.
    const [finding] = diedOf({ kind: 'no-output', code: 2 }).issues;

    expect(finding?.message).toMatch(/defect in vat/i);
    expect(finding?.message).not.toMatch(/heap/i);
    expect(finding?.message).not.toMatch(/SIGABRT/);
    expect(finding?.message).not.toContain(NO_INFORMATION);
  });
});

describe('the document a run that DIED publishes', () => {
  it('fails the run rather than publishing an empty pass', () => {
    // ⛔ The whole point of the critical fix: an abnormal death must reach the
    // same fail-closed document a watchdog kill does, never `exit(0)`.
    expect(buildCheckOutputData(died(ABORTED)).summary.errors).toBeGreaterThan(0);
  });

  it('reports it under the non-overridable run-integrity code', () => {
    const [finding] = died(ABORTED).issues;

    expect(finding?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(finding?.severity).toBe('error');
  });

  it('names the SIGNAL and the check that was in flight', () => {
    const [finding] = died(ABORTED).issues;

    expect(finding?.message).toContain('SIGABRT');
    expect(finding?.message).toContain('runaway');
  });

  it('tells a SIGABRT reader to narrow the statement, not to raise the budget', () => {
    // 🔑 The two signals point at different remedies and a message that
    // conflated them would waste the reader's time. SIGABRT is Node's own heap
    // abort — the run materialised too many rows.
    const [finding] = died(ABORTED).issues;

    expect(finding?.message).toMatch(/heap|memory/i);
    expect(finding?.message).toMatch(/LIMIT|narrower/);
  });

  it('tells a SIGKILL reader an OOM KILLER or a container limit did it', () => {
    // An OOM killer on a memory-capped runner picks the big CHILD, not the idle
    // parent. Telling that operator to raise `--budget` makes it worse.
    //
    // 🚨 This asserted `/outside|OOM/i` and was a BLIND instrument: deleting the
    // whole SIGKILL branch falls through to "The cause is OUTSIDE anything this
    // command can observe", which matches. The single most operationally
    // valuable sentence the feature has was therefore unguarded. Assert the
    // phrase only this branch can produce, and assert the fall-through's phrase
    // is ABSENT.
    const [finding] = died('SIGKILL').issues;

    expect(finding?.message).toContain('OOM killer');
    expect(finding?.message).toMatch(/more memory/i);
    expect(finding?.message).not.toContain(NO_INFORMATION);
  });

  it('never tells an abnormal death to raise the budget', () => {
    // ⛔ The budget did not end this run, and the watchdog wording ("no progress
    // within the budget") would be a false diagnosis.
    for (const signal of [ABORTED, 'SIGKILL', 'SIGSEGV']) {
      expect(died(signal).issues[0]?.message).not.toMatch(/Raise it with `--budget/);
    }
  });

  it('still tells a WATCHDOG kill to raise the budget', () => {
    // The other half of the same distinction, pinned so the abnormal wording
    // cannot swallow the one case where raising the bound IS the remedy.
    //
    // 🪤 `/--budget/` alone was satisfied by the "`--budget 0` to remove it"
    // half of the same sentence, so half the advice could vanish unnoticed.
    expect(killed().issues[0]?.message).toMatch(/Raise it with `--budget/);
  });

  it('publishes an ERROR document when the child died before its population', () => {
    // The same cause as a budget kill there: nothing was examined, so exit 2 —
    // with the document published, not thrown away.
    const payload = buildCheckOutputData(died(ABORTED, [STARTED]));

    expect(exitCodeForReport(payload)).toBe(ExitCode.ERROR);
    expect(reportData(payload).population).toBeNull();
    expect(reportError(payload).message).toContain(ABORTED);
  });

  it('does not blame the budget in that error either', () => {
    // 🪤 The name promises an ABSENCE and the assertion was a presence, so a
    // message that said both things would have passed. Both halves now.
    const message = reportError(buildCheckOutputData(died(ABORTED, [STARTED]))).message;

    expect(message).toMatch(/died|terminated/i);
    expect(message).not.toMatch(/Raise it with `--budget/);
  });

  it('names the binary when the child could not be spawned at all', () => {
    const input = buildInterruptedCheckInput({
      entries: [POPULATION, FIRST_COST, HUNG_START],
      root: '/corpus',
      ending: {
        kind: 'abnormal',
        death: NOT_INSTALLED,
        invocation: 'standalone',
      },
      durationMs: 12,
    });

    expect(input.issues[0]?.message).toContain(MISSING_BIN);
  });
});

describe('unitInFlight — the reporting phase', () => {
  it('says the run was BUILDING ITS DOCUMENT once the checks are done', () => {
    // 🚨 The defect: after the last check files its cost the child still
    // resolves severities and serialises the document — a 5,000-issue document
    // is 639 KB of YAML — and it emitted NO progress line during that phase, so
    // exceeding the budget there SIGKILLed a run that already had its answer.
    // The child now files one line when the checks are done, which both gives
    // serialisation a fresh budget window and names the phase honestly.
    const entries: ProgressEntry[] = [POPULATION, FIRST_COST, CHECKS_DONE];

    expect(unitInFlight(entries)).toStrictEqual({ kind: 'reporting' });
  });

  it('still says idle between the population and the first statement', () => {
    // Different state, different sentence: nothing had started yet, as against
    // everything having finished.
    expect(unitInFlight([POPULATION])).toStrictEqual({ kind: 'idle' });
  });

  it('says the run was building its document in the finding it publishes', () => {
    // 🪤 The assertion was `/document/i` first, and it was a BLIND instrument:
    // every one of these messages already says "this document is not a verdict",
    // so collapsing `reporting` back into `idle` left it green. The phrase that
    // actually distinguishes the two phases is the one asserted on.
    const [finding] = killed([POPULATION, FIRST_COST, CHECKS_DONE]).issues;

    expect(finding?.message).toContain('after the last check had finished');
    expect(finding?.message).not.toContain('no check was running');
  });
});

describe('resolveChildEnding — a kill the kernel REFUSED', () => {
  // 🚨 The defect: `child.on('error')` is NOT only a spawn-failure listener.
  // Node emits `error` on the ChildProcess when `subprocess.kill()` itself
  // fails — the shipped function ends `else { /* Other error, almost certainly
  // EPERM. */ this.emit('error', new ErrnoException(err, 'kill')); }`. So a
  // watchdog breach whose SIGKILL was refused set `spawnError` and resolved,
  // the supervisor cleared its own timer, and the parent exited 1 reporting
  // that the child "could not be started at all" and that "the watchdog never
  // fired" — while the runaway it exists to bound was still executing.
  it('reports a refused kill as its OWN ending, never as a failed spawn', () => {
    expect(resolveChildEnding({
      code: null,
      signal: null,
      killed: true,
      killFailure: { detail: KILL_REFUSED, pid: ORPHAN_PID, refused: true },
    })).toStrictEqual({
      kind: 'abnormal',
      death: { kind: 'kill-failed', detail: KILL_REFUSED, pid: ORPHAN_PID, refused: true },
    });
  });

  it('consults what the WATCHDOG did before it consults a spawn error', () => {
    // Belt and braces on the ordering the defect turned on: `spawnError` was
    // tested first, so `killed` was never reached on that branch and a run whose
    // kill was refused claimed the watchdog had not fired. The combination
    // cannot arise now that the handler routes a post-kill error elsewhere —
    // which is exactly why the ordering needs a test rather than an argument.
    expect(resolveChildEnding({
      code: null,
      signal: null,
      killed: true,
      spawnError: { binary: MISSING_BIN, detail: MISSING_BIN_DETAIL },
    })).toStrictEqual({ kind: 'killed' });
  });

  it('still honours a child that exited normally while the kill was failing', () => {
    // The race {@link resolveChildEnding} already documents, now with a kill
    // failure in play: a real exit code with no signal is a real answer.
    expect(resolveChildEnding({
      code: 0,
      signal: null,
      killed: true,
      killFailure: { detail: KILL_REFUSED, pid: ORPHAN_PID, refused: true },
    })).toStrictEqual({ kind: 'completed', code: 0 });
  });
});

describe('the document a run whose KILL was refused publishes', () => {
  /** The recovered payload for a breach whose SIGKILL the kernel refused. */
  const refused = (): CheckPayloadInput =>
    diedOf({ kind: 'kill-failed', detail: KILL_REFUSED, pid: ORPHAN_PID, refused: true });

  it('says the kill was refused, and hands over the pid still running', () => {
    const [finding] = refused().issues;

    expect(finding?.message).toContain('refused');
    expect(finding?.message).toContain(String(ORPHAN_PID));
  });

  it('names the refusal in the WHERE clause too, not only in the remedy', () => {
    // 🪤 Found by mutation, and it is the same class as the SIGKILL defect one
    // function over: deleting `deathPhrase`'s kill-failed clause left the whole
    // suite GREEN, because the remedy beside it also says "refused" and also
    // carries the pid. Two sentences are composed here and each needs its own
    // guard. Without the clause the message falls back to the `no-status`
    // phrase, so that is the absence counterpart.
    const [finding] = refused().issues;

    expect(finding?.message).toContain('the budget was blown');
    expect(finding?.message).not.toContain('neither an exit code nor a signal');
  });

  it('never tells the operator the child could not be STARTED', () => {
    // It started, ran past the budget, and would not die. "Nothing ran at all"
    // is the opposite of the truth and sends them to check their PATH.
    const [finding] = refused().issues;

    expect(finding?.message).not.toContain('could not be started');
    expect(finding?.message).not.toContain('PATH');
  });

  it('never claims the watchdog did not fire — it fired and was rebuffed', () => {
    expect(refused().issues[0]?.message).not.toContain('watchdog never fired');
  });

  // A SIGKILL the kernel ACCEPTED that still did not end the child (uninterruptible I/O) is not a
  // refusal, and blaming EPERM would send the operator after a permission that was never denied.
  it('a kill that was accepted and did not end the child says so — never "refused", never EPERM — in both sentences', () => {
    const [finding] = diedOf({ kind: 'kill-failed', detail: 'accepted 20 times', pid: ORPHAN_PID, refused: false }).issues;

    expect(finding?.message).toContain('DID NOT END IT');
    expect(finding?.message).toContain('uninterruptible I/O');
    expect(finding?.message).toContain(String(ORPHAN_PID));
    expect(finding?.message).not.toContain('REFUSED (');
    expect(finding?.message).not.toContain('EPERM');
  });
});

describe('a spawn that failed — the RUNNER, or the installation', () => {
  /**
   * The recovered payload for a child that never started.
   *
   * @param detail - What `spawn` reported
   * @returns The input the document is built from
   */
  const spawnFailed = (detail: string): CheckPayloadInput =>
    diedOf({ kind: 'spawn-failed', binary: MISSING_BIN, detail });

  it('sends an out-of-resources spawn to the runner, not to PATH', () => {
    // 🚨 EAGAIN (no free process slot) and ENOMEM arrive on a saturated,
    // memory-pressured runner — which is precisely the environment this whole
    // feature is about. Telling that operator it is "an installation or PATH
    // problem" is a wrong diagnosis handed out at the worst moment.
    const [finding] = spawnFailed(SATURATED_DETAIL).issues;

    expect(finding?.message).toMatch(/EAGAIN/);
    expect(finding?.message).not.toContain('PATH');
  });

  it('still sends a binary that is not there to the installation', () => {
    expect(spawnFailed(MISSING_BIN_DETAIL).issues[0]?.message).toContain('PATH');
  });
});

describe('the remedy each ending earns', () => {
  // 🚨 The defect: `deathRemedy` partitioned on spawn-failed, SIGABRT and
  // SIGKILL and fell through to a sentence written for `no-status`. A real
  // `kill -TERM` therefore produced "terminated by SIGTERM … The cause is
  // outside anything this command can observe; the child left no exit code to
  // report" — it names the signal, then says it knows nothing about it. SIGTERM
  // is how CI kills a process: `timeout(1)`, job cancellation, container stop.
  it('tells a SIGTERM reader something ASKED the run to stop', () => {
    const [finding] = died('SIGTERM').issues;

    expect(finding?.message).toMatch(/timeout|cancel/i);
    expect(finding?.message).not.toContain(NO_INFORMATION);
  });

  it('tells a SIGSEGV reader the child CRASHED in native code', () => {
    const [finding] = died('SIGSEGV').issues;

    expect(finding?.message).toMatch(/crash/i);
    expect(finding?.message).not.toContain(NO_INFORMATION);
  });

  it('never claims to know nothing about a signal it has just NAMED', () => {
    // The fallback is allowed to have no specific advice. It is not allowed to
    // say the cause is unobservable in a sentence that names the cause.
    for (const signal of ['SIGHUP', 'SIGXCPU', 'SIGBUS', 'SIGPIPE']) {
      const [finding] = died(signal).issues;

      expect(finding?.message).toContain(signal);
      expect(finding?.message).not.toContain(NO_INFORMATION);
    }
  });

  it('keeps that sentence for the genuinely status-less ending', () => {
    // Where it is TRUE: neither a code nor a signal, so there is nothing to
    // name and nothing to advise.
    expect(diedOf({ kind: 'no-status' }).issues[0]?.message).toContain(NO_INFORMATION);
  });
});

/**
 * Each row carries the clause only ITS unit's message says (where the kill landed) and the remedy
 * its branch gives, so a row whose message came from the wrong branch (or the generic one) reds
 * instead of passing on the shared `--budget` clause.
 *
 * `idle` is a log of completed checks only: no unit in flight, which earns the statement remedy.
 * `converting` is a check whose statement FINISHED and whose rows were still becoming findings —
 * its own state, so a kill there is never blamed on a statement that would not return.
 */
const BRANCHES: ReadonlyArray<readonly [string, readonly ProgressEntry[], string, string]> = [
  // An empty log is a child that never booted; `started` alone is one that was populating.
  ['startup', [], 'before the child process had finished starting', 'Node and vat were still loading'],
  ['population', [STARTED], 'before its population completed', 'Population is legitimately slow'],
  ['a module', [STARTED, { kind: 'module-start', of: 'reduces', name: 'all_loops' }], 'while the module of `resources.reduces.all_loops` was loading, so no check ran', 'does not finish at its top level'],
  ['a module after two that were refused', [STARTED, ...['It is no map.', 'It is no reduce.'].map((refused) => ({ kind: 'module-end', refused }) as const), { kind: 'module-start', of: 'maps', name: 'all_words' }], ' Refused before that: It is no map. It is no reduce.', 'does not finish at its top level'],
  ['a reduce', [POPULATION, { kind: 'reduce-start', name: 'all_loops' }], 'while `resources.reduces.all_loops` was running, so no check ran', 'A statement that will not finish'],
  ['a reduce after two that were refused', [POPULATION, ...['One.', 'Two.'].map((refused) => ({ kind: 'reduce', name: 'all_words', did: { state: 'refused', refused } }) as const), { kind: 'reduce-start', name: 'all_last' }], ' Refused before that: One. Two.', 'A statement that will not finish'],
  ['a statement', [POPULATION, FIRST_COST, HUNG_START], 'while the check "', 'A statement that will not finish'],
  ['idle', [POPULATION, FIRST_COST], 'after the last one had filed its cost', 'A statement that will not finish'],
  ['converting', [POPULATION, FIRST_COST, CONVERTING_START, CONVERTING], 'while its rows were being converted', 'the conversion runs in this process'],
  ['examining', [POPULATION, FIRST_COST, EXAMINING_START, EXAMINING], 'while its examined statement was running', 'A statement that will not finish'],
  ['reporting', [POPULATION, FIRST_COST, CHECKS_DONE], 'while its document was being assembled', 'the SIZE of the document'],
];
const BRANCH_MARKERS = BRANCHES.map(([, , marker]) => marker);
const BRANCH_REMEDIES = [...new Set(BRANCHES.map(([, , , remedy]) => remedy))];

/** A `--budget` mention that is not part of the spelled-out `vat resources check` command. */
const BARE_BUDGET = /(?<!vat resources check )`--budget/;

/** Asserts `message` carries `marker` and `remedy`, and no OTHER row's marker or remedy. */
function expectOnlyBranch(message: string, marker: string, remedy: string): void {
  expect(message).toContain(marker);
  expect(message).toContain(remedy);
  for (const other of [...BRANCH_MARKERS, ...BRANCH_REMEDIES].filter((candidate) => candidate !== marker && candidate !== remedy)) {
    expect(message).not.toContain(other);
  }
}

/**
 * 🔑 A kill's remedy names only a flag the running verb accepts. `--budget` is `vat resources
 * check`'s alone: standalone, the remedy names the flag; as `vat validate`'s `checks` phase, it
 * names the whole `vat resources check --budget <seconds>` command and never the bare flag,
 * which `vat validate` would reject as an unknown option.
 */
describe('a budget kill remedy, by who ran the checks', () => {
  it.each(BRANCHES)('as a phase, during %s: names `vat resources check --budget`, never the bare flag', (_branch, entries, marker, remedy) => {
    const message = killed(entries, 'phase').issues[0]?.message ?? '';

    expectOnlyBranch(message, marker, remedy);
    expect(message).toContain('`vat resources check --budget <seconds>`');
    expect(message).not.toMatch(BARE_BUDGET);
  });

  it.each(BRANCHES)('standalone, during %s: names the `--budget` flag itself', (_branch, entries, marker, remedy) => {
    const message = killed(entries, 'standalone').issues[0]?.message ?? '';

    expectOnlyBranch(message, marker, remedy);
    expect(message).toMatch(BARE_BUDGET);
    expect(message).not.toContain('vat resources check --budget');
  });
});

describe('a budget kill during the REPORTING phase', () => {
  /** The recovered payload for a run killed after every check had finished. */
  const reporting = (): CheckPayloadInput =>
    killed([POPULATION, FIRST_COST, CHECKS_DONE]);

  // 🚨 The defect: creating the `reporting` state adapted the WHERE clause and
  // left the body, so a run whose ten checks all completed and whose enormous
  // document blew the budget was told "the checks after it never executed" and
  // "a statement that will not finish cannot be stopped from inside the process
  // — the query is synchronous and holds the event loop". There were no checks
  // after it and no statement was running. Measured: 2,000,000 issues take
  // ~17 s to serialise after `statements-complete`, so this is easy to reach.
  it('blames the DOCUMENT, not a statement that would not finish', () => {
    const [finding] = reporting().issues;

    expect(finding?.message).toMatch(/size of the document|too large/i);
    expect(finding?.message).not.toContain('holds the event loop');
  });

  it('never says the checks after it failed to run — there were none', () => {
    const [finding] = reporting().issues;

    expect(finding?.message).not.toContain('the checks after it never executed');
    expect(finding?.message).toContain('Every declared check had already finished');
  });

  it('still offers the budget, because raising it IS a remedy here', () => {
    expect(reporting().issues[0]?.message).toContain('--budget');
  });
});

describe('parseBudgetSeconds — a value that is ZERO without saying so', () => {
  // 🚨 The blank guard closed `Number('')`, but the hazard underneath it is
  // `Number(raw) === 0` for a raw string that is not a zero anybody typed on
  // purpose. `--budget 1e-400` underflows to 0 and `--budget -0` is negative
  // zero, which passes `seconds < 0`; both ran COMPLETELY UNBOUNDED, in
  // process, silently — on the one flag whose purpose is to stop a hang.
  it.each([
    ['an exponent that underflows', '1e-400'],
    ['negative zero', '-0'],
    ['a zero written another way', '0.0'],
    ['hexadecimal zero', '0x0'],
  ])('refuses %s rather than silently removing the bound', (_label, raw) => {
    expect(() => parseBudgetSeconds(raw)).toThrow(/--budget/);
  });

  it('accepts the zero the operator plainly meant, surrounding space and all', () => {
    // The escape hatch stays reachable — it just has to be written as `0`.
    expect(parseBudgetSeconds('0')).toBe(0);
    expect(parseBudgetSeconds(' 0 ')).toBe(0);
  });

  it('leaves non-zero hex working', () => {
    // The decision recorded above this file's hex case is unchanged: `0x10` is
    // 16 and stays 16. Only a value that MEANS zero without saying so is
    // refused.
    expect(parseBudgetSeconds('0x10')).toBe(16);
  });
});

/**
 * 🔑 The `converting` state. The check's statement FINISHED and its rows were being turned into
 * findings — work that runs in this process, after the timed span. A kill there used to read as
 * `while the check "X" was running`, whose remedy says a statement would not finish: false.
 */
describe('a run stopped while a check\'s rows were being converted', () => {
  const converting = (): CheckPayloadInput => killed([POPULATION, FIRST_COST, CONVERTING_START, CONVERTING]);

  it('keeps the converting line through the log reader, which drops any line it does not know', () => {
    expect(parseProgressLog(`${JSON.stringify(CONVERTING)}\n`)).toStrictEqual([CONVERTING]);
  });

  it('reads as converting, naming the check and the rows its statement selected', () => {
    expect(unitInFlight([POPULATION, FIRST_COST, CONVERTING_START, CONVERTING]))
      .toStrictEqual({ kind: 'converting', name: 'big-select', rows: 40_000 });
  });

  it('records the check as broken WITH the rows it selected — its statement did complete', () => {
    expect(converting().costs).toStrictEqual([
      { name: 'no-markdown', durationMs: 4.25, rows: 3 },
      { name: 'big-select', durationMs: 2.5, rows: 40_000, broken: true },
    ]);
  });

  it('says where it stopped, and never blames a statement that would not return', () => {
    const [stopped, broken] = converting().issues;

    expect(stopped?.message).toContain('after the check "big-select" had finished its statement (40000 rows), while its rows were being converted');
    expect(stopped?.message).not.toContain('A statement that will not finish');
    expect(stopped?.message).not.toContain('was running');
    expect(broken?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(broken?.message).toContain('"big-select"');
    expect(broken?.message).toContain('converted');
  });

  it('publishes a schema-valid document that fails the gate', () => {
    const report = buildCheckOutputData(converting());

    expect(CHECK_REPORT_SCHEMA.safeParse(report).success).toBe(true);
    expect(exitCodeForReport(report)).toBe(ExitCode.FINDINGS);
  });

  it('is what the loop itself leaves on disk when it is killed inside a conversion', () => {
    // The fault injection: the sink stops the run the instant the loop files `converting`, which
    // is exactly the log a SIGKILL during the conversion leaves behind.
    const seen: ProgressEntry[] = [];
    const stall = new Error('killed inside the conversion');
    expect(() => runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: [],
      checks: { 'big-select': { description: 'big', sql: 'SELECT path FROM a' } },
      only: undefined,
      ask: () => [{ path: 'a.md' }, { path: 'b.md' }],
      validation: undefined,
      membersEnumerated: 2,
      now: () => 0,
      onProgress: (entry) => {
        seen.push(entry);
        if (entry.kind === 'converting') throw stall;
      },
    })).toThrow(stall);

    const message = killed([POPULATION, ...seen]).issues[0]?.message ?? '';
    expect(message).toContain('while its rows were being converted');
    expect(message).not.toContain('A statement that will not finish');
  });
});

/**
 * 🔑 The `examining` state. A check that declares `examined` runs a SECOND statement after its
 * violations statement; a kill there is a statement that would not return, and the message must
 * name it as the examined statement — never as the violations statement, which had finished.
 */
describe('a run stopped while a check\'s examined statement was running', () => {
  const examining = (): CheckPayloadInput => killed([POPULATION, FIRST_COST, EXAMINING_START, EXAMINING]);

  it('keeps the examining line through the log reader, which drops any line it does not know', () => {
    expect(parseProgressLog(`${JSON.stringify(EXAMINING)}\n`)).toStrictEqual([EXAMINING]);
  });

  it('keeps a completed check\'s examined count and allowEmpty through the log reader', () => {
    const counted: ProgressEntry = { kind: 'check', name: 'counted', durationMs: 3, rows: 0, examined: 0, allowEmpty: true };
    expect(parseProgressLog(`${JSON.stringify(counted)}\n`)).toStrictEqual([counted]);
  });

  it('reads as examining, naming the check and the rows its violations statement selected', () => {
    expect(unitInFlight([POPULATION, FIRST_COST, EXAMINING_START, EXAMINING]))
      .toStrictEqual({ kind: 'examining', name: 'counted', rows: 2 });
  });

  it('records the check as broken WITH its rows and WITHOUT an examined count', () => {
    expect(examining().costs).toStrictEqual([
      { name: 'no-markdown', durationMs: 4.25, rows: 3 },
      { name: 'counted', durationMs: 1.5, rows: 2, broken: true },
    ]);
  });

  it('names the examined statement, never the violations statement, as the one in flight', () => {
    const [stopped, broken] = examining().issues;

    expect(stopped?.message).toContain('after the check "counted" had finished its violations statement (2 rows), while its examined statement was running');
    expect(stopped?.message).not.toContain('while the check "counted" was running');
    expect(broken?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(broken?.message).toContain('"counted"');
    expect(broken?.message).toContain('examined statement');
  });

  it('carries a completed check\'s examined count onto the recovered cost', () => {
    const counted: ProgressEntry = { kind: 'check', name: 'counted', durationMs: 3, rows: 1, examined: 9 };
    expect(killed([POPULATION, counted, HUNG_START]).costs)
      .toStrictEqual([{ name: 'counted', durationMs: 3, rows: 1, examined: 9 }]);
  });

  it('re-derives the refusal for a completed check that counted 0, since the child\'s findings died with it', () => {
    const empty: ProgressEntry = { kind: 'check', name: 'counted', durationMs: 3, rows: 0, examined: 0 };
    const allowed: ProgressEntry = { kind: 'check', name: 'allowed', durationMs: 3, rows: 0, examined: 0, allowEmpty: true };
    const codes = killed([POPULATION, empty, allowed, HUNG_START]).issues.map((issue) => [issue.code, issue.message.includes('"counted"')]);

    expect(codes).toContainEqual(['RESOURCE_CHECK_EXAMINED_NOTHING', true]);
    expect(codes.filter(([code]) => code === 'RESOURCE_CHECK_EXAMINED_NOTHING')).toHaveLength(1);
  });

  it('is what the loop itself leaves on disk when it is killed inside the examined statement', () => {
    const seen: ProgressEntry[] = [];
    const stall = new Error('killed inside the examined statement');
    expect(() => runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: [],
      checks: { counted: { description: 'counted', sql: 'SELECT path FROM a', examined: 'SELECT path FROM b' } },
      only: undefined,
      ask: () => [{ path: 'a.md' }],
      validation: undefined,
      membersEnumerated: 2,
      now: () => 0,
      onProgress: (entry) => {
        seen.push(entry);
        if (entry.kind === 'examining') throw stall;
      },
    })).toThrow(stall);

    const message = killed([POPULATION, ...seen]).issues[0]?.message ?? '';
    expect(message).toContain('while its examined statement was running');
    expect(seen.map((entry) => entry.kind)).toStrictEqual(['start', 'examining']);
  });
});

/**
 * 🔑 Killed-run parity. A check that COMPLETED broken before the kill filed its cost; its finding
 * died with the child. The rebuild must publish that finding exactly as a completed run does —
 * code, `check`, message and `reason` — or the same check reads differently by how the run ended.
 */
describe('a killed run rebuilds a check that completed broken exactly as a completed run publishes it', () => {
  const BROKEN_CHECKS = {
    graded: { description: 'graded', sql: 'SELECT graded' },
    shapeless: { description: 'shapeless', sql: 'SELECT shapeless', examined: 'SELECT nothing' },
    throws: { description: 'throws', sql: 'SELECT throws' },
    hangs: { description: 'hangs', sql: 'SELECT hangs' },
  };
  const ask = (sql: string): Record<string, unknown>[] => {
    if (sql === 'SELECT graded') return [{ path: 'a.md', finding_severity: 'high' }];
    if (sql === 'SELECT throws') throw new Error('no such column: nope');
    if (sql === 'SELECT nothing') return [];
    return [{ path: 'b.md' }];
  };
  const run = (onProgress?: (entry: ProgressEntry) => void): ReturnType<typeof runProjectChecks> => runProjectChecks({
    warn: () => undefined,
    columnsOf: NO_COLUMNS,
    filesReadFor: () => undefined,
    builtins: [], checks: BROKEN_CHECKS, only: undefined, ask, validation: undefined, membersEnumerated: 2, now: () => 0, onProgress,
  });

  it.each(['graded', 'shapeless', 'throws'])('re-derives %s\'s RESOURCE_CHECK_BROKEN, check and reason', (name) => {
    const completed = run().issues.filter((issue) => issue.check === name);
    const seen: ProgressEntry[] = [];
    const stall = new Error('killed while the last check hangs');
    expect(() => run((entry) => {
      seen.push(entry);
      if (entry.kind === 'start' && entry.name === 'hangs') throw stall;
    })).toThrow(stall);
    // Through the log reader, which drops a line its schema does not declare.
    const logged = parseProgressLog(`${seen.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

    const rebuilt = killed([POPULATION, ...logged]).issues.filter((issue) => issue.check === name);

    expect(completed.map((issue) => issue.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN']);
    expect(rebuilt).toStrictEqual(completed);
  });
});
