/**
 * `vat resources check`'s three pure pieces: the document it emits, the loop
 * that runs the declared checks, and the guard on `--check <name>`.
 *
 * Exported for this reason and no other — the command itself spawns a crawl,
 * opens a database and calls `process.exit`, so a system test can prove it runs
 * but is a poor place to pin field names, a loop's completeness, or the exact
 * wording an operator is shown. These take a fake `ask` and touch no disk.
 *
 * ## What the system suite could not see, and why these exist
 *
 * Every one of the six spawned cases declares ONE check (the `--check` case
 * declares two and filters to one, which is the same thing to the loop). So
 * `checksRun` was never observed above 1, and a `break` at the end of
 * `runChecks` would have left the whole suite green. The two-check cases below
 * are the mutation guard for that.
 *
 * ## Why a fake clock rather than a real one
 *
 * The per-rule costs are the point of the `checks` list, and a real clock can
 * only be asserted against loosely — `toBeGreaterThanOrEqual(0)` passes on a
 * timer that never started. {@link fakeClock} advances a known amount per
 * READING, so a duration is an exact value and "the population's cost leaked
 * into a rule's" is a red rather than a shrug.
 */

import {
  bindBuiltinChecks,
  BUILTIN_CHECK_NAMES,
  type BoundBuiltinCheck,
} from '@vibe-agent-toolkit/resources';
import { describe, expect, it, vi } from 'vitest';

import type { ProgressEntry } from '../../src/commands/resources/check-progress.js';
import { CHECK_REPORT_SCHEMA, type CheckReport } from '../../src/commands/resources/check-schema.js';
import {
  buildCheckOutputData,
  requireKnownCheck,
  runProjectChecks,
  warnUndeclaredOverrides,
  type CheckCost,
  type CheckPayloadInput,
  type PopulatedRun,
} from '../../src/commands/resources/check.js';
import { createLogger, type Logger } from '../../src/utils/logger.js';
import type { AskProjection } from '../../src/utils/projection-query.js';
import { NO_COLUMNS } from '../helpers/no-columns.js';
import { reportData } from '../report-envelope.js';

/**
 * A logger that captures what reached stderr, and nothing else.
 *
 * Module scope rather than inside its `describe`: a test-scoped helper is a
 * lint error here (`local/no-test-scoped-functions`, SonarQube S1515).
 *
 * @returns The logger to pass, and the array its warnings land in
 */
function spyLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const logger = {
    ...createLogger({ debug: false }),
    warn: (message: string) => warnings.push(message),
  } as unknown as Logger;
  return { logger, warnings };
}

/**
 * No default set, stated explicitly.
 *
 * 🔑 Every case about the DECLARED loop passes this rather than omitting the
 * argument, and `runProjectChecks` has no default for it. "The defaults belong
 * to the pipeline" is only a property of the code if the pipeline is the thing
 * that supplies them — a function that filled them in when the caller said
 * nothing would make the invariant a matter of who remembered.
 */
const NO_BUILTINS: readonly BoundBuiltinCheck[] = [];

/** A default-set name the `--check` guard cases use, chosen to collide with nothing shipped. */
const FAKE_BUILTIN_NAME = 'a-default-rule';
const FAKE_BUILTIN_NAMES: readonly string[] = [FAKE_BUILTIN_NAME];

/** The SHIPPED built-in these cases bind, named once so a rename is one edit. */
const INERT_CHECK_NAME = 'claude-rule-glob-inert';
/** The second built-in; over {@link INERT_PROJECTION} it runs and finds nothing. */
const FRONTMATTER_CHECK_NAME = 'claude-rule-frontmatter-invalid';
/** The third; over {@link INERT_PROJECTION} it runs and finds nothing either. */
const LINK_CHECK_NAME = 'claude-rule-link-unchecked';
/** The rules file the inert pattern below is declared in. */
const RULES_FILE = '.claude/rules/demo.md';

/**
 * A projection carrying exactly ONE dead `paths:` glob.
 *
 * 🔑 Rows, not a tree. The producer for `claude_rule_patterns` lands separately,
 * so a fixture repository would give this suite an empty table — and an empty
 * table passes on a predicate that does nothing, which is the whole
 * indistinguishable-fixture class. The row model is the contract both halves are
 * written against, and it is what a case can state.
 */
const INERT_PROJECTION = {
  claudeRulePatterns: [{
    resourceId: 'res-rules',
    ordinal: 0,
    pattern: 'gone/**',
    literalPrefix: 'gone',
    witnessPath: null,
    status: 'inert' as const,
  }],
  resourceRealizations: [{ resourceId: 'res-rules', path: RULES_FILE, contentKey: null }],
  resourceTags: [],
  blobs: [],
  // The third built-in reads this table; empty is the healthy tree, and the
  // case above is about the inert glob rather than about links.
  realizationConditions: [],
};

/**
 * A built-in predicate with a bug in it.
 *
 * Module scope because a test-scoped function is a lint error here
 * (`local/no-test-scoped-functions`, SonarQube S1515).
 *
 * @throws Always
 */
function EXPLODING_PREDICATE(): never {
  throw new Error('predicate bug');
}

/** The two check keys the loop cases use, and the codes their findings carry. */
const FIRST = 'no-markdown';
const SECOND = 'no-orphans';
const FIRST_SQL = 'SELECT path FROM a';
const SECOND_SQL = 'SELECT path FROM b';
const FIRST_CODE = `CUSTOM:${FIRST}`;
const SECOND_CODE = `CUSTOM:${SECOND}`;

/** Two checks that both select a violating row, so the loop must complete. */
const TWO_VIOLATED = {
  [FIRST]: { description: 'No markdown allowed', sql: FIRST_SQL },
  [SECOND]: { description: 'No orphan skills', sql: SECOND_SQL },
} as const;

/** One check whose statement names a column the projection does not have. */
const BROKEN_CHECK = {
  broken: { description: 'names a dead column', sql: 'SELECT contentHash FROM blobs' },
} as const;

/**
 * A corpus that is not empty — the state every case here assumes unless it is
 * asserting something about emptiness.
 *
 * Named rather than repeated as a literal: `membersEnumerated` is now an input
 * to every call, and a bare number at each site reads as data the case cares
 * about when in almost all of them it is only "not zero".
 */
const POPULATED = 12;

/** An `ask` that answers every statement with one violating row. */
const ASK_ONE_ROW: AskProjection = (sql) => [{ path: 'docs/a.md', sql }];

/**
 * How many rows each declared statement selects: NON-ZERO, and different from
 * each other.
 *
 * 🚨 **Both of those properties are load-bearing, and their absence was a blind
 * spot.** Every case that reached a published `rows` used to answer with
 * `ASK_NO_ROWS` or a hand-built cost record, so every expected count was `0` —
 * and a reviewer who replaced the published value with the literal `0` got the
 * whole file green. Nothing proved the count came from the statement at all.
 * Unequal counts add the second half: a payload that paired each rule with
 * ANOTHER rule's count also has to red.
 */
const ROWS_BY_SQL: Readonly<Record<string, number>> = {
  [FIRST_SQL]: 3,
  [SECOND_SQL]: 7,
};

/**
 * An `ask` that answers each statement with its own row count from
 * {@link ROWS_BY_SQL}.
 *
 * Refuses a statement it was not told about rather than answering zero: a
 * silent `0` here would restore exactly the blindness this fake exists to close.
 *
 * @param sql - The statement the loop is running
 * @returns That statement's violating rows
 */
const ASK_DISTINCT_ROWS: AskProjection = (sql) => {
  const count = ROWS_BY_SQL[sql];
  if (count === undefined) throw new Error(`This fake declares no row count for: ${sql}`);
  return Array.from({ length: count }, (_unused, index) => ({ path: `docs/${index}.md` }));
};

/**
 * An `ask` that answers every statement with no rows — a clean pass over a
 * populated corpus, and also what an EMPTY corpus looks like to a check.
 *
 * 🪤 That the two are indistinguishable at this seam is the whole defect: the
 * size of the population has to be told, because no answer can reveal it.
 */
const ASK_NO_ROWS: AskProjection = () => [];

/** An `ask` that fails the way a renamed projection column fails. */
const ASK_BROKEN: AskProjection = () => {
  throw new Error('no such column: contentHash');
};

/**
 * A clock that advances a fixed amount on every READING.
 *
 * The loop reads it twice per check — once before the statement and once after
 * — so every check's measured duration is exactly `stepMs`, whatever order the
 * checks run in and however many precede it. That makes a duration assertable
 * as an equality rather than as a range, which is what lets the "the population
 * was charged to a rule" mutation go red.
 *
 * @param stepMs - How far the clock moves per reading
 * @returns The clock
 */
function fakeClock(stepMs: number): () => number {
  let reading = 0;
  return () => {
    const at = reading;
    reading += stepMs;
    return at;
  };
}

/**
 * The smallest array length this runtime REFUSES to spread into an argument
 * list, found by doubling.
 *
 * 🪤 **Measured, never hardcoded, because the limit is not a constant.** It is
 * whatever fits in the REMAINING stack, so it moves with the stack the code is
 * running on: a plain `node -e` on the main thread throws at about 125,000,
 * while this unit suite runs in a worker thread with a larger stack and does not
 * throw until 800,000. A literal picked from the first of those numbers is a
 * test that passes on the BROKEN code here — which is how this guard was nearly
 * written, and exactly the vacuous-guard class the defect it covers belongs to.
 *
 * Returning the first FAILING length rather than the last passing one is what
 * makes the case above red on a spread: the real call sits a few frames deeper
 * than this probe, so it has less stack, not more.
 *
 * @returns A length this runtime cannot spread
 * @throws When no length up to 16M fails, which would mean the case above is
 *   asserting nothing and must be rethought rather than quietly skipped
 */
function firstUnspreadableLength(): number {
  for (let length = 100_000; length <= 16_000_000; length *= 2) {
    const sink: number[] = [];
    try {
      sink.push(...Array.from<number>({ length }));
    } catch (error) {
      // The runtime refuses a spread this wide with a RangeError (argument
      // count, or the stack). Anything else is not the limit being probed.
      if (!(error instanceof RangeError)) throw error;
      return length;
    }
    // Read, so the probe is a real spread of a real array and not something a
    // compiler or a linter is free to treat as dead.
    if (sink.length !== length) throw new Error('The probe did not spread what it built.');
  }

  throw new Error(
    'No array length up to 16,000,000 exceeded this runtime\'s argument limit, so the'
    + ' huge-result-set case cannot distinguish a spread from an append. Rewrite it'
    + ' rather than deleting it.',
  );
}

/**
 * `count` cost records, for a payload case whose subject is the DENOMINATOR
 * rather than any one rule's price.
 *
 * @param count - How many checks the run should look like it executed
 * @returns One trivial record each
 */
function costsOf(count: number): CheckCost[] {
  return Array.from({ length: count }, (_unused, index) => ({
    name: `check-${index}`,
    durationMs: 1,
    // 🪤 Not `rows: 0`. These records exist for the DENOMINATOR cases, which do
    // not read the count — and a file in which every expected count is zero is
    // a file that cannot tell a published count from a hardcoded one.
    rows: index + 1,
  }));
}

/** Findings, minus the provenance the payload builder also wants. */
function payloadInput(
  overrides: Partial<Omit<CheckPayloadInput, 'populated'> & PopulatedRun> = {},
): CheckPayloadInput {
  // 🪤 Flat overrides, nested output: the cases below vary one population field
  // at a time, and the builder takes the population as ONE all-or-nothing value.
  const { issues = [], costs = [], root = '/corpus', durationMs = 5, ...population } = overrides;
  return { issues, costs, root, durationMs, populated: { ...populatedDefaults(), ...population } };
}

/** A completed population, for every case that is not about the population. */
function populatedDefaults(): PopulatedRun {
  return {
    population: 'derived',
    lensPopulation: 'none',
    // Non-zero, for the same reason `membersEnumerated` is: a case that sets it
    // to something else is visibly asserting about the population's cost rather
    // than inheriting a placeholder.
    populationMs: 40,
    // Required by `ProjectionProvenance`; omitted, `lensSecs` published as NaN
    // — which the schema assertion below is what caught.
    lensMs: 3,
    // NON-EMPTY on purpose, and paired with the non-zero `lensMs` above: an
    // empty list means "no declared statement named a derived relation", which
    // is a real state a case should have to ASK for rather than inherit.
    lensesEvaluated: ['authored-link'],
    maps: {}, reduces: {},
    // A NON-ZERO default on purpose: every case that does not care about the
    // corpus is a case that ran over one, so a case that sets this to 0 is
    // visibly asserting something about emptiness rather than inheriting it.
    membersEnumerated: 12,
  };
}

/**
 * Run the loop with a fake clock, on the checks and answers a case cares about.
 *
 * Every cost case needs the same four uninteresting arguments; naming them once
 * keeps what each case is actually varying visible, and keeps the file under the
 * duplication gate.
 *
 * @param options - The run
 * @param options.checks - The declared checks
 * @param options.ask - How the projection answers
 * @param options.only - A `--check` filter, or undefined for all
 * @param options.stepMs - How far the fake clock moves per reading
 * @returns Whatever the loop returned
 */
function runWithClock(options: {
  checks: Parameters<typeof runProjectChecks>[0]['checks'];
  ask: AskProjection;
  only?: string;
  stepMs?: number;
  /** The default set, when a case is about one. Omitted means `[]`, never "the shipped ones". */
  builtins?: readonly BoundBuiltinCheck[];
}): ReturnType<typeof runProjectChecks> {
  return runProjectChecks({
    warn: () => undefined,
    columnsOf: NO_COLUMNS,
    filesReadFor: () => undefined,
    builtins: options.builtins ?? NO_BUILTINS,
    checks: options.checks,
    only: options.only === undefined ? undefined : [options.only],
    ask: options.ask,
    validation: undefined,
    membersEnumerated: POPULATED,
    now: fakeClock(options.stepMs ?? 1),
  });
}

/** One entry of the document's `checks` list, as a reader sees it. */
type PublishedCheck = {
  name: string;
  durationSecs: number;
  rows?: number;
  broken?: true;
  builtin?: true;
};

/** One entry of the document's `findings` list, as a reader sees it. */
type PublishedIssue = { code: string; severity: string; message: string; location?: string };

/**
 * The document's findings, narrowed to what a reader actually gets.
 *
 * @param payload - A built document
 * @returns Its `findings` list
 */
function publishedIssues(payload: CheckReport): PublishedIssue[] {
  return payload.findings as PublishedIssue[];
}

/**
 * The `checks` list of the document built from a real run of the loop.
 *
 * Deliberately goes loop → payload rather than hand-feeding cost records: the
 * two numbers that must agree (`checksRun` and the length of this list) can only
 * be shown to agree on output the loop actually produced.
 *
 * @param options - Passed through to {@link runWithClock}
 * @returns The document, and its `checks` list already narrowed
 */
function documentFor(options: Parameters<typeof runWithClock>[0]): {
  payload: CheckReport;
  checks: PublishedCheck[];
} {
  const { issues, costs } = runWithClock(options);
  const payload = buildCheckOutputData(payloadInput({ issues, costs }));
  return { payload, checks: reportData(payload).checks as PublishedCheck[] };
}

describe('buildCheckOutputData — the published schema', () => {
  it('builds a document its own published schema accepts', () => {
    // The Zod object matches what the command WRITES — the drift test only
    // proves the JSON file matches the Zod object.
    // 🪤 `{}`, not `[]`. It was `[]` — an empty ARRAY where the loop wants a
    // map of declared checks — and nothing caught it: `packages/cli/tsconfig.json`
    // includes `src/**/*` only, so no test file in this package is ever
    // typechecked, and vitest transpiles without checking. The case still ran
    // (an empty array has no entries either), which is what kept it quiet.
    const { payload } = documentFor({ checks: {}, ask: ASK_NO_ROWS });
    const parsed = CHECK_REPORT_SCHEMA.safeParse(payload);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });
});

describe('runProjectChecks — the loop', () => {
  it('runs EVERY declared check, not just the first', () => {
    // 🔑 The `break` mutation guard. Insert `break` at the end of the loop in
    // `runChecks` and this is the test that reds: one cost record survives and
    // `no-orphans` vanishes. Nothing in the spawned system suite could tell,
    // because no spawned case ever ran two checks.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_ONE_ROW,
      validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs).toHaveLength(2);
    expect(issues.map((i) => i.code)).toStrictEqual([FIRST_CODE, SECOND_CODE]);
  });

  it('asks the projection once per check, with that check\'s own statement', () => {
    // The denominator's other half: two cost records from a loop that ran one
    // statement twice would be a lie the count could not expose.
    const ask = vi.fn<AskProjection>(() => []);

    const { costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask, validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs).toHaveLength(2);
    expect(ask.mock.calls.map(([sql]) => sql)).toStrictEqual([FIRST_SQL, SECOND_SQL]);
  });

  it('runs only the named check under `only`, and counts only that one', () => {
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: [SECOND], ask: ASK_ONE_ROW, validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs).toHaveLength(1);
    expect(issues.map((i) => i.code)).toStrictEqual([SECOND_CODE]);
  });

  it('runs every check named under `only`, once each and no other, in the order of a full run', () => {
    const { costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: { ...TWO_VIOLATED, third: { description: 'third', sql: FIRST_SQL } }, only: [SECOND, FIRST, SECOND], ask: ASK_ONE_ROW, validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs.map(({ name }) => name)).toStrictEqual([FIRST, SECOND]);
  });

  it('reports a broken check as a finding, never as a skip', () => {
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: BROKEN_CHECK,
      only: undefined,
      ask: ASK_BROKEN,
      validation: undefined,
      membersEnumerated: POPULATED,
    });

    // It RAN — the count must not pretend otherwise — and it produced an error.
    expect(costs).toHaveLength(1);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('error');
    // Names WHICH check, and WHY, or the operator has a red build and no lead.
    expect(issues[0]?.message).toContain('broken');
    expect(issues[0]?.message).toContain('no such column: contentHash');
  });

  it('keeps going after a broken check, so one bad statement cannot hide the rest', () => {
    let calls = 0;
    const ask: AskProjection = (sql) => {
      calls += 1;
      if (calls === 1) throw new Error('no such table: a');
      return [{ path: 'docs/b.md', sql }];
    };

    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask, validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs).toHaveLength(2);
    expect(issues.map((i) => i.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN', SECOND_CODE]);
  });
});

/**
 * The per-rule price, which is the whole reason a cost record exists.
 *
 * A SQL surface is an unbounded cost: a project can declare a rule that scans
 * every row of every table, and until this list shipped the document said only
 * how long the WHOLE run took. "Which rule is expensive" was unanswerable
 * without editing the config and re-running, one check at a time.
 */
describe('runProjectChecks — what each rule cost', () => {
  it('measures each statement on the injected clock, exactly', () => {
    // 🔑 Exact, not a range. Swap `performance.now()` for a constant, drop the
    // second reading, or measure the wrong span and this reds — where
    // `toBeGreaterThanOrEqual(0)` would pass on a timer that never started.
    const { costs } = runWithClock({ checks: TWO_VIOLATED, ask: ASK_ONE_ROW, stepMs: 7 });

    expect(costs.map((cost) => cost.name)).toStrictEqual([FIRST, SECOND]);
    // Two readings per check, `stepMs` apart, so BOTH are 7 — a second check
    // whose duration came out 21 would mean the span started at the run.
    expect(costs.map((cost) => cost.durationMs)).toStrictEqual([7, 7]);
  });

  it('counts the rows EACH statement selected, and 0 is a count', () => {
    // 🔑 Two checks whose statements return different, non-zero counts, so this
    // reds on a hardcoded count AND on a count paired with the wrong rule —
    // neither of which the all-zero cases this replaced could see.
    const { costs } = runWithClock({ checks: TWO_VIOLATED, ask: ASK_DISTINCT_ROWS });

    expect(costs.map((cost) => [cost.name, cost.rows]))
      .toStrictEqual([[FIRST, ROWS_BY_SQL[FIRST_SQL]], [SECOND, ROWS_BY_SQL[SECOND_SQL]]]);
    // A rule that selected nothing still has a price and still ran. `rows: 0`
    // says "asked, found nothing"; an absent key would say "did not complete",
    // which is a different and much worse fact.
    expect(runWithClock({ checks: BROKEN_CHECK, ask: ASK_NO_ROWS }).costs[0]?.rows).toBe(0);
  });

  it('turns a huge result set into findings, never into a "could not run" report', () => {
    // 🔑 Reachable, not theoretical. The loop used to do `issues.push(...rows)`,
    // which spreads an array into an ARGUMENT LIST and throws `RangeError:
    // Maximum call stack size exceeded` once the array is long enough. That
    // throw landed in the `catch` written for a statement that would not
    // COMPILE, so a rule that ran perfectly and selected a lot of rows was
    // reported as `broken: true` — "could not run, so it is asserting nothing" —
    // which is false, and sends the operator to read the SQL instead of the
    // corpus. The sizes are not hypothetical: VAT's own `blob_references` table
    // holds 29,645 rows today, and `SELECT * FROM blob_references` on a repo a
    // few times this one's size crosses the limit on the main thread.
    const rowCount = firstUnspreadableLength();
    // Every row is the SAME object, so a million of them cost one allocation:
    // nothing here reads a row twice or mutates one, and the subject is the
    // COUNT.
    const row = { path: 'docs/a.md' };
    const askHuge: AskProjection = () => Array.from({ length: rowCount }, () => row);

    const { issues, costs } = runWithClock({ checks: BROKEN_CHECK, ask: askHuge });

    // A real price and a real row count — NOT `broken`, and not an absent count.
    expect(costs).toStrictEqual([{ name: 'broken', durationMs: 1, rows: rowCount }]);
    expect(issues).toHaveLength(rowCount);
    expect(issues.filter((issue) => issue.code === 'RESOURCE_CHECK_BROKEN')).toStrictEqual([]);
    // Its subject is a result set too wide to spread, so its cost is that many findings built and
    // resolved: ~3-8 s typical on CI's runners, past the 15 s default once on a loaded one. The budget is
    // the case's size, not a margin over a slow path; a regression shows as the file's duration.
  }, 60_000);

  it('marks a check that threw as broken, with NO row count at all', () => {
    // 🪤 `rows: 0` on a statement that never returned would read as a clean
    // pass. The key is absent, and `broken` is what is there instead.
    const { issues, costs } = runWithClock({ checks: BROKEN_CHECK, ask: ASK_BROKEN, stepMs: 3 });

    expect(costs).toStrictEqual([{ name: 'broken', durationMs: 3, broken: true }]);
    expect(Object.hasOwn(costs[0] ?? {}, 'rows')).toBe(false);
    // The finding is unchanged — the cost record is an addition, not a swap.
    expect(issues.map((issue) => issue.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN']);
  });

  it('records one entry per check that RAN, so a --check filter shrinks the list', () => {
    expect(runWithClock({ checks: TWO_VIOLATED, ask: ASK_ONE_ROW, only: SECOND }).costs)
      .toStrictEqual([{ name: SECOND, durationMs: 1, rows: 1 }]);
    expect(runWithClock({ checks: {}, ask: ASK_NO_ROWS }).costs).toStrictEqual([]);
  });
});

/**
 * The property the whole verb rests on, and the one that fixing the config
 * schema put at risk.
 *
 * A check's severity override is about how bad a VIOLATION is. It says nothing
 * about how bad it is that the check cannot run — and while both wore the code
 * `CUSTOM:<name>`, one config line answered both questions.
 */
describe('a check severity override does not silence a BROKEN check', () => {
  it('still reports the breakage at error when the check is set to ignore', () => {
    // 🔑 Revert the separate code (put `customCheckCode(name)` back on the
    // broken finding) and this reds: `resolveFindings` drops it and the
    // command exits 0 over a check that asserted nothing.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: BROKEN_CHECK,
      only: undefined,
      ask: ASK_BROKEN,
      validation: { severity: { 'CUSTOM:broken': 'ignore' } },
      membersEnumerated: POPULATED,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(issues[0]?.severity).toBe('error');
    // And the document derived from it fails the run.
    expect(buildCheckOutputData(payloadInput({ issues, costs })).summary.errors).toBeGreaterThan(0);
  });

  it('still reports it at error when the check is merely DEMOTED to warning', () => {
    // The quieter half of the same defect. `warning` does not drop the finding,
    // it drops it below the exit threshold — so the gate returns 0 and the
    // document says `status: warning` over a check that ran nothing.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: BROKEN_CHECK,
      only: undefined,
      ask: ASK_BROKEN,
      validation: { severity: { 'CUSTOM:broken': 'warning' } },
      membersEnumerated: POPULATED,
    });

    expect(issues[0]?.severity).toBe('error');
    expect(buildCheckOutputData(payloadInput({ issues, costs })).summary.errors).toBeGreaterThan(0);
  });

  it('still applies the override to the check\'s own VIOLATIONS', () => {
    // The other direction, or the guard above would be satisfied by a fix that
    // simply stopped honouring overrides — which is a documented feature.
    const { issues } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: { soft: { description: 'prefer no markdown', sql: 'SELECT path FROM a' } },
      only: undefined,
      ask: ASK_ONE_ROW,
      validation: { severity: { 'CUSTOM:soft': 'ignore' } },
      membersEnumerated: POPULATED,
    });

    expect(issues).toStrictEqual([]);
  });
});

describe('requireKnownCheck — an unknown --check name', () => {
  it('throws, rather than filtering everything out and reporting success', () => {
    // 🔑 `--check orphan-skills` WAS the example in our own help text, naming a
    // check no shipped project declares. Rename or delete a check and the old code filtered every
    // declared check away, ran nothing, and exited 0 with `issues: []` — a CI
    // step that passes forever while asserting nothing.
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, ['orphan-skills'])).toThrow(/orphan-skills/);
  });

  it('names the checks that ARE declared, so the operator sees the typo', () => {
    // A refusal that does not name the valid set makes the operator go read the
    // config to find out what they meant to type.
    let message = '';
    try {
      requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, ['no-markdow']);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('no-markdow');
    expect(message).toContain(FIRST);
    expect(message).toContain(SECOND);
  });

  it('refuses the run for one unknown name among known ones, and names each unknown one', () => {
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, [SECOND, 'nope', 'gone'])).toThrow(/^No checks named "nope", "gone" exist\. /);
  });

  it('says the project declares none, when it declares none', () => {
    // Otherwise the refusal reads "did you mean: (nothing)" and the operator
    // hunts a typo that is not there.
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, {}, ['anything'])).toThrow(/resources\.checks/);
  });

  it('permits a declared name, and permits no --check at all', () => {
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, [SECOND])).not.toThrow();
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, undefined)).not.toThrow();
  });

  it('permits a BUILT-IN name, which no config declares', () => {
    // 🔑 `--check` takes a RULE, and which set VAT got it from is not something
    // the operator should have to know. A guard that only consulted the config
    // would refuse the very checks that run when there is no config at all.
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, {}, [FAKE_BUILTIN_NAME])).not.toThrow();
    // And the refusal for a near-miss names the built-in set, or the operator
    // goes hunting a declaration that was never going to be there.
    let message = '';
    try {
      requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, [`${FAKE_BUILTIN_NAME}s`]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(FAKE_BUILTIN_NAME);
    expect(message).toContain(FIRST);
  });

  it('names the SHIPPED built-ins, so the guard and the runner agree', () => {
    // ⭐ The control on the fake above: the production call site passes
    // `BUILTIN_CHECK_NAMES`, and a guard proven only against a fixture would
    // pass while `--check claude-rule-glob-inert` exited 2.
    for (const name of BUILTIN_CHECK_NAMES) {
      expect(() => requireKnownCheck(BUILTIN_CHECK_NAMES, {}, [name])).not.toThrow();
    }
    expect(BUILTIN_CHECK_NAMES.length).toBeGreaterThan(0);
  });

  it('does not treat an inherited Object property as a declared check', () => {
    // 🪤 `only in checks` would accept `--check toString` and run nothing, which
    // is exactly the silent green this guard exists to close.
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, ['toString'])).toThrow(/toString/);
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, ['__proto__'])).toThrow();
  });
});

/**
 * The MIRROR of the block above, on the config surface instead of the flag.
 *
 * `--check nope` was a silent green until `requireKnownCheck` closed it. A
 * `validation.severity` entry keyed `CUSTOM:<name>` for an undeclared check is
 * the same shape one surface over: the schema validates the key's SHAPE and
 * cannot see `resources.checks`, so it parses, overrides nothing, and says
 * nothing. Warned rather than refused — see `warnUndeclaredOverrides` for why
 * the asymmetry with the flag is deliberate.
 */
describe('warnUndeclaredOverrides — a severity override that overrides nothing', () => {
  it('warns when a CUSTOM: override names a check the project does not declare', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, { severity: { 'CUSTOM:renamed-away': 'ignore' } }, logger);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('CUSTOM:renamed-away');
  });

  it('names the checks that ARE declared, so the operator sees the typo', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, { severity: { 'CUSTOM:no-markdow': 'ignore' } }, logger);

    expect(warnings[0]).toContain(FIRST);
    expect(warnings[0]).toContain(SECOND);
  });

  it('says nothing when every CUSTOM: override names a declared check', () => {
    // ⭐ The control. Without it this suite would pass on a function that warns
    // unconditionally, which is worse than one that never warns — an adopter
    // learns to skip the line.
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, { severity: { [`CUSTOM:${FIRST}`]: 'ignore' } }, logger);

    expect(warnings).toStrictEqual([]);
  });

  it('says nothing about REGISTRY codes, which the schema enum already refuses', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, { severity: { LINK_BROKEN_FILE: 'ignore' } }, logger);

    expect(warnings).toStrictEqual([]);
  });

  it('says nothing when there are no overrides at all', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, undefined, logger);
    warnUndeclaredOverrides(TWO_VIOLATED, {}, logger);

    expect(warnings).toStrictEqual([]);
  });

  it('reports every stale override at once, not just the first', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(
      TWO_VIOLATED,
      { severity: { 'CUSTOM:gone-a': 'ignore', 'CUSTOM:gone-b': 'warning' } },
      logger,
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('CUSTOM:gone-a');
    expect(warnings[0]).toContain('CUSTOM:gone-b');
  });

  it('permits a BUILT-IN name, which no config declares', () => {
    // 🔑 `--check` takes a RULE, and which set VAT got it from is not something
    // the operator should have to know. A guard that only consulted the config
    // would refuse the very checks that run when there is no config at all.
    expect(() => requireKnownCheck(FAKE_BUILTIN_NAMES, {}, [FAKE_BUILTIN_NAME])).not.toThrow();
    // And the refusal for a near-miss names the built-in set, or the operator
    // goes hunting a declaration that was never going to be there.
    let message = '';
    try {
      requireKnownCheck(FAKE_BUILTIN_NAMES, TWO_VIOLATED, [`${FAKE_BUILTIN_NAME}s`]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(FAKE_BUILTIN_NAME);
    expect(message).toContain(FIRST);
  });

  it('names the SHIPPED built-ins, so the guard and the runner agree', () => {
    // ⭐ The control on the fake above: the production call site passes
    // `BUILTIN_CHECK_NAMES`, and a guard proven only against a fixture would
    // pass while `--check claude-rule-glob-inert` exited 2.
    for (const name of BUILTIN_CHECK_NAMES) {
      expect(() => requireKnownCheck(BUILTIN_CHECK_NAMES, {}, [name])).not.toThrow();
    }
    expect(BUILTIN_CHECK_NAMES.length).toBeGreaterThan(0);
  });

  it('does not treat an inherited Object property as a declared check', () => {
    // 🪤 Same trap as the flag guard: `in` walks the prototype chain, so
    // `CUSTOM:toString` would look declared and stay silent.
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides(TWO_VIOLATED, { severity: { 'CUSTOM:toString': 'ignore' } }, logger);

    expect(warnings[0]).toContain('CUSTOM:toString');
  });

  it('says the project declares none, when it declares none', () => {
    const { logger, warnings } = spyLogger();

    warnUndeclaredOverrides({}, { severity: { 'CUSTOM:anything': 'ignore' } }, logger);

    expect(warnings[0]).toContain('No checks are declared at all');
  });
});

describe('the check payload', () => {
  it('publishes checksRun as the denominator, above one', () => {
    // The field the docstring calls load-bearing, at a value the system suite
    // never produced. Zero findings from two checks and zero findings from NO
    // checks are the same document without it.
    const ran = buildCheckOutputData(payloadInput({ costs: costsOf(2) }));
    const none = buildCheckOutputData(payloadInput({ costs: [] }));

    expect(reportData(ran).checksRun).toBe(2);
    expect(reportData(none).checksRun).toBe(0);
    expect(ran.status).toBe('ok');
    // Two documents that differ ONLY in the denominator. Drop the field and
    // these become equal, which is the ambiguity it exists to remove.
    expect(ran).not.toStrictEqual(none);
  });

  it('reports where the lens population came from, separately from the resources population', () => {
    const lens = (lensPopulation: PopulatedRun['lensPopulation']): unknown =>
      reportData(buildCheckOutputData(payloadInput({ population: 'store', lensPopulation }))).lensPopulation;

    expect(lens('store')).toBe('store');
    expect(lens('derived')).toBe('derived');
    expect(lens('none')).toBe('none');
  });

  it('reports where the population came from, which is the only cache tell', () => {
    expect(reportData(buildCheckOutputData(payloadInput({ population: 'store' }))).population)
      .toBe('store');
    expect(reportData(buildCheckOutputData(payloadInput({ population: 'derived' }))).population)
      .toBe('derived');
  });

  it('renders each finding as code, severity, message and an optional path', () => {
    const payload = buildCheckOutputData(payloadInput({
      costs: costsOf(1),
      issues: [
        { code: 'CUSTOM:a', severity: 'error', message: 'bad', location: 'docs/a.md' },
        { code: 'CUSTOM:b', severity: 'warning', message: 'meh' },
      ],
    }));

    expect(payload.findings).toStrictEqual([
      { code: 'CUSTOM:a', severity: 'error', message: 'bad', location: 'docs/a.md' },
      // 🪤 The key is ABSENT, not `location: undefined`. An aggregate check has
      // no file to name, and a `location: null` in YAML would read as one it
      // could not resolve.
      { code: 'CUSTOM:b', severity: 'warning', message: 'meh' },
    ]);
    expect(payload.status).toBe('findings');
    expect(payload.summary).toStrictEqual({ errors: 1, warnings: 1, info: 0 });
  });

  it('leaves an already-relative location alone', () => {
    // 🪤 Every other payload builder re-bases its paths; this one must not.
    // These arrive project-relative from a projection column, and resolving them
    // against the root again would silently corrupt them.
    const payload = buildCheckOutputData(payloadInput({
      root: '/corpus',
      costs: costsOf(1),
      issues: [{ code: 'CUSTOM:a', severity: 'error', message: 'bad', location: 'docs/a.md' }],
    }));

    const [issue] = payload.findings;
    expect(issue?.location).toBe('docs/a.md');
  });

  it('reports ok with the run duration when nothing was found', () => {
    const payload = buildCheckOutputData(payloadInput({ costs: costsOf(3), durationMs: 1500 }));

    expect(payload.status).toBe('ok');
    expect(reportData(payload).root).toBe('/corpus');
    expect(payload.summary).toStrictEqual({ errors: 0, warnings: 0, info: 0 });
    expect(payload.durationMs).toBe(1500);
  });
});

/**
 * Publishing what the run SPENT, and on which rule.
 *
 * Jeff's framing: a SQL surface is an unbounded cost black box, and you cannot
 * bound what you cannot attribute. `durationSecs` alone attributes nothing — a
 * ten-second run is a slow rule, a slow population, or twenty cheap rules, and
 * the document could not tell them apart.
 */
describe('the check payload publishes what each rule cost', () => {
  it('lists one entry per check, with its own name, duration and row count', () => {
    const { checks } = documentFor({
      checks: TWO_VIOLATED, ask: ASK_DISTINCT_ROWS, stepMs: 400,
    });

    // 🔑 The counts are the statements' OWN, and they differ. Publish a literal
    // `rows: 0` and this reds; publish each rule beside another rule's count and
    // it reds too. Both mutations used to leave the whole file green, because
    // every case that reached this field expected the same value: zero.
    // 3 significant figures, so a sub-millisecond rule does NOT round to zero.
    expect(checks).toStrictEqual([
      { name: FIRST, durationSecs: 0.4, rows: ROWS_BY_SQL[FIRST_SQL] },
      { name: SECOND, durationSecs: 0.4, rows: ROWS_BY_SQL[SECOND_SQL] },
    ]);
  });

  it('keeps a sub-millisecond rule visible rather than rounding it to zero', () => {
    // 🔑 The reason this is not `Date.now()`. Rules here are routinely faster
    // than a millisecond; a 1 ms-granularity clock reports every one of them as
    // 0 and the whole attribution says nothing.
    const { checks } = documentFor({ checks: BROKEN_CHECK, ask: ASK_NO_ROWS, stepMs: 0.4 });

    // 5e-11 window, so a rounded-to-`0` duration still reds — that IS the assertion.
    expect(checks[0]?.durationSecs).toBeCloseTo(0.0004, 10);
  });

  it('publishes broken instead of rows for a check that threw', () => {
    const { checks, payload } = documentFor({ checks: BROKEN_CHECK, ask: ASK_BROKEN, stepMs: 2 });

    expect(checks).toStrictEqual([{ name: 'broken', durationSecs: 0.002, broken: true }]);
    // The run still fails on the finding, which the cost record does not replace.
    expect(payload.summary.errors).toBeGreaterThan(0);
  });

  it('derives checksRun from the very list it publishes, so the two cannot drift', () => {
    // 🔑 Two numbers that must agree are a drift bug waiting to happen. Give
    // `checksRun` a second source — carry it alongside the costs again — and
    // this is the guard that reds when they disagree.
    for (const only of [undefined, SECOND]) {
      const { payload, checks } = documentFor({
        checks: TWO_VIOLATED, ask: ASK_NO_ROWS, ...(only === undefined ? {} : { only }),
      });

      expect(reportData(payload).checksRun).toBe(checks.length);
      expect(checks.map((check) => check.name))
        .toStrictEqual(only === undefined ? [FIRST, SECOND] : [SECOND]);
    }
  });

  it('publishes an empty list and a zero denominator when nothing ran', () => {
    const { payload, checks } = documentFor({ checks: {}, ask: ASK_NO_ROWS });

    expect(checks).toStrictEqual([]);
    expect(reportData(payload).checksRun).toBe(0);
  });

  it('charges the shared population to NOBODY, and publishes it beside them', () => {
    // 🚨 The measurement trap this whole block turns on. The git tracker, the
    // projection build and the load happen ONCE for all N checks. Fold that into
    // each rule's duration and every rule looks expensive and they sum to N×
    // the truth — the same class as the pooled arm this repo reported backwards
    // because its estimate was thread-summed.
    const { issues, costs } = runWithClock({
      checks: TWO_VIOLATED, ask: ASK_NO_ROWS, stepMs: 5,
    });
    const payload = buildCheckOutputData(payloadInput({ issues, costs, populationMs: 1230 }));

    expect(reportData(payload).populationSecs).toBeCloseTo(1.23, 10);
    // Untouched by the population, and not summed with it.
    expect(reportData(payload).checks.map((check) => check.durationSecs))
      .toStrictEqual([0.005, 0.005]);
  });

  it('places each cost beside what it explains', () => {
    // Field order is the whole readability argument: origin then its price,
    // total then its breakdown. A reader who has to scroll to pair them will
    // not pair them.
    const report = buildCheckOutputData(payloadInput({ costs: costsOf(1) }));
    const keys = Object.keys(reportData(report));

    expect(keys.indexOf('populationSecs')).toBe(keys.indexOf('population') + 1);
    expect(keys.indexOf('checks')).toBe(keys.indexOf('checksRun') + 1);
    // The envelope leads: the verdict and its denominator before the command's own data.
    const envelope = Object.keys(report);
    expect(envelope.indexOf('examined')).toBeLessThan(envelope.indexOf('data'));
  });
});

/**
 * The defect this block exists for, reproduced before it was written.
 *
 * A scratch repository whose `.gitignore` was `*`, with two declared checks,
 * produced `checksRun: 2`, `status: success`, exit 0 and empty stderr **over a
 * corpus of zero files.** The rule reported nothing because there was nothing to
 * report on, and no field in the document said so: `checksRun` is the
 * denominator of RULES, never of ROWS, so "4 checks passed over 8,000 files" and
 * "4 checks passed over 0 files" were byte-identical documents.
 *
 * Anything that empties the enumeration turned the whole gate green — a broad
 * `.gitignore`, a shallow or sparse CI checkout, a root that resolved somewhere
 * else, an extent source that enumerated nothing.
 *
 * The precedent is one layer up: `populateAndReport` in `population-wiring.ts`
 * names a tree whose every document was declined as binary rather than letting
 * it populate as empty and report success. That report covers blob refusals
 * only, and never an empty EXTENT.
 */
describe('a corpus of zero members is a failure, not a pass', () => {
  it('fails the run when checks ran over an empty population', () => {
    // 🔑 The reproduced case. Delete the guard and this reds: `issues` is empty,
    // `status` is `success`, and the command exits 0 having asserted nothing.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: undefined,
      membersEnumerated: 0,
    });

    // The checks DID run — the count must not pretend otherwise. They just had
    // nothing to run over, which is the whole finding.
    expect(costs).toHaveLength(2);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe('error');
    expect(buildCheckOutputData(payloadInput({ issues, costs, membersEnumerated: 0 })).summary.errors)
      .toBeGreaterThan(0);
  });

  it('carries the non-overridable run-integrity code, not a check\'s own code', () => {
    // Same reasoning as a broken statement, and the same code: `CUSTOM:<name>`
    // would let `severity: { 'CUSTOM:foo': 'ignore' }` silence "the gate ran
    // over nothing", and `RESOURCE_CHECK_BROKEN` is refused as a severity key by
    // `ValidationConfigSchema` precisely so no config line can reach it.
    const { issues } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: { severity: { [FIRST_CODE]: 'ignore', [SECOND_CODE]: 'ignore' } },
      membersEnumerated: 0,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(issues[0]?.severity).toBe('error');
  });

  it('tells the operator WHAT happened and WHERE to look', () => {
    // "empty population" is not actionable. The count, the consequence, and the
    // three things that actually empty an enumeration are.
    const { issues } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask: ASK_NO_ROWS, validation: undefined,
      membersEnumerated: 0,
    });
    const [message = ''] = issues.map((issue) => issue.message);

    expect(message).toContain('0 members');
    expect(message).toContain('.gitignore');
    // Names the count of checks that consequently asserted nothing, so the
    // operator can see the blast radius without re-reading the config.
    expect(message).toContain('2');
  });

  it('stays silent over a populated corpus, however few findings it produced', () => {
    // 🔑 The over-correction guard. Make the condition fire on a non-empty
    // corpus — drop the `> 0` test, compare the wrong number — and this reds:
    // an ordinary clean run starts reporting an error.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask: ASK_NO_ROWS, validation: undefined,
      membersEnumerated: 1,
    });

    expect(costs).toHaveLength(2);
    expect(issues).toStrictEqual([]);
    expect(buildCheckOutputData(payloadInput({ issues, costs, membersEnumerated: 1 })).status)
      .toBe('ok');
  });

  it('does not double-report when the project declares no checks at all', () => {
    // 🪤 A DIFFERENT condition with its OWN refusal — `noCheckRanFinding`,
    // derived in the payload builder, which says the missing thing is the RULES.
    // A run with neither checks nor corpus must not also emit this one, or the
    // operator gets two reports about one situation and the less specific of the
    // two sends them to inspect a `.gitignore` that is not the problem.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: {}, only: undefined, ask: ASK_NO_ROWS, validation: undefined,
      membersEnumerated: 0,
    });

    expect(costs).toStrictEqual([]);
    expect(issues).toStrictEqual([]);
  });

  it('reports the empty corpus BEFORE the checks\' own findings', () => {
    // A check can still yield rows over an empty extent — an aggregate
    // (`SELECT COUNT(*) … HAVING …`) selects a row whatever the corpus is, which
    // is exactly what the reproduced repository declared. The run-integrity
    // report is the headline; the derived findings are noise until it is fixed.
    const { issues } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask: ASK_ONE_ROW, validation: undefined,
      membersEnumerated: 0,
    });

    expect(issues.map((issue) => issue.code))
      .toStrictEqual(['RESOURCE_CHECK_BROKEN', FIRST_CODE, SECOND_CODE]);
  });
});

/**
 * The same failure class as the empty-corpus block above, one level further out:
 * a run with no RULES rather than no rows.
 *
 * 🚨 **Measured before this was written.** A project with a valid
 * `vibe-agent-toolkit.config.yaml` and no `checks:` block produced
 * `status: success`, `checksRun: 0` and exit 0 — a passing gate document. So
 * deleting the `checks:` block silently DELETED the gate, and the only thing
 * that said otherwise was a stderr warning nothing parses and no CI step reads.
 *
 * 🔑 A gate that checked nothing is indistinguishable from a gate that was
 * removed, and the entire argument for having these gates is that you never let
 * those two look alike. It is the third instance of the shape in this release —
 * `vat claude budget` answered success on a path that matched no working
 * location, and the repo's audit quality gate had a green path over zero parsed
 * findings — so it is closed the way those were rather than a third way.
 *
 * 🪤 Derived in `buildCheckOutputData` itself, NOT assembled by the handler. The
 * builder is where `checksRun` is computed, so "zero checks ran and the status
 * is clean" is unrepresentable by construction: every lane that publishes a
 * document — the completed run, the interrupted run, the supervised child —
 * goes through it, and a fourth lane added later inherits the refusal instead of
 * having to remember it.
 */
describe('a run that ran no checks at all is a failure, not a pass', () => {
  it('fails the document when the denominator is zero', () => {
    // 🔑 The reproduced case, at the seam that decides the exit code. Delete the
    // guard and this reds: `status` is `success` over a project that asserted
    // nothing, which is the same document a project whose gate was deleted
    // produces.
    const payload = buildCheckOutputData(payloadInput({ costs: [] }));

    expect(reportData(payload).checksRun).toBe(0);
    expect(payload.summary.errors).toBeGreaterThan(0);
  });

  it('fails end to end, from a loop that was handed no declared checks', () => {
    // The whole pipeline rather than the builder alone: a config with no
    // `checks:` block reaches `runProjectChecks` as an empty map, which runs
    // nothing and returns no findings of its own to carry the news.
    const { payload, checks } = documentFor({ checks: {}, ask: ASK_NO_ROWS });

    expect(checks).toStrictEqual([]);
    expect(payload.summary.errors).toBeGreaterThan(0);
  });

  it('carries the non-overridable run-integrity code at error', () => {
    // Same claim as a broken statement and as an empty corpus — *these
    // assertions did not execute, so the green means nothing* — so the same
    // code, which `ValidationConfigSchema` refuses as a `severity` key. A
    // sibling code would add a second thing an adopter's CI has to know to look
    // for and say nothing the message does not.
    const [finding] = publishedIssues(buildCheckOutputData(payloadInput({ costs: [] })));

    expect(finding?.code).toBe('RESOURCE_CHECK_BROKEN');
    expect(finding?.severity).toBe('error');
  });

  it('tells the operator that a DELETED checks block reads identically', () => {
    // "no checks ran" is not actionable on its own. The reason it is an error
    // rather than a shrug — a removed gate and a passing gate serialize the same
    // — is the sentence the operator needs, plus where checks are declared.
    const [finding] = publishedIssues(buildCheckOutputData(payloadInput({ costs: [] })));

    expect(finding?.message).toContain('resources.checks');
    expect(finding?.message).toContain('removed');
  });

  it('refuses whatever emptied the run, not only an absent config block', () => {
    // 🔑 The builder cannot see WHY nothing ran, and deliberately does not ask.
    // An absent `checks:` block, a filter that matched nothing (which
    // `requireKnownCheck` refuses earlier, and which must stay refused even
    // if that guard is one day widened), a future `continue` that skips every
    // rule — all reach here as the same document, and every one of them is a
    // gate that asserted nothing over a perfectly healthy corpus.
    const payload = buildCheckOutputData(payloadInput({ costs: [], membersEnumerated: 8000 }));

    expect(payload.examined).toBe(8000);
    expect(payload.summary.errors).toBeGreaterThan(0);
  });

  it('stays silent the moment a single check ran', () => {
    // 🔑 The over-correction guard. Fire this on a run that DID check something
    // — compare the wrong number, drop the length test — and every clean gate in
    // every adopter repository starts reporting an error.
    const payload = buildCheckOutputData(payloadInput({ costs: costsOf(1) }));

    expect(payload.findings).toStrictEqual([]);
    expect(payload.status).toBe('ok');
  });
});

describe('the check payload publishes the corpus it ran over', () => {
  it('publishes membersEnumerated, so "passed over nothing" is falsifiable', () => {
    // 🔑 The cache tell's discipline applied to the corpus. `population:
    // derived|store` exists because a store hit cannot be inferred from the
    // rows; `membersEnumerated` exists because a gate that ran over nothing
    // cannot be told from one that ran over the repository.
    const over = buildCheckOutputData(payloadInput({
      costs: costsOf(2), membersEnumerated: 8000,
    }));
    const none = buildCheckOutputData(payloadInput({ costs: costsOf(2), membersEnumerated: 0 }));

    expect(over.examined).toBe(8000);
    expect(none.examined).toBe(0);
    // Two documents that differ ONLY in the corpus size. Drop the field and
    // these become equal, which is precisely the ambiguity that shipped.
    expect(over).not.toStrictEqual(none);
  });
});

/**
 * The statement itself, recorded on the SAME timeline as the progress entries.
 *
 * 🚨 **Without this the ordering guard is vacuous, and that was measured.**
 * Moving the `start` emit to AFTER `ask` returns left the whole file green,
 * because a fake `ask` that emits nothing produces the identical
 * `[start, check]` sequence either way. The interleaved marker is what makes
 * "announced BEFORE the statement" a property of the timeline rather than of
 * two adjacent lines. The real `ask` this stands in for never returns at all,
 * which is the case the whole design exists for.
 */
type Timeline = (ProgressEntry | { kind: 'asked'; sql: string })[];

/**
 * Run the loop with a sink and an `ask` that both write to one timeline.
 *
 * @param options - The run
 * @param options.checks - The declared checks
 * @param options.ask - How the projection answers
 * @returns Everything that happened, in the order it happened
 */
function progressOf(options: {
  checks: Parameters<typeof runProjectChecks>[0]['checks'];
  ask: AskProjection;
  builtins?: readonly BoundBuiltinCheck[];
}): Timeline {
  const seen: Timeline = [];
  runProjectChecks({
    warn: () => undefined,
    columnsOf: NO_COLUMNS,
    filesReadFor: () => undefined,
    builtins: options.builtins ?? NO_BUILTINS,
    checks: options.checks,
    only: undefined,
    ask: (sql, ...parameters) => {
      seen.push({ kind: 'asked', sql });
      return options.ask(sql, ...parameters);
    },
    validation: undefined,
    membersEnumerated: POPULATED,
    now: fakeClock(1),
    onProgress: (entry) => seen.push(entry),
  });
  return seen;
}

/**
 * The progress the loop reports as it goes, so a run that never returns can
 * still be reported ON.
 *
 * ## Why the loop has to emit at all
 *
 * `vat resources check` runs adopter-authored SQL as an unattended CI gate. An
 * accidental cross join or a `WITH RECURSIVE` with no termination runs forever,
 * and nothing in-process can stop it: the query is synchronous, it blocks the
 * event loop, and `node:sqlite` exposes no interrupt. The only lever is an
 * external `SIGKILL`, and a killed process publishes nothing — so whatever the
 * operator is going to learn has to have been written down BEFORE the statement
 * that hangs was entered.
 *
 * That is what `start` is for, and why its ORDER is the property under test: a
 * `start` filed after the statement returned would be filed by every check
 * except the one that matters.
 */
describe('runProjectChecks — progress emitted for an outside observer', () => {
  it('announces each check BEFORE its statement runs, and prices it after', () => {
    // 🔑 The ordering is the whole guard. Move the `start` emit below the
    // statement and the log of a killed run names every check except the one
    // that hung — which is the only fact the operator needed.
    const entries = progressOf({ checks: TWO_VIOLATED, ask: ASK_DISTINCT_ROWS });

    expect(entries).toStrictEqual([
      { kind: 'start', name: FIRST },
      { kind: 'asked', sql: FIRST_SQL },
      // 🔑 After the statement and BEFORE its cost: the rows are being turned into findings, and
      // a kill here must read as that, not as a statement that would not return.
      { kind: 'converting', name: FIRST, durationMs: 1, rows: 3 },
      { kind: 'check', name: FIRST, durationMs: 1, rows: 3 },
      { kind: 'start', name: SECOND },
      { kind: 'asked', sql: SECOND_SQL },
      { kind: 'converting', name: SECOND, durationMs: 1, rows: 7 },
      { kind: 'check', name: SECOND, durationMs: 1, rows: 7 },
      // 🔑 Emitted HERE — by the loop's own caller, before severities are
      // resolved — and not by `runOutcome` after this function has returned.
      // The window it buys was documented as covering "resolving severities and
      // serialising"; emitted a level up it covered only the serialising, and
      // severity resolution stayed charged to the LAST CHECK's window.
      { kind: 'statements-complete' },
    ]);
  });

  it('announces and prices a check whose statement THREW, on the same path', () => {
    // 🪤 The broken arm `continue`s, which is exactly where an emission gets
    // forgotten. A run killed while the NEXT check hangs would then attribute
    // the hang to the broken one, because its cost line never arrived.
    const entries = progressOf({ checks: BROKEN_CHECK, ask: ASK_BROKEN });

    expect(entries).toStrictEqual([
      { kind: 'start', name: 'broken' },
      { kind: 'asked', sql: 'SELECT contentHash FROM blobs' },
      // 🔑 With its refusal as published, so a run killed later rebuilds it word for word.
      { kind: 'check', name: 'broken', durationMs: 1, broken: true, refusal: { message: expect.stringContaining('"broken" could not run') } },
      // Filed even when every rule broke: "no statement is running any more" is
      // true however the statements ended, and the phase after it still costs.
      { kind: 'statements-complete' },
    ]);
  });

  it('emits the same cost records it returns, so the two accounts cannot drift', () => {
    // The recovered document is built from these lines; a completed run's is
    // built from the returned `costs`. Two shapes would be two payload builders
    // waiting to disagree.
    const seen: ProgressEntry[] = [];
    const { costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_DISTINCT_ROWS,
      validation: undefined,
      membersEnumerated: POPULATED,
      now: fakeClock(1),
      onProgress: (entry) => seen.push(entry),
    });

    const priced = seen
      .filter((entry) => entry.kind === 'check')
      .map(({ kind: _kind, ...cost }) => cost);
    expect(priced).toStrictEqual(costs);
  });

  it('runs unchanged when nobody is listening', () => {
    // `--budget 0` and the in-process lane pass no sink. A loop that required
    // one would turn the documented escape hatch into a crash.
    const { costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: TWO_VIOLATED, only: undefined, ask: ASK_DISTINCT_ROWS, validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs).toHaveLength(2);
  });
});

/**
 * The DEFAULT check set — the half of this verb that no config declares.
 *
 * 🔑 **The invariant under test is a placement, not a value.** *"A directory
 * with no `vibe-agent-toolkit.config.yaml` must run exactly the same default-on
 * checks as one with a config; config only ADDS to that set or OVERRIDES a
 * severity in it."* These cases drive `checks: {}` — what an absent config
 * reaches the loop as — and assert the built-ins still ran, were priced, were
 * filterable and were overridable. The system suite proves the other end: that
 * `checkCommand` supplies them from a module constant rather than from a parsed
 * config object.
 *
 * The rows are supplied directly. `claude_rule_patterns` has no producer in this
 * build, so a case that populated a tree would assert about an empty table and
 * pass on a predicate that does nothing.
 */
describe('the built-in check set runs without any config', () => {
  it('runs a built-in when the project declares NO checks at all', () => {
    // 🔑 `checks: {}` IS the no-config case: `checkCommand` passes
    // `config?.resources?.checks ?? {}`, so an absent file and an empty block
    // are the same input here. Move the default set into the config object and
    // this reds — the whole point of the invariant.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: {},
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs.map((cost) => cost.name))
      .toStrictEqual([INERT_CHECK_NAME, FRONTMATTER_CHECK_NAME, LINK_CHECK_NAME]);
    expect(issues.map((issue) => [issue.code, issue.severity]))
      .toStrictEqual([['CLAUDE_RULE_GLOB_INERT', 'info']]);
    // Quotes the dead glob, and anchors to the file that declares it.
    expect(issues[0]?.message).toContain('"gone/**"');
    expect(issues[0]?.location).toBe(RULES_FILE);
  });

  it('runs the built-ins BEFORE the declared checks, and prices both', () => {
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_ONE_ROW,
      validation: undefined,
      membersEnumerated: POPULATED,
      now: fakeClock(2),
    });

    expect(costs.map((cost) => cost.name))
      .toStrictEqual([INERT_CHECK_NAME, FRONTMATTER_CHECK_NAME, LINK_CHECK_NAME, FIRST, SECOND]);
    // 🔑 One cost record per check that ran, whichever set it came from — the
    // denominator `checksRun` is derived from. A built-in that skipped the
    // pricing would be a rule running outside the accounting.
    expect(costs.map((cost) => cost.durationMs)).toStrictEqual([2, 2, 2, 2, 2]);
    expect(issues.map((issue) => issue.code))
      .toStrictEqual(['CLAUDE_RULE_GLOB_INERT', FIRST_CODE, SECOND_CODE]);
  });

  it('selects a built-in by name under `only`, exactly like a declared check', () => {
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: TWO_VIOLATED,
      only: [INERT_CHECK_NAME],
      ask: ASK_ONE_ROW,
      validation: undefined,
      membersEnumerated: POPULATED,
    });

    expect(costs.map((cost) => cost.name)).toStrictEqual([INERT_CHECK_NAME]);
    expect(issues.map((issue) => issue.code)).toStrictEqual(['CLAUDE_RULE_GLOB_INERT']);
  });

  it('honours a severity override on the built-in\'s REGISTRY code', () => {
    // 🔑 An ordinary registry code, not `CUSTOM:<name>`. The documented line is
    // `severity: { CLAUDE_RULE_GLOB_INERT: ignore }`, which is the same spelling
    // every other code VAT emits accepts — and it is what the code's own entry
    // in docs/validation-codes.md tells an adopter to write.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: {},
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: { severity: { CLAUDE_RULE_GLOB_INERT: 'ignore' } },
      membersEnumerated: POPULATED,
    });

    expect(issues).toStrictEqual([]);
    // Ignored means EXECUTED and then dropped. `checksRun` is what keeps that
    // distinguishable from "never ran", and it must not move.
    expect(costs.map((cost) => cost.name))
      .toStrictEqual([INERT_CHECK_NAME, FRONTMATTER_CHECK_NAME, LINK_CHECK_NAME]);
  });

  it('PROMOTES the built-in when the adopter asks it to fail the build', () => {
    // ⭐ The other direction, and the half that gets forgotten. A resolver that
    // only knows how to delete answers "can I silence this?" and silently
    // ignores "can I enforce this?" — which is the shipped defect
    // `resolveFindings` exists to prevent, here on a new lane.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: {},
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: { severity: { CLAUDE_RULE_GLOB_INERT: 'error' } },
      membersEnumerated: POPULATED,
    });

    expect(issues[0]?.severity).toBe('error');
    expect(buildCheckOutputData(payloadInput({ issues, costs })).summary.errors).toBe(1);
  });

  it('reports a built-in that THREW as broken, never as a silent pass', () => {
    // 🪤 A defect in VAT's own predicate must fail the gate on the same terms a
    // broken statement does. The arm is shared, which is the point of one loop.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: [{ name: 'exploding', run: EXPLODING_PREDICATE }],
      checks: {},
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: undefined,
      membersEnumerated: POPULATED,
      now: fakeClock(1),
    });

    expect(costs)
      .toStrictEqual([{ name: 'exploding', durationMs: 1, broken: true, builtin: true }]);
    expect(issues.map((issue) => issue.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN']);
    expect(issues[0]?.severity).toBe('error');
  });

  it('marks the built-ins in the published cost list, and only them', () => {
    // 🔑 Without `builtin` the list is ambiguous exactly where it matters: a
    // reader whose config declares nothing finds a rule they never wrote and
    // cannot tell a shipped default from a stale declaration.
    const { issues, costs } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: TWO_VIOLATED,
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: undefined,
      membersEnumerated: POPULATED,
      now: fakeClock(1),
    });
    const payload = buildCheckOutputData(payloadInput({ issues, costs }));

    expect(reportData(payload).checksRun).toBe(5);
    expect(reportData(payload).checks as PublishedCheck[]).toStrictEqual([
      { name: INERT_CHECK_NAME, durationSecs: 0.001, rows: 1, builtin: true },
      { name: FRONTMATTER_CHECK_NAME, durationSecs: 0.001, rows: 0, builtin: true },
      { name: LINK_CHECK_NAME, durationSecs: 0.001, rows: 0, builtin: true },
      // 🪤 ABSENT on a declared rule, never `false` — the key's presence is the
      // whole claim.
      { name: FIRST, durationSecs: 0.001, rows: 0 },
      { name: SECOND, durationSecs: 0.001, rows: 0 },
    ]);
    // And the widened field still satisfies the schema the command publishes.
    const parsed = CHECK_REPORT_SCHEMA.safeParse(payload);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it('announces a built-in to the progress log like any other unit', () => {
    // A run killed inside a built-in must still name it. The loop is shared, so
    // this is a guard on the sharing rather than on a second emitter.
    const seen: ProgressEntry[] = [];
    runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: bindBuiltinChecks(INERT_PROJECTION),
      checks: {},
      only: undefined,
      ask: ASK_NO_ROWS,
      validation: undefined,
      membersEnumerated: POPULATED,
      now: fakeClock(1),
      onProgress: (entry) => seen.push(entry),
    });

    expect(seen).toStrictEqual([
      { kind: 'start', name: INERT_CHECK_NAME },
      { kind: 'check', name: INERT_CHECK_NAME, durationMs: 1, rows: 1, builtin: true },
      { kind: 'start', name: FRONTMATTER_CHECK_NAME },
      { kind: 'check', name: FRONTMATTER_CHECK_NAME, durationMs: 1, rows: 0, builtin: true },
      { kind: 'start', name: LINK_CHECK_NAME },
      { kind: 'check', name: LINK_CHECK_NAME, durationMs: 1, rows: 0, builtin: true },
      { kind: 'statements-complete' },
    ]);
  });
});

/** A check whose rows carry the reserved `severity` column. */
const GRADED = 'graded';
const GRADED_SQL = 'SELECT path, severity FROM graded';
const GRADED_CHECKS = {
  [GRADED]: { description: 'graded rows', sql: GRADED_SQL },
  [SECOND]: { description: 'No orphan skills', sql: SECOND_SQL },
} as const;

/**
 * An `ask` that answers each statement with the rows a case names, and refuses any other.
 *
 * @param bySql - The rows each statement selects
 * @returns The fake
 */
function askRows(bySql: Readonly<Record<string, readonly Record<string, unknown>[]>>): AskProjection {
  return (sql) => {
    const rows = bySql[sql];
    if (rows === undefined) throw new Error(`This fake declares no rows for: ${sql}`);
    return rows;
  };
}

/** `graded` selects three rows, the third with an unknown severity; `no-orphans` selects one. */
const ASK_BAD_SEVERITY = askRows({
  [GRADED_SQL]: [{ path: 'a.md' }, { path: 'b.md' }, { path: 'c.md', finding_severity: 'high' }],
  [SECOND_SQL]: [{ path: 'd.md' }],
});

/**
 * Run {@link GRADED_CHECKS} with one row graded `rowSeverity` and an override on the check's code.
 *
 * @param rowSeverity - The `finding_severity` column of the one row
 * @param override - The adopter's override for `CUSTOM:graded`
 * @returns The resolved issues
 */
function gradedWithOverride(rowSeverity: string, override: 'error' | 'warning' | 'info' | 'ignore'): ReturnType<typeof runProjectChecks>['issues'] {
  return runProjectChecks({
    warn: () => undefined,
    columnsOf: NO_COLUMNS,
    filesReadFor: () => undefined,
    builtins: NO_BUILTINS,
    checks: { [GRADED]: GRADED_CHECKS[GRADED] },
    only: undefined,
    ask: askRows({ [GRADED_SQL]: [{ path: 'a.md', finding_severity: rowSeverity }] }),
    validation: { severity: { [`CUSTOM:${GRADED}`]: override } },
    membersEnumerated: POPULATED,
  }).issues;
}

describe('runProjectChecks — a row the check cannot interpret', () => {
  it('reports the check BROKEN with the rows it selected, and still runs the next one', () => {
    const { issues, costs } = runWithClock({ checks: GRADED_CHECKS, ask: ASK_BAD_SEVERITY });

    // 🔑 `rows` PRESENT beside `broken`: the statement completed, the rows could not be read.
    expect(costs).toStrictEqual([
      { name: GRADED, durationMs: 1, rows: 3, broken: true },
      { name: SECOND, durationMs: 1, rows: 1 },
    ]);
    expect(issues.map((issue) => issue.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN', SECOND_CODE]);
    expect(issues[0]?.severity).toBe('error');
    expect(issues[0]?.message).toContain(
      'The check "graded" ran and selected 3 rows, but row 3\'s finding_severity = "high" is not one of error | warning | info, so none of its rows were reported.',
    );
  });

  it('is not silenced by an override on the check, as no RESOURCE_CHECK_BROKEN is', () => {
    const { issues } = runProjectChecks({
      warn: () => undefined,
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: GRADED_CHECKS,
      only: undefined,
      ask: ASK_BAD_SEVERITY,
      validation: { severity: { [`CUSTOM:${GRADED}`]: 'ignore' } },
      membersEnumerated: POPULATED,
    });

    expect(issues[0]).toMatchObject({ code: 'RESOURCE_CHECK_BROKEN', severity: 'error' });
  });

  it('publishes a schema-valid document with the broken check counted', () => {
    const { payload, checks } = documentFor({ checks: GRADED_CHECKS, ask: ASK_BAD_SEVERITY });

    expect(CHECK_REPORT_SCHEMA.safeParse(payload).success).toBe(true);
    expect(checks[0]).toStrictEqual({ name: GRADED, durationSecs: expect.any(Number), rows: 3, broken: true });
  });
});

describe('runProjectChecks — a row severity, and the adopter override over it', () => {
  it('reports each row at its own severity', () => {
    const { issues } = runWithClock({
      checks: { [GRADED]: GRADED_CHECKS[GRADED] },
      ask: askRows({ [GRADED_SQL]: [{ path: 'a.md', finding_severity: 'warning' }, { path: 'b.md', finding_severity: null }] }),
    });

    expect(issues.map((issue) => issue.severity)).toStrictEqual(['warning', 'error']);
  });

  it.each([
    ['raises a row graded warning', 'warning', 'error', ['error']],
    ['lowers a row graded error', 'error', 'warning', ['warning']],
    ['drops a row under ignore', 'error', 'ignore', []],
  ] as const)('the override WINS: it %s', (_label, rowSeverity, override, expected) => {
    expect(gradedWithOverride(rowSeverity, override).map((issue) => issue.severity)).toStrictEqual(expected);
  });
});

describe('runProjectChecks — a near miss of a reserved column name', () => {
  it('warns ONCE per check, naming the column and the reserved name it nearly is', () => {
    const warnings: string[] = [];
    runProjectChecks({
      columnsOf: () => ['path', 'Finding_Severity'],
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: { [GRADED]: GRADED_CHECKS[GRADED] },
      only: undefined,
      ask: askRows({ [GRADED_SQL]: [{ path: 'a.md', Finding_Severity: 'warning' }, { path: 'b.md', Finding_Severity: 'info' }] }),
      validation: undefined,
      membersEnumerated: POPULATED,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"graded"');
    expect(warnings[0]).toContain('"Finding_Severity"');
    expect(warnings[0]).toContain('"finding_severity"');
  });

  it('says nothing when the reserved names are spelled exactly', () => {
    const warnings: string[] = [];
    runProjectChecks({
      columnsOf: NO_COLUMNS,
      filesReadFor: () => undefined,
      builtins: NO_BUILTINS,
      checks: { [GRADED]: GRADED_CHECKS[GRADED] },
      only: undefined,
      ask: askRows({ [GRADED_SQL]: [{ path: 'a.md', finding_severity: 'warning', finding_line: 2, severity: 'x', line: 0 }] }),
      validation: undefined,
      membersEnumerated: POPULATED,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toStrictEqual([]);
  });
});
