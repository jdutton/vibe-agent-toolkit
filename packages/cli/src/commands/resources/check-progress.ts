/**
 * The progress log a supervised run writes — `vat resources check`'s child, or
 * `vat resources query --budget`'s — and the reader that turns whatever survived
 * into a report.
 *
 * ## 🚨 Why progress goes to a FILE, and never to stdout or IPC
 *
 * The run this log exists for is one that gets `SIGKILL`ed. That is not a design
 * preference: a statement blocked inside synchronous `node:sqlite` never returns
 * to the event loop, so nothing in-process can interrupt it — measured on Node
 * 24.13.1, `worker.terminate()` never resolves against such a thread and the
 * parent's own `process.exit()` does not exit either. An external `SIGKILL` is
 * the only lever, and `SIGKILL` cannot be handled, deferred or flushed.
 *
 * So the child's report of what it has finished has to be DURABLE at every
 * instant, not merely sent. stdout is buffered by the pipe and lost with the
 * process; an IPC message needs a live event loop to be delivered, which is the
 * exact resource the hung child does not have. A synchronous append per unit is
 * on disk before the next unit starts, which is the only property that matters.
 *
 * Keeping it off stdout has a second benefit worth stating: stdout stays the one
 * parseable document this verb has always published, so `vat resources check |
 * jq` is unaffected by a mechanism it should never have to know about.
 *
 * ## 🪤 The reader must expect DAMAGE, not merely tolerate it
 *
 * The signal lands wherever it lands, including part-way through a write, so the
 * last line of a killed run's log is routinely half a JSON object. A reader that
 * threw there would replace the bounded failure report with a stack trace at
 * exactly the moment the report is the only thing the operator gets. A reader
 * that GUESSED at a damaged line would be worse still: it would publish a cost
 * record for a measurement nobody took, beside ones somebody did.
 *
 * Every line is therefore validated against a `.strict()` schema and silently
 * dropped when it does not parse. That schema is also the whole of the format
 * contract — there is no version integer here and there must never be one. This
 * file is written and read by ONE process pair within ONE run of ONE build; the
 * question a version integer pretends to answer ("can I read this?") is answered
 * exactly and automatically by the schema the reader compiles with.
 */

import { dirname } from 'node:path';

import { CHECK_REFUSAL_REASON_SCHEMA, POPULATION_ORIGINS } from '@vibe-agent-toolkit/resources';
import { ExitCode, type ValidationIssue, ValidationIssueSchema } from '@vibe-agent-toolkit/schema';
import { outside } from '@vibe-agent-toolkit/utils/io';
import { whenStandardInputEnds } from '@vibe-agent-toolkit/utils/process';
import { z } from 'zod';

import { turnEventLoop } from '../../utils/event-loop.js';
import { LENS_POPULATIONS } from '../../utils/lens-population.js';
import { mapsField, MapTallySchema } from '../../utils/projection-maps.js';
import type { PopulatedProvenance, PopulationExtent, RowsWatch } from '../../utils/projection-query.js';
import { type ReduceTallies, ReduceTallySchema } from '../../utils/projection-reduces.js';

import { SUPERVISED_RUN_NOUN, type SupervisedChild, type SupervisedVerb } from './check-supervisor.js';

/**
 * The child has booted — Node is up, the CLI is loaded, and no work has begun.
 *
 * 🚨 **The defect this closes: the population was charged the child's boot.**
 * The watchdog's clock starts at the spawn, and the population line used to be
 * the child's FIRST line — so Node's startup and the CLI's module graph were
 * silently billed to the one unit the budget is already a total bound for. On a
 * loaded runner the boot alone grows by seconds, and a run whose tree was fine
 * was killed "during population" for its neighbours' load. This line closes the
 * boot's window and opens the population's own, so the budget measures work.
 *
 * It carries no fields: the fact that it was written is the whole message. Its
 * ABSENCE is what {@link unitInFlight} reads as `startup` — a run killed before
 * it could say anything at all.
 */
const StartedEntrySchema = z.strictObject({
  kind: z.literal('started'),
});

/**
 * The population finished — how it was obtained, what it cost, and how much of
 * the tree it covered. Written by both verbs.
 *
 * Written the instant the projection is ready, because a kill BEFORE this line
 * means there is no projection at all: the document the parent publishes then
 * carries its population fields as `null`, not as a value nobody measured. The
 * parent distinguishes those two endings by this line's presence and nothing
 * else, so it must never be written early or optimistically.
 */
const PopulationEntrySchema = z.strictObject({
  kind: z.literal('population'),
  population: z.enum(POPULATION_ORIGINS),
  // Carried across for the reason `lensMs` is: an interrupted run's document is
  // rebuilt from these lines alone.
  lensPopulation: z.enum(LENS_POPULATIONS),
  populationMs: z.number(),
  // Carried across the process boundary rather than recomputed, for the same
  // reason every other field here is: a killed run's document is rebuilt from
  // these lines alone, and a cost the parent cannot see is a cost it would have
  // to invent or omit. Omitting it would make an interrupted run's report claim
  // the lens was free.
  lensMs: z.number(),
  // What that cost COVERS: `lensMs: 0` is ambiguous on its own — nothing asked,
  // or a lens that stopped running. Carried rather than recomputed because an
  // interrupted run's document is rebuilt from these lines alone.
  lensesEvaluated: z.array(z.string()),
  membersEnumerated: z.number(),
  // The TypeScript that answered a `tsconfig_*` relation, carried for the reason every field here
  // is: an interrupted run's document is rebuilt from these lines alone.
  typescriptVersion: z.string().optional(),
  /** What each map read; absent when the run's statements reach none. */
  maps: z.record(z.string(), MapTallySchema).optional(),
});

const MODULE_START = 'module-start';
const MODULE_END = 'module-end';

/**
 * A module of the adopter's is ABOUT to be loaded, mostly before the tree is read: a kill from here on names it, and
 * says nothing against the tree. A map whose stored rows still serve is loaded within the population, or never.
 */
const ModuleStartEntrySchema = z.strictObject({
  kind: z.literal(MODULE_START),
  of: z.enum(['maps', 'reduces']),
  name: z.string(),
});

/** It is loaded, or it cannot be used, and why. */
const ModuleEndEntrySchema = z.strictObject({
  kind: z.literal(MODULE_END),
  refused: z.string().nullable(),
});

const REDUCE_START = 'reduce-start';

/** A reduce of the adopter's, its module loaded, is ABOUT to have its statements run: a kill from here on names it. */
const ReduceStartEntrySchema = z.strictObject({
  kind: z.literal(REDUCE_START),
  name: z.string(),
});

/** It is done, and what it did, or why it has no rows. */
const ReduceEntrySchema = z.strictObject({
  kind: z.literal('reduce'),
  name: z.string(),
  did: z.discriminatedUnion('state', [ReduceTallySchema, z.strictObject({ state: z.literal('refused'), refused: z.string() })]),
});

/**
 * An adopter's maps have run on one more file, or a run whose store failed, or is too full to keep its rows,
 * has computed one more. The budget then bounds one file and not the whole: how long a first run over every file
 * takes is the maps' to decide, and a run without a usable store may compute everything twice, or every time, and
 * `vat validate`'s bound cannot be raised. In a run that maps no file, while the store has room without
 * pushing rows out, the budget bounds the population as a whole.
 */
const MadeRowsEntrySchema = z.strictObject({
  kind: z.literal('madeRows'),
});

/**
 * The files the population enumerated and did not admit, each routed data or ts file with no rows
 * (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`), each `resources.extractors.data` include glob that routes nothing
 * (`DATA_INCLUDE_GLOB_INERT`), and each credentials file a glob would route that the built-in rule
 * refuses (`DATA_CREDENTIAL_FILE_NOT_ROUTED`, `TS_CREDENTIAL_FILE_NOT_ROUTED`), as findings already resolved through `resources.validation` —
 * computed before any check runs, so a run killed mid-check still fails on them
 * (`notAdmittedFindings`). Only `check` writes this line: a query publishes its `*_FILE_NO_ROWS`
 * findings in its own document, and an inert include glob or a refused credentials file only on stderr.
 *
 * Written immediately BEFORE the population line, never after it: the population line is what says
 * a kill has a projection to report on, so whatever rides with it must already be on disk.
 */
const NotAdmittedEntrySchema = z.strictObject({
  kind: z.literal('not-admitted'),
  // Validated by the issue schema, typed as the issue the child built: zod's own
  // inference widens every optional field to `| undefined`, which no issue carries.
  findings: z.array(z.custom<ValidationIssue>((value) => ValidationIssueSchema.safeParse(value).success)),
});

/**
 * A check's statement is ABOUT to run.
 *
 * The only record that can name the rule that hung: a check which never returns
 * never files a cost, so without this line a killed run could say a check was in
 * flight but not which one — and "one of your forty rules hangs" is not an
 * actionable report.
 */
const StartEntrySchema = z.strictObject({
  kind: z.literal('start'),
  name: z.string(),
});

/**
 * A check completed — the same fields `CheckCost` publishes.
 *
 * 🪤 `rows` is optional and `broken` is `true`-or-absent, mirroring `CheckCost`
 * exactly: a statement that threw has no row count, and `rows: 0` on it would
 * read as "selected nothing and passed". Keeping the two shapes identical is
 * what lets the parent hand recovered records to the same `buildCheckOutputData`
 * a completed run uses, rather than growing a second payload builder that could
 * drift from it.
 */
const CheckEntrySchema = z.strictObject({
  kind: z.literal('check'),
  name: z.string(),
  durationMs: z.number(),
  rows: z.number().optional(),
  broken: z.literal(true).optional(),
  // Which SET the name came from. Carried, not recomputed: a parent that looked
  // the name up in `BUILTIN_CHECK_NAMES` would be a second authority that
  // disagrees the day a project declares a check of the same name.
  builtin: z.literal(true).optional(),
  // 🪤 Must be declared: the strict schema DROPS an unknown line, and the check vanishes.
  examined: z.int().nonnegative().optional(),
  examinedByMaps: z.literal(true).optional(),
  allowEmpty: z.literal(true).optional(),
  nearMisses: z.array(z.string()).min(1).optional(),
  // 🔑 A broken check's RESOURCE_CHECK_BROKEN as published, so a killed run rebuilds it word for word.
  refusal: z.strictObject({ message: z.string(), location: z.string().optional(), reason: CHECK_REFUSAL_REASON_SCHEMA.optional() }).optional(),
});

/** 🚨 `examined` is about to run; without this line a kill here reads as the violations statement hanging. */
const ExaminingEntrySchema = z.strictObject({
  kind: z.literal('examining'),
  name: z.string(),
  durationMs: z.number(),
  rows: z.number(),
  // 🔑 Every field the cost record carries, so a kill rebuilds the entry a completed run publishes.
  allowEmpty: z.literal(true).optional(),
  nearMisses: z.array(z.string()).min(1).optional(),
});

/** 🚨 A declared statement's rows are about to convert; without this a kill reads as a hung statement. */
const ConvertingEntrySchema = z.strictObject({
  kind: z.literal('converting'),
  name: z.string(),
  durationMs: z.number(),
  rows: z.number(),
  examined: z.int().nonnegative().optional(),
  examinedByMaps: z.literal(true).optional(),
  allowEmpty: z.literal(true).optional(),
  nearMisses: z.array(z.string()).min(1).optional(),
});

/**
 * Every statement has returned — every check has filed its cost, or a query's
 * one statement has its rows; the document is about to be built.
 *
 * 🚨 **The defect this closes is a run killed AFTER it had its answer.** When
 * the last check files its cost the child is not finished: it still resolves
 * severities and serialises the document, and a document with 5,000 issues is
 * 639 KB of YAML. That phase emitted nothing, so the watchdog's clock kept
 * running from the final cost line and a budget that expired there SIGKILLed a
 * run whose work was complete — a false failure that discards a correct result.
 *
 * One appended line buys severity resolution and serialisation a fresh budget
 * window. It carries no fields: the fact that it was written is the whole
 * message.
 *
 * 🪤 **Emitted by `runProjectChecks`, before it resolves severities.** It first
 * shipped a level up, from `runOutcome` after that function had already
 * returned, which left `resolveFindings` charged to the last check's window
 * while this comment claimed otherwise. What it still does NOT cover is the last
 * check's row-to-issue conversion — that window has its own state,
 * {@link ConvertingEntrySchema}, and the check's cost is filed after it.
 */
const StatementsCompleteEntrySchema = z.strictObject({
  kind: z.literal('statements-complete'),
});

const ProgressEntrySchema = z.discriminatedUnion('kind', [
  StartedEntrySchema,
  MadeRowsEntrySchema,
  NotAdmittedEntrySchema,
  PopulationEntrySchema,
  ModuleStartEntrySchema,
  ModuleEndEntrySchema,
  ReduceStartEntrySchema,
  ReduceEntrySchema,
  StartEntrySchema,
  ExaminingEntrySchema,
  ConvertingEntrySchema,
  CheckEntrySchema,
  StatementsCompleteEntrySchema,
]);

/** One line of the progress log. */
export type ProgressEntry = z.infer<typeof ProgressEntrySchema>;

/**
 * What the run was doing when it was killed.
 *
 * `idle` and `reporting` are both real answers and neither is a fallback.
 * `idle` is the gap between the population and the first statement — nothing had
 * started. (A query writes no `start` line: its one statement runs in `idle`.)
 * `reporting` is the opposite end: every statement returned and the child
 * was assembling and serialising its document. Naming a rule in either would
 * blame one that did not hang, and collapsing the two would tell an operator
 * "between the population and the first statement" about a run that completed
 * forty rules.
 */
export type UnitInFlight =
  | { readonly kind: 'startup' }
  | { readonly kind: 'population' }
  /** `refused`: why each module before it cannot be used. */
  | { readonly kind: 'module'; readonly of: 'maps' | 'reduces'; readonly name: string; readonly refused: readonly string[] }
  /** `refused`: that, and why each reduce before it that has no rows has none. */
  | { readonly kind: 'reduce'; readonly name: string; readonly refused: readonly string[] }
  | { readonly kind: 'check'; readonly name: string }
  | { readonly kind: 'examining'; readonly name: string; readonly rows: number }
  | { readonly kind: 'converting'; readonly name: string; readonly rows: number }
  | { readonly kind: 'reporting' }
  | { readonly kind: 'idle' };

/**
 * The population line for a run whose projection is ready — the one construction both verbs write.
 *
 * @param provenance - How the projection was obtained, and what it cost
 * @param extent - How much of the tree it covered
 * @returns The entry
 */
export function populationEntry(provenance: PopulatedProvenance, extent: PopulationExtent): ProgressEntry {
  return {
    kind: 'population',
    population: provenance.population,
    lensPopulation: provenance.lensPopulation,
    populationMs: provenance.populationMs,
    lensMs: provenance.lensMs,
    lensesEvaluated: [...provenance.lensesEvaluated],
    membersEnumerated: extent.membersEnumerated,
    ...(provenance.typescriptVersion === undefined ? {} : { typescriptVersion: provenance.typescriptVersion }),
    ...mapsField(provenance.maps),
  };
}

/** What each reduce that ran did, of those that ended before the log did. */
export function reducesOf(entries: readonly ProgressEntry[]): ReduceTallies {
  return Object.fromEntries(entries.flatMap((entry) => (entry.kind === 'reduce' && entry.did.state === 'ran' ? [[entry.name, entry.did]] : [])));
}

/**
 * Read whatever of the log survived.
 *
 * @param text - The log's raw contents, tail damage and all
 * @returns The lines that validate, in the order they were written
 */
export function parseProgressLog(text: string): ProgressEntry[] {
  const entries: ProgressEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const entry = readLine(line);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

/**
 * One line, or nothing.
 *
 * 🪤 Two separate refusals, deliberately: `JSON.parse` throws on the truncated
 * tail, and the schema refuses a well-formed object that is not an entry this
 * build knows. Collapsing them into one `try` around a parse-and-validate would
 * still work, but the two failures mean different things — damage versus drift —
 * and only the second is worth a future reader's attention.
 *
 * @param line - One line of the log
 * @returns The entry, or undefined when the line is damaged or unknown
 */
function readLine(line: string): ProgressEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    // `JSON.parse` throws exactly one thing for damage, and that is the thing
    // this `undefined` stands for.
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  const parsed = ProgressEntrySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Why each module or reduce that was refused was, once each: a reduce whose module is refused is told of twice. */
function refusedIn(entries: readonly ProgressEntry[]): readonly string[] {
  return [...new Set(entries.flatMap((entry) => {
    if (entry.kind === MODULE_END && entry.refused !== null) return [entry.refused];
    return entry.kind === 'reduce' && entry.did.state === 'refused' ? [entry.did.refused] : [];
  }))];
}

/**
 * Which unit was running when the log stopped growing.
 *
 * 🔑 The population sentinel is keyed on the population line's ABSENCE rather
 * than on there being no `start` lines. Those are different states: a run killed
 * during population has no projection, while a run killed between the population
 * and the first statement has one.
 *
 * 🔑 The startup sentinel is keyed the same way, on the `started` line's
 * absence — never on an empty log. Before that line the child was still loading
 * Node and the CLI, nothing had touched the tree, and advice about sizing the
 * budget against a population would be advice about a unit that never began.
 *
 * @param entries - What {@link parseProgressLog} recovered
 * @returns The unit in flight
 */
export function unitInFlight(entries: readonly ProgressEntry[]): UnitInFlight {
  if (!entries.some((entry) => entry.kind === 'population')) {
    // One module loads at a time.
    const module = entries.findLast((entry) => entry.kind === MODULE_START || entry.kind === MODULE_END);
    if (module?.kind === MODULE_START) return { kind: 'module', of: module.of, name: module.name, refused: refusedIn(entries) };
    return entries.some((entry) => entry.kind === 'started')
      ? { kind: 'population' }
      : { kind: 'startup' };
  }
  // Every reduce runs before the first check, one after another.
  const reduce = entries.findLast((entry) => entry.kind === REDUCE_START || entry.kind === 'reduce');
  if (reduce !== undefined && reduce.kind !== 'reduce') {
    return { kind: 'reduce', name: reduce.name, refused: refusedIn(entries) };
  }

  const completed = new Set(
    entries.filter((entry) => entry.kind === 'check').map((entry) => entry.name),
  );
  // 🪤 The `completed` set is what makes this unique, NOT the scan direction.
  // The runner is serial — one statement at a time, its cost filed before the
  // next `start` — so at most one `start` can lack a cost, and a scan from
  // either end reaches the same entry. An earlier version scanned backwards and
  // justified it as "the LAST unfinished start"; reversing it left all 10 unit
  // tests green, which is the honest tell that the direction was never the
  // guard. Dropping the `completed` filter, by contrast, reds immediately.
  const started = entries.find(
    (entry): entry is Extract<ProgressEntry, { kind: 'start' }> =>
      entry.kind === 'start' && !completed.has(entry.name),
  );
  if (started !== undefined) return startedUnit(entries, started);
  // 🔑 Checked AFTER the in-flight statement, never before. The line means "no
  // check is running any more"; a `start` without a cost means one still is, and
  // a log holding both is damaged in a way that must still name the rule.
  if (entries.some((entry) => entry.kind === 'statements-complete')) return { kind: 'reporting' };
  return { kind: 'idle' };
}

/** What a started check was doing. 🔑 Only lines AFTER this `start` count (names can repeat). */
function startedUnit(
  entries: readonly ProgressEntry[],
  started: Extract<ProgressEntry, { kind: 'start' }>,
): UnitInFlight {
  const latest = entries.slice(entries.indexOf(started)).findLast(
    (entry): entry is Extract<ProgressEntry, { kind: 'examining' | 'converting' }> =>
      (entry.kind === 'examining' || entry.kind === 'converting') && entry.name === started.name,
  );
  return latest === undefined
    ? { kind: 'check', name: started.name }
    : { kind: latest.kind, name: started.name, rows: latest.rows };
}

/**
 * Open the log for append, and hand back the one-line-per-unit writer.
 *
 * ⚠️ The append must stay synchronous. The child that writes these
 * lines is about to enter a blocking native call; an asynchronous write would be
 * queued behind work the event loop never gets back to, so the line naming the
 * rule that hangs would exist only in memory — where `SIGKILL` destroys it.
 *
 * @param child - Where the supervisor is watching
 * @returns A writer that appends one entry and returns once it is on disk
 */
export function createProgressWriter(
  child: Pick<SupervisedChild, 'progressLog'>,
): (entry: ProgressEntry) => void {
  return (entry) => {
    outside.writeFileSync('vatState', child.progressLog, `${JSON.stringify(entry)}\n`, { encoding: 'utf-8', flag: 'a' });
  };
}

/**
 * What a supervised child gives the query lane for rows it computes again, or by an adopter's maps, and for its modules and reduces.
 *
 * @param child - Where the supervisor is watching
 * @returns The directory the supervisor removes, and a report into the progress log for each file, module and reduce
 */
export function rowsWatchOf(child: Pick<SupervisedChild, 'progressLog'>): RowsWatch {
  const write = createProgressWriter(child);
  return {
    directory: dirname(child.progressLog),
    madeRows: () => { write({ kind: 'madeRows' }); },
    moduleStarts: (of, name) => { write({ kind: MODULE_START, of, name }); },
    moduleEnds: (refused) => { write({ kind: MODULE_END, refused }); },
    reduceStarts: (name) => { write({ kind: REDUCE_START, name }); },
    reduceEnds: (name, did) => { write({ kind: 'reduce', name, did: 'refused' in did ? { state: 'refused', refused: did.refused } : did }); },
  };
}

/**
 * End this supervised child the moment its supervisor is gone, however the supervisor ended.
 *
 * ## 🚨 Why: the bound lives in the supervisor
 *
 * A supervisor that dies where none of its own code runs — SIGKILL, an OOM killer — cannot take the
 * child down, and the child would run on with nothing bounding it and nobody reading what it
 * publishes. On POSIX this is all that ends it. On Windows an outside kill of the supervisor
 * (`TerminateProcess`) ends this process too, because libuv spawns it in a kill-on-close job object
 * whose only handle the supervisor holds. A terminated process's handles close in no promised order:
 * the job may close first, and none of this runs, or the pipe below may, and this process ends as on
 * POSIX unless the job cuts it off part way. Nothing is published either way.
 *
 * ## 🔑 How: the supervisor holds this process's stdin open and never writes to it
 *
 * The supervisor spawns the child with stdin as a pipe whose write end only it holds, and it never
 * writes or ends it. However the supervisor ends, the OS closes that end, and this process reads
 * end-of-file — with no pid to compare and no liveness probe to misread (a pid
 * reused, or a probe refused `EPERM` in a sandbox, both used to read wrongly). On EOF, a read error
 * or a close, the child ends at once: exit 2 and ONE stderr line, no document — nobody is left to
 * read one. It ends by `process.exit`, never by a signal handler: the child must never install one
 * (see `check-supervisor.ts`). Nothing else in the child reads stdin.
 *
 * The stream is UNREFERENCED, so a child that finishes is never held open by it.
 *
 * ⚠️ **It fires when this process's event loop next turns, and only then.** The population is
 * asynchronous I/O, so an orphan there ends at once. The checks run one after another
 * synchronously, and a statement blocked inside SQLite reaches nothing until it returns — so an
 * orphan in the middle of them runs on until the LAST check returns. It then ends before it
 * publishes anything, because the child turns its loop first ({@link letSupervisorLossSurface}).
 *
 * @param verb - The supervised verb, which names the run in the stderr line
 * @param supervisorPid - The supervisor's pid, named in the stderr line
 */
export function endWhenSupervisorGone(verb: SupervisedVerb, supervisorPid: number): void {
  whenStandardInputEnds(() => {
    process.stderr.write(
      `vat ${verb}: the process supervising this ${SUPERVISED_RUN_NOUN[verb]} run (pid ${String(supervisorPid)})`
      + ' is gone, so nothing bounds the run or reads its report. Ending it unfinished.\n',
    );
    process.exit(ExitCode.ERROR);
  });
}

/**
 * Let a supervisor's loss END this child before it publishes: turn the event loop, so an
 * end-of-file that has waited on stdin since the supervisor died — while the synchronous check loop
 * held the thread — is read, and {@link endWhenSupervisorGone} exits before any document is written.
 *
 * Without it, a child orphaned inside a check wrote its document to a pipe nobody
 * reads and exited 0.
 *
 * @returns A promise that resolves when the child is still supervised
 */
export function letSupervisorLossSurface(): Promise<void> {
  return turnEventLoop();
}
