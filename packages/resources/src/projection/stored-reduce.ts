/**
 * Serving a stored reduce: for each demanded subject, find a stored answer whose recorded calls
 * still hold, and serve it instead of recomputing.
 *
 * The types here are the contract the steps and the run database meet at. {@link serveReduce}
 * replays each candidate's recorded calls against the current tree: the first candidate, newest
 * first, whose every call still answers as recorded is the subject's answer. A subject none serves
 * is computed by its step, which then writes it back ({@link ReduceStage}) unless it depends on the
 * root's location.
 *
 * TypeScript-free: nothing here loads or names the compiler, so a fully served run loads none.
 */

import { countWork, fsFaultOf, mapInOrder, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { callsDigest, decodeCalls, firstChangedCall, type CallAnswer, type CallAnswers, type RecordedCall, type RecordedCalls } from '@vibe-agent-toolkit/utils/recorded-calls';
import { ROOT_DEPENDENCE_ORDER } from '@vibe-agent-toolkit/utils/reduce-outcomes';
import type { ZodType } from 'zod';

import type { RootDependence, SubjectOutcome } from '../schemas/reduce-outcomes.js';
import type { RootlessRows } from '../schemas/stored-reduce.js';

import { reduceSubjectText, type ReduceCandidate, type ReduceName, type ReduceSubjectId, type ReduceWrite } from './store.js';
import type { StoreReads } from './stored-reads.js';

/** Why a subject was computed: it had no stored answer, a call changed, it depends on the root, or the store is off. */
export type RecomputeReason = Exclude<SubjectOutcome, 'served'>;

/** The answers a reduce is validated against, for one root. */
export interface ReduceAnswers<Kind extends string> {
  readonly answers: CallAnswers<Kind>;
  /** Make every answer the calls need synchronous (batch row-set identities). Decodes no rows. @param calls - The calls about to be asked */
  prepare(calls: Iterable<RecordedCall<Kind>>): Promise<void>;
}

/** One served subject: the stored key it came from, its document and the exact text it is stored under. */
interface ServedSubject<Doc> {
  readonly key: string;
  readonly document: Doc;
  /** Verbatim: every digest reads this, never a re-encoding of `document`. */
  readonly text: string;
  /** The subject's stored calls, encoded. */
  readonly calls: string;
}

/** What serving found, by subject. */
interface ServedReduce<Doc> {
  readonly served: ReadonlyMap<string, ServedSubject<Doc>>;
  /** Absent, changed or storeOff; `rootDependent` replaces it after compute. */
  readonly missed: ReadonlyMap<string, RecomputeReason>;
  /** How many recorded calls were replayed for each subject, a served one's last candidate included. */
  readonly validated: ReadonlyMap<string, number>;
}

/**
 * Per step, every demanded subject by `<root id>:<subject>`: served, or why it was computed.
 * Returned on `DataStageResult.reduces`; tests assert it by name.
 */
export type SubjectOutcomes = ReadonlyMap<string, 'served' | RecomputeReason>;

/** The most candidates one lookup reads: the newest eight of a subject. The writer never prunes; only the tier's budget evicts. */
const REDUCE_CANDIDATE_LIMIT = 8;

/** What {@link serveReduce} reads. */
interface ServeReduceInput<Kind extends string, Doc> {
  readonly reduce: ReduceName;
  readonly kinds: readonly Kind[];
  /** Undefined: the store is off. */
  readonly reads: StoreReads | undefined;
  /** One root's demanded subjects; called once per root. */
  readonly subjects: readonly ReduceSubjectId[];
  /**
   * That root's answers; a function names them per subject, for a reduce whose answers read the
   * subject (the resolve step's referenced-source answer does).
   */
  readonly answers: ReduceAnswers<Kind> | ((subject: string) => ReduceAnswers<Kind>);
  readonly document: ZodType<Doc>;
}

/** One candidate whose calls decoded and whose document parsed, as the replay uses it. */
interface Replayable<Kind extends string, Doc> {
  readonly candidate: ReduceCandidate;
  readonly calls: RecordedCalls<Kind>;
  readonly document: Doc;
}

/**
 * The key a computed answer is stored under: 128-bit base64url sha256 over `[reduce, subject,
 * callsDigest]`. Equal keys are the same answer, so a second writer inserts nothing and re-stamps.
 */
function reduceKeyOf(reduce: ReduceName, subject: string, calls: string): string {
  return callsDigest(JSON.stringify([reduce, subject, callsDigest(calls)]));
}

/** @returns A candidate's decoded calls and parsed document, or undefined when either is unreadable (a corrupt candidate serves nothing) */
function replayable<Kind extends string, Doc>(candidate: ReduceCandidate, kinds: readonly Kind[], schema: ZodType<Doc>): Replayable<Kind, Doc> | undefined {
  const calls = decodedCalls(candidate.calls, kinds);
  const document = parsedDocument(candidate.document, schema);
  return calls === undefined || document === undefined ? undefined : { candidate, calls, document };
}

/** @returns The decoded calls, or undefined when the text is not calls of these kinds (decoding refuses anything else) */
function decodedCalls<Kind extends string>(text: string, kinds: readonly Kind[]): RecordedCalls<Kind> | undefined {
  try {
    return decodeCalls(text, kinds);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

/** @returns The document, or undefined when the text is not JSON the schema accepts */
function parsedDocument<Doc>(text: string, schema: ZodType<Doc>): Doc | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** @returns The answers wrapped so each replayed call is counted */
function countingAnswers<Kind extends string>(kinds: readonly Kind[], answers: CallAnswers<Kind>, tally: { calls: number }): CallAnswers<Kind> {
  const counted = {} as Record<Kind, (question: string) => CallAnswer>;
  for (const kind of kinds) {
    counted[kind] = (question) => {
      tally.calls += 1;
      return answers[kind](question);
    };
  }
  return counted;
}

/**
 * Serve what a stored answer still answers, for one root.
 *
 * @throws A `StoreTierReadError` when the store's lookup rejects
 */
export async function serveReduce<Kind extends string, Doc>(input: ServeReduceInput<Kind, Doc>): Promise<ServedReduce<Doc>> {
  const served = new Map<string, ServedSubject<Doc>>();
  const missed = new Map<string, RecomputeReason>();
  const validated = new Map<string, number>();
  const { reads, reduce, kinds } = input;
  if (reads === undefined) {
    for (const { subject } of input.subjects) missed.set(subject, 'storeOff');
    return { served, missed, validated };
  }
  const found = input.subjects.length === 0 ? new Map<string, readonly ReduceCandidate[]>() : await reads.reduces(input.subjects, REDUCE_CANDIDATE_LIMIT);
  const settled = await mapInOrder(input.subjects, async (id) => {
    // The key covers the reduce, the subject and the digest of the calls, and nothing else: a candidate whose key is not
    // the key of its calls was altered since it was filed and serves nothing. The document and the rows are not under the
    // key; `replayable` validates them by strict decoding.
    const candidates = (found.get(reduceSubjectText(id)) ?? [])
      .filter((candidate) => candidate.key === reduceKeyOf(reduce, id.subject, candidate.calls))
      .flatMap((candidate) => replayable(candidate, kinds, input.document) ?? []);
    const answers = typeof input.answers === 'function' ? input.answers(id.subject) : input.answers;
    await answers.prepare(candidates.flatMap((each) => each.calls.calls));
    const tally = { calls: 0 };
    const counted = countingAnswers(kinds, answers.answers, tally);
    const holding = candidates.find((each) => firstChangedCall(each.calls, counted) === undefined);
    return { id, holding, calls: tally.calls, stored: (found.get(reduceSubjectText(id)) ?? []).length };
  });
  let total = 0;
  for (const { id, holding, calls, stored } of settled) {
    total += calls;
    validated.set(id.subject, calls);
    if (holding === undefined) missed.set(id.subject, stored === 0 ? 'absent' : 'changed');
    else served.set(id.subject, { key: holding.candidate.key, document: holding.document, text: holding.candidate.document, calls: holding.candidate.calls });
  }
  if (total > 0) countWork(`reduce.${reduce}.callsValidated`, total);
  return { served, missed, validated };
}

/** What a step's write scan is handed: the document as stored and every row. */
interface WriteScanItem {
  readonly reduce: ReduceName;
  readonly document: unknown;
  readonly rows: RootlessRows<string>;
}

/** The scan of one root's computed answers for the root's own location: the first hit described, or undefined. */
export type WriteScan = (item: WriteScanItem) => string | undefined;

/** How a step gets one root's scan, loading TypeScript only when the first answer to write exists. */
export type WriteScanFactory = (root: { readonly id: string; readonly path: string }, foldsCase: boolean) => Promise<WriteScan>;

/** How many of a subject's distinct outside paths the report names. */
const OUTSIDE_ASKED_SHOWN = 20;

/** One reported subject of one root's step. */
interface SubjectReport {
  readonly subject: string;
  readonly outcome: SubjectOutcome;
  /** The first reason a computed subject depends on the root, when it does. */
  readonly rootDependence: RootDependence | null;
  readonly callsValidated: number;
  /** The files a computed resolve subject walked; null for a served or tsconfig subject. */
  readonly walkedFiles: number | null;
  /** The outside paths a computed resolve subject asked: how many distinct, and the first of them; null for a served or tsconfig subject. */
  readonly outsideAsked: { readonly total: number; readonly first: string[] } | null;
}

/** One root's reported subjects, one step. */
export interface RootReport {
  readonly root: string;
  readonly subjects: readonly SubjectReport[];
}

/**
 * One run's reduce tier, shared by both steps: the reader (undefined with the store off or the tier
 * off), the write scan, what each step reported, and the answers to file once both steps ran.
 */
export interface ReduceStage {
  readonly reads: StoreReads | undefined;
  readonly scanFor: WriteScanFactory | undefined;
  /** Each step's outcomes by `<root id>:<subject>`. */
  readonly outcomes: Readonly<Record<ReduceName, Map<string, SubjectOutcome>>>;
  /** Each step's reports, root by root. */
  readonly reports: Readonly<Record<ReduceName, RootReport[]>>;
  /** Answers computed this run and storable, in the order the steps made them. */
  readonly writes: ReduceWrite[];
  /** Every key served or written this run: the keys a write may never evict. */
  readonly held: Set<string>;
}

/** A run's reduce tier. */
export function reduceStageOf(options: { readonly reads?: StoreReads | undefined; readonly scanFor?: WriteScanFactory | undefined } = {}): ReduceStage {
  return {
    reads: options.reads,
    scanFor: options.scanFor,
    outcomes: { tsconfig: new Map(), tsResolve: new Map() },
    reports: { tsconfig: [], tsResolve: [] },
    writes: [],
    held: new Set(),
  };
}

/** The counter a root-dependence reason moves. */
const DEPENDENCE_COUNTER = {
  output: 'output',
  'outside-question': 'outsideQuestion',
  'absolute-in-write': 'absoluteInWrite',
} as const satisfies Readonly<Record<RootDependence, string>>;

/** What a step knows of one demanded subject once it is served or computed. */
export interface SettledSubject {
  readonly subject: string;
  /** Served from the store. */
  readonly served: boolean;
  /** Why it was computed, when it was: what serving said. */
  readonly missed?: Exclude<RecomputeReason, 'rootDependent'>;
  /** Every reason the computed subject depends on the root, the write scan's included. */
  readonly rootDependent: readonly RootDependence[];
  readonly callsValidated: number;
  readonly walkedFiles?: number;
  readonly outsideAsked?: readonly string[];
}

/**
 * Report one root's subjects: each one's outcome by `<root>:<subject>` on the stage, the report the
 * dump reads, and the step's counters.
 */
export function reportSubjects(stage: ReduceStage, reduce: ReduceName, root: string, subjects: readonly SettledSubject[]): Map<string, SubjectOutcome> {
  const outcomes = new Map<string, SubjectOutcome>();
  const reports: SubjectReport[] = [];
  const tally = { served: 0, recomputed: 0, reasons: new Map<string, number>(), dependence: new Map<string, number>() };
  for (const settled of subjects) {
    const first = ROOT_DEPENDENCE_ORDER.find((reason) => settled.rootDependent.includes(reason)) ?? null;
    const outcome = outcomeOfSettled(settled, first);
    outcomes.set(`${root}:${settled.subject}`, outcome);
    stage.outcomes[reduce].set(`${root}:${settled.subject}`, outcome);
    reports.push({ subject: settled.subject, outcome, rootDependence: first, callsValidated: settled.callsValidated, walkedFiles: settled.served ? null : settled.walkedFiles ?? null, outsideAsked: settled.outsideAsked === undefined ? null : { total: settled.outsideAsked.length, first: settled.outsideAsked.slice(0, OUTSIDE_ASKED_SHOWN) } });
    if (settled.served) {
      tally.served += 1;
      continue;
    }
    tally.recomputed += 1;
    tally.reasons.set(outcome, (tally.reasons.get(outcome) ?? 0) + 1);
    if (first !== null) tally.dependence.set(DEPENDENCE_COUNTER[first], (tally.dependence.get(DEPENDENCE_COUNTER[first]) ?? 0) + 1);
  }
  stage.reports[reduce].push({ root, subjects: reports });
  countOutcomes(reduce, tally);
  return outcomes;
}

/** @returns A settled subject's outcome: served, root-dependent when a reason says so, else why it was computed */
function outcomeOfSettled(settled: SettledSubject, firstReason: RootDependence | null): SubjectOutcome {
  if (settled.served) return 'served';
  if (firstReason !== null) return 'rootDependent';
  return settled.missed ?? 'storeOff';
}

/** Count one root's outcomes against the step's counters. */
function countOutcomes(reduce: ReduceName, tally: { served: number; recomputed: number; reasons: ReadonlyMap<string, number>; dependence: ReadonlyMap<string, number> }): void {
  const count = (name: Exclude<WorkCounter, 'git.calls'>, n: number): void => {
    if (n > 0) countWork(name, n);
  };
  count(`reduce.${reduce}.subjectsServed`, tally.served);
  count(`reduce.${reduce}.subjectsRecomputed`, tally.recomputed);
  count(`reduce.${reduce}.recomputed.absent`, tally.reasons.get('absent') ?? 0);
  count(`reduce.${reduce}.recomputed.changed`, tally.reasons.get('changed') ?? 0);
  count(`reduce.${reduce}.recomputed.rootDependent`, tally.reasons.get('rootDependent') ?? 0);
  count(`reduce.${reduce}.recomputed.storeOff`, tally.reasons.get('storeOff') ?? 0);
  count(`reduce.${reduce}.rootDependent.output`, tally.dependence.get('output') ?? 0);
  // Only the tsconfig step asks a question that decides its answer; the resolve step answers every outside question by rule.
  if (reduce === 'tsconfig') count('reduce.tsconfig.rootDependent.outsideQuestion', tally.dependence.get('outsideQuestion') ?? 0);
  count(`reduce.${reduce}.rootDependent.absoluteInWrite`, tally.dependence.get('absoluteInWrite') ?? 0);
}

/** A computed answer, ready to file if it depends on nothing about the root. */
interface ComputedAnswer {
  readonly reduce: ReduceName;
  readonly subject: string;
  readonly anchor: string;
  /** The subject's recorded calls, encoded. */
  readonly calls: string;
  /** The exact text the document is stored under. */
  readonly documentText: string;
  /** The document, as the write scan reads it. */
  readonly document: unknown;
  /** In `compareRows` order. */
  readonly rows: RootlessRows<string>;
  readonly rootDependent: readonly RootDependence[];
}

/**
 * Decide whether a computed answer is filed: with the store on, scan it for the root's own location
 * (a hit makes it root-dependent, `absolute-in-write`), and queue its write when nothing makes it so.
 */
export function fileComputed(stage: ReduceStage, scan: WriteScan | undefined, answer: ComputedAnswer): readonly RootDependence[] {
  if (stage.reads === undefined) return answer.rootDependent;
  const reasons = [...answer.rootDependent];
  if (reasons.length === 0 && scan?.({ reduce: answer.reduce, document: answer.document, rows: answer.rows }) !== undefined) reasons.push('absolute-in-write');
  if (reasons.length > 0) return reasons;
  const key = reduceKeyOf(answer.reduce, answer.subject, answer.calls);
  stage.writes.push({ reduce: answer.reduce, subject: answer.subject, anchor: answer.anchor, key, calls: answer.calls, document: answer.documentText, rows: answer.rows });
  stage.held.add(key);
  return reasons;
}

/**
 * SQLite's primary result codes of a store that could not take a write for want of the machine, not
 * of the caller: `SQLITE_BUSY` (5), `SQLITE_LOCKED` (6), `SQLITE_IOERR` (10) and `SQLITE_FULL` (13).
 * `node:sqlite` files every failure under one `code`, so the result code in `errcode` says which.
 */
const STORE_FAULT_RESULT_CODES: ReadonlySet<number> = new Set([5, 6, 10, 13]);

/**
 * Whether `error`, or anything on its `cause` chain, is the store failing for want of the machine: a
 * busy or locked database, an I/O error, a full disk. A `TypeError` or any other bug is not.
 *
 * @param error - Anything a store write threw
 * @returns True for a store fault
 */
function isStoreFault(error: unknown): boolean {
  if (fsFaultOf(error) !== undefined) return true;
  for (let current = error; current instanceof Error; current = current.cause) {
    const { code, errcode } = current as Error & { code?: unknown; errcode?: unknown };
    if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && STORE_FAULT_RESULT_CODES.has(errcode & 0xff)) return true;
  }
  return false;
}

/**
 * File the run's computed answers in one write, holding every key served or written this run. A run
 * that served every subject writes nothing, and still re-stamps the keys it served, so a live set
 * served every run is never the oldest in the ledger when another run's write evicts past the budget.
 *
 * A write that files nothing, only the re-stamp of the keys a run served, is a courtesy to the ledger:
 * when it fails for want of the machine (a store fault: busy, locked, I/O, disk full) the run still
 * holds a complete answer, so it is counted (`reduce.restampFailed`) and does not fail the run. Any
 * other failure is a bug and is rethrown.
 *
 * @throws Whatever the store's write throws when it files an answer, or when it is not a store fault
 */
export async function flushReduces(stage: ReduceStage): Promise<void> {
  if (stage.reads === undefined || (stage.writes.length === 0 && stage.held.size === 0)) return;
  try {
    await stage.reads.writeReduceSubjects(stage.writes, [...stage.held]);
  } catch (error) {
    if (stage.writes.length > 0 || !isStoreFault(error)) throw error;
    countWork('reduce.restampFailed', 1);
  }
}

/**
 * Every field of a computed answer a write scan reads, named `<document or relation>.<field>` as
 * {@link ROOT_RELATIVE_PATH_FIELDS} names the root-relative ones. A path option goes under
 * `document.options`, so a rooted value there is a hit; every other option, and every verbatim
 * user-text field, is only read as a prefix of the root's own location.
 */
export function* scanFieldsOf(item: WriteScanItem, pathOptions: ReadonlySet<string>): Generator<{ readonly field: string; readonly value: unknown }> {
  const document = item.document as Readonly<Record<string, unknown>>;
  if (item.reduce === 'tsconfig') yield* tsconfigDocumentFields(document, pathOptions);
  else yield { field: 'document.path', value: document['path'] };
  for (const [relation, rows] of Object.entries(item.rows)) {
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) yield { field: `${relation}.${column}`, value };
    }
  }
}

/** @returns The fields of a tsconfig document: its path fields under their names, the rest verbatim */
function* tsconfigDocumentFields(document: Readonly<Record<string, unknown>>, pathOptions: ReadonlySet<string>): Generator<{ readonly field: string; readonly value: unknown }> {
  const options = (document['options'] ?? {}) as Readonly<Record<string, unknown>>;
  const pathValues: Record<string, unknown> = {};
  const verbatim: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(options)) (pathOptions.has(name) || name === 'configFile' ? pathValues : verbatim)[name] = value;
  yield { field: 'document.options', value: pathValues };
  yield { field: 'document.options.verbatim', value: verbatim };
  yield { field: 'document.fileNames', value: document['fileNames'] };
  yield { field: 'document.extends', value: document['extends'] };
  const references = (document['projectReferences'] ?? []) as ReadonlyArray<Readonly<Record<string, unknown>>>;
  yield { field: 'document.projectReferences.path', value: references.map((reference) => reference['path']) };
  yield { field: 'document.projectReferences.originalPath', value: references.map((reference) => reference['originalPath']) };
  yield { field: 'document.outputs', value: document['outputs'] };
  yield { field: 'document.referenceOutputs', value: document['referenceOutputs'] };
  yield { field: 'document.reachesOutsideGit', value: document['reachesOutsideGit'] };
  yield { field: 'document.outsideAsks', value: document['outsideAsks'] };
}
