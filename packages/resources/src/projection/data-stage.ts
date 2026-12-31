/**
 * The row-set stage: route a run's realizations to every demanded instance's row sets (the `data`
 * instance's JSON, JSONC, JSON Lines, YAML, `.npmrc` and `.yarnrc.yml` files, the `ts` instance's TypeScript and JavaScript
 * files), serve each from the row-set tier or extract it, and say where every named relation's rows
 * come from.
 *
 * It runs after the population and before hydration, and only for the instances a statement names a
 * relation of ({@link rowSetDemandOf}): a run that names none of an instance's relations routes,
 * reads, decodes, extracts and writes nothing of that instance. Each instance is a descriptor
 * (`row-set-instances.ts`); one route, coverage, extract, write and read-back path serves them all.
 *
 * ## One state per routed pair
 *
 * Every statically routed path has one state this run, carried in its instance's routes relation
 * (`data__routes`, `ts__routes`): `facts` (its head row was read from the store or extracted now),
 * `defective` (the bytes or the file decide it) or `refused` (this run decided it), as the route
 * state schema defines them. A filesystem fault takes its state from the one fault table
 * (`fsFaultRefusal`, a source found as content): the fault is `defective` exactly where that table
 * says `INPUT_UNREADABLE`. Only `facts` of an instance are stored; a map's failures over the bytes are too (`map-stage.ts`). Every relation of an instance answers from its
 * `facts` pairs, and every pair that is not `facts` is a {@link RowSetDefect}: one error finding at
 * its path, its instance's lane-owned code (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`;
 * {@link rowSetDefectIssues}), so one broken file fails the run without blinding a statement over
 * the others.
 *
 * ## Git content only, for the `ts` instance
 *
 * A `ts` route is git content. On the git crawl every realization is, by construction. With the
 * filesystem crawl forced in a git tree the routing keeps only the paths in the run's memoized
 * snapshot's git content (`snapshotGitContentMembers`, symlinks excluded), so an ignored file is never
 * routed. With no git answer (outside a work tree, no git binary) the snapshot's own coded error is
 * the instance's refusal ({@link DataStageResult}`.refusals`): every statement naming a `ts` relation
 * is refused, and every other instance still stages.
 *
 * ## The resolve steps over the instances
 *
 * Each step runs only when one of its own relations is named, or a later step reads it, and only
 * the named steps' answers are published: the workspace step (its links), then the tsconfig step
 * (its parsed configs), then the TypeScript resolve step (`ts_import_targets`, `ts_program_files`,
 * `ts_import_conditions`), which reads both and the `ts` instance's rows. The resolve step is the one
 * main-thread loader of TypeScript, so a run naming none of its relations never loads it here.
 *
 * ## Store on, every consumer reads through the run's reader
 *
 * The coverage read decodes head rows only, of every demanded instance. What the stage extracts it
 * writes through ONE writer across instances (with the ids of what it was served and of every
 * earlier batch, of every instance, listed as covered at read, so no write evicts another instance's
 * row sets), then reads the head rows of what it wrote back through the reader, so the routes
 * relations and the states come from reader rows on every arm, and the named row-set tables are
 * copied inside SQLite from the store for exactly the run's `facts` row sets. `data__values` is
 * never built here: the stage hands over the routes and the nodes' source ({@link DataValuesSource})
 * and the backend joins them, so no node row is decoded for it. `ts_imports` reads the routed pairs'
 * imports through the reader, an extending read. A row set the reader or a copy finds gone is a
 * {@link StoredRowsEvictedError} of the row-set tier: the lane runs the stage once
 * more over a store nothing evicts from, a private file of the run's own. Store off, every relation
 * comes from the rows in hand, never mixed with stored rows in one attempt.
 */

import { anchoredAt, fsFaultRefusal, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, countWork, fsFaultOf, isVatError, mapWithConcurrency, safePath, toForwardSlash, type FsFaultClass } from '@vibe-agent-toolkit/utils';
import { gitFindRoot, GIT_NO_ANSWER_CODE, GIT_NOT_FOUND_CODE } from '@vibe-agent-toolkit/utils/git';
import { foldsCase as diskFoldsCase, realpathNativeSync } from '@vibe-agent-toolkit/utils/io';

import type { ContentKey, FileDecision, KeyedContent } from '../content-key.js';
import type { ParseDispatcher } from '../parse-dispatcher.js';
import { DATA_OUTPUT_CAPS, isParseLimitError, isParseWorkerDiedError, resolveParseLimits, type ParseLimitName } from '../parse-limits.js';
import type { RowSetJob, RowSetJobAnswer } from '../parse-pool.js';
import { DATA_INSTANCE, type DataRouteRow } from '../schemas/projection-data.js';
import type { GitContentRow } from '../schemas/projection-git-content.js';
import { TS_INSTANCE, type TsImportsRow, type TsRouteRow } from '../schemas/projection-ts.js';

import { BLOB_CONTENT_CHANGED, BLOB_NOT_TEXT, BLOB_UNREADABLE } from './blob-condition-codes.js';
import { isSizeRefusal, readKeyedContent, type RunContentCache } from './content-cache.js';
import { gitExtentSelected, snapshotGitContentMembers } from './crawl-source.js';
import type { FilePlace } from './crawl-source.js';
import { declaredReadsOver, rowsOfFacts, type DeclaredPair, type DeclaredReads, type DeclaredReadsFor, type RoutedPair, type RouteRow } from './declared-reads.js';
import { allDerivedSpecs, DERIVED_TABLES } from './derived-table-registry.js';
import { looksBinary } from './document-facts.js';
import { compareRows, type RowComparator } from './export.js';
import { type PlacedPath, type RootedExtents, rootsByExtent } from './extent-roots.js';
import type { RunRoot } from './identity.js';
import type { Position } from './line-index.js';
import { type NoRowsCause, PAIR_FAILURE_WORDS, type PairFailureCode } from './pair-failure-codes.js';
import { StoredRowsEvictedError, type QueryProjection } from './query-projection.js';
import { recordReduceOutcomes } from './reduce-outcomes-dump.js';
import { decideFile, isListedRealization, readsListedAs } from './router.js';
import { compareRowSetIds, rowSetIdText, type RowSetId, type RowSetIdOf, type RowSetIdText, type RowSetInstanceId } from './row-set-id.js';
import {
  descriptorDemanded,
  headTableOf,
  ROW_SET_INSTANCES,
  rowSetIdFor,
  rowSetInstance,
  type ExtractedTables,
  type NoRowsFinding,
  type RowSetDemand,
  type RowSetExtractor,
  type RowSetInstanceDescriptor,
  type RowSetInstanceTable,
  type RowSetRoutings,
} from './row-set-instances.js';
import type { RowSetTableName } from './row-set-table-registry.js';
import { runContentSource, type RunContentSource } from './run-population.js';
import { rowSetCoverage } from './store-hydration.js';
import type { FactStore, MapRowSetsRead, RowSetGroup, RowSetRead, RowSetRequest, WholeRowSet } from './store.js';
import type { StoreReads } from './stored-reads.js';
import { flushReduces, reduceStageOf, type ReduceStage, type SubjectOutcomes } from './stored-reduce.js';
import { tsImportsRows } from './ts-imports.js';
import { resolveTsImports, writeScanFactory, type TsResolveAnswer } from './ts-resolve-step.js';
import type { DeclaredTsconfig } from './tsconfig-declared.js';
import type { TsconfigJobAnswer, TsconfigJobInput, TsconfigTextLimits } from './tsconfig-parse.js';
import { isTsconfigRootInput, resolveTsconfig, type TsconfigAnswer } from './tsconfig-step.js';
import { workspaceLinks, type WorkspaceLinkTable } from './workspace-links.js';
import { isWorkspaceRootInput, resolveWorkspace, type WorkspaceAnswer } from './workspace-packages.js';

/** The workspace resolve step's relations: naming any one demands the stage and the step. */
const WORKSPACE_RELATIONS: ReadonlySet<string> = new Set(allDerivedSpecs().filter((spec) => spec.producer === 'workspace').map((spec) => spec.name));

/** The tsconfig resolve step's relations: naming any one demands the stage and the step. */
const TSCONFIG_RELATIONS: ReadonlySet<string> = new Set(allDerivedSpecs().filter((spec) => spec.producer === 'tsconfig').map((spec) => spec.name));

/** The TypeScript resolve step's relations: naming any one demands the stage, the step and every step it reads. */
const TS_RESOLVE_RELATIONS: ReadonlySet<string> = new Set(allDerivedSpecs().filter((spec) => spec.producer === 'tsResolve').map((spec) => spec.name));

/**
 * What each limit's breach is. A cap the bytes decide is `defective`; every other is `refused`. The
 * time caps are the run's (a loaded machine may pass on a rerun); heap and stack are the parse's own,
 * reached again on every run. `loadMs` never refuses a document (a parser that cannot load is a
 * broken install), and is a clock like `timeMs` should it ever. Keyed by the limit list, so a limit
 * the pool adds fails the typecheck here.
 */
const LIMIT_CAUSES: Readonly<Record<ParseLimitName, Extract<NoRowsCause, 'bytes-cap' | 'time-cap' | 'memory-cap'>>> = {
  inputBytes: 'bytes-cap',
  outputRows: 'bytes-cap',
  outputBytes: 'bytes-cap',
  outputDepth: 'bytes-cap',
  timeMs: 'time-cap',
  loadMs: 'time-cap',
  heapMb: 'memory-cap',
  stackMb: 'memory-cap',
};

/** What frees a run that holds as many bytes of rows as it may: the store takes them as they are extracted. */
const HELD_CAP_FIX = 'run with the projection store on, in a tree git can key, so each row set is written as it is extracted instead of held';

/**
 * What one cause of a pair with no rows means past who decided it (`CAUSE_DECIDED_BY`, in a leaf
 * the stored verdict schema reads too): whether a rerun may answer it, and its remedy, for a root
 * input of the workspace or tsconfig step (never routing it away, which refuses that step instead) and for any
 * other pair (whose remedy may route it away). A filesystem fault reads its remedy and its
 * retryability off the failure itself (its fault table's fix and state).
 */
interface CauseRule {
  readonly retryable: (failure: PairFailure) => boolean;
  readonly rootRemedy: (failure: PairFailure) => string;
  readonly remedy: (failure: PairFailure, routeAway: string) => string;
}

/** The remedy for a `defective` pair: the bytes will fail the same way on every run. */
function defectiveRemedy(_failure: PairFailure, routeAway: string): string {
  return `fix the file, or ${routeAway}`;
}

/**
 * The remedy for a pair the run refused that a rerun may answer: a file that changed or vanished
 * while the run read it, a parse that ran out of time, or a parse worker that died.
 */
function refusedRemedy(_failure: PairFailure, routeAway: string): string {
  return 'run again, after stopping whatever is writing the file if it changed or vanished while the run read it;'
    + ` if the same file is refused on every run, the parse is running out of time on it, so ${routeAway}`;
}

/** What a parse that runs out of heap or stack is told: the machine's caps, met again on a rerun here. */
const MEMORY_CAP_WORDS = 'its parse runs out of heap or stack on it on this machine';

/** A rule part that is the same for every failure of its cause. */
const always = <Value>(value: Value) => (): Value => value;

/**
 * Every cause's rule, keyed by the cause list, so a cause the stage adds fails the typecheck here:
 * the one table {@link noRowsRemedy} reads.
 */
const CAUSE_RULES: Readonly<Record<NoRowsCause, CauseRule>> = {
  'malformed': { retryable: always(false), rootRemedy: always('fix the file'), remedy: defectiveRemedy },
  'bytes-cap': {
    retryable: always(false),
    rootRemedy: always('make the file smaller or simpler; its bytes reach the same cap on every run'),
    remedy: defectiveRemedy,
  },
  'time-cap': {
    retryable: always(true),
    rootRemedy: always('run again; if the file is refused on every run, its parse runs out of time on it, so make the file smaller or simpler'),
    remedy: refusedRemedy,
  },
  'memory-cap': {
    retryable: always(false),
    rootRemedy: always(`make the file smaller or simpler; ${MEMORY_CAP_WORDS}`),
    remedy: (_failure, routeAway) => `${MEMORY_CAP_WORDS}: make the file smaller or simpler, or ${routeAway}`,
  },
  'changed': { retryable: always(true), rootRemedy: always('run again, after stopping whatever is writing the file'), remedy: refusedRemedy },
  'worker-died': { retryable: always(true), rootRemedy: always('run again'), remedy: refusedRemedy },
  'held-cap': { retryable: always(false), rootRemedy: always(HELD_CAP_FIX), remedy: (_failure, routeAway) => `${HELD_CAP_FIX}, or ${routeAway}` },
  'fs': {
    retryable: (failure) => failure.state === 'refused',
    rootRemedy: faultFix,
    remedy: (failure, routeAway) => (failure.state === 'defective' ? `${faultFix(failure)}, or ${routeAway}` : faultFix(failure)),
  },
};

/** A filesystem fault's own fix ({@link ROUTED_FAULTS}); nothing for a failure that is no fault. */
function faultFix({ fault }: Pick<PairFailure, 'fault'>): string {
  return fault === undefined ? '' : ROUTED_FAULTS[fault].fix;
}

/** A filesystem fault a routed file can meet: every class but absence, which is the file vanishing under the run. */
export type RoutedFaultClass = Exclude<FsFaultClass, 'absent'>;

/** What one filesystem fault class means for a routed file: the words a pair's detail renders, and what helps. */
interface RoutedFault {
  /** The fault in words, never the class name (`refused` would read as the pair state). */
  readonly words: string;
  /** What helps, for a file the user never named: a `defective` pair's ends on its instance's route-away where it is rendered, unless the file is a root input. */
  readonly fix: string;
}

/**
 * Every fault class but absence, as a routed file meets it. The fault table decides the state; its
 * remedies are written for an input a command or a config named ("point the command at ...", "the
 * message names ..."), which a routed file is not, so the words here are the stage's own.
 * Keyed by the class list, so a class utils adds fails the typecheck here.
 */
const ROUTED_FAULTS: Readonly<Record<RoutedFaultClass, RoutedFault>> = {
  refused: { words: 'permission was refused', fix: 'grant read permission on the file' },
  'wrong-type': { words: 'it is not a regular file (a directory, a pipe, socket or device, a link loop, or a name too long)', fix: 'make the path a regular file' },
  occupied: { words: 'something was in the way at the path', fix: 'remove what is in the way at the path' },
  unsupported: { words: 'its filesystem does not support reading it', fix: 'move the file to a filesystem that can read it' },
  device: { words: 'its disk or network share failed', fix: 'check the disk or network share holding the file, then run again' },
  exhausted: { words: 'the machine ran out of open files, disk space or quota', fix: 'free open files, disk space or quota on this machine, then run again' },
  busy: { words: 'the file was busy', fix: 'wait for whatever holds the file to release it, then run again' },
};

/**
 * Whether a demand stages one built-in instance: a statement names one of its tables, its derived
 * relations or a step over it.
 */
export function instanceDemanded(demand: RowSetDemand, instance: RowSetInstanceId): boolean {
  return descriptorDemanded(demand, rowSetInstance(instance));
}

/** The row-set demand from the relations a run's statements name. */
export function rowSetDemandOf(named: ReadonlySet<string>): RowSetDemand | undefined {
  const demand: RowSetDemand = {
    tables: ROW_SET_INSTANCES.flatMap(({ tables }) => tables).filter(({ name }) => named.has(name)).map(({ key }) => key),
    dataRoutes: named.has(DERIVED_TABLES.dataRoutes.name),
    dataValues: named.has(DERIVED_TABLES.dataValues.name),
    tsRoutes: named.has(DERIVED_TABLES.tsRoutes.name),
    tsImports: named.has(DERIVED_TABLES.tsImports.name),
    workspace: [...WORKSPACE_RELATIONS].some((name) => named.has(name)),
    tsconfig: [...TSCONFIG_RELATIONS].some((name) => named.has(name)),
    tsResolve: [...TS_RESOLVE_RELATIONS].some((name) => named.has(name)),
  };
  return ROW_SET_INSTANCES.some((descriptor) => descriptorDemanded(demand, descriptor)) ? demand : undefined;
}

/** Why one routed pair has no rows this run: what its no-rows finding says. */
export interface RowSetDefect {
  /** The instance the path is routed to. */
  readonly instance: string;
  /** That instance's finding code and words, and the relation that names the pair. */
  readonly finding: Pick<NoRowsFinding, 'code' | 'answering'> & Pick<RowSetInstanceDescriptor, 'routesRelation'>;
  /** The routed path, relative to its root. */
  readonly path: string;
  readonly state: 'defective' | 'refused';
  /** The per-pair code (`DATA_PARSE_ERROR`, `TS_PARSE_ERROR`, `BLOB_NOT_TEXT`, `PARSE_LIMIT_EXCEEDED`, ...). */
  readonly code: string;
  /** What happened, in words: the parse error's position, the limit and how far past it. */
  readonly detail: string;
  /** Which kind of cause that is: `held-cap` when the run, not the file, held too much. */
  readonly cause: NoRowsCause;
  readonly remedy: string;
}

/**
 * One error finding per routed pair that has no rows, at its path, in route order: its instance's
 * code (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`), the pair's state, code and detail in the message, its
 * remedy as the fix. Lane-owned (a `NonOverridableCode`): no `validation.severity` key moves it, so
 * the one way to stop a file failing the run is to fix it or route it away with its instance's
 * `exclude`, both visible in the tree.
 */
export function rowSetDefectIssues(defects: readonly RowSetDefect[]): ValidationIssue[] {
  return defects.map((defect) => {
    const { code, answering, routesRelation } = defect.finding;
    return {
      // One code per instance whatever the pair code, which the message names (each a literal in the descriptor, so the doc test sees it).
      code,
      severity: 'error',
      fix: defect.remedy,
      ...anchoredAt(
        `'${defect.path}' is routed to the ${defect.instance} instance and has no rows this run: ${defect.state} ${defect.code}: ${defect.detail}.`
          + ` ${answering} answers without it; ${routesRelation} names it.`,
        defect.path,
      ),
    };
  });
}

/** Where one row-set table's rows reach the run database from: the rows in hand, or a copy from the store. */
export type RowSetSource =
  | { readonly rows: readonly Readonly<Record<string, unknown>>[] }
  | { readonly stored: { readonly tier: 'rowSet'; readonly store: FactStore; readonly ids: readonly RowSetId[] } };

/**
 * What `data__values` is made from: every route of the run, whatever its state, and the nodes of the
 * run's `facts` row sets. The backend holds the one definition of the relation, a join of the two, so
 * no node row is decoded to build it.
 */
export interface DataValuesSource {
  /** The run's `data__routes` rows. */
  readonly routes: readonly DataRouteRow[];
  /** Where `data__nodes` rows come from, as for a statement naming that table: the same value when one does. */
  readonly nodes: RowSetSource;
}

/** The derived row-set relations the stage builds and a run named, each with its rows. */
export interface DataDerivedRows {
  readonly dataRoutes?: readonly DataRouteRow[];
  readonly tsRoutes?: readonly TsRouteRow[];
  readonly tsImports?: readonly TsImportsRow[];
}

/** What one row-set stage answers. */
export type DataStageResult =
  | {
    /** The config declares a demanded instance and does not allow emptiness, and it, or one `include` glob, routed nothing in the run's extent. */
    readonly outcome: 'examined-nothing';
    readonly message: string;
  }
  | {
    readonly outcome: 'staged';
    /** Each named row-set table's source, by table key. */
    readonly sources: ReadonlyMap<string, RowSetSource>;
    /** Each named derived relation's rows, from the `facts` pairs. */
    readonly derived: DataDerivedRows;
    /** What `data__values` is made from, when it is named. */
    readonly dataValues?: DataValuesSource;
    /** Every routed pair that has no rows, in route order; empty when every pair is `facts`. */
    readonly defects: readonly RowSetDefect[];
    /**
     * The demanded instances the run could not route at all, each with the coded error that refuses
     * every statement naming one of its relations: a git-content-only instance with no git answer.
     * Such an instance has no sources, derived rows or defects.
     */
    readonly refusals: ReadonlyMap<string, Error>;
    /** The workspace step's rows or refusal, when a workspace relation is demanded. */
    readonly workspace?: WorkspaceAnswer;
    /** The tsconfig step's rows or refusal, with the TypeScript version that answered, when a `tsconfig_*` relation is demanded. */
    readonly tsconfig?: TsconfigAnswer;
    /**
     * The TypeScript resolve step's rows or refusal, with the TypeScript version that answered, when
     * one of its three relations is demanded and the `ts` instance was not refused (a refused
     * instance is git's no-answer, which refuses the listing these relations are defined over).
     */
    readonly tsResolve?: TsResolveAnswer;
    /**
     * Each reduce step's outcome for every subject it was demanded, by `<root id>:<subject>`: `served`
     * from the store, or why it was computed. Present on every staged run, store on or off; empty for
     * a step the demand did not run.
     */
    readonly reduces: { readonly tsconfig: SubjectOutcomes; readonly tsResolve: SubjectOutcomes };
    /** The run's reduce tier, for the dump of its outcomes. */
    readonly reduceStage: ReduceStage;
  };

/** A staged answer with the handle a resolve step reads through: the seam a test of the handle reaches. */
interface StagedWithReads {
  readonly result: DataStageResult;
  /** The handle over a declared set, when the stage staged. */
  readonly declaredReads: DeclaredReadsFor | undefined;
  /** Every routed pair's state, by instance, in route order: what an instance's routes relation is made from. */
  readonly routes: ReadonlyMap<string, readonly RouteRow[]>;
}

/** How the stage reads bytes: only through the run's one content reader. */
export interface DataStageContent {
  /** A keyed realization's bytes, re-keyed under its parser kind, or null when the file is gone (`RunContentSource.read`). */
  read(entry: { readonly absolutePath: string; readonly contentKey: ContentKey }): Promise<KeyedContent | null>;
  /** A deferred realization's bytes, read and keyed now under its parser kind. */
  readUnkeyed(file: FileDecision): Promise<KeyedContent>;
  /** Where a file really lies ({@link RunContentCache.placeOf}). */
  placeOf(absolutePath: string, root: RunRoot | undefined): FilePlace;
}

/** The stage's content reader over a run's one read-and-key memo. */
export function dataStageContentOf(cache: RunContentCache): DataStageContent {
  const source = runContentSource(cache);
  return {
    read: (entry) => source.read(entry),
    readUnkeyed: (file) => readKeyedContent(file, cache),
    placeOf: (absolutePath, root) => cache.placeOf(absolutePath, root),
  };
}

/**
 * Where a test seam acts. Production passes {@link NO_DATA_STAGE_SEAMS}; the query lane passes its
 * env-driven seams, honoured only in a test process.
 */
export interface DataStageSeams {
  /** After the write and its read-back, before any copy, with the run's `facts` row sets in route order. */
  afterWrite(facts: () => readonly RowSetId[]): void;
  /** Before a declared read ({@link DeclaredReads}) reads the store, with the row sets it reads. */
  beforeDeclaredRead(ids: readonly RowSetId[]): void;
  /** Before a resolve step reads a stored answer's rows, with the reduce keys it reads. */
  beforeReducedRead(keys: readonly string[]): void;
  /** Before the run's one write of reduce answers and the re-stamp of the keys it holds; a throw fails a write that files answers and, on a re-stamp alone, reports it as not landed. */
  beforeReducedWrite(): void;
}

/** No seam acts. */
export const NO_DATA_STAGE_SEAMS: DataStageSeams = Object.freeze({
  afterWrite: () => undefined,
  beforeDeclaredRead: () => undefined,
  beforeReducedRead: () => undefined,
  beforeReducedWrite: () => undefined,
});

/** The reads a reduce step takes: the run's, with the seam in front of the stored-row read. */
function reduceReadsOf(reads: StoreReads | undefined, seams: DataStageSeams): StoreReads | undefined {
  if (reads === undefined || seams === NO_DATA_STAGE_SEAMS) return reads;
  return {
    ...reads,
    reducedRows: (keys, relation) => {
      seams.beforeReducedRead(keys);
      return reads.reducedRows(keys, relation);
    },
    writeReduceSubjects: (writes, held) => {
      try {
        seams.beforeReducedWrite();
      } catch (error) {
        // A re-stamp alone is best-effort in the backend and reports a failure instead of throwing; the seam does the same.
        return writes.length === 0 ? Promise.resolve(false) : Promise.reject(error);
      }
      return reads.writeReduceSubjects(writes, held);
    },
  };
}

/** The projection tables the stage routes from. */
type DataStageProjection = RootedExtents & Pick<QueryProjection, 'resolutionContexts' | 'resourceRealizations'>;

/** Where the rows of a run's maps go: to its store, or in hand, in what the run holds already and may hold. */
export type MapRowTarget =
  | { readonly write: (set: WholeRowSet, bytes: number) => Promise<void> }
  | { readonly held: number; readonly cap: number };

/** The row sets of a run's maps (`map-stage.ts`), as the stage has them served and made. */
export interface MapRowSets {
  readonly groups: readonly RowSetGroup[];
  /** Takes what the store holds of each group. @returns How many row sets it serves the run */
  serve(read: readonly MapRowSetsRead[]): number;
  /** Those the store served. */
  served(): readonly RowSetId[];
  /** Makes every other one. */
  mapRest(target: MapRowTarget): Promise<void>;
  /** Those with rows to read, though they may have none. */
  held(): readonly RowSetId[];
}

/** The demand of a run whose statements reach maps and no instance. */
export const NO_INSTANCE_DEMANDED: RowSetDemand = Object.freeze({
  tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false,
});

/** One row-set stage's inputs. */
interface DataStageInput {
  readonly demand: RowSetDemand;
  readonly projection: DataStageProjection;
  /** Every instance's static routing. */
  readonly routing: RowSetRoutings;
  readonly content: DataStageContent;
  /** The run's parse dispatcher: extraction runs on its pool, under its limits. */
  readonly extractor: RowSetExtractor & Partial<Pick<ParseDispatcher, 'limits'>>;
  /** The run's store and its one reader of it, or `undefined` with the store off. */
  readonly store: { readonly store: FactStore; readonly reads: StoreReads } | undefined;
  readonly seams: DataStageSeams;
  /** The row sets of the maps the run's statements reach, or undefined when they reach none: kept beside the instances' own. */
  readonly maps: MapRowSets | undefined;
  /**
   * The most bytes of extracted rows' JSON, as each instance's byte cap counts them, the stage holds
   * at once, of every instance: store on, the most it holds before writing a batch to the store; store
   * off, what it holds at all, past which a file is `refused`. One data file's own byte cap
   * ({@link DATA_OUTPUT_CAPS}) unless a test names less, so a run holds no more extracted rows
   * than one data job may produce.
   */
  readonly rowBytesHeld?: number;
  /**
   * A root's repository top level, or null outside a repository. Defaults to `gitFindRoot`, which
   * the crawl already asked for each root (memoized; it lstats `.git` on the root's ancestors). The
   * stage adds only the realpaths of the root and that top level: no file content above the root
   * is read.
   */
  readonly repositoryTop?: (rootPath: string) => string | null;
  /**
   * The paths under a root that are git content, root-relative, or `undefined` when every
   * realization of the root is (the git crawl lane): what a git-content-only instance routes from.
   * Defaults to {@link gitContentPathsOf}; asked once per root, and only when such an instance is
   * demanded. Throws the snapshot's coded error when git gives no answer.
   */
  readonly gitContentPaths?: (rootPath: string) => ReadonlySet<string> | undefined;
  /** The tsconfig step's inputs: required when the demand names the family or the resolve step, unread otherwise. */
  readonly tsconfig?: TsconfigStageInput;
}

/** What the tsconfig step reads beside the stage's own handle. */
interface TsconfigStageInput {
  /** The run's git content (`gitContentListing`), every root. */
  readonly gitContent: readonly GitContentRow[];
  /** The compiler basenames a script segment is read as invoking (`compilersFromConfig`). */
  readonly compilers: readonly string[];
  /**
   * The project's declared configs placed under the run's roots (`declaredTsconfigsOf`): called once,
   * by the stage, only when it runs the tsconfig step, so a run naming no TypeScript relation never
   * resolves an entry.
   */
  readonly declaredConfigs: (roots: ReadonlyArray<{ readonly id: string; readonly path: string }>) => readonly DeclaredTsconfig[];
  /** One parse job: the run's parse dispatcher's `tsconfig`. */
  readonly parse: (job: TsconfigJobInput) => Promise<TsconfigJobAnswer>;
  /** Whether the disk holding a root folds case; the one probe (`foldsCase` of utils) when absent. A test passes a fixed rule. */
  readonly foldsCase?: (rootPath: string) => boolean;
}

/**
 * The paths under a root that are git content: `undefined` (every realization is) when the git crawl
 * enumerates the root, else the files of the run's memoized snapshot under it (symlinks excluded), so
 * the forced filesystem crawl's ignored files are not.
 *
 * @throws The snapshot's own coded error when git gives no answer (outside a work tree, no git binary)
 */
export function gitContentPathsOf(rootPath: string): ReadonlySet<string> | undefined {
  if (gitExtentSelected(rootPath)) return undefined;
  return new Set(snapshotGitContentMembers(rootPath).files.map((absolutePath) => toForwardSlash(safePath.relative(rootPath, absolutePath))));
}

/**
 * The roots that sit below their repository's top level: a workspace above one may enclose it.
 *
 * Compared as the directories they are, not as spelled: git may report the top level through a
 * symlink the root's path does not take (`/private/var` for `/var` on macOS), and the same
 * directory spelled twice is not "below". A path that cannot be resolved compares as spelled.
 */
export function rootsBelowRepositoryTop(input: {
  readonly projection: Pick<RootedExtents, 'roots'>;
  readonly repositoryTop?: DataStageInput['repositoryTop'];
}): Set<string> {
  const topOf = input.repositoryTop ?? gitFindRoot;
  return new Set(input.projection.roots.flatMap((root) => {
    const top = topOf(root.real);
    return top !== null && directoryOf(top) !== directoryOf(root.real) ? [root.id] : [];
  }));
}

/**
 * An edge path's realpath, forward-slashed; its own spelling when the filesystem cannot resolve it
 * (absent, refused, a link chain VAT will not follow), since a spelling is still a comparison. Any
 * other throw is a defect, and surfaces.
 */
function directoryOf(path: string): string {
  try {
    return realpathNativeSync(path, path);
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    return toForwardSlash(path);
  }
}

/** One realization an instance reads. */
interface Route {
  readonly descriptor: RowSetInstanceDescriptor;
  readonly root: string;
  readonly path: string;
  readonly placed: PlacedPath;
  readonly absolutePath: string;
  /** One of the descriptor's instance's variants, as its routing named it. */
  readonly variant: string;
  readonly contentKey: ContentKey | null;
  readonly contentState: QueryProjection['resourceRealizations'][number]['contentState'];
  readonly contentFaultClass: FsFaultClass | null;
  readonly mime: string | null;
}

/** Which limit a pair past a parse limit is past, by its cause, in words. */
const PARSE_LIMIT_WORDS: Readonly<Record<Extract<NoRowsCause, 'bytes-cap' | 'time-cap' | 'memory-cap' | 'held-cap'>, string>> = {
  'bytes-cap': 'a cap its bytes reach on every run',
  'time-cap': 'timeMs, the time its parse may take',
  'memory-cap': 'heapMb or stackMb, the heap or stack its parse may use',
  'held-cap': 'the bytes of rows a run with the projection store off may hold',
};

/**
 * @param failure - A pair failure's code and cause, and its filesystem fault when it is one
 * @returns What it says about the file, in words: the code's (for a parse limit, which limit), then
 *   a fault's own words and fix
 */
export function pairFailureWords({ code, fault, cause }: Pick<PairFailure, 'code' | 'fault' | 'cause'>): string {
  const words = PAIR_FAILURE_WORDS[code];
  if (code === 'PARSE_LIMIT_EXCEEDED' && Object.hasOwn(PARSE_LIMIT_WORDS, cause)) {
    return `${words} (${PARSE_LIMIT_WORDS[cause as keyof typeof PARSE_LIMIT_WORDS]})`;
  }
  if (fault === undefined) return words;
  return `${words}: ${ROUTED_FAULTS[fault].words}; ${ROUTED_FAULTS[fault].fix}`;
}

/** Why one pair has no rows. */
export interface PairFailure {
  readonly state: 'defective' | 'refused';
  readonly code: PairFailureCode;
  readonly detail: string;
  readonly cause: NoRowsCause;
  /** The filesystem fault, whose own fix is {@link ROUTED_FAULTS}': present exactly when `cause` is `fs`. */
  readonly fault?: RoutedFaultClass;
  /** Where in the file the extractor placed a document defect: present exactly when it placed one. */
  readonly at?: Position;
}

/** What a pair with no rows is told to do, and whether a rerun may give it rows. */
interface NoRowsRemedy {
  readonly remedy: string;
  readonly retryable: boolean;
}

/**
 * The one remedy for a pair with no rows: its no-rows finding's fix, and (for a root input of the
 * workspace or tsconfig step) the remedy of the step's refusal, so the two never disagree. Any other
 * pair may be routed away; a root input may not, since routing it away refuses its step
 * `DATA_REQUEST_UNROUTED`, whose only remedy is to route it back. The file's role alone decides,
 * never what this run demanded: a run that reads only the data relations would otherwise give advice
 * that breaks the next run of the step.
 */
function noRowsRemedy({ descriptor, row }: Pick<RouteState, 'descriptor' | 'row'>, failure: PairFailure): NoRowsRemedy {
  const rule = CAUSE_RULES[failure.cause];
  const rootInput = descriptor.instance === DATA_INSTANCE && (isWorkspaceRootInput(row.path) || isTsconfigRootInput(row.path));
  return { remedy: rootInput ? rule.rootRemedy(failure) : remedyFor(failure, descriptor.noRows.routeAway), retryable: rule.retryable(failure) };
}

/** What to do about a failure of a file no step needs, which may be routed away in the words `routeAway` gives. */
export function remedyFor(failure: PairFailure, routeAway: string): string {
  return CAUSE_RULES[failure.cause].remedy(failure, routeAway);
}

/** A route with its row set, or why it has none before any extraction. */
type ResolvedRoute = { readonly route: Route; readonly id: RowSetId } | { readonly route: Route; readonly failure: PairFailure };

/** The routes of the demanded instances, and the instances refused before any route. */
interface InstanceRoutes {
  /** Every route, instance by instance, each in projection order. */
  readonly routes: readonly Route[];
  readonly refusals: ReadonlyMap<string, Error>;
}

/**
 * Run the row-set stage for one attempt of a query.
 *
 * @throws A {@link StoredRowsEvictedError} of the row-set tier when a row set the run wrote or was
 *   served left the store before it was read back
 */
export async function runDataStage(input: DataStageInput): Promise<DataStageResult> {
  return (await runDataStageWithReads(input, ROW_SET_INSTANCES)).result;
}

/**
 * Run the steps, then file what they computed and record the run's outcomes. What was computed is filed
 * even when a later step stops: a refusal is an answer worth keeping. The error that stopped the step
 * stays the one the caller sees (a `StoredRowsEvictedError` is retried), whatever the write does.
 *
 * @param reduce - The run's reduce tier
 * @param steps - Both steps, in order
 * @returns What the steps answered
 */
async function filingReduces<Answer>(reduce: ReduceStage, steps: () => Promise<Answer>): Promise<Answer> {
  let answer: Answer;
  try {
    answer = await steps();
  } catch (error) {
    await flushReduces(reduce).catch(() => undefined);
    recordReduceOutcomes(reduce);
    throw error;
  }
  await flushReduces(reduce);
  recordReduceOutcomes(reduce);
  return answer;
}

/**
 * {@link runDataStage} over any instances, with the declared-reads handle a resolve step reads
 * through. Module-only: the handle is the stage's to hand its steps, never a caller's, and a run's
 * instances are {@link ROW_SET_INSTANCES}.
 *
 * @param input - The stage's inputs
 * @param descriptors - The instances it stages, each on the same terms
 * @throws A {@link StoredRowsEvictedError} of the row-set tier, as {@link runDataStage}
 */
export async function runDataStageWithReads(input: DataStageInput, descriptors: readonly RowSetInstanceDescriptor[]): Promise<StagedWithReads> {
  const demanded = descriptors.filter((descriptor) => descriptorDemanded(input.demand, descriptor));
  const { routes, refusals } = staticRoutes(input, demanded);
  const emptiness = emptinessOf(input, demanded, routes, refusals);
  if (emptiness !== undefined) return { result: { outcome: 'examined-nothing', message: emptiness }, declaredReads: undefined, routes: new Map() };
  const resolved = await Promise.all(routes.map((route) => resolveRoute(route, input.content)));
  const held = await heldRowSets(distinctRowSets(resolved), input);
  input.seams.afterWrite(() => [...held.facts.map(({ id }) => id), ...(input.maps?.held() ?? [])]);
  const states = resolved.map((entry) => routeState(entry, held));
  countRefusedPairs(states);
  const read = heldRead(input, held);
  const statesOf = new Map(demanded.map((descriptor) => [descriptor.instance, states.filter((state) => state.descriptor === descriptor)] as const));
  const routeRows = new Map([...statesOf].map(([instance, own]) => [instance, own.map(({ row }) => row)] as const));
  const [dataStates, tsStates] = [statesOf.get(DATA_INSTANCE) ?? [], statesOf.get(TS_INSTANCE) ?? []];
  // Each built-in instance's routing names only its own variants, so its rows are its routes relation's.
  const dataRouteRows = (routeRows.get(DATA_INSTANCE) ?? []) as readonly DataRouteRow[];
  const tsRouteRows = (routeRows.get(TS_INSTANCE) ?? []) as readonly TsRouteRow[];
  // A resolve demand runs the tsconfig step for its configs, and either runs the workspace step for its links: each
  // step's rows are published only when one of its own relations is named.
  const tsconfigRuns = input.demand.tsconfig || input.demand.tsResolve;
  const workspaceRuns = input.demand.workspace || tsconfigRuns;
  // Every place a step declared, so the run's report is decided from what the step reads.
  const declaredPlaces = new Set<string>();
  const remedyAt = new Map(states.flatMap((state) => (state.failure === undefined ? [] : [[failureKey(state.descriptor.instance, state.row), noRowsRemedy(state, state.failure)] as const])));
  const declaredReads = (declared: readonly DeclaredPair[], replayOnly: readonly DeclaredPair[] = []): DeclaredReads => {
    for (const pair of declared) if (pair.instance === DATA_INSTANCE) declaredPlaces.add(placeOf(pair));
    return declaredReadsOver(declared, {
      routing: input.routing,
      roots: input.projection.roots,
      routes: dataStates,
      tsRoutes: instanceDemanded(input.demand, TS_INSTANCE) ? tsStates : undefined,
      read: (ids, request) => read(ids, request, { relation: relationOf(request.tables, demanded), before: input.seams.beforeDeclaredRead }),
      noRows: (instance, route) => {
        const remedy = remedyAt.get(failureKey(instance, route));
        if (remedy === undefined) throw new Error(`The routed pair '${route.path}' is ${route.state} with no failure.`);
        return remedy;
      },
    }, replayOnly);
  };
  const workspace = workspaceRuns
    ? await resolveWorkspace({ roots: input.projection.roots.map((root) => root.id), files: heldFiles(input.projection), belowRepositoryTop: rootsBelowRepositoryTop(input), declaredReads })
    : undefined;
  const links = linksOf(workspace);
  // The recorded case rule, probed once per root: both steps read it, so an undecided probe can cost a recompute, never a wrong answer.
  const caseRule = tsconfigRuns ? caseRuleOf(input) : new Map<string, boolean>();
  const reduce = reduceStageOf({
    reads: reduceReadsOf(input.store?.reads, input.seams),
    scanFor: writeScanFactory(),
  });
  const { tsconfig, tsResolve } = await filingReduces(reduce, async () => {
    const parsed = tsconfigRuns
      ? await resolveTsconfig({ ...tsconfigInputOf(input), declaredConfigs: declaredConfigsOf(input), roots: placesOf(input), files: heldFiles(input.projection), declaredReads, links, foldsCase: caseRule, reduce, limits: tsconfigLimitsOf(input) })
      : undefined;
    // After the tsconfig step, over its parsed configs; TypeScript loads on this thread only for what the store cannot serve.
    const resolved = parsed !== undefined && input.demand.tsResolve && !refusals.has(TS_INSTANCE)
      ? await resolveTsImports({ roots: placesOf(input), tsconfig: parsed, workspace, links, foldsCase: caseRule, gitContent: tsconfigInputOf(input).gitContent, tsRoutes: tsRouteRows, declaredReads, reduce })
      : undefined;
    return { tsconfig: parsed, tsResolve: resolved };
  });
  // A run whose statements name only workspace_* or tsconfig_* relations of the data instance reads only what those steps declared, so it reports only those.
  const dataStepsOnly = !rowSetInstance(DATA_INSTANCE).tables.some(({ key }) => input.demand.tables.includes(key)) && !input.demand.dataRoutes && !input.demand.dataValues;
  const reported = ({ descriptor, row }: RouteState): boolean => descriptor.instance !== DATA_INSTANCE || !dataStepsOnly || declaredPlaces.has(placeOf(row));
  const sources = new Map(input.demand.tables.map((table) => [table, sourceOf(input, held, demanded, table)] as const));
  const result: DataStageResult = {
    outcome: 'staged',
    sources,
    derived: {
      ...(input.demand.dataRoutes ? { dataRoutes: dataRouteRows } : {}),
      ...(input.demand.tsRoutes ? { tsRoutes: tsRouteRows } : {}),
      ...(input.demand.tsImports ? { tsImports: tsImportsRows(await importsOf(tsStates, read)) } : {}),
    },
    ...(input.demand.dataValues ? { dataValues: { routes: dataRouteRows, nodes: sources.get('dataNodes') ?? sourceOf(input, held, demanded, 'dataNodes') } } : {}),
    defects: defectsOf(states, reported),
    refusals,
    ...(workspace === undefined || !input.demand.workspace ? {} : { workspace }),
    ...(tsconfig === undefined || !input.demand.tsconfig ? {} : { tsconfig }),
    ...(tsResolve === undefined ? {} : { tsResolve }),
    reduces: { tsconfig: reduce.outcomes.tsconfig, tsResolve: reduce.outcomes.tsResolve },
    reduceStage: reduce,
  };
  return { result, declaredReads, routes: routeRows };
}

/**
 * Each root's workspace link table, from the workspace step's rows. A refused root has no package
 * or dependency rows, so it has no links, and a refused family has none at all: every
 * `node_modules` path under such a root does not exist, as with no workspace.
 */
function linksOf(workspace: WorkspaceAnswer | undefined): Map<string, WorkspaceLinkTable> {
  const tables = new Map<string, WorkspaceLinkTable>();
  if (workspace?.outcome !== 'rows') return tables;
  const roots = new Set(workspace.packages.map((row) => row.root));
  for (const root of roots) {
    const mine = <Row extends { readonly root: string }>(row: Row): boolean => row.root === root;
    // Keyed by spelling: the job re-keys under TypeScript's own case rule, which only it can ask.
    tables.set(root, workspaceLinks(workspace.packages.filter(mine), workspace.dependencies.filter(mine), false));
  }
  return tables;
}

/** The roots as the TypeScript steps take them: each id with its real path. */
function placesOf(input: DataStageInput): { readonly id: string; readonly path: string }[] {
  return input.projection.roots.map(({ id, real }) => ({ id, path: real }));
}

/** Each root's case rule, probed once. */
function caseRuleOf(input: DataStageInput): Map<string, boolean> {
  const probe = tsconfigInputOf(input).foldsCase ?? diskFoldsCase;
  return new Map(input.projection.roots.map((root) => [root.id, probe(root.real)]));
}

/** @returns A text key for a route's failure: its instance and place */
function failureKey(instance: string, at: Pick<RouteRow, 'root' | 'path'>): string {
  return `${instance}\0${placeOf(at)}`;
}

/** @returns A text key for a path under a root */
function placeOf(at: Pick<RouteRow, 'root' | 'path'>): string {
  return `${at.root}\0${at.path}`;
}

/** @returns The limits a tsconfig job holds each text to: the run's dispatcher's, else the defaults */
function tsconfigLimitsOf(input: DataStageInput): TsconfigTextLimits {
  const { inputBytes, outputRows, outputBytes, outputDepth } = input.extractor.limits ?? resolveParseLimits(undefined);
  return { inputBytes, outputRows, outputBytes, outputDepth };
}

/** @returns The project's declared configs, placed under the run's roots: asked once, only by a run of the tsconfig step */
function declaredConfigsOf(input: DataStageInput): readonly DeclaredTsconfig[] {
  const declared = tsconfigInputOf(input).declaredConfigs(placesOf(input));
  if (declared.length > 0) countWork('resolve.tsconfig.declared', declared.length);
  return declared;
}

/**
 * The tsconfig step's inputs a demand for the family requires.
 *
 * @throws Error when the caller demanded the family without handing them (a defect of the caller)
 */
function tsconfigInputOf(input: DataStageInput): TsconfigStageInput {
  if (input.tsconfig === undefined) throw new Error('The data stage was demanded the tsconfig or TypeScript resolve relations without the tsconfig step\'s inputs (git content, compilers, parse).');
  return input.tsconfig;
}

/**
 * Every path the run holds a file with content at, by root id: what a resolve step's own inputs
 * are named from, before it declares a read.
 */
function heldFiles(projection: DataStageProjection): Map<string, Set<string>> {
  const rootOf = rootsByExtent(projection);
  const files = new Map<string, Set<string>>();
  for (const realization of projection.resourceRealizations) {
    if (realization.contentState === 'none') continue;
    const root = rootOf(realization.extentId).id;
    const held = files.get(root);
    if (held === undefined) files.set(root, new Set([realization.path]));
    else held.add(realization.path);
  }
  return files;
}

/**
 * Every realization each demanded instance's routing reads, instance by instance, each in projection
 * order, with its root. A git-content-only instance with no git answer is refused, not routed.
 *
 * @throws Any error routing raises other than git giving no answer
 */
function staticRoutes(input: DataStageInput, demanded: readonly RowSetInstanceDescriptor[]): InstanceRoutes {
  const routes: Route[] = [];
  const refusals = new Map<string, Error>();
  const isGitContent = gitContentTest(input.gitContentPaths ?? gitContentPathsOf);
  for (const descriptor of demanded) {
    try {
      appendAll(routes, instanceRoutes(input, descriptor, isGitContent));
    } catch (error) {
      if (!isVatError(error, GIT_NO_ANSWER_CODE) && !isVatError(error, GIT_NOT_FOUND_CODE)) throw error;
      refusals.set(descriptor.instance, error);
    }
  }
  return { routes, refusals };
}

/** Whether a root-relative path under a root is git content. */
type GitContentTest = (root: RunRoot, path: string) => boolean;

/** The git-content test over a stage's `gitContentPaths`, asked once per root. */
export function gitContentTest(pathsOf: (rootPath: string) => ReadonlySet<string> | undefined): GitContentTest {
  const byRoot = new Map<string, ReadonlySet<string> | undefined>();
  return (root, path) => {
    if (!byRoot.has(root.id)) byRoot.set(root.id, pathsOf(root.real));
    const paths = byRoot.get(root.id);
    return paths === undefined || paths.has(path);
  };
}

/** One instance's routes, in projection order. */
function instanceRoutes(input: DataStageInput, descriptor: RowSetInstanceDescriptor, isGitContent: GitContentTest): Route[] {
  const rootOf = rootsByExtent(input.projection);
  const routes: Route[] = [];
  for (const realization of input.projection.resourceRealizations) {
    if (realization.contentState === 'none') continue;
    const root = rootOf(realization.extentId);
    const placed: PlacedPath = { root, path: realization.path };
    const variant = descriptor.variantOf(placed, input.routing);
    if (variant === undefined) continue;
    if (descriptor.gitContentOnly && !isGitContent(root, realization.path)) continue;
    const absolutePath = safePath.join(root.real, realization.path);
    if (!readsListedAs(variant) && isListedRealization(realization, absolutePath, root, () => input.content.placeOf(absolutePath, root))) continue;
    routes.push({
      descriptor,
      root: root.id,
      path: realization.path,
      placed,
      absolutePath,
      variant,
      contentKey: realization.contentKey,
      contentState: realization.contentState,
      contentFaultClass: realization.contentFaultClass,
      mime: realization.mime,
    });
  }
  return routes;
}

/**
 * Why the routing is a config error over this run's extent: the first demanded, unrefused instance
 * that is declared, does not allow emptiness and routed nothing.
 */
function emptinessOf(input: DataStageInput, demanded: readonly RowSetInstanceDescriptor[], routes: readonly Route[], refusals: ReadonlyMap<string, Error>): string | undefined {
  for (const descriptor of demanded) {
    if (refusals.has(descriptor.instance)) continue;
    const routed = routes.filter((route) => route.descriptor === descriptor).length;
    const emptiness = descriptor.emptiness(routed, input.routing, input.projection);
    if (emptiness !== undefined) return emptiness;
  }
  return undefined;
}

/** A route's row set, or why it has none. */
async function resolveRoute(route: Route, content: DataStageContent): Promise<ResolvedRoute> {
  const identity = await contentKeyOf(route, content);
  return 'failure' in identity ? { route, failure: identity.failure } : { route, id: rowSetIdFor(route.descriptor, identity.key, route.variant) };
}

/** What a realization says of its content, and where the file is. */
type ContentOnDisk = Pick<Route, 'placed' | 'absolutePath' | 'contentKey' | 'contentState' | 'contentFaultClass' | 'mime'>;

/**
 * A routed file's content key, or why it has none, from its realization's content state. A deferred
 * realization is read and keyed now, through the run's reader. An unreadable one is never read
 * again: the fault class the population recorded from its one failed read decides the pair's state
 * by the fault table.
 */
export async function contentKeyOf(file: ContentOnDisk, content: DataStageContent): Promise<{ readonly key: ContentKey } | { readonly failure: PairFailure }> {
  if (file.contentKey !== null) return { key: file.contentKey };
  if (file.contentFaultClass !== null) return { failure: fsFailureOf(file.contentFaultClass, (words) => `the population could not read it: ${words}`) };
  if (file.contentState === 'oversize') {
    return { failure: { state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', detail: 'it is past the input cap (inputBytes)', cause: 'bytes-cap' } };
  }
  try {
    return { key: (await content.readUnkeyed(decideFile(file.absolutePath, file.mime, file.placed.root, content.placeOf(file.absolutePath, file.placed.root)))).key };
  } catch (error) {
    return { failure: failureOf(error) };
  }
}

/**
 * The bytes a content key names, read through the run's reader, or why they are not there to read: the file is gone,
 * or no longer holds them.
 *
 * @throws What the reader throws: {@link failureOf} says which of it is the file's
 */
export async function contentUnder(contentKey: ContentKey, absolutePath: string, content: RunContentSource): Promise<{ readonly keyed: KeyedContent } | { readonly failure: PairFailure }> {
  const keyed = await content.read({ absolutePath, contentKey });
  if (keyed === null) return { failure: { state: 'refused', code: BLOB_UNREADABLE, detail: 'the file is gone', cause: 'changed' } };
  if (keyed.key === contentKey) return { keyed };
  return { failure: { state: 'refused', code: BLOB_CONTENT_CHANGED, detail: 'its bytes no longer match the key the population recorded', cause: 'changed' } };
}

/** One row set of the run: its id, the instance it is of, and a file holding its bytes. */
interface RoutedRowSet {
  readonly id: RowSetId;
  readonly descriptor: RowSetInstanceDescriptor;
  readonly absolutePath: string;
}

/** The row sets of the resolved routes, each once, in route order. */
function distinctRowSets(resolved: readonly ResolvedRoute[]): RoutedRowSet[] {
  const seen = new Map<RowSetIdText, RoutedRowSet>();
  for (const entry of resolved) {
    if (!('id' in entry) || seen.has(rowSetIdText(entry.id))) continue;
    const { descriptor, absolutePath } = entry.route;
    seen.set(rowSetIdText(entry.id), { id: entry.id, descriptor, absolutePath });
  }
  return [...seen.values()];
}

/** @returns The ids of some row sets, in their order */
function idsOf(rowSets: readonly RoutedRowSet[]): RowSetId[] {
  return rowSets.map(({ id }) => id);
}

/** What the stage holds after coverage, extraction, the write and its read-back. */
interface HeldRowSets {
  /** The `facts` row sets, in route order, of every instance. */
  readonly facts: readonly RoutedRowSet[];
  /** Why each other row set has no rows. */
  readonly failures: ReadonlyMap<RowSetIdText, PairFailure>;
  /** Store off: every held row set's rows, by row set. Store on: undefined, every consumer reads the reader. */
  readonly inHand: ReadonlyMap<RowSetIdText, ExtractedTables> | undefined;
}

/** The head tables of the instances some row sets belong to, each once. */
function headTablesOf(rowSets: readonly RoutedRowSet[]): string[] {
  return [...new Set(rowSets.map(({ descriptor }) => headTableOf(descriptor)))];
}

/** Read the head rows of some row sets through the reader: what coverage is judged on. */
function headsOf(reads: StoreReads, rowSets: readonly RoutedRowSet[]): Promise<RowSetRead<string>> {
  return rowSets.length === 0 ? Promise.resolve(new Map()) : reads.rowSets(idsOf(rowSets), { tables: headTablesOf(rowSets) });
}

/**
 * Serve what the store covers, extract the rest, and (store on) write what was extracted and read
 * its head rows back through the reader. One writer serves every instance and the run's maps, whose
 * rows are made last: in hand they get what room is left.
 *
 * The maps' row sets are not read back: the copy into the run database checks each one's ledger entry.
 */
async function heldRowSets(rowSets: readonly RoutedRowSet[], input: DataStageInput): Promise<HeldRowSets> {
  const { store, maps } = input;
  const descriptorOf = new Map(rowSets.map(({ id, descriptor }) => [rowSetIdText(id), descriptor] as const));
  const headOf = (id: RowSetId): string => headTableOf(descriptorOf.get(rowSetIdText(id)) as RowSetInstanceDescriptor);
  const { covered, uncovered } = rowSetCoverage(store === undefined ? new Map() : await headsOf(store.reads, rowSets), idsOf(rowSets), headOf);
  const served = covered.length + (store === undefined || maps === undefined ? 0 : maps.serve(await store.reads.mapSets(maps.groups)));
  if (served > 0) countWork('rowSet.storeServed', served);
  const missing = new Set(uncovered.map((id) => rowSetIdText(id)));
  const toExtract = rowSets.filter(({ id }) => missing.has(rowSetIdText(id)));
  const limit = input.rowBytesHeld ?? DATA_OUTPUT_CAPS.outputBytes;
  if (store === undefined) {
    const inHand = new InHandRows(limit);
    const failures = await extractAll(toExtract, input, inHand);
    await maps?.mapRest({ held: inHand.bytes, cap: limit });
    return { facts: withRows(rowSets, failures), failures, inHand: inHand.rows };
  }
  const writer = new BatchedRowSetWriter(store.reads, () => [...covered, ...(maps?.served() ?? [])], limit);
  const failures = await extractAll(toExtract, input, writer);
  await maps?.mapRest({ write: (set, bytes) => writer.write(set, bytes) });
  await writer.finish();
  const extracted = withRows(toExtract, failures);
  const readBack = rowSetCoverage(await headsOf(store.reads, extracted), idsOf(extracted), headOf);
  assertHeld(readBack.uncovered, relationOf(headTablesOf(extracted), extracted.map(({ descriptor }) => descriptor)));
  // Every other row set is a `facts` one: served from the store, or written to it and read back.
  return { facts: withRows(rowSets, failures), failures, inHand: undefined };
}

/** @returns The row sets that did not fail, in their order */
function withRows(rowSets: readonly RoutedRowSet[], failures: ReadonlyMap<RowSetIdText, PairFailure>): RoutedRowSet[] {
  return rowSets.filter(({ id }) => !failures.has(rowSetIdText(id)));
}

/**
 * Refuse the attempt when a row set the run holds is gone from the store since the run read or wrote it.
 *
 * @param gone - The row sets the reader no longer answers
 * @param relation - What was being read
 * @throws A {@link StoredRowsEvictedError} of the row-set tier naming them, when there are any
 */
function assertHeld(gone: readonly RowSetId[], relation: string): void {
  if (gone.length > 0) throw new StoredRowsEvictedError({ tier: 'rowSet', relation, ids: gone });
}

/** One extraction's rows by table key, and the bytes of their JSON as its instance's byte cap counted them. */
interface ExtractedRows {
  readonly tables: ExtractedTables;
  readonly bytes: number;
}

/**
 * Where extracted rows go the moment their extraction settles, so no run holds every row set at
 * once only to hand them on together.
 */
interface RowHolder {
  /** Take one row set's rows. */
  take(rowSet: RoutedRowSet, extracted: ExtractedRows): Promise<PairFailure | undefined>;
}

/**
 * Extract some row sets from their bytes, handing each one's rows to `holder` as its extraction
 * settles. Each file is read once through the run's reader and parsed once for every row set made
 * from one parse of it, whichever instance's.
 *
 * @returns Why each row set the holder did not take has no rows
 */
async function extractAll(rowSets: readonly RoutedRowSet[], input: DataStageInput, holder: RowHolder): Promise<ReadonlyMap<RowSetIdText, PairFailure>> {
  const failures = new Map<RowSetIdText, PairFailure>();
  const byParse = Map.groupBy(rowSets, ({ id, descriptor }) => [id.contentKey, descriptor.parser, id.variant].join('\0'));
  // Bounded, so the run holds the text of a few files at once and never of every one.
  await mapWithConcurrency([...byParse.values()], async (sharing) => {
    const outcomes = await extractSharing(sharing, input.content, input.extractor);
    await Promise.all(outcomes.map(async ({ rowSet, outcome }) => {
      const failure = 'failure' in outcome ? outcome.failure : await holder.take(rowSet, outcome.rows);
      if (failure !== undefined) failures.set(rowSetIdText(rowSet.id), failure);
    }));
  });
  if (rowSets.length > failures.size) countWork('rowSet.extracted', rowSets.length - failures.size);
  return failures;
}

/**
 * Store off: every held row set's rows stay in hand, since every relation is answered from them,
 * so the run holds at most `limit` bytes of them, of every instance. A row set that would pass it is
 * `refused`: the run, not the file, decided, and naming the file is the answer an out-of-memory
 * abort never gives. Which file that is depends on the order extractions settle in.
 */
class InHandRows implements RowHolder {
  /** The rows held, by row set. */
  readonly rows = new Map<RowSetIdText, ExtractedTables>();
  #bytes = 0;

  constructor(private readonly limit: number) {}

  /** The bytes held. */
  get bytes(): number {
    return this.#bytes;
  }

  take({ id, descriptor }: RoutedRowSet, extracted: ExtractedRows): Promise<PairFailure | undefined> {
    if (this.#bytes + extracted.bytes > this.limit) {
      return Promise.resolve({
        state: 'refused',
        code: 'PARSE_LIMIT_EXCEEDED',
        detail: `the run already holds ${String(this.#bytes)} bytes of rows with no store to write them to, and this file's ${String(extracted.bytes)} would pass the ${String(this.limit)} a run holds in hand (one data file's byte cap)`,
        cause: 'held-cap',
      });
    }
    this.#bytes += extracted.bytes;
    this.rows.set(rowSetIdText(id), wholeRowsOf(id, descriptor, extracted.tables));
    return Promise.resolve(undefined);
  }
}

/**
 * How many row sets a run writes first, however few their bytes: until it writes, a run cannot learn
 * that its store is full, and it reports no file.
 */
const FIRST_WRITE_ROW_SETS = 16;

/**
 * Store on: rows go to the store in batches of about `limit` bytes as their extractions settle, so
 * the run holds one batch (plus whatever settles while one is written), never every row set at
 * once. A batch is written sooner once it has {@link FIRST_WRITE_ROW_SETS} row sets and as many as the
 * run has written before it: a write names every row set the run holds, so batches of one size would
 * cost the square of a large tree. Those the run was served do not count, or a large run that computes
 * few would learn too late that its store is full. One writer serves every instance, and each write
 * lists what the run was served and every row set an earlier batch wrote, of every instance, as covered
 * at read: the store rewrites none of them and evicts none of them for this write, as one write of
 * everything would not have, so one instance's batch never evicts another's row sets. The first write
 * alone re-stamps what the run was served; what a batch wrote it stamped.
 */
class BatchedRowSetWriter implements RowHolder {
  #batch: WholeRowSet[] = [];
  #batchBytes = 0;
  /** How many row sets have been handed to a write. */
  #written = 0;
  /** The writes, one after another: each one's covered list names every batch before it. */
  #writing: Promise<void> = Promise.resolve();
  /** What the run holds in the store: what it was served, then every batch written. */
  #held: RowSetId[] | undefined;

  constructor(
    private readonly reads: StoreReads,
    /** What the run was served, asked at the first write: a run with nothing to write names none of it. */
    private readonly covered: () => RowSetId[],
    private readonly limit: number,
  ) {}

  async take({ id, descriptor }: RoutedRowSet, extracted: ExtractedRows): Promise<undefined> {
    await this.write({ id, rows: wholeRowsOf(id, descriptor, extracted.tables), keepsText: true }, extracted.bytes);
    return undefined;
  }

  /** Take one whole row set, whose rows came to `bytes` of JSON. */
  async write(set: WholeRowSet, bytes: number): Promise<void> {
    this.#batch.push(set);
    this.#batchBytes += bytes;
    if (this.#batchBytes >= this.limit || this.#batch.length >= Math.max(FIRST_WRITE_ROW_SETS, this.#written)) await this.#flush();
  }

  /** Write what is left, and wait for every write. */
  async finish(): Promise<void> {
    await this.#flush();
  }

  #flush(): Promise<void> {
    // In id order, so what a batch writes does not depend on the order its extractions settled in.
    const batch = this.#batch.toSorted((a, b) => compareRowSetIds(a.id, b.id));
    this.#batch = [];
    this.#batchBytes = 0;
    this.#written += batch.length;
    if (batch.length > 0) this.#writing = this.#writing.then(() => this.#write(batch));
    return this.#writing;
  }

  async #write(sets: readonly WholeRowSet[]): Promise<void> {
    const isFirst = this.#held === undefined;
    this.#held ??= this.covered();
    await this.reads.writeSets({ sets, coveredAtRead: [...this.#held], restampsCovered: isFirst });
    appendAll(this.#held, sets.map(({ id }) => id));
  }
}

/**
 * One extraction's rows as the store holds them: every table of the instance, each row carrying its
 * row set's `blob` and `variant`, in the table's primary-key order, the order a copy from the store
 * scans in.
 */
function wholeRowsOf(id: RowSetId, descriptor: RowSetInstanceDescriptor, extracted: ExtractedTables): ExtractedTables {
  const pair = { blob: id.contentKey, variant: id.variant };
  return Object.fromEntries(descriptor.tables.map((table) => {
    const rows = extracted[table.key];
    if (rows === undefined) throw new TypeError(`The ${descriptor.instance} instance answered no "${table.key}" rows.`);
    return [table.key, rows.map((row) => ({ ...pair, ...row })).sort(orderOf(table))] as const;
  }));
}

/** Each table's row order, its column kinds read once however many row sets it holds. */
const ROW_ORDERS = new WeakMap<RowSetInstanceTable, RowComparator>();

/** @returns One table's primary-key order */
function orderOf(table: RowSetInstanceTable): RowComparator {
  const order = ROW_ORDERS.get(table) ?? compareRows(table);
  ROW_ORDERS.set(table, order);
  return order;
}

/** The rows of one extraction, or why it has none. */
type ExtractOutcome = { readonly rows: ExtractedRows } | { readonly failure: PairFailure };

/**
 * Read one row set's bytes through a run's reader and extract its rows on the pool: the stage's own
 * extraction, and a claimed file's data-schema validation's (`ResourceRegistry`), so the two read,
 * key, refuse and classify a file one way. Bytes that no longer key to `id`'s content key are
 * `BLOB_CONTENT_CHANGED`, never extracted under it.
 *
 * @param id - The row set, of a built-in instance, keyed by the content key the population recorded
 * @param absolutePath - Where its bytes are
 * @param content - The run's one content reader
 * @param extractor - The run's dispatcher
 * @returns The rows, or why the pair has none
 * @throws the error itself when it is neither a limit, a worker death, a size refusal nor a file fault
 */
export async function extractOne(id: RowSetIdOf<RowSetInstanceId>, absolutePath: string, content: RunContentSource, extractor: RowSetExtractor): Promise<ExtractOutcome> {
  const rowSet: RoutedRowSet = { id, descriptor: rowSetInstance(id.instance), absolutePath };
  const [extracted] = await extractSharing([rowSet], content, extractor);
  if (extracted === undefined) throw new Error('A row-set job of one consumer answered nothing.');
  return extracted.outcome;
}

/**
 * Read one file's bytes once and extract, over one parse, the row set of each instance that reads
 * them by one parser as one variant ({@link extractAll} groups them so).
 *
 * @param sharing - The row sets: one content key, parser and variant, an instance each
 * @returns Each row set's rows, or why it has none, in `sharing` order. What stops the read or the
 *   parse stops every one of them; an output cap, only the one whose rows pass it
 * @throws As {@link extractOne}
 */
async function extractSharing(sharing: readonly RoutedRowSet[], content: RunContentSource, extractor: RowSetExtractor): Promise<{ readonly rowSet: RoutedRowSet; readonly outcome: ExtractOutcome }[]> {
  const forEach = (outcomeOf: (index: number) => ExtractOutcome): { readonly rowSet: RoutedRowSet; readonly outcome: ExtractOutcome }[] =>
    sharing.map((rowSet, index) => ({ rowSet, outcome: outcomeOf(index) }));
  const [first] = sharing;
  if (first === undefined) return [];
  const { id: { contentKey, variant }, descriptor: { parser }, absolutePath } = first;
  const failed = (failure: PairFailure): ReturnType<typeof forEach> => forEach(() => ({ failure }));
  try {
    const read = await contentUnder(contentKey, absolutePath, content);
    if ('failure' in read) return failed(read.failure);
    const { keyed } = read;
    if (looksBinary(keyed.content)) return failed({ state: 'defective', code: BLOB_NOT_TEXT, detail: 'its bytes are not text', cause: 'malformed' });
    // The id was made under the parser's own variants (`rowSetIdFor`), so the two are a job's pair.
    const job = { parser, variant, consumers: sharing.map(({ descriptor }) => descriptor.instance) } as RowSetJob;
    const answers = await extractor.rowSets(job, keyed);
    return forEach((index) => outcomeOfAnswer(sharing[index]?.descriptor, answers[index]));
  } catch (error) {
    return failed(failureOf(error));
  }
}

/**
 * One consumer's answer as the stage holds it.
 *
 * @throws Error When the job answered fewer consumers than it was asked for: never read as no rows
 */
function outcomeOfAnswer(descriptor: RowSetInstanceDescriptor | undefined, answer: RowSetJobAnswer | undefined): ExtractOutcome {
  if (descriptor === undefined || answer === undefined) throw new Error('A row-set job left a consumer unanswered.');
  if (answer.outcome === 'refused') return { failure: failureOf(answer.error) };
  if (answer.outcome === 'defect') return { failure: { state: 'defective', code: answer.code as PairFailureCode, detail: answer.message, cause: 'malformed', at: answer.at } };
  return { rows: { tables: descriptor.tablesOf(answer.rows), bytes: answer.bytes } };
}

/**
 * Why a read or an extraction failed, as a pair state, or the error itself when it is no pair's.
 *
 * @throws `error` when it is neither a limit, a worker death, a size refusal nor a file fault
 */
export function failureOf(error: unknown): PairFailure {
  const detail = error instanceof Error ? error.message : String(error);
  if (isParseLimitError(error)) {
    const cause = LIMIT_CAUSES[error.limit];
    return { state: cause === 'bytes-cap' ? 'defective' : 'refused', code: 'PARSE_LIMIT_EXCEEDED', detail, cause };
  }
  if (isParseWorkerDiedError(error)) return { state: 'refused', code: 'PARSE_WORKER_DIED', detail, cause: 'worker-died' };
  if (isSizeRefusal(error)) return { state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', detail, cause: 'bytes-cap' };
  const fault = fsFaultOf(error);
  if (fault !== undefined) return fsFailureOf(fault.faultClass, () => `reading it failed with ${fault.errno}`);
  throw error;
}

/**
 * A filesystem fault on a routed file's read, as a pair state, by the one fault table: the file is
 * a source the run found as content, so the pair is `defective` exactly where the table refuses
 * `INPUT_UNREADABLE` (a refused permission, a failed device, ...) and `refused` where it stops the
 * run (`RUN_INCOMPLETE`: out of descriptors, a busy path). The fix is the stage's own
 * ({@link ROUTED_FAULTS}), never the table's, which addresses an input someone named.
 *
 * Absence is the one class read otherwise: the population listed the path in this run, so nothing
 * there now is the file vanishing under the run, `refused` like the reader's own "gone"
 * ({@link extractOne}), never the table's restore-the-reference remedy for a path an input names.
 */
function fsFailureOf(faultClass: FsFaultClass, detailOf: (words: string) => string): PairFailure {
  if (faultClass === 'absent') return { code: BLOB_UNREADABLE, state: 'refused', detail: 'the file is gone', cause: 'changed' };
  const { words } = ROUTED_FAULTS[faultClass];
  const state = fsFaultRefusal('source', faultClass, 'content').refusal === 'INPUT_UNREADABLE' ? 'defective' : 'refused';
  return { code: BLOB_UNREADABLE, detail: detailOf(words), state, cause: 'fs', fault: faultClass };
}

/** One route's routes row and row set, its instance, and why it has no rows when it is not `facts`. */
interface RouteState extends RoutedPair {
  readonly descriptor: RowSetInstanceDescriptor;
  readonly failure: PairFailure | undefined;
}

/** One route's state this run. */
function routeState(entry: ResolvedRoute, held: HeldRowSets): RouteState {
  const { route } = entry;
  const { descriptor } = route;
  const rowOf = (blob: ContentKey | null, state: RouteRow['state'], code: string | null): RouteRow =>
    ({ root: route.root, path: route.path, variant: route.variant, blob, state, code });
  if ('failure' in entry) return { descriptor, row: rowOf(null, entry.failure.state, entry.failure.code), id: undefined, failure: entry.failure };
  const { id } = entry;
  const failure = held.failures.get(rowSetIdText(id));
  if (failure !== undefined) return { descriptor, row: rowOf(id.contentKey, failure.state, failure.code), id, failure };
  return { descriptor, row: rowOf(id.contentKey, 'facts', null), id, failure: undefined };
}

/**
 * Count `rowSet.refused`: one per routed pair that is `defective` or `refused`, so a row set two
 * paths share counts twice, as each path is its own pair.
 */
function countRefusedPairs(states: readonly RouteState[]): void {
  const refused = states.filter((state) => state.failure !== undefined).length;
  if (refused > 0) countWork('rowSet.refused', refused);
}

/** Every routed pair that has no rows this run and that the run reports, from the routes' states. */
function defectsOf(states: readonly RouteState[], reported: (state: RouteState) => boolean): RowSetDefect[] {
  return states.flatMap((state): RowSetDefect[] => {
    const { descriptor: { instance, noRows: { code, answering }, routesRelation }, row, failure } = state;
    if (failure === undefined || !reported(state)) return [];
    return [{ instance, finding: { code, answering, routesRelation }, path: row.path, state: failure.state, code: failure.code, detail: failure.detail, cause: failure.cause, remedy: noRowsRemedy(state, failure).remedy }];
  });
}

/** The `facts` row sets of one instance. */
function factsOf(held: HeldRowSets, wanted: RowSetInstanceDescriptor): RowSetId[] {
  return idsOf(held.facts.filter(({ descriptor }) => descriptor === wanted));
}

/**
 * One row-set table's source: a copy of the run's `facts` row sets of the table's instance from the
 * store, or the rows in hand, in the table's primary-key order.
 *
 * @throws TypeError When no staged instance declares the table: a demand nothing could answer
 */
function sourceOf({ store }: DataStageInput, held: HeldRowSets, demanded: readonly RowSetInstanceDescriptor[], key: string): RowSetSource {
  const descriptor = demanded.find(({ tables }) => tables.some((table) => table.key === key));
  const table = descriptor?.tables.find((candidate) => candidate.key === key);
  if (descriptor === undefined || table === undefined) throw new TypeError(`No staged row-set instance declares a "${key}" table.`);
  const ids = factsOf(held, descriptor);
  const { inHand } = held;
  if (inHand !== undefined) {
    const rows = ids.flatMap((id) => (inHand.get(rowSetIdText(id))?.[key] ?? []) as Readonly<Record<string, unknown>>[]);
    return { rows: rows.toSorted(orderOf(table)) };
  }
  if (store === undefined) throw new Error('A store-on row-set stage holds no rows in hand.');
  return { stored: { tier: 'rowSet', store: store.store, ids } };
}

/** Where one read of the held row sets is made: what it reads, for an eviction, and the seam before it. */
interface HeldReadSite {
  readonly relation: string;
  readonly before: (ids: readonly RowSetId[]) => void;
}

/** The stage's one read of its `facts` row sets. */
type HeldReader = <Table extends RowSetTableName>(ids: readonly RowSetId[], request: RowSetRequest<Table>, site: HeldReadSite) => Promise<RowSetRead<Table>>;

/**
 * The one read every consumer of the run's `facts` row sets reads through: store off, the rows in
 * hand; store on, the run's reader, which holds each table of a row set from one read (an extending
 * read reads only the tables not yet held) and answers no row set gone from the store.
 */
function heldRead(input: DataStageInput, { inHand }: HeldRowSets): HeldReader {
  const { store } = input;
  return async <Table extends RowSetTableName>(ids: readonly RowSetId[], request: RowSetRequest<Table>, site: HeldReadSite) => {
    if (inHand !== undefined) {
      return new Map(ids.flatMap((id) => {
        const rows = inHand.get(rowSetIdText(id));
        return rows === undefined ? [] : [[rowSetIdText(id), Object.fromEntries(request.tables.map((table) => [table, rows[table] ?? []]))] as const];
      })) as unknown as RowSetRead<Table>;
    }
    if (store === undefined) throw new Error('A store-on row-set stage holds no rows in hand.');
    if (ids.length === 0) return new Map();
    site.before(ids);
    const read = await store.reads.rowSets(ids, request);
    assertHeld(ids.filter((id) => !read.has(rowSetIdText(id))), site.relation);
    return read;
  };
}

/** @returns The SQL names of some instances' tables, for an eviction's message */
function relationOf(keys: readonly string[], descriptors: readonly RowSetInstanceDescriptor[]): string {
  const names = new Map(descriptors.flatMap(({ tables }) => tables.map(({ key, name }) => [key, name] as const)));
  return keys.map((key) => names.get(key) ?? key).join(', ');
}

/**
 * Each `facts` route of the `ts` instance with its own row set's imports, for `ts_imports`, through
 * the stage's one read and by the id each route carries.
 *
 * @throws A {@link StoredRowsEvictedError} of the row-set tier when a row set left the store since its head row was read
 */
async function importsOf(states: readonly RouteState[], read: HeldReader): Promise<Parameters<typeof tsImportsRows>[0]> {
  const facts = states.flatMap(({ row, id, failure }) => (id === undefined || failure !== undefined ? [] : [{ route: row, id }]));
  const site = { relation: DERIVED_TABLES.tsImports.name, before: () => undefined };
  const ids = [...new Map(facts.map(({ id }) => [rowSetIdText(id), id] as const)).values()];
  const held = await read(ids, { tables: ['tsImports'] }, site);
  return facts.map(({ route, id }) => ({ route, imports: rowsOfFacts(held, id, route.path).tsImports }));
}
