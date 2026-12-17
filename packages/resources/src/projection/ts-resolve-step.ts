/**
 * The TypeScript resolve step: `ts_import_targets`, `ts_program_files` and
 * `ts_import_conditions`, derived per run from the `ts` instance's rows, the tsconfig step's
 * documents, the workspace link table, git content and TypeScript's own resolver.
 *
 * It is the one main-thread importer of the vendored TypeScript loader (`vendored-typescript.ts`);
 * every module it calls takes TypeScript as a parameter. On the main thread TypeScript reads strings
 * and options only: resolution, and the parse of a stand-in whose text is one of a closed template
 * set, never a document's bytes. Nothing here reads disk: the host is a virtual isolated install
 * answered from the root's tree (`root-answers.ts`, `ts-resolve-answers.ts`), TypeScript sees only
 * synthetic paths (`synthetic-root.ts`), and every row comes through the declared-reads handle.
 *
 * ## The subjects
 *
 * The subjects are the tsconfig step's documents for one root, in demanded order. Each one is
 * computed by `resolveConfigSubject` (`ts-resolve-subject.ts`) over a recording handle; this step
 * builds each root's inputs, loops the subjects in root and config order, counts what each counted,
 * and turns the first one that could not finish into the step's refusal. A subject's rows are kept
 * as a part (`ReducedPart`) of each relation, and published sorted by the relation's key.
 *
 * ## What it reads
 *
 * Every routed `ts` pair, every other listed path with a TS/JS extension (so the handle answers its
 * absence, with its reason and remedy, instead of a missing read) and every git-content
 * `package.json` outside `node_modules`, declared once per root; the handle reads them on demand.
 *
 * ## Refusals: every one refuses all three relations
 *
 * - The tsconfig family's refusal, as it stands (no TypeScript is loaded).
 * - A file a closure reaches (a root file, or a `file` target) with a TS/JS extension the handle
 *   answers `absent`: `DATA_REQUEST_UNROUTED` when it is not routed as `ts` (unrouted, `exclude`d,
 *   under `node_modules`), else the pair's own code (`TS_FILE_NO_ROWS`, ...), with the data stage's
 *   remedy and retryability; the message names the config and the file.
 * - A `package.json` TypeScript reads while it resolves, whose `json` pair has no rows, likewise.
 *
 * An unresolved reference is a row, never a refusal; `TS_OUTPUT_REDIRECT_AMBIGUOUS` and
 * `TS_VERSION_SKEW` are condition rows, never refusals.
 *
 * A read that finds a row set evicted throws the row-set tier's `StoredRowsEvictedError` unchanged,
 * so the lane's one retry runs.
 */

import { appendAll, compareCodeUnits, countWork, mapInOrder, VatError, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { callsDigest, encodeCalls, type RecordedCall } from '@vibe-agent-toolkit/utils/recorded-calls';

import type { GitContentRow } from '../schemas/projection-git-content.js';
import type { TsImportConditionRow, TsImportTargetRow, TsProgramFileRow } from '../schemas/projection-ts-resolve.js';
import type { TsRouteRow } from '../schemas/projection-ts.js';
import type { TsconfigClosureRow } from '../schemas/projection-tsconfig.js';
import { ResolveDocumentSchema, type ResolveDocument, type ResolveOutcome, type RootlessRows } from '../schemas/stored-reduce.js';
import { tsFacadeOver, type TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';
import { loadVendoredTypeScript, vendoredTypeScriptLacks, vendoredTypeScriptVersion } from '../vendored-typescript.js';

import type { DeclaredAnswer, DeclaredPair, DeclaredReads } from './declared-reads.js';
import { DERIVED_TABLES } from './derived-table-registry.js';
import { compareRows } from './export.js';
import { openIoWindow } from './io-window.js';
import { rootTreeOf, type RootFacts } from './root-answers.js';
import {
  fileComputed,
  reduceStageOf,
  reportSubjects,
  scanFieldsOf,
  serveReduce,
  type RecomputeReason,
  type ReducedPart,
  type ReduceAnswers,
  type ReduceStage,
  type SettledSubject,
  type WriteScanFactory,
} from './stored-reduce.js';
import type { ResolveCall, ResolveRun, RootDependence, WorkspaceRows } from './subject-handle.js';
import { leavesRootWithoutTypeScript, rootEdgeOf, type SyntheticPaths } from './synthetic-root.js';
import { resolveAnswersOf, resolveHandleOf, resolveRunStateOf, type ResolveRunState } from './ts-resolve-answers.js';
import { resolveConfigSubject } from './ts-resolve-subject.js';
import { missingResolveInternal } from './ts-stand-ins.js';
import { tsVariantOf } from './ts-variant.js';
import { versionSkewRows } from './ts-version-skew.js';
import { pathOptionNames } from './tsconfig-options.js';
import type { TsconfigAnswer, TsconfigRefusal } from './tsconfig-step.js';
import { inNodeModules, NO_WORKSPACE_LINKS, type WorkspaceLinkTable } from './workspace-links.js';
import type { WorkspaceAnswer } from './workspace-packages.js';

/** How a refusal of a missing internal names this step. */
const CALLER = 'the TypeScript resolve step';

const PACKAGE_JSON = 'package.json';

/** Joins a key's parts: a NUL, which no path or config name holds. */
const KEY_SEPARATOR = String.fromCodePoint(0);

/** What the step reads of a `ts` pair. */
const TS_TABLES: { readonly tables: readonly ['tsFiles', 'tsImports'] } = { tables: ['tsFiles', 'tsImports'] };

/** What the step reads of a `json` pair. */
const NODES: { readonly tables: readonly ['dataNodes'] } = { tables: ['dataNodes'] };

/** The three relations, in words, for a refusal's message. */
const RELATIONS = 'ts_import_targets, ts_program_files and ts_import_conditions';

/** Every relation's rows, each sorted by its key. */
export interface TsResolveRows {
  readonly targets: readonly TsImportTargetRow[];
  readonly programFiles: readonly TsProgramFileRow[];
  readonly conditions: readonly TsImportConditionRow[];
}

/**
 * The step's answer, with the TypeScript version that answered (the loaded module's `version`), or
 * the refusal that refuses all three relations. A refusal has the tsconfig family's shape, so the
 * stage publishes both alike; the family's own refusal is carried as it stands.
 */
export type TsResolveAnswer =
  | {
    readonly outcome: 'rows';
    readonly typescript: string;
    readonly rows: TsResolveRows;
    /** The three relations' rows as parts, by relation name: each subject's rows, and the skew rows under a null subject. */
    readonly parts: Readonly<Record<string, readonly ReducedPart[]>>;
  }
  | { readonly outcome: 'refused'; readonly typescript: string | null; readonly refusal: TsconfigRefusal };

/**
 * What the step reads: everything the data stage holds once the workspace and tsconfig steps have
 * run (filled from the stage, after the tsconfig step).
 */
interface TsResolveInput {
  /** Every root of the run, in order. TypeScript sees the synthetic root; a root's path is only the write scan's, and is read by nothing else. */
  readonly roots: ReadonlyArray<{ readonly id: string; readonly path?: string }>;
  /** The tsconfig step's answer: its per-root documents, or the refusal that refuses this step too. */
  readonly tsconfig: TsconfigAnswer;
  /** The workspace step's answer: the member names and the skew rows read its rows; a refused or absent answer gives none. */
  readonly workspace: WorkspaceAnswer | undefined;
  /** Each root's workspace link table (the one the tsconfig job was handed), by root id; a root absent here has no links. */
  readonly links: ReadonlyMap<string, WorkspaceLinkTable>;
  /** Each root's recorded case rule (`foldsCase` of the root's disk), by root id; the one rule both steps read. */
  readonly foldsCase: ReadonlyMap<string, boolean>;
  /** The run's git content (`git_content`), every root. */
  readonly gitContent: readonly GitContentRow[];
  /** The run's `ts__routes` rows, every root: the routed TS/JS files whose pairs the step reads. */
  readonly tsRoutes: readonly TsRouteRow[];
  /** The handle over a declared set: the step builds one per root, and one more to read a refusal's absence. */
  readonly declaredReads: (declared: readonly DeclaredPair[]) => DeclaredReads;
  /** The TypeScript to resolve with; the vendored loader's module when absent. A test passes a wrapped module here. */
  readonly typescript?: typeof ts;
  /** The run's reduce tier: the reader and the write scan. Absent: the store is off, and every demanded config is walked. */
  readonly reduce?: ReduceStage;
}

/** Thrown inside the step to refuse the three relations; caught once, never past the step. */
class Refused extends VatError {
  constructor(readonly refusal: TsconfigRefusal) {
    super(refusal.code, refusal.message);
  }
}

/** An absent answer of the handle. */
type Absent = Extract<DeclaredAnswer<never>, { state: 'absent' }>;

/** One root's subjects' rows, rooted and sorted, and the parts they make. */
interface RootRows {
  readonly targets: TsImportTargetRow[];
  readonly programFiles: TsProgramFileRow[];
  readonly conditions: TsImportConditionRow[];
  readonly parts: Record<string, ReducedPart[]>;
}

/** The relation names a part is kept under. */
const TARGETS = 'ts_import_targets';
const PROGRAM_FILES = 'ts_program_files';
const CONDITIONS = 'ts_import_conditions';

/**
 * Resolve the import graph of every demanded config of every root.
 *
 * @param input - The run's roots, the tsconfig and workspace answers, links, case rules, git content, routes and handle
 * @returns The rows, or the refusal of all three relations
 * @throws {import('../parse-cache.js').ParserUnavailableError} When the vendored TypeScript cannot load or lacks an internal the step calls
 * @throws A `StoredRowsEvictedError` of the row-set tier, store on, from the handle
 */
export async function resolveTsImports(input: TsResolveInput): Promise<TsResolveAnswer> {
  const { tsconfig } = input;
  if (tsconfig.outcome === 'refused') return { outcome: 'refused', typescript: tsconfig.typescript, refusal: tsconfig.refusal };
  const window = { close: openIoWindow() };
  // TypeScript loads when the first subject is computed, never for a run every subject of which is served.
  const loaded: { value?: Promise<TsFacade> } = {};
  const facadeOf = (): Promise<TsFacade> => {
    loaded.value ??= (async () => {
      // Loading may stat the disk (its case-sensitivity probe, skipped on Windows), which is not resolution: outside the window.
      window.close();
      const typescript = input.typescript ?? await loadVendoredTypeScript();
      const missing = missingResolveInternal(typescript);
      if (missing !== undefined) throw vendoredTypeScriptLacks(missing, CALLER);
      window.close = openIoWindow();
      return tsFacadeOver(typescript);
    })();
    return loaded.value;
  };
  try {
    return await resolveRoots(input, tsconfig, facadeOf);
  } catch (error) {
    if (error instanceof Refused) return { outcome: 'refused', typescript: vendoredTypeScriptVersion(), refusal: error.refusal };
    throw error;
  } finally {
    window.close();
  }
}

/** @returns Every root's rows and parts, each relation sorted by its key */
async function resolveRoots(input: TsResolveInput, tsconfig: Extract<TsconfigAnswer, { outcome: 'rows' }>, facadeOf: () => Promise<TsFacade>): Promise<TsResolveAnswer> {
  const all: RootRows = { targets: [], programFiles: [], conditions: [], parts: { [TARGETS]: [], [PROGRAM_FILES]: [], [CONDITIONS]: [] } };
  const closure = tsconfig.rows.closure;
  const workspace = input.workspace?.outcome === 'rows' ? input.workspace : undefined;
  const stage = input.reduce ?? reduceStageOf();
  // One root at a time: the first refusal refuses the relations, so no later root resolves.
  const roots = await mapInOrder(input.roots, (root) => new RootResolution(root, input, { tsconfig, closure, workspace, facadeOf, stage }).resolve());
  for (const rows of roots) {
    appendAll(all.targets, rows.targets);
    appendAll(all.programFiles, rows.programFiles);
    appendAll(all.conditions, rows.conditions);
    for (const name of Object.keys(all.parts)) appendAll(all.parts[name] ?? [], rows.parts[name] ?? []);
  }
  return {
    outcome: 'rows',
    typescript: vendoredTypeScriptVersion(),
    rows: {
      targets: all.targets.toSorted(compareRows(DERIVED_TABLES.tsImportTargets)),
      programFiles: all.programFiles.toSorted(compareRows(DERIVED_TABLES.tsProgramFiles)),
      conditions: all.conditions.toSorted(compareRows(DERIVED_TABLES.tsImportConditions)),
    },
    parts: all.parts,
  };
}

/**
 * How a run's write scan is made: TypeScript's path functions are loaded when the first computed
 * answer is scanned, so a fully served run, or one that writes nothing, loads none. The one place the
 * main thread loads them for the scan, since this module is the main thread's one importer of the loader.
 *
 * @returns The factory the run's reduce tier is made with
 */
export function writeScanFactory(): WriteScanFactory {
  let loaded: Promise<TsFacade> | undefined;
  return async (root, foldsCase) => {
    loaded ??= loadVendoredTypeScript().then((typescript) => tsFacadeOver(typescript));
    const facade = await loaded;
    const edge = rootEdgeOf(facade.internals, root.path, foldsCase);
    const pathOptions: ReadonlySet<string> = new Set(pathOptionNames(facade));
    return (item) => edge.rootPlaceIn(scanFieldsOf(item, pathOptions));
  };
}

/** What every root's resolution shares. */
interface Shared {
  readonly tsconfig: Extract<TsconfigAnswer, { outcome: 'rows' }>;
  readonly closure: readonly TsconfigClosureRow[];
  readonly workspace: WorkspaceRows | undefined;
  readonly facadeOf: () => Promise<TsFacade>;
  readonly stage: ReduceStage;
}

/** The three relations' names, in the order a stored answer files them. */
const RESOLVE_RELATIONS = [TARGETS, PROGRAM_FILES, CONDITIONS] as const;

/** The calls a resolve subject records, by kind: a kind added without an entry here does not compile. */
const RESOLVE_KINDS_RECORD = {
  contentPath: true, fileExists: true, directoryExists: true, realpath: true, caseRule: true,
  packageText: true, facts: true, output: true, underOutput: true, member: true, linkVisible: true, config: true, referencedSource: true,
} as const satisfies Readonly<Record<ResolveCall, true>>;

/** @returns The kinds a stored resolve subject's calls may hold */
const RESOLVE_KINDS = Object.keys(RESOLVE_KINDS_RECORD) as readonly ResolveCall[];

/** The one member of `SyntheticPaths` the run state reads; any other is a defect of the caller. */
const STATE_PATHS = new Proxy({ leavesRoot: leavesRootWithoutTypeScript }, {
  get(target, member) {
    if (member === 'leavesRoot') return target.leavesRoot;
    throw new Error(`The resolve run state read '${String(member)}' of the path rules, which it answers without TypeScript.`);
  },
}) as unknown as SyntheticPaths;

/** @returns A row without its `root` column */
function withoutRoot(row: { readonly root: string }): Readonly<Record<string, unknown>> {
  const rest: Record<string, unknown> = { ...row };
  delete rest['root'];
  return rest;
}

/** @returns The order parts are filed in: the skew rows (no subject) first, then each subject by code units */
function comparePartSubjects(left: ReducedPart, right: ReducedPart): number {
  if (left.subject === null || right.subject === null) return Number(left.subject !== null) - Number(right.subject !== null);
  return compareCodeUnits(left.subject, right.subject);
}

/** One computed subject: what it came to, and what that took. */
interface Computed {
  readonly result: Awaited<ReturnType<typeof resolveConfigSubject>>;
  readonly calls: string;
  readonly rootDependent: readonly RootDependence[];
  /** Every distinct outside path the subject's resolution asked, in the order asked. */
  readonly outsideAsked: readonly string[];
}

/** @returns The stored document of an outcome: the outcome without its rows */
function documentOf(outcome: ResolveOutcome): ResolveDocument {
  if (outcome.outcome === 'resolved') return { outcome: 'resolved' };
  return outcome;
}

/** @returns An outcome's rows as the tier stores them: each relation without `root`, in key order */
function storedRowsOf(outcome: ResolveOutcome): RootlessRows<string> {
  if (outcome.outcome !== 'resolved') return { [TARGETS]: [], [PROGRAM_FILES]: [], [CONDITIONS]: [] };
  const sorted = (name: (typeof RESOLVE_RELATIONS)[number], table: Parameters<typeof compareRows>[0]): readonly Record<string, unknown>[] =>
    (outcome.rows[name] as readonly Record<string, unknown>[]).toSorted(compareRows(table));
  return {
    [TARGETS]: sorted(TARGETS, DERIVED_TABLES.tsImportTargets),
    [PROGRAM_FILES]: sorted(PROGRAM_FILES, DERIVED_TABLES.tsProgramFiles),
    [CONDITIONS]: sorted(CONDITIONS, DERIVED_TABLES.tsImportConditions),
  };
}

/** One root's resolve: its inputs, its subjects in order, and its rows. */
class RootResolution {
  readonly #id: string;
  readonly #path: string;
  readonly #input: TsResolveInput;
  readonly #shared: Shared;
  readonly #declared = new Map<string, DeclaredPair>();
  /** The handle over the declared set, rebuilt when the set grows. */
  #reads: { readonly size: number; readonly handle: DeclaredReads } | undefined;

  constructor(root: { readonly id: string; readonly path?: string }, input: TsResolveInput, shared: Shared) {
    this.#id = root.id;
    this.#path = root.path ?? '';
    this.#input = input;
    this.#shared = shared;
  }

  /**
   * @returns The root's rows and parts
   * @throws Refused when a subject reaches a file or a `package.json` with no rows
   */
  async resolve(): Promise<RootRows> {
    const rows: RootRows = { targets: [], programFiles: [], conditions: [], parts: { [TARGETS]: [], [PROGRAM_FILES]: [], [CONDITIONS]: [] } };
    const { workspace, stage } = this.#shared;
    if (workspace !== undefined) this.#addSkew(rows, versionSkewRows(this.#id, workspace.dependencies, vendoredTypeScriptVersion()));
    const answer = this.#shared.tsconfig.perRoot.get(this.#id);
    const subjects = [...answer?.documents.keys() ?? []];
    if (subjects.length === 0) return rows;
    const run = this.#run();
    const state = resolveRunStateOf(run, STATE_PATHS);
    const served = await this.#serve(run, state, subjects);
    const computed = await this.#computeMissed(run, state, subjects.filter((subject) => !served.served.has(subject)));
    const refusals = await this.#refusalsOf(computed);
    const settled = await this.#settle(computed, refusals, served);
    reportSubjects(stage, 'tsResolve', this.#id, settled);
    const storedRows = await this.#storedRows([...served.served.values()].filter((each) => each.document.outcome === 'resolved').map((each) => each.key));
    await mapInOrder(subjects, async (subject) => {
      countWork('resolve.ts.configs', 1);
      const found = served.served.get(subject);
      if (found !== undefined) {
        if (found.document.outcome !== 'resolved') throw await this.#refusal(subject, found.document);
        this.#addSubject(rows, subject, storedRows.get(found.key) ?? { [TARGETS]: [], [PROGRAM_FILES]: [], [CONDITIONS]: [] }, found.key);
        return;
      }
      const result = computed.get(subject)?.result.outcome;
      if (result === undefined) throw new Error(`The resolve step demanded '${subject}' and neither served nor computed it.`);
      if (result.outcome !== 'resolved') throw refusals.get(subject) ?? await this.#refusal(subject, result);
      this.#addSubject(rows, subject, result.rows);
    });
    for (const name of Object.keys(rows.parts)) rows.parts[name]?.sort(comparePartSubjects);
    return rows;
  }

  /** @returns The root's resolve inputs, with its declared pairs set and its handle over them */
  #run(): ResolveRun {
    const input = this.#input;
    const listing = input.gitContent.filter((row) => row.root === this.#id).map((row) => row.path);
    const facts: RootFacts = { listing, links: input.links.get(this.#id) ?? NO_WORKSPACE_LINKS, foldsCase: input.foldsCase.get(this.#id) ?? false };
    const routes = input.tsRoutes.filter((route) => route.root === this.#id);
    this.#declare(listing, routes);
    const tsconfig = this.#shared.tsconfig.perRoot.get(this.#id);
    if (tsconfig === undefined) throw new Error(`The tsconfig step answered no documents for root '${this.#id}'.`);
    return {
      root: this.#id,
      tree: rootTreeOf(facts),
      tsconfig,
      closure: this.#shared.closure.filter((row) => row.root === this.#id),
      workspace: this.#shared.workspace,
      // Grows with the declared set: a stored call may name a path the run no longer lists.
      declaredReads: { read: (pairs, request) => this.#declaredReads().read(pairs, request), identify: (pairs) => this.#declaredReads().identify(pairs) },
      tsRoutes: routes,
    };
  }

  /** @returns The handle over every pair declared so far */
  #declaredReads(): DeclaredReads {
    if (this.#reads !== undefined && this.#reads.size === this.#declared.size) return this.#reads.handle;
    const handle = this.#input.declaredReads([...this.#declared.values()]);
    this.#reads = { size: this.#declared.size, handle };
    return handle;
  }

  /** Declare every routed `ts` pair, every other listed TS/JS path, and every git-content `package.json` outside `node_modules`. */
  #declare(listing: readonly string[], routes: readonly TsRouteRow[]): void {
    for (const route of routes) this.#add({ root: this.#id, path: route.path, instance: 'ts', variant: route.variant });
    for (const path of listing.filter((each) => !inNodeModules(each)).toSorted(compareCodeUnits)) {
      const variant = tsVariantOf(path);
      if (variant !== undefined) this.#add({ root: this.#id, path, instance: 'ts', variant });
      if (path === PACKAGE_JSON || path.endsWith(`/${PACKAGE_JSON}`)) this.#add({ root: this.#id, path, instance: 'data', variant: 'json' });
    }
  }

  #add(pair: DeclaredPair): void {
    const key = [pair.path, pair.instance].join(KEY_SEPARATOR);
    if (!this.#declared.has(key)) this.#declared.set(key, pair);
  }

  /** Declare the pairs a stored call names that the run does not list: its identity is then the handle's absence code, never a refusal to ask. */
  #declareCalled(calls: readonly RecordedCall<ResolveCall>[], routes: ReadonlyMap<string, TsRouteRow>): void {
    for (const call of calls) {
      if (call.kind === 'facts') {
        const variant = routes.get(call.question)?.variant ?? tsVariantOf(call.question);
        if (variant !== undefined) this.#add({ root: this.#id, path: call.question, instance: 'ts', variant });
      } else if (call.kind === 'packageText' && (call.question === PACKAGE_JSON || call.question.endsWith(`/${PACKAGE_JSON}`)) && !inNodeModules(call.question)) {
        this.#add({ root: this.#id, path: call.question, instance: 'data', variant: 'json' });
      }
    }
  }

  /** @returns What the store served of the subjects, and why it did not serve the rest */
  async #serve(run: ResolveRun, state: ResolveRunState, subjects: readonly string[]): Promise<Awaited<ReturnType<typeof serveReduce<ResolveCall, ResolveDocument>>>> {
    const { stage } = this.#shared;
    // A document that depends on the root's location is never stored, so no stored answer is looked up for it.
    const lookups = subjects.filter((subject) => run.tsconfig.outcomes.get(`${this.#id}:${subject}`) !== 'rootDependent');
    const dependent = subjects.filter((subject) => !lookups.includes(subject));
    const found = await serveReduce<ResolveCall, ResolveDocument>({
      reduce: 'tsResolve',
      kinds: RESOLVE_KINDS,
      reads: stage.reads,
      subjects: lookups.map((subject) => ({ reduce: 'tsResolve', subject, anchor: callsDigest(run.tsconfig.documents.get(subject)?.text ?? '') })),
      answers: (subject) => this.#replayAnswers(run, state, subject),
      document: ResolveDocumentSchema,
    });
    for (const each of found.served.values()) stage.held.add(each.key);
    return { served: found.served, missed: new Map([...found.missed, ...dependent.map((subject) => [subject, 'absent' as const] as const)]), validated: found.validated };
  }

  /** @returns The subject's answers, declaring what its stored calls name before they are identified */
  #replayAnswers(run: ResolveRun, state: ResolveRunState, subject: string): ReduceAnswers<ResolveCall> {
    const answers = resolveAnswersOf(run, subject, state);
    return {
      answers: answers.answers,
      prepare: (calls) => {
        const named = [...calls];
        this.#declareCalled(named, state.routes);
        return answers.prepare(named);
      },
    };
  }

  /** @returns Each subject no stored answer served, computed in order, with its recorded calls */
  async #computeMissed(run: ResolveRun, state: ResolveRunState, missed: readonly string[]): Promise<Map<string, Computed>> {
    const computed = new Map<string, Computed>();
    if (missed.length === 0) return computed;
    const facade = await this.#shared.facadeOf();
    await mapInOrder(missed, async (subject) => {
      computed.set(subject, await this.#subject(run, state, facade, subject));
    });
    return computed;
  }

  /** @returns One subject's outcome, counts and record, its counts counted */
  async #subject(run: ResolveRun, state: ResolveRunState, facade: TsFacade, subject: string): Promise<Computed> {
    const answers = resolveAnswersOf(run, subject, state);
    const { handle, recorded } = resolveHandleOf(run, subject, facade, answers.answers, state);
    // A document that depends on the root's location makes every resolve subject over it root-dependent.
    if (run.tsconfig.outcomes.get(`${this.#id}:${subject}`) === 'rootDependent') handle.dependsOnRoot('output');
    const result = await resolveConfigSubject(handle);
    countWork('resolve.ts.configsRecomputed', 1);
    for (const name of Object.keys(result.counts) as Array<Exclude<WorkCounter, 'git.calls'>>) {
      const count = result.counts[name] ?? 0;
      if (count > 0) countWork(name, count);
    }
    const record = recorded();
    return { result, calls: encodeCalls(record.calls), rootDependent: record.rootDependent, outsideAsked: record.outsideAsked };
  }

  /** @returns The refusal of each computed subject that stopped: whether its absence may be retried decides whether its answer is filed */
  async #refusalsOf(computed: ReadonlyMap<string, Computed>): Promise<Map<string, Refused>> {
    const stopped = [...computed].flatMap(([subject, each]) => (each.result.outcome.outcome === 'resolved' ? [] : [[subject, each.result.outcome] as const]));
    return new Map(await mapInOrder(stopped, async ([subject, outcome]) => [subject, await this.#refusal(subject, outcome)] as const));
  }

  /**
   * Report every subject, and file the computed ones the root does not decide: scanned for the root's
   * own location (store on), and written unless one reason makes it root-dependent or its absence is
   * one a rerun may answer.
   */
  async #settle(computed: ReadonlyMap<string, Computed>, refusals: ReadonlyMap<string, Refused>, served: { readonly served: ReadonlyMap<string, unknown>; readonly missed: ReadonlyMap<string, string>; readonly validated: ReadonlyMap<string, number> }): Promise<SettledSubject[]> {
    const { stage, tsconfig } = this.#shared;
    const documents: ReadonlyMap<string, { readonly text: string }> = tsconfig.perRoot.get(this.#id)?.documents ?? new Map();
    const fileable = [...computed].filter(([subject, each]) => each.rootDependent.length === 0 && refusals.get(subject)?.refusal.retryable !== true);
    const scan = stage.reads !== undefined && stage.scanFor !== undefined && fileable.length > 0 ? await stage.scanFor({ id: this.#id, path: this.#path }, this.#input.foldsCase.get(this.#id) ?? false) : undefined;
    const settled: SettledSubject[] = [];
    for (const subject of documents.keys()) {
      const callsValidated = served.validated.get(subject) ?? 0;
      const each = computed.get(subject);
      if (each === undefined) {
        settled.push({ subject, served: true, rootDependent: [], callsValidated });
        continue;
      }
      const missed = (served.missed.get(subject) ?? 'storeOff') as Exclude<RecomputeReason, 'rootDependent'>;
      const retryable = refusals.get(subject)?.refusal.retryable === true;
      const rootDependent = retryable ? each.rootDependent : fileComputed(stage, scan, {
        reduce: 'tsResolve',
        subject,
        anchor: callsDigest(documents.get(subject)?.text ?? ''),
        calls: each.calls,
        documentText: JSON.stringify(documentOf(each.result.outcome)),
        document: documentOf(each.result.outcome),
        rows: storedRowsOf(each.result.outcome),
        rootDependent: each.rootDependent,
      });
      settled.push({ subject, served: false, missed, rootDependent, callsValidated, walkedFiles: each.result.counts['resolve.ts.files'] ?? 0, outsideAsked: each.outsideAsked });
    }
    return settled;
  }

  /** @returns The stored rows of each key, by key, for the three relations */
  async #storedRows(keys: readonly string[]): Promise<Map<string, RootlessRows<string>>> {
    const rows = new Map<string, Record<string, readonly Record<string, unknown>[]>>(keys.map((key) => [key, {}]));
    const { reads } = this.#shared.stage;
    if (reads === undefined || keys.length === 0) return rows as Map<string, RootlessRows<string>>;
    const byRelation = await mapInOrder(RESOLVE_RELATIONS, async (relation) => [relation, await reads.reducedRows(keys, relation)] as const);
    for (const [relation, held] of byRelation) {
      for (const [key, each] of held) {
        const into = rows.get(key);
        if (into !== undefined) into[relation] = each[relation] ?? [];
      }
    }
    return rows as Map<string, RootlessRows<string>>;
  }

  /** Keep a subject's rows: rooted and sorted for the relations, rootless for the parts (a served subject's part is a copy from the store). */
  #addSubject(rows: RootRows, subject: string, resolved: RootlessRows<string>, key?: string): void {
    const rooted = <Row extends { readonly root: string }>(name: (typeof RESOLVE_RELATIONS)[number], table: Parameters<typeof compareRows>[0]): Row[] =>
      (resolved[name] ?? []).map((row) => ({ root: this.#id, ...row }) as unknown as Row).toSorted(compareRows(table));
    const targets = rooted<TsImportTargetRow>(TARGETS, DERIVED_TABLES.tsImportTargets);
    const programFiles = rooted<TsProgramFileRow>(PROGRAM_FILES, DERIVED_TABLES.tsProgramFiles);
    const conditions = rooted<TsImportConditionRow>(CONDITIONS, DERIVED_TABLES.tsImportConditions);
    appendAll(rows.targets, targets);
    appendAll(rows.programFiles, programFiles);
    appendAll(rows.conditions, conditions);
    const part = (held: readonly { readonly root: string }[]): ReducedPart => (key === undefined
      ? { root: this.#id, subject, from: 'rows', rows: held.map(withoutRoot) }
      : { root: this.#id, subject, from: 'store', key });
    rows.parts[TARGETS]?.push(part(targets));
    rows.parts[PROGRAM_FILES]?.push(part(programFiles));
    rows.parts[CONDITIONS]?.push(part(conditions));
  }

  /** The workspace's version-skew rows: one part with a null subject, ahead of every subject's. */
  #addSkew(rows: RootRows, skew: readonly TsImportConditionRow[]): void {
    appendAll(rows.conditions, skew);
    rows.parts[CONDITIONS]?.push({ root: this.#id, subject: null, from: 'rows', rows: skew.map(withoutRoot) });
  }

  /**
   * The refusal of a subject that stopped: the handle's own absence answer for the file or package
   * it stopped at, read again through a handle over the declared set.
   */
  async #refusal(config: string, stopped: Extract<ResolveOutcome, { outcome: 'stuck' | 'packageNoRows' }>): Promise<Refused> {
    const pair: DeclaredPair = stopped.outcome === 'stuck'
      ? this.#declared.get([stopped.path, 'ts'].join(KEY_SEPARATOR)) ?? { root: this.#id, path: stopped.path, instance: 'ts', variant: stopped.variant }
      : this.#declared.get([stopped.path, 'data'].join(KEY_SEPARATOR)) ?? { root: this.#id, path: stopped.path, instance: 'data', variant: 'json' };
    this.#add(pair);
    const handle = this.#input.declaredReads([...this.#declared.values()]);
    const [answer] = stopped.outcome === 'stuck' ? await handle.read([pair], TS_TABLES) : await handle.read([pair], NODES);
    if (answer?.state !== 'absent') throw new Error(`The reached file '${stopped.path}' is not routed as ts, yet the handle answered it present.`);
    return this.#absent(config, answer);
  }

  /** @returns The refusal of a reached file (or a read `package.json`) with no rows, naming the config */
  #absent(config: string, answer: Absent): Refused {
    const { path, variant } = answer.pair;
    const needs = `'${config}' reaches '${path}' (${variant})`;
    if (answer.cause === 'unrouted') {
      return new Refused({
        code: answer.code,
        root: this.#id,
        path,
        message: `${needs}, and it cannot be read: ${answer.detail}. The resolve step reads only routed pairs, so ${RELATIONS} cannot answer.`,
        remedy: `${answer.remedy}; the resolved import graph answers only when every file a demanded config's program reaches is routed`,
        retryable: false,
      });
    }
    return new Refused({
      code: answer.code,
      root: this.#id,
      path,
      message: `${needs}, which has no rows this run (${answer.routeState} ${answer.code}), so ${RELATIONS} cannot answer.`,
      // The data stage's one remedy for the file, so this and its finding never disagree.
      remedy: answer.remedy,
      retryable: answer.retryable,
    });
  }

  get input(): TsResolveInput {
    return this.#input;
  }
}
