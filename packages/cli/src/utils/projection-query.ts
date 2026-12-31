/**
 * Populating a tree's resource projection and putting it somewhere ASKABLE —
 * the shared half of every command that runs SQL over it.
 *
 * `vat resources query` runs one statement a person typed; `vat resources check`
 * runs the statements a project wrote down. They differ in what they do with
 * rows and in nothing else: same population, same store selection, same run
 * database, same cache tell. This module is that "and in nothing
 * else", stated once so the two cannot drift into answering about different
 * corpora.
 *
 * ## 🚨 The SQL ALWAYS runs against a per-run in-memory database. Never the store.
 *
 * This is a correctness property, not an optimisation choice, and it was learned
 * the expensive way. The on-disk projection store is **one database per VAT
 * build, shared by every root on the machine** (`defaultStoreDirectory()` is
 * `<vatCacheRoot()>/<namespace>/projection-<shapeDigest>`, the root being
 * `VAT_CACHE_DIR` or `<tmpdir>/.vat-cache`), it retains three tree
 * hashes per root, and its blob tier is bounded only by a machine-wide byte
 * budget and carries no tree key at all. `FactStore.readExtent` narrows by `(rootId, treeHash)`; **arbitrary
 * SQL does not**, and cannot be made to — a `WHERE` clause the caller wrote is
 * not a key predicate.
 *
 * So running a user's statement against the file-backed store answered from
 * every projection on the machine. Measured on a two-file scratch repository:
 * `SELECT COUNT(*) FROM resource_realizations` returned **3** with no store and
 * **5,779** with one, and `WHERE path LIKE 'packages/%'` returned paths from a
 * different repository entirely. That is a wrong answer and a cross-project
 * disclosure of link text, heading text and frontmatter — the same material
 * `store.ts` cites as the reason it chmods the cache `0o700`.
 *
 * ⇒ The store's job is to make the POPULATION cheap, and that is all. Whatever
 * `populate()` returns — served from the store or derived — hydrates a fresh
 * in-memory run database with the relations the run's statements name, holding
 * this tree's rows and nothing else, and the SQL runs there. A test holds it:
 * `projection-containment.integration.test.ts` populates two repositories into
 * one store and asserts every relation the second run hydrates equals its
 * no-store run. The fact store's factory returns a port with no SQL surface, so
 * this is a property of the types as well as of this module. The saving is untouched (it was always in the population: on this
 * repository {@link ProjectionProvenance.populationMs} reads 1.16-1.18 s derived
 * against 0.29-0.31 s served), and "one tree, one answer" stops being a claim
 * about how callers behave and becomes a property of the shape.
 *
 * ## The store never reaches a caller
 *
 * Work runs against an `ask` closure rather than a store handle. That is
 * deliberate: `utils/projection-store.ts` is the one module in the toolkit that
 * knows `@vibe-agent-toolkit/projection-sqlite` exists, and handing commands a
 * backend-typed object would spread that knowledge to every future verb. A
 * closure also puts the legible-failure wrapper on the single path that can
 * throw, so no command can forget it.
 */

import { performance } from 'node:perf_hooks';

import {
  allDerivedSpecs,
  buildResourceProjection,
  compilersFromConfig,
  dataCredentialFileFindings,
  tsCredentialFileFindings,
  withheldDocumentFindings,
  dataIncludeGlobInertFindings,
  dataRoutingFor,
  dataStageContentOf,
  declaredTsconfigsOf,
  definesCteNamed,
  DERIVED_TABLES,
  filesOfModules,
  gitContentListing,
  identifierSpellings,
  instanceDemanded,
  isRowSetTable,
  isStoredRowsEvicted,
  MapStage,
  NO_INSTANCE_DEMANDED,
  queryableRelationNames,
  queryableRelationSpecs,
  relationsNamedBy,
  rowSetDefectIssues,
  runDataStage,
  storedRelationSpecs,
  storeMissOf,
  toldTyped,
  tsRoutingFor,
  wholeQueryProjection,
  withPopulationRun,
  type DataValuesSource,
  type DerivedTableSpec,
  type FactStore,
  type LensRefusalCode,
  type PopulationCache,
  type PopulationRun,
  type PopulationOutcome,
  type PathProjection,
  type QueryBlobRows,
  type QueryProjection,
  type QueryReferenceSource,
  type RowSetDemand,
  type RowSetSource,
  type TsconfigAnswer,
  type TsResolveAnswer,
  type WorkspaceAnswer,
} from '@vibe-agent-toolkit/resources';
import { resolveFindings, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { forEachInOrder, isVatError, VatError } from '@vibe-agent-toolkit/utils';
import { GIT_NO_ANSWER_CODE, GIT_NOT_FOUND_CODE } from '@vibe-agent-toolkit/utils/git';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError, errorMessageOf, refusalCodeOf } from './command-refusal.js';
import { configPathFor, getConfigDir, loadConfigCached } from './config-loader.js';
import { behindTierRead, isStoreLost } from './forgiving-store.js';
import type { LensPopulation } from './lens-population.js';
import type { Logger } from './logger.js';
import { populateAndReport } from './population-wiring.js';
import { withPrivateStore } from './private-store.js';
import {
  CHANGED_FILES_LENS,
  evaluateLens,
  lensRelationNames,
  lensPopulationOf,
  planHydration,
  readsDocuments,
  readsPathsOnly,
  type LensEvaluation,
  type LensRefusal,
  type LensRows,
  type StatementRefusal,
} from './projection-lenses.js';
import { idleRelationsIn, type LoadedMaps, loadReachedMaps, mapsGiven, type MapTallies, moduleCteOf, type ModulesTold, namesModule, placeOfModules, type PrintedSink, reachIn, refusalByModules, requireModules, routeReachedMaps } from './projection-maps.js';
import { type AskableModules, type LoadedReduces, loadReachedReduces, refuseUnusable, type ReducesWatch, type ReduceTallies, runReduces } from './projection-reduces.js';
import { dataStageSeamsFor, hydrateRunDatabase, openCompileProbe, openPrivateStore, PrivateStoreError, runtimeDigest, settledRoot, storeLossOfScope, storeMembersOf, withPopulationCache } from './projection-store.js';
import type { RunVerb } from './run-lanes.js';

/** What SQLite says when a statement names a table the schema does not have, before the name. */
const NO_SUCH_TABLE = 'no such table: ';

/** What SQLite says when a statement names something the schema does not have: wording only, never a code. */
const NAME_NOT_FOUND: readonly string[] = [NO_SUCH_TABLE, 'no such column:'];

/**
 * What a run's rows are, and where they came from.
 *
 * ⚠️ There is deliberately no `engine` field beside these. An earlier version
 * published one (`sqlite | ephemeral`) to say which database answered the SQL;
 * it is gone because the answer is now always the same — see the header — and a
 * field with one possible value tells a reader nothing while implying the other
 * value is reachable.
 */
export interface ProjectionProvenance {
  /**
   * 🔑 The cache tell. Reported rather than inferred, because it CANNOT be
   * inferred: a correct store hit and a correct re-derivation produce identical
   * rows. It is `populate()`'s own outcome, never a count of what ran.
   *
   * It describes the POPULATION, which is the only thing the store now affects.
   */
  readonly population: PopulationOutcome['population'];

  /**
   * The same tell for the lenses' OWN populations — the claude-context lens
   * populates a lane of its own. `'none'` when no evaluated lens populated
   * anything; see {@link lensPopulationOf}.
   */
  readonly lensPopulation: LensPopulation;

  /**
   * 🔑 What that origin was WORTH. {@link population} says whether the
   * projection was served or re-derived; this says what the difference cost, so
   * the tell stops being a bare label a reader has to take on faith.
   *
   * Measured as THIS field, by running `vat resources query 'SELECT COUNT(*) AS
   * n FROM blobs'` against this repository three times per arm with the parse
   * cache warm: **1.16-1.18 s derived against 0.29-0.31 s served**. With a cold
   * parse cache the derived arm is 33-35 s, so the pair above is the store's
   * saving and not the parse cache's.
   *
   * The wall time of the SHARED setup and nothing else: everything
   * {@link withQueriedProjection} does before it hands control to the caller's
   * work — opening the population cache (which, when a store is selected, is a
   * `git write-tree` spawn plus the backend's dynamic import and
   * `openSqliteFactStore()`), the git tracker, `buildResourceProjection`, and
   * opening the run database over the projection.
   *
   * ⚠️ The population cache's CLOSE is outside it, necessarily: that runs in
   * `withPopulationCache`'s `finally`, after the caller's work returns, and a
   * span that ends before the work begins cannot contain it. It is a handle
   * release, not population.
   *
   * 🪤 **The span's start is load-bearing, and moving it inward is silent.**
   * This shipped with the clock started on the first line INSIDE
   * `withPopulationCache`'s callback — which put the population-cache open, the
   * only part of the setup a store adds, OUTSIDE the measurement, and only on
   * the arm where a store exists. Measured on a two-file corpus with identical
   * total wall time on both arms: no store 0.145 of 0.146 s, cold store 0.0475
   * of 0.161 s. Same work, `populationSecs` three times apart, and a reader
   * comparing a no-store run to a warm-store run read a 42x saving where the
   * honest totals differ by 1.75x. The field was added to stop the cache tell
   * being a label taken on faith and had become the artifact instead. A
   * measurement that flatters one arm is this repository's most-repeated
   * defect; the system suite now pins `populationSecs / durationSecs > 0.6` on a
   * cold run so the next inward move is red rather than quiet.
   *
   * ## Why it belongs on shared provenance rather than on one verb
   *
   * Both verbs pay it, identically, because it is the half of the run they hold
   * in common — a `check` that runs forty statements and a `query` that runs one
   * do the same population first. And a per-statement cost is UNREADABLE without
   * it: `vat resources check` publishes what each rule's SQL cost, and a reader
   * handed forty small numbers and a large total has no way to tell an expensive
   * rule from a setup everybody shares. Absent this field the only arithmetic
   * available is "total minus the statements", which silently attributes the
   * shared setup to whichever rule the reader is looking at.
   *
   * ⚠️ Measured with `performance.now()`, not `Date.now()`. A warm population
   * lands well under a millisecond on a small tree, and a millisecond-granularity
   * clock reports that as `0` — which reads as "not measured" rather than "very
   * fast", turning the best case the store has into its least credible number.
   *
   * ⚠️ Deliberately ONE number, not a breakdown. Splitting it into crawl, parse
   * and store-load is a real question and it is the lab's: an instrument that
   * gets reviewed and re-run, rather than a product document that would then owe
   * every consumer a stable sub-phase vocabulary.
   */
  readonly populationMs: number;

  /**
   * The lenses this run evaluated, by name, in evaluation order.
   *
   * 🔑 **Published because "which lenses ran" became a DECISION, and an
   * unpublished decision is one nobody can check.** Without it an empty derived
   * relation is ambiguous — no rows, or no evaluation? This is the tell, in the
   * same family as {@link population}, and what makes a `lensSecs` of `0`
   * legible rather than alarming.
   *
   * ⚠️ Not the only guard: a relation no evaluated lens produced does not
   * EXIST in the run's database, so a statement naming it is refused by SQLite
   * (see {@link withQueriedProjection}). This field explains a cheap run rather
   * than excusing a blind one.
   */
  readonly lensesEvaluated: readonly string[];

  /**
   * What EVALUATING THE LENSES cost, separately from populating the tree.
   *
   * Separate because the two answer different questions and a reader must be
   * able to tell them apart. Population is work every verb pays and the store
   * can make cheap; this is work the *derived relations* cost, and a store hit
   * does NOT make an authored-link evaluation cheaper — it is a pass over the
   * served rows just as over derived ones. Folded into `populationMs` it would
   * look like the store getting worse.
   *
   * ⚠️ **Not an unconditional cost.** A run whose statements name no derived
   * relation evaluates nothing and reports `0`; {@link lensesEvaluated} says
   * which lenses the number covers.
   *
   * ⚠️ **DISJOINT from `populationMs`, and that is enforced by where the
   * population clock stops, not by convention.** It shipped overlapping: the
   * population span ended after the lens write, so this value was contained in
   * that one while all three docstrings said otherwise, and anyone adding the
   * two over-counted wall time. If you move either clock, keep them disjoint —
   * a reader comparing a served run against a derived one is the whole reason
   * they are two fields.
   *
   * ⚠️ Published rather than merely measured, because a cost that is invisible
   * is the one nobody can argue with. It is the evidence the selection above
   * rests on, and the evidence any future flag would rest on.
   */
  readonly lensMs: number;

  /**
   * The version of the TypeScript that answered this run's `tsconfig_*` relations or its resolved
   * import graph (`ts_import_targets`, `ts_program_files`, `ts_import_conditions`): VAT's vendored
   * copy, as the parse job or the resolve step reported it. Present exactly when a statement named
   * one of them and TypeScript ran, so a document without it is a run TypeScript never answered. A
   * run fact, not a cache key: the VAT version already identifies the vendored copy.
   */
  readonly typescriptVersion?: string;

  /**
   * What each map the run's statements reach read: how many files, and how many it was given and does
   * not take. Empty when they reach none, and without a map that was refused.
   */
  readonly maps: MapTallies;

  /** Each reduce the run's statements reach and that ran, and what it cost, which neither `populationMs` nor `lensMs` holds. */
  readonly reduces: ReduceTallies;
}

/**
 * How much of the tree the population actually covered.
 *
 * ## Why this is not a field on {@link ProjectionProvenance}
 *
 * Provenance is a fact both verbs PUBLISH verbatim — "these rows were served or
 * re-derived" is the same sentence in either document. This is a fact a verb
 * REASONS with, and only one of them has anything to reason about: `vat
 * resources query` prints the rows a person selected, so its reader can see the
 * extent for themselves, while `vat resources check` prints a verdict and a
 * count of rules. Only the second can pass vacuously, and only the second needs
 * to know.
 *
 * ## 🔑 The failure it exists to make visible
 *
 * `vat resources check` reported how many CHECKS ran; nothing said how many ROWS
 * they ran against. So "four checks passed over eight thousand files" and "four
 * checks passed over ZERO files" were byte-identical documents, and the second
 * was a green gate asserting nothing. A broad `.gitignore`, a shallow or sparse
 * checkout, a root that resolved elsewhere, or an extent source that enumerated
 * nothing all produce it — and `buildResourceProjection` DECLINES ignored
 * members rather than flagging them, so an emptied enumeration leaves no trace
 * in the tables either.
 */
export interface PopulationExtent {
  /**
   * One per `(extentId, path)` row the population enumerated.
   *
   * 🪤 Realizations rather than any other count, because every alternative
   * fails to reach zero on the case that matters: `roots` always holds exactly
   * one row (the invariant thrown for below), so a total over every table
   * is never 0; `blobs` is content-keyed and deduped, so it counts parse REACH
   * and already has its own report in `populateAndReport`; and `resources` counts
   * identities, which a corpus can legitimately have none of while enumerating
   * plenty. One row per enumerated path is non-zero exactly when something was
   * enumerated.
   */
  readonly membersEnumerated: number;
}

/** One statement a run intends to ask, with the values it will bind to it. */
export interface PreflightStatement {
  readonly sql: string;
  /** Bound in order, one per `?`. Empty for a statement that binds nothing. */
  readonly parameters: readonly string[];
}

/** Run one read-only statement against the populated projection. */
export type AskProjection = (
  sql: string,
  ...parameters: readonly string[]
) => readonly Record<string, unknown>[];

/** The result columns one statement would produce, in order, without running it. */
export type ColumnsOfStatement = (sql: string, ...parameters: readonly string[]) => readonly string[];

/**
 * A statement's failure, reworded by {@link describeQueryFailure} — keeping
 * the thrown value's `code`.
 *
 * 🔑 The code is what tells the caller WHICH failure this is: the store's
 * `PROJECTION_STATEMENT_REFUSED_CODE` means the statement is wrong (the
 * author's to fix, a `USAGE_INVALID` refusal for `vat resources query`);
 * anything uncoded is a defect. A bare `Error` would drop the code.
 *
 * A relation a lens REFUSED never reaches here: {@link refusedStatement} refuses its statement
 * before it runs, so no code is ever read out of the engine's text.
 *
 * @param sql - The statement that was submitted
 * @param error - What running or compiling it threw
 * @param unhydrated - The queryable relations the database does not hold (none for the compile probe)
 * @returns The error to throw in its place
 */
export function describedFailure(sql: string, error: unknown, unhydrated: UnhydratedRelations): Error {
  const message = describeQueryFailure(sql, error instanceof Error ? error.message : String(error), unhydrated);
  return isVatError(error) ? new VatError(error.code, message, { cause: error }) : new Error(message, { cause: error });
}

/**
 * The queryable relations a run database does not hold, by SQL name, and of those, the ones the
 * plan WITHHELD, each with why. A relation absent and not withheld was not named as an
 * identifier the planner reads.
 */
export interface UnhydratedRelations {
  readonly absent: ReadonlySet<string>;
  readonly withheld: ReadonlyMap<string, string>;
  /** The relations of the run's maps and reduces, which no registry lists. */
  readonly ofModules: readonly DerivedTableSpec[];
  /** The relations of the maps and reduces config names and the run did not run, whose tables only their modules say: `<map>__<table>`. */
  readonly idle: readonly string[];
}

/** What the compile probe lacks: nothing, since it holds every queryable relation, and is asked of no map. */
export const NOTHING_UNHYDRATED: UnhydratedRelations = { absent: new Set(), withheld: new Map(), ofModules: [], idle: [] };

/** A resolve step's relations, by SQL name: refused together when the step refuses. */
function relationsProducedBy(producer: 'workspace' | 'tsconfig' | 'tsResolve'): readonly string[] {
  return allDerivedSpecs().filter((spec) => spec.producer === producer).map((spec) => spec.name);
}

/** The workspace resolve step's relations, by SQL name: refused together when the step refuses. */
const WORKSPACE_RELATIONS: readonly string[] = relationsProducedBy('workspace');

/** The tsconfig resolve step's relations, by SQL name: refused together when the step refuses. */
const TSCONFIG_RELATIONS: readonly string[] = relationsProducedBy('tsconfig');

/** The TypeScript resolve step's relations, by SQL name: refused together when the step refuses. */
const TS_RESOLVE_RELATIONS: readonly string[] = relationsProducedBy('tsResolve');

/** The relations defined over git content, by SQL name: refused together when git cannot list the tree. */
const GIT_CONTENT_RELATIONS: readonly string[] = [...allDerivedSpecs().filter((spec) => spec.producer === 'git').map((spec) => spec.name), ...TSCONFIG_RELATIONS, ...TS_RESOLVE_RELATIONS];

/**
 * Every relation of one row-set instance, by SQL name: its tables, then the derived relations its
 * stage fills, each in registry order.
 *
 * @param instance - The instance
 * @returns The names
 */
function relationsOfInstance(instance: string): readonly string[] {
  const tables = storedRelationSpecs().filter(isRowSetTable).filter((spec) => spec.instance === instance);
  return [...tables, ...allDerivedSpecs().filter((spec) => spec.producer === instance)].map((spec) => spec.name);
}

/**
 * The `ts` instance's relations, by SQL name: refused together when the stage refuses the instance,
 * which happens when git gives no answer for a root's git content (a `ts` route must be git content).
 */
export const TS_RELATIONS: readonly string[] = relationsOfInstance('ts');

/**
 * The relations a run can REFUSE to answer: a CTE may not take one of their names. A lens's, the
 * workspace step's (`WORKSPACE_*`, `DATA_REQUEST_UNROUTED`), the tsconfig step's (`TSCONFIG_*`,
 * `DATA_REQUEST_UNROUTED`), the TypeScript resolve step's (the tsconfig family's refusal, or a reached
 * file's), and the `ts` instance's (git gives no answer for its git content). Never a
 * `data__*` relation: each answers from the files that have rows, a broken file reported as its own
 * finding (`DATA_FILE_NO_ROWS`), as a broken `ts` file is (`TS_FILE_NO_ROWS`). `git_content`, the
 * `tsconfig_*` family and the resolve step's three are refused together when git cannot list the tree.
 */
const REFUSABLE_RELATIONS: readonly string[] = [...lensRelationNames(CHANGED_FILES_LENS), ...WORKSPACE_RELATIONS, ...GIT_CONTENT_RELATIONS, ...TS_RELATIONS];

/**
 * A statement refused because it names a derived relation its lens could not evaluate. Its
 * `refusal` is narrowed to {@link LensRefusalCode}, so the check lane can publish it as a broken
 * check's `reason.refusal` and the type proves the value is one that field admits.
 */
export class RelationRefusedError extends CommandRefusalError implements StatementRefusal {
  declare readonly refusal: LensRefusalCode;

  /**
   * @param refusal - The code
   * @param message - What the statement read, and why it has no rows
   * @param path - The file the relation was refused over, relative to its root; undefined when no one file was
   * @param isStatementsFault - Whether no relation is to blame but the statement: see {@link reservedName}
   */
  constructor(refusal: LensRefusalCode, message: string, readonly path?: string, readonly isStatementsFault = false) {
    super(refusal, message);
  }
}

/** The refusal of a statement that gives a CTE a name VAT keeps. */
const reservedName = (name: string): RelationRefusedError => new RelationRefusedError('USAGE_INVALID', `\`${name}\` is a reserved relation name; rename the CTE.`, undefined, true);

/**
 * The refusal for a statement that names a relation the run REFUSED to fill — decided from the
 * relations the statement names, before it runs, so the refusal's code and fix reach the operator
 * whatever else in the statement SQLite would have stopped at first.
 *
 * @param sql - The statement about to run
 * @param refusals - Each refusal, by the SQL name of a relation it covers
 * @returns The refusal, or undefined when the statement names no refused relation
 */
export function refusedStatement(sql: string, refusals: ReadonlyMap<string, LensRefusal>): RelationRefusedError | undefined {
  // A CTE in a refusable relation's name either shadows the relation or trips its refusal, whose
  // remedy (`--base`) would be wrong: the fix is the statement's, so it is refused first, either way.
  const reserved = REFUSABLE_RELATIONS.find((name) => definesCteNamed(sql, name));
  if (reserved !== undefined) return reservedName(reserved);
  const [relation] = relationsNamedBy(sql, refusals.keys());
  const refused = relation === undefined ? undefined : refusals.get(relation);
  if (relation === undefined || refused === undefined) return undefined;
  return new RelationRefusedError(refused.refusal, `This statement reads ${relation}, a derived relation that could not be evaluated for this run: ${refused.refused}`, refused.path);
}

/** {@link refusedStatement}, for a statement that reaches a map or a reduce. */
function refusedByModules(root: string, sql: string, refusals: ReadonlyMap<string, LensRefusal>): RelationRefusedError | undefined {
  const reserved = moduleCteOf(root, sql);
  if (reserved !== undefined) return reservedName(reserved);
  const refused = refusalByModules(sql, refusals);
  return refused === undefined ? undefined : new RelationRefusedError(refused.refusal, refused.refused, refused.path);
}

/**
 * Compile every statement a run intends to ask, against the schema and NO rows,
 * before anything is populated.
 *
 * ## 🔑 What this buys, measured
 *
 * SQLite resolves table and column names when a statement is *prepared*, not
 * when it is stepped — so a typo is knowable before a single row exists. It was
 * not knowable in practice, because the only place a statement met the schema
 * was after the projection had been built. On a real adopter tree, `SELECT path,
 * no_such_column …` cost **8.3 s**, every millisecond of it spent building a
 * projection the statement could never have read. The same typo now costs the
 * price of an empty in-memory database — one extra `createSchema` into
 * `:memory:`, which is the whole overhead this adds on the happy path.
 *
 * It also moves the KIND refusals — a second statement, an `ATTACH`, a `PRAGMA`
 * — in front of the population, so a statement rejected for what it is costs no
 * more than one rejected for what it names.
 *
 * ⚠️ **This is a pre-flight, not a second gate.** `ask` still compiles and runs
 * the real statement against the real projection, and nothing here is trusted in
 * place of that. A statement that compiles here can still fail there — SQLite
 * resolves names against a schema, and this is the same schema, but a run-time
 * error (a bad cast, an overflow) belongs to stepping and is unreachable from a
 * prepare.
 *
 * ⚠️ It deliberately does not STEP anything. Stepping is where a check's
 * unbounded cost lives, and a preflight that ran `WITH RECURSIVE …` would hang
 * before the run it exists to make cheap had begun.
 *
 * ⚠️ Each statement comes WITH the values it will be bound to, because the
 * placeholder count is part of what compiles: a `?` the caller forgot to bind is
 * SQL NULL at run time, and the statement then selects nothing and reports
 * success — the same silent class as a typo'd column, and worth the same early
 * refusal. The backend does the counting; this only has to hand it the values.
 *
 * @param statements - Every statement the run will ask, in any order, each with
 *   the values it will bind
 * @param idle - The relations of the maps and reduces config names, for a refusal to list: these statements reach none
 * @throws The same legible failure `ask` throws, for the first statement that
 *   does not compile or does not pair its placeholders with its values
 */
export async function assertQueriesCompile(statements: readonly PreflightStatement[], idle: readonly string[]): Promise<void> {
  if (statements.length === 0) return;
  // 🔑 A compile PROBE, not the run database: this runs before any lens is
  // evaluated, and the run database has no table for an unevaluated relation.
  // The probe carries every derived relation and cannot answer a query, so its
  // empty tables can never be read as a result.
  const probe = await openCompileProbe();
  try {
    for (const { sql, parameters } of statements) {
      try {
        probe.assertCompiles(sql, parameters);
      } catch (error) {
        throw describedFailure(sql, error, { ...NOTHING_UNHYDRATED, idle });
      }
    }
  } finally {
    await probe.close();
  }
}

/**
 * Which per-file rows a hit reads from the store: `'all'`, or `'as-named'`, none when no statement
 * names a relation they can reach. When it reads none, `'as-named'` does not notice a stored
 * companion row lost or damaged since it was filed. `'all'` notices one coverage checks: a section,
 * an AST reference, a finding condition, a skill-text row, never a lexical reference or a harness import.
 */
type PerFileRows = 'all' | 'as-named';

/**
 * What the first population is asked for. The statements' names decide it: the SQL gate refuses a
 * statement that opens a relation it does not name, so no statement reaches a row left unread.
 *
 * @param options - The run's choice, and its statements
 * @returns `'unread'` to leave the per-file rows in the store, else `'copy'`
 */
function blobRowsFor(options: { readonly perFileRows: PerFileRows; readonly statements: readonly string[] }): QueryBlobRows {
  return options.perFileRows === 'as-named' && readsPathsOnly(options.statements) ? 'unread' : 'copy';
}

/** What a run knows of how its projection was obtained once it is populated, before a reduce runs. */
export type PopulatedProvenance = Omit<ProjectionProvenance, 'reduces'>;

/** What a verb is told once the projection can be asked, and before the adopter's reduces run. */
interface Populated {
  readonly provenance: PopulatedProvenance;
  readonly extent: PopulationExtent;
  readonly projection: QueryProjection | PathProjection;
  /**
   * 🔑 One `DATA_FILE_NO_ROWS` or `TS_FILE_NO_ROWS` error finding per routed file of a row-set
   * instance that has no rows this run, empty when no statement names a relation of either. Every
   * relation of the instance answers without such a file, so the caller must publish these: they are
   * what keeps one broken file failing the run.
   * Beside them, one `MAP_FILE_NO_ROWS` for each file and code a map the statements reach has no rows for.
   */
  readonly rowSetFindings: readonly ValidationIssue[];
  /** One `MAP_GLOB_INERT` for each glob of those maps that matches nothing, and one `MAP_GLOB_KIND_MISMATCH` for each whose files its map all skips: said, and no failure by itself. */
  readonly mapGlobFindings: readonly ValidationIssue[];
}

/** What a supervised run tells its supervisor of the modules it loads, the rows it makes and the reduces it runs. */
export interface RowsWatch extends ReducesWatch {
  /** The directory the supervisor removes however the run ends: where the run's private file goes. */
  readonly directory: string;
  /** Called for each file the run makes rows of: of an adopter's maps, always; its own, once the store has failed or proved too full to keep them. */
  readonly madeRows: () => void;
}

/**
 * Populate the tree, load it into something askable, and hand the caller a way
 * to ask.
 *
 * @param options - The run
 * @param options.root - Absolute corpus root
 * @param options.perFileRows - Which per-file rows a hit reads ({@link PerFileRows}). Required, so each
 *   verb says whether its run must notice a damaged stored row its statements do not name
 * @param options.logger - Where the population's refused content is reported
 *   (stderr, so a parseable document on stdout stays parseable)
 * @param options.preflight - Every statement this run intends to ask, compiled
 *   against the empty schema BEFORE the population starts. See
 *   {@link assertQueriesCompile}. One that reaches a module that cannot be used ends the run there too
 * @param options.statements - Every statement this run may ask, for HYDRATION
 *   and LENS SELECTION only — never compiled, never bound, and deliberately
 *   separate from `preflight`. Required: a relation no statement names is absent
 * @param options.base - The `--base` ref for the changed-files lens, or undefined when the run was
 *   given none. REQUIRED, so no caller can drop the person's `--base` and still compile
 * @param options.watched - What a supervised run tells its supervisor, or undefined when nothing
 *   bounds the run. REQUIRED: a supervised caller that left it out would be killed as silent
 * @param options.onPopulated - Called before the reduces run, so that a run killed in one has a population to report on; undefined for a caller that reports none
 * @param options.modulesPrinted - Takes what the maps of an adopter's print, or undefined to drop it, as every verb does
 * @param work - Given the asker, where its rows came from, how much of the tree
 *   they cover, and the ROWS THEMSELVES. The run database is open for exactly this call
 *   and closed however it ends
 * @returns Whatever `work` returned
 */
export async function withQueriedProjection<T>(
  options: {
    root: string;
    /** The verb asking, whose `RUN_MEMBER_BYTES` entry decides where the run reads members. */
    verb: Extract<RunVerb, 'resources query' | 'resources check'>;
    perFileRows: PerFileRows;
    logger: Logger;
    preflight?: readonly PreflightStatement[];
    statements: readonly string[];
    base: string | undefined;
    watched: RowsWatch | undefined;
    onPopulated: ((ready: Populated) => void) | undefined;
    modulesPrinted: PrintedSink | undefined;
  },
  work: QueriedProjectionWork<T>,
): Promise<T> {
  const { root, logger, watched, onPopulated, modulesPrinted } = options;

  // 🔑 BEFORE the clock and before the population, because being before the
  // population is the entire point — see {@link assertQueriesCompile}. It is an
  // option rather than a step each verb remembers for the same reason everything
  // else here is shared: a verb that forgot it would silently go back to paying
  // a full population to learn about a typo, and nothing in its output would say
  // so.
  // What config alone shows wrong with a map or a reduce refuses the run here too. The tables of one are known only
  // once its module has run, so a statement that reaches one is compiled when it is asked.
  requireModules(root);
  await assertQueriesCompile((options.preflight ?? []).filter(({ sql }) => !namesModule(root, sql)), idleRelationsIn(root, []));
  const blobRows = blobRowsFor({ perFileRows: options.perFileRows, statements: reachIn(root, options.statements).statements });

  // 🚨 OUTSIDE `withPopulationCache`, and it must stay outside. That helper
  // awaits `openPopulationCache` — a `git write-tree` spawn plus the backend's
  // dynamic import and `openSqliteFactStore()` — BEFORE it invokes the
  // callback below, and it pays that cost ONLY when a store is selected. A clock
  // started inside the callback therefore drops the store's own setup out of the
  // measurement on precisely the arm the number is used to praise. See
  // `populationMs` for what that shipped as.
  //
  // What is NOT in the span, deliberately: `withPopulationCache`'s `finally`,
  // which closes the opened cache AFTER `work` returns. A span that ends before
  // `work` begins cannot contain it, and stretching the span past `work` would
  // fold the caller's statements into a number whose entire purpose is to be
  // read against them. The close is a handle release on an already-open
  // database, not population.
  const populationStart = performance.now();

  // The file-backed store, when one is selected, and ONLY as a population cache.
  // Its rows are never queried — see the header.
  // ONE population run for the query: the resources population and a lens that
  // populates (claude-context) read each file through one reader and one dispatcher.
  return withPopulationCache({ root }, (cache) => withPopulationRun(storeMembersOf(root, options.verb), async (populationRun) => {
    const lost = storeLossOfScope();
    let tooFull = false;
    const foundTooFull = (): void => { tooFull = true; };
    // Only over a store that failed or is too full, which may have made the run compute these files
    // before: while the store has room without pushing rows out, the budget holds the run as a whole.
    // A file an adopter's maps run on is always told: how long a first run over all of them takes is theirs to decide.
    if (watched !== undefined) populationRun.dispatcher.reportFilesTo((isMapped) => { if (isMapped || tooFull || lost()) watched.madeRows(); });
    const around = filesOfModules(() => placeOfModules(root, populationRun), (path, under) => populationRun.content.placeOf(path, under));
    // Once, however often the run populates: only the maps have anything to ask of its store.
    let reduces: LoadedReduces | undefined;
    const gitNoAnswer = gitNoAnswerRefusal.bind(undefined, root);
    const loadReduces: ModulesToLoad['loadReduces'] = async (refusedModule) => (reduces ??= await loadReachedReduces({ root, names: reachIn(root, options.statements).reduces, populationRun, around, gitNoAnswer, watched, refusedModule }));
    const run = { root, preflight: options.preflight ?? [], around, loadReduces, statements: options.statements, base: options.base, cache, populationRun, populationStart, privateDirectory: watched?.directory, foundTooFull, modulesPrinted, watched, onPopulated };
    // A hit copies `blob_references` inside SQLite. A lens that populates after it reads, through
    // the run's one reader, only the reference forms the query population left out.
    const unrepeated = sayingOnce(logger);
    try {
      return await populateThenAsk({ ...run, keepsRowSetsPrivately: lost(), logger: unrepeated, blobRows }, work);
    } catch (error) {
      // Rows the run counted on left the store, or the store failed, before hydration had copied
      // them. Hydration runs before `work`, so nothing of the caller's ran. The run again reads
      // only what no other run can take from it, so once is enough.
      if (!isStoredRowsEvicted(error) && !isStoreLost(error)) throw error;
      foundTooFull();
      return populateThenAsk({ ...run, cache: undefined, keepsRowSetsPrivately: true, logger: unrepeated, blobRows }, work);
    }
  }));
}

/** `logger`, printing each warning and information line once however often it is given. */
function sayingOnce(logger: Logger): Logger {
  const said = new Set<string>();
  const once = (say: (message: string) => void) => (message: string): void => {
    if (said.has(message)) return;
    said.add(message);
    say(message);
  };
  return { ...logger, warn: once((message) => { logger.warn(message); }), info: once((message) => { logger.info(message); }) };
}

/** What one query run holds before it populates: see {@link askPopulatedProjection} for each field. */
interface QueryRun {
  readonly root: string;
  readonly logger: Logger;
  readonly statements: readonly string[];
  readonly base: string | undefined;
  readonly cache: PopulationCache | undefined;
  /**
   * Whether an attempt with no `cache` keeps its row sets in a private file: true when the run's
   * store pushed them out or failed, false when the run was given none and holds them in hand.
   */
  readonly keepsRowSetsPrivately: boolean;
  /** Where a private file's directory is made, or undefined for the OS temp directory. */
  readonly privateDirectory: string | undefined;
  /** Called when a row-set write of the run pushes other rows out of the store. */
  readonly foundTooFull: () => void;
  /** Takes what the run's maps print, or undefined to drop it. */
  readonly modulesPrinted: PrintedSink | undefined;
  readonly watched: ReducesWatch | undefined;
  readonly onPopulated: ((ready: Populated) => void) | undefined;
  readonly populationRun: PopulationRun;
  readonly populationStart: number;
}

/**
 * One population of the query lane and its answer: populate the resources projection, then hydrate
 * and ask it ({@link askPopulatedProjection}).
 *
 * @param run - The run's root, logger, statements, base, cache, population run and clock start,
 *   and what a store hit reads of the per-file rows (`populateForQuery`)
 * @param work - What runs against the hydrated database
 * @returns What `work` returns
 */
async function populateThenAsk<T>(
  run: QueryRun & ModulesToLoad & { readonly blobRows: QueryBlobRows },
  work: QueriedProjectionWork<T>,
): Promise<T> {
  const { root, logger, cache, populationRun, blobRows } = run;
  const modules = await loadModules(run);
  // A reduce's own time holds its load, so the population's does not.
  const populationStart = run.populationStart + [...modules.reduces.values()].reduce((sum, { ms }) => sum + ms, 0);
  // The cache tell is `populate()`'s own outcome — see `ProjectionProvenance.population`.
  const { projection, outcome, blobReferences } = await populateAndReport(
    { root, run: populationRun, cache, logger, population: 'resources' },
    (wiring) => buildResourceProjection({ root, ...wiring }, blobRows),
    (result) => result.projection,
    (result) => storeMissOf(result.outcome),
  );
  return askPopulatedProjection({ ...run, modules, populationStart, projection, blobReferences, outcome }, work);
}

/** What a run loads its adopter's modules by. */
interface ModulesToLoad {
  /** As {@link withQueriedProjection} is given it. */
  readonly preflight: readonly PreflightStatement[];
  /** The files the modules of the run are among. */
  readonly around: ReturnType<typeof filesOfModules>;
  readonly loadReduces: (refusedModule: ModulesTold['refusedModule']) => Promise<LoadedReduces>;
}

/** The maps and reduces a run's statements reach, loaded. */
interface LoadedModules {
  readonly maps: LoadedMaps;
  readonly reduces: LoadedReduces;
}

/**
 * Loads what the run's statements reach, and says at once which modules cannot be used: that waits for nothing the
 * population finds, which may take a minute. A check that reaches one breaks alone.
 *
 * @throws RelationRefusedError `CONFIG_INVALID` for a preflight statement that reaches one, unless what the tree holds may refuse it first
 */
async function loadModules(run: QueryRun & ModulesToLoad): Promise<LoadedModules> {
  const { root, cache, populationRun, around, logger, modulesPrinted } = run;
  const reach = reachIn(root, run.statements);
  const isDecidedByConfig = reach.statements.every((sql) => relationsNamedBy(sql, REFUSABLE_RELATIONS).length === 0);
  const warn = (why: string): void => { logger.warn(`No statement that reaches this module is answered. ${why}`); };
  // The run is about to end with it, and would say it twice.
  const held: string[] = [];
  const refusedModule = isDecidedByConfig && run.preflight.length > 0 ? (why: string): void => { held.push(why); } : warn;
  const maps = await loadReachedMaps({
    root, around, names: reach.maps, populationRun, modulesPrinted, watched: run.watched, refusedModule,
    store: async () => (cache === undefined ? undefined : { reads: populationRun.stored.of(cache.store), runtimeDigest: await runtimeDigest() }),
    gitNoAnswer: (error) => gitNoAnswerRefusal(root, error),
  });
  const reduces = await run.loadReduces(refusedModule);
  const refusals = new Map(maps.refusals);
  const refusedBy = (sql: string): RelationRefusedError | undefined => refusedStatement(sql, new Map()) ?? refusedByModules(root, sql, refusals);
  refuseUnusable(reduces, refusals, refusedBy);
  if (isDecidedByConfig) {
    const refused = run.preflight.map(({ sql }) => refusedBy(sql)).find((each) => each?.refusal === 'CONFIG_INVALID');
    if (refused !== undefined) throw refused;
  }
  for (const why of held) warn(why);
  return { maps, reduces };
}

/**
 * The caller's work, given the asker, where its rows came from, how much of the tree they cover,
 * and the ROWS THEMSELVES.
 */
type QueriedProjectionWork<T> = (
  ask: AskProjection,
  provenance: ProjectionProvenance,
  extent: PopulationExtent,
  // 🔑 The in-memory rows, beside `ask` rather than instead of it: a built-in
  // check is a TypeScript predicate over the row model (no built-in may be
  // SQL) and needs the rows, not a database. Free to hand over — the
  // run database was loaded FROM them.
  //
  // ⚠️ Not a second way to ask the same question. Nothing here re-derives,
  // re-filters or re-scopes; a caller wanting a relational answer uses `ask`.
  // Of `blob_references` it holds the AST forms only (`astReferences`): a
  // lexical reference is answerable by SQL alone. And none of the per-file rows
  // when no statement reads one: a caller that reads them takes the projection
  // through `wholeQueryProjection`, which refuses the narrow one.
  projection: QueryProjection | PathProjection,
  // The shape of an answer, which its rows cannot carry when there are none.
  columnsOf: ColumnsOfStatement,
) => Promise<T> | T;

/**
 * The half of {@link withQueriedProjection} after population, over a projection already in hand:
 * plan the run from its statements, hydrate the run database with the planned relations' rows,
 * evaluate the planned lenses, and hand the caller a way to ask. In-process and store-free, so a
 * test can hold what a run database contains without a population.
 *
 * @param run - The populated run
 * @param run.modules - What its statements reach of the adopter's maps and reduces
 * @param run.projection - The run's own populated projection: what hydration fills every relation
 *   from but `blob_references`
 * @param run.blobReferences - Where `blob_references` come from: the projection's own rows, or the
 *   store the hit was served from, for exactly the keys it admitted (the source carries the store)
 * @param run.outcome - The population's outcome, for the cache tell
 * @param run.root - Absolute corpus root, for a lens that populates a lane of its own
 * @param run.logger - Where a lens's own population reports refused content
 * @param run.statements - Every statement this run may ask; what is hydrated and evaluated
 * @param run.base - The `--base` ref for the changed-files lens, or undefined
 * @param run.cache - The run's projection store, so a lens's own population can hit it
 * @param run.keepsRowSetsPrivately - Whether a run with no `cache` keeps its row sets in a private file
 * @param run.privateDirectory - Where that file's directory is made
 * @param run.modulesPrinted - Takes what the run's maps print, or undefined
 * @param run.watched - Told of each reduce, or undefined when nothing bounds the run
 * @param run.onPopulated - Called once every relation but a reduce's has its rows
 * @param run.populationRun - The population run the projection was read through, so a
 *   lens's own population reads and parses through the same one
 * @param run.populationStart - When the population clock started (`performance.now()`)
 * @param work - The caller's work; the run database is open for exactly this call
 * @returns Whatever `work` returned
 */
export async function askPopulatedProjection<T>(
  run: QueryRun & {
    readonly modules: LoadedModules;
    readonly projection: QueryProjection | PathProjection;
    readonly blobReferences: QueryReferenceSource | undefined;
    readonly outcome: Pick<PopulationOutcome, 'population'>;
  },
  work: QueriedProjectionWork<T>,
): Promise<T> {
  const { projection, outcome, root, logger, cache } = run;
  // 🔑 What the statements NAME, and nothing else — the projection tables to
  // hydrate, the lenses to evaluate, and what this run withholds. zones.md §2
  // carries why the lens half is narrowed. What a reduce they reach reads is named too.
  const reach = reachIn(root, run.statements);
  const plan = planHydration({ statements: reach.statements, roots: projection.roots });
  // The run's git content, once per run, before the data stage that may read it. A run served its
  // extent from the store never enumerated, so the listing checks the tree is still listable.
  const listed = plan.gitContent ? listGitContent(root, { roots: projection.roots, extentServed: outcome.population === 'store' }) : undefined;
  const gitContent = listed !== undefined && 'refused' in listed ? undefined : listed;
  // A tree git cannot list refuses the statements that name git content, never the whole run: with
  // no listing neither the tsconfig nor the resolve step runs, and their relations are refused with `git_content`.
  const unlisted = listed !== undefined && 'refused' in listed ? listed : undefined;
  const demand = unlisted === undefined ? plan.rowSets : withoutGitContentSteps(plan.rowSets);
  const reached = await routeReachedMaps({
    root,
    names: reach.maps,
    projection,
    populationRun: run.populationRun,
    gitNoAnswer: (error) => gitNoAnswerRefusal(root, error),
    modulesPrinted: run.modulesPrinted,
  }, run.modules.maps);
  const { data, runDatabase, maps } = await withRowSetStore(run, demand !== undefined || reached.routed !== undefined, async (holding) => {
    const mapStage = reached.routed === undefined ? undefined : new MapStage(reached.routed);
    const staged = await stageData({ ...run, ...holding }, demand, mapStage, gitContent ?? []);
    // The TypeScript that answered, once, a run fact on stderr as in the document (`typescriptVersion`).
    if (staged.typescriptVersion !== undefined) logger.info(`${answeredRelationsOf(plan.rowSets)} answered by VAT's vendored TypeScript ${staged.typescriptVersion}`);
    // ONE tree, in a database nothing else can reach, built fresh for this call
    // from this run's own rows and only the relations the plan names.
    const hydrated = await hydrateRunDatabase({ projection, blobReferences: run.blobReferences, rowSets: staged.sources, ...(staged.dataValues === undefined ? {} : { dataValues: staged.dataValues }) }, plan);
    const given = mapsGiven(root, reached, mapStage, holding.store, run.modulesPrinted);
    try {
      if (given.relations.length > 0) await hydrated.writeMaps(given.relations);
    } catch (error) {
      await hydrated.close();
      throw error;
    }
    return { data: staged, runDatabase: hydrated, maps: given };
  });
  try {
    const askable: AskableModules = { refusals: new Map(maps.refusals), relations: maps.relations.flatMap(({ routes, tables }) => [...tables, routes.spec]) };
    // 🚨 The population clock STOPS HERE, before the lens runs, so
    // `populationSecs` never contains `lensSecs`: the two are published side by
    // side to compare a served population against a derived one, and must not
    // overlap.
    const populationMs = performance.now() - run.populationStart;

    // The relations are still not behind a flag: a surface that exists only
    // when somebody remembered a flag is one nobody writes a check against.
    // What decides is the statement, which cannot be forgotten.
    //
    // ⛔ The narrowing is safe ONLY because an unplanned relation does not
    // EXIST in `runDatabase`: hydration creates only the planned tables and the
    // backend creates a derived table on the write that fills it, so a
    // statement reaching one fails `no such table` in SQLite itself — whatever
    // spelling slipped past the planner's scan. Create the relations up front
    // and this becomes a silent wrong answer: an empty table selecting zero rows.
    const { lenses } = plan;
    const lensStart = performance.now();
    // Sequential, not `Promise.all`: a lens may populate, and two
    // populations racing for one projection is the concurrency this
    // lane has no reason to invite.
    const lensPopulations: LensEvaluation['population'][] = [];
    const evaluated: string[] = [];
    // 🚨 A REFUSED lens writes nothing; a statement naming its relation is refused before it runs.
    const refusals = new Map<string, LensRefusal>(data.refusals);
    if (unlisted !== undefined) for (const name of GIT_CONTENT_RELATIONS) refusals.set(name, unlisted);
    const absent = new Set(queryableRelationNames().filter((name) => !plan.relations.includes(name)));
    if (data.dataValues !== undefined) absent.delete(DERIVED_TABLES.dataValues.name);
    await writeDataRelations(runDatabase, gitContent === undefined ? data.derived : { ...data.derived, gitContent }, absent);
    await forEachInOrder(lenses, async (lens) => {
      const evaluation = await evaluateLens(lens, { projection: wholeQueryProjection(projection), root, base: run.base, cache, populationRun: run.populationRun, logger });
      if ('refused' in evaluation) {
        for (const relation of lensRelationNames(lens)) refusals.set(relation, evaluation);
        return;
      }
      evaluated.push(lens.name);
      lensPopulations.push(evaluation.population);
      for (const relation of lensRelationNames(lens)) absent.delete(relation);
      await runDatabase.writeDerived(evaluation.rows);
    });
    // Exactly 0 when no lens was named, as `ProjectionProvenance.lensMs`
    // promises. Timing the empty loop instead published whatever a GC pause or
    // a descheduled thread put inside the span (2.97 ms on a loaded runner) as
    // lens cost.
    const lensMs = lenses.length === 0 ? 0 : performance.now() - lensStart;
    const refusedBy = (sql: string): RelationRefusedError | undefined => refusedStatement(sql, refusals) ?? refusedByModules(root, sql, askable.refusals);
    const failureOf = (sql: string, error: unknown): Error =>
      describedFailure(sql, error, { absent, withheld: plan.withheld, ofModules: askable.relations, idle: idleRelationsIn(root, askable.relations.map(({ name }) => name)) });
    const provenance: PopulatedProvenance = {
      population: outcome.population,
      lensPopulation: lensPopulationOf(lensPopulations),
      populationMs,
      lensMs,
      // Only the lenses that ANSWERED: a refused one produced no relation.
      lensesEvaluated: evaluated,
      ...(data.typescriptVersion === undefined ? {} : { typescriptVersion: data.typescriptVersion }),
      maps: maps.tallies,
    };
    // Read off the PROJECTION rather than counted back out of the run database with
    // a `SELECT COUNT(*)`: a count that travelled through the same `ask` the
    // caller's statements do would be broken by the very schema drift it
    // exists to survive, and it is the population's size either way.
    const extent = { membersEnumerated: projection.resourceRealizations.length };
    const rowSetFindings = [...data.findings, ...maps.noRows];
    run.onPopulated?.({ provenance, extent, projection, rowSetFindings, mapGlobFindings: maps.globFindings });
    // After the lenses: a reduce may read what one derived.
    const reduces = await runReduces({
      root,
      loaded: run.modules.reduces,
      roots: projection.roots.map(({ id }) => id),
      populationRun: run.populationRun,
      database: runDatabase,
      askable,
      refusedBy,
      failureOf,
      readsCredentials: maps.readsCredentials,
      modulesPrinted: run.modulesPrinted,
      watched: run.watched,
    });
    // The shared setup is done. Everything after this line is the caller's.

    /** Run one statement against the run database, unless it names a relation a lens, a map or a reduce refused. */
    const guarded = <R>(sql: string, execute: () => R): R => {
      const refused = refusedBy(sql);
      if (refused !== undefined) throw refused;
      try {
        return execute();
      } catch (error) {
        throw failureOf(sql, error);
      }
    };
    const ask: AskProjection = (sql, ...parameters) => guarded(sql, () => runDatabase.query(sql, ...parameters));
    const columnsOf: ColumnsOfStatement = (sql, ...parameters) => guarded(sql, () => runDatabase.columns(sql, ...parameters));

    return await work(ask, { ...provenance, reduces }, extent, projection, columnsOf);
  } finally {
    // Closed however the work ends. An in-memory database is reclaimed with the
    // process either way, but a command that runs several of these in one
    // process would otherwise hold every one of them open.
    await runDatabase.close();
  }
}

/**
 * The run's git-content listing, or the refusal of the statements that name it when git gives no
 * answer for the tree: no repository (`GIT_NO_ANSWER`) or no git binary (`GIT_NOT_FOUND`). Any
 * other failure (a directory git cannot list, which the cold crawl refuses the same way) stops the run.
 *
 * @param root - The run's root, as the user typed it
 * @param input - See {@link gitContentListing}
 * @returns The listing, or the refusal
 */
function listGitContent(root: string, input: Parameters<typeof gitContentListing>[0]): QueryGitContent | LensRefusal {
  try {
    return gitContentListing(input);
  } catch (error) {
    return gitNoAnswerRefusal(root, error);
  }
}

/**
 * The refusal of the statements a git read covers, when git gave no answer for the tree: no
 * repository (`GIT_NO_ANSWER`, published as `INPUT_UNREADABLE`) or no git binary (`GIT_NOT_FOUND`,
 * `BACKEND_UNAVAILABLE`).
 *
 * @param root - The run's root, as the user typed it and the refusal names it
 * @param error - What the git read threw
 * @returns The refusal
 * @throws The error itself, when it is any other failure
 */
function gitNoAnswerRefusal(root: string, error: unknown): LensRefusal {
  const told = toldTyped(settledRoot(root), error);
  if (!isVatError(told, GIT_NO_ANSWER_CODE) && !isVatError(told, GIT_NOT_FOUND_CODE)) throw told;
  return { refusal: refusalCodeOf(told) as LensRefusalCode, refused: errorMessageOf(told) };
}

/**
 * The row-set stage's instance refusals as the statement guard takes them: each refused instance's
 * refusal under every one of its relations' names (`TS_RELATIONS` for `ts`). The stage refuses an
 * instance only when git gives no answer for its git content, so every other relation still answers.
 *
 * @param root - The run's root, as the user typed it
 * @param refusals - The stage's refusals, by instance
 * @returns The refusals, by relation name
 * @throws The instance's error, when it is not git's no-answer
 */
export function rowSetRefusals(root: string, refusals: ReadonlyMap<string, Error>): ReadonlyMap<string, LensRefusal> {
  return new Map([...refusals].flatMap(([instance, error]) => {
    const refused = gitNoAnswerRefusal(root, error);
    return relationsOfInstance(instance).map((name) => [name, refused] as const);
  }));
}

/** @returns The demand without the steps defined over git content (tsconfig, resolve), or undefined when nothing else is demanded */
function withoutGitContentSteps(demand: RowSetDemand | undefined): RowSetDemand | undefined {
  if (demand === undefined) return undefined;
  const rest = { ...demand, tsconfig: false, tsResolve: false };
  return rest.tables.length === 0 && !rest.dataRoutes && !rest.dataValues && !rest.tsRoutes && !rest.tsImports && !rest.workspace ? undefined : rest;
}

/**
 * Which relations TypeScript answered, for the run's one version line: the `tsconfig_*` family, the
 * resolved import graph, or both.
 *
 * @param demand - The run's demand (TypeScript answered, so it is defined)
 * @returns The relations, in words
 */
function answeredRelationsOf(demand: RowSetDemand | undefined): string {
  const graph = TS_RESOLVE_RELATIONS.join(', ');
  if (demand?.tsResolve !== true) return 'tsconfig_* relations';
  return demand.tsconfig ? `tsconfig_* relations and ${graph}` : graph;
}

/** What the row-set stage (the `data` and `ts` instances) hands hydration, the run database and the statement guard. */
interface StagedData {
  /** Each named row-set table's source; empty when no statement names one. */
  readonly sources: ReadonlyMap<string, RowSetSource>;
  /** What hydration joins `data__values` from, when a statement names it. */
  readonly dataValues?: DataValuesSource;
  /** The named derived `data__routes`, `ts__routes` and `ts_imports` relations' rows, and the workspace and tsconfig steps' when they answered. */
  readonly derived: LensRows;
  /** One `DATA_FILE_NO_ROWS` or `TS_FILE_NO_ROWS` finding per routed file that has no rows this run, in route order. */
  readonly findings: readonly ValidationIssue[];
  /**
   * The workspace and tsconfig steps' refusals and a refused instance's, by each of their relations'
   * SQL names; empty when they answered or did not run.
   */
  readonly refusals: ReadonlyMap<string, LensRefusal>;
  /** The TypeScript version that answered the tsconfig step's parse or the resolve step, when either ran TypeScript. */
  readonly typescriptVersion?: string;
}

/** A run that names no row-set relation: the stage does not run, and nothing of either instance is held. */
const NOTHING_STAGED: StagedData = { sources: new Map(), derived: {}, findings: [], refusals: new Map() };

/** Where one attempt keeps the row sets it stages. */
interface RowSetHolding {
  /** The store that keeps them, or undefined to hold them in hand, up to a cap. */
  readonly store: FactStore | undefined;
  /** What refuses the run when they pass that cap, or undefined to refuse each file past it. */
  readonly pastCap?: PrivateStoreError;
}

/**
 * Run `work`, which stages the row sets a run demands and copies them into its run database, with
 * the store that keeps them meanwhile: the run's own, a private one, or none (they are then held in
 * hand, up to a cap). When a private one fails the rows are held in hand, and the run is refused only
 * when they do not fit there. Nothing reads a row set once `work` is done, so a private one ends with it.
 *
 * @param run - The run's store, or why it has none
 * @param keepsRowSets - Whether the statements demand any row set, an instance's or a map's
 * @param work - Given where the row sets are kept; run again from the start when a private store fails
 * @returns What `work` returned
 */
async function withRowSetStore<T>(
  run: Pick<QueryRun, 'cache' | 'keepsRowSetsPrivately' | 'privateDirectory'>,
  keepsRowSets: boolean,
  work: (holding: RowSetHolding) => Promise<T>,
): Promise<T> {
  if (!keepsRowSets || (run.cache === undefined && !run.keepsRowSetsPrivately)) return await work({ store: undefined });
  if (run.cache === undefined) {
    try {
      return await withPrivateStore({ parent: run.privateDirectory ?? normalizedTmpdir(), open: openPrivateStore }, (store) => work({ store }));
    } catch (error) {
      const failure = behindTierRead(error);
      if (!(failure instanceof PrivateStoreError)) throw failure;
      return await work({ store: undefined, pastCap: failure });
    }
  }
  return await work({ store: run.cache.store });
}

/**
 * Run the row-set stage for one attempt, when the statements demand an instance: each instance
 * routed by the project's config, reading bytes only through the run's one content reader,
 * extracting on the run's dispatcher, and reading and writing the store through the run's one
 * reader of it.
 *
 * @param run - The populated run, and where its row sets are kept
 * @param demand - What the statements demand of the instances, or undefined when they name none
 * @param maps - The run's maps, whose row sets are staged beside the instances', or undefined when none is reached
 * @param gitContent - The run's git content, which the tsconfig step reads (empty when not demanded)
 * @returns Each named relation's source or rows, and one finding per routed file with no rows
 * @throws CommandRefusalError `CONFIG_INVALID` when a declared instance routed nothing and does
 *   not allow that, before any statement runs; `pastCap` when the rows do not fit in hand
 */
async function stageData(
  run: Pick<QueryRun, 'root' | 'cache' | 'populationRun' | 'foundTooFull'> & RowSetHolding & { readonly projection: PathProjection },
  demand: RowSetDemand | undefined,
  maps: MapStage | undefined,
  gitContent: QueryGitContent,
): Promise<StagedData> {
  if (demand === undefined && maps === undefined) return NOTHING_STAGED;
  const { cache, populationRun, store } = run;
  const config = loadConfigCached(run.root, 'source');
  const staged = await runDataStage({
    demand: demand ?? NO_INSTANCE_DEMANDED,
    maps,
    projection: { ...run.projection, roots: [populationRun.content.rootOf(run.root)] },
    routing: { data: dataRoutingFor(config), ts: tsRoutingFor(config) },
    content: dataStageContentOf(populationRun.content),
    extractor: populationRun.dispatcher,
    store: store === undefined ? undefined : { store, reads: noticingEvictions(populationRun.stored.of(store), run.foundTooFull) },
    // They evict as another run would: from the machine's store only.
    seams: await dataStageSeamsFor(cache?.store),
    // The tsconfig step's parse runs on the run's dispatcher, in a parse worker: never this thread.
    tsconfig: {
      gitContent,
      compilers: compilersFromConfig(config),
      // Asked by the stage only when it runs the tsconfig step; each entry resolves from the loaded config file's directory.
      declaredConfigs: (roots) => declaredTsconfigsOf(config?.resources?.typescript?.configs ?? [], getConfigDir(configPathFor(run.root)), roots),
      parse: (job) => populationRun.dispatcher.tsconfig(job),
    },
  });
  if (staged.outcome === 'examined-nothing') throw new CommandRefusalError('CONFIG_INVALID', staged.message);
  if (run.pastCap !== undefined && (maps?.isPastCap === true || staged.defects.some(({ cause }) => cause === 'held-cap'))) throw run.pastCap;
  const workspace = workspaceRelations(staged.workspace);
  const tsconfig = tsconfigRelations(staged.tsconfig);
  const tsResolve = tsResolveRelations(staged.tsResolve);
  // One version: the resolve step's (this thread's) when it loaded TypeScript, else the parse job's.
  const typescriptVersion = staged.tsResolve?.typescript ?? staged.tsconfig?.typescript ?? undefined;
  return {
    sources: staged.sources,
    ...(staged.dataValues === undefined ? {} : { dataValues: staged.dataValues }),
    derived: { ...staged.derived, ...workspace.rows, ...tsconfig.rows, ...tsResolve.rows },
    findings: rowSetDefectIssues(staged.defects),
    refusals: new Map([...workspace.refusals, ...tsconfig.refusals, ...tsResolve.refusals, ...rowSetRefusals(run.root, staged.refusals)]),
    ...(typescriptVersion === undefined ? {} : { typescriptVersion }),
  };
}

/** The run's reads of the store that keeps its row sets. */
type RowSetStoreReads = ReturnType<PopulationRun['stored']['of']>;

/** `reads`, calling `evicted` for each row-set write that pushed other rows out of the store. */
function noticingEvictions(reads: RowSetStoreReads, evicted: () => void): RowSetStoreReads {
  return {
    ...reads,
    writeSets: async (write) => {
      const count = await reads.writeSets(write);
      if (count > 0) evicted();
      return count;
    },
  };
}

/** The run's git-content rows, as the lane hands them to the data stage. */
type QueryGitContent = NonNullable<Parameters<typeof runDataStage>[0]['tsconfig']>['gitContent'];

/** A resolve step's refusal, as the run database's statement guard takes it. */
interface StepRefusal {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly remedy: string;
  readonly retryable: boolean;
}

/**
 * One step refusal under each of its relations' names: `RUN_INCOMPLETE` when a rerun may answer,
 * else `INPUT_UNREADABLE`, the step's own code leading the message beside the remedy (a broken
 * check's `reason.refusal` admits only the lens refusal codes).
 *
 * @param refusal - The step's refusal
 * @param names - Its relations' SQL names
 * @returns The refusals, by name
 */
function stepRefusals(refusal: StepRefusal, names: readonly string[]): ReadonlyMap<string, LensRefusal> {
  const refused: LensRefusal = { refusal: refusal.retryable ? 'RUN_INCOMPLETE' : 'INPUT_UNREADABLE', refused: `${refusal.code}: ${refusal.message} Fix: ${refusal.remedy}.`, path: refusal.path };
  return new Map(names.map((name) => [name, refused] as const));
}

/**
 * The workspace step's answer as the run database takes it: its three relations' rows, or its
 * refusal under each of their names. The step ran inside the data stage, inside the lane's one
 * retry, so a row set it found evicted has already retried the attempt.
 *
 * Published as `RUN_INCOMPLETE` when the refusal is `retryable` (every refused root's input failed
 * for a cause the run decided: a time cap, a change under the run, a dead parse worker, a busy file
 * or exhausted descriptors), and as `INPUT_UNREADABLE` (the repository cannot answer) for every
 * refusal the tree decides. The step's own code (`WORKSPACE_*`, `DATA_REQUEST_UNROUTED`) leads the
 * message beside the file and the remedy: a broken check's `reason.refusal` admits only the lens
 * refusal codes.
 *
 * @param answer - The step's answer, or undefined when no workspace relation is named
 * @returns The rows to write, and the refusals
 */
export function workspaceRelations(answer: WorkspaceAnswer | undefined): { readonly rows: LensRows; readonly refusals: ReadonlyMap<string, LensRefusal> } {
  if (answer === undefined) return { rows: {}, refusals: new Map() };
  if (answer.outcome === 'rows') {
    return { rows: { workspacePackages: answer.packages, workspaceDependencies: answer.dependencies, workspaceConditions: answer.conditions }, refusals: new Map() };
  }
  return { rows: {}, refusals: stepRefusals(answer.refusal, WORKSPACE_RELATIONS) };
}

/**
 * The tsconfig step's answer as the run database takes it: its eight relations' rows, or its one
 * refusal under every `tsconfig_*` name, published as the workspace step's is
 * ({@link workspaceRelations}). `git_content` is never among them.
 *
 * @param answer - The step's answer, or undefined when no `tsconfig_*` relation is named
 * @returns The rows to write, and the refusals
 */
export function tsconfigRelations(answer: TsconfigAnswer | undefined): { readonly rows: LensRows; readonly refusals: ReadonlyMap<string, LensRefusal> } {
  if (answer === undefined) return { rows: {}, refusals: new Map() };
  if (answer.outcome === 'refused') return { rows: {}, refusals: stepRefusals(answer.refusal, TSCONFIG_RELATIONS) };
  const { rows } = answer;
  return {
    rows: {
      tsconfigInvocations: rows.invocations,
      tsconfigReferences: rows.references,
      tsconfigClosure: rows.closure,
      tsconfigConfigs: rows.configs,
      tsconfigExtends: rows.extends,
      tsconfigFiles: rows.files,
      tsconfigPaths: rows.paths,
      tsconfigConditions: rows.conditions,
    },
    refusals: new Map(),
  };
}

/**
 * The TypeScript resolve step's answer as the run database takes it: its three relations' rows, or
 * its one refusal under each of their names, published as the tsconfig family's is
 * ({@link tsconfigRelations}): a refused family is carried by the step as it stands, so all three are
 * refused under the family's own code.
 *
 * @param answer - The step's answer, or undefined when none of the three is named
 * @returns The rows to write, and the refusals
 */
export function tsResolveRelations(answer: TsResolveAnswer | undefined): { readonly rows: LensRows; readonly refusals: ReadonlyMap<string, LensRefusal> } {
  if (answer === undefined) return { rows: {}, refusals: new Map() };
  if (answer.outcome === 'refused') return { rows: {}, refusals: stepRefusals(answer.refusal, TS_RESOLVE_RELATIONS) };
  const { rows } = answer;
  return { rows: { tsImportTargets: rows.targets, tsProgramFiles: rows.programFiles, tsImportConditions: rows.conditions }, refusals: new Map() };
}

/**
 * The project's routing findings over one run's realizations: each
 * `resources.extractors.data.include` glob that routes nothing (`DATA_INCLUDE_GLOB_INERT`), and each
 * credentials file a glob, or for `ts` its extension, would route that the built-in rule refuses
 * (`DATA_CREDENTIAL_FILE_NOT_ROUTED`, `TS_CREDENTIAL_FILE_NOT_ROUTED`), and each document on the list, which
 * nothing read (`DOCUMENT_WITHHELD`), resolved through the project's own `resources.validation`, so
 * a severity override (`ignore` drops them) holds on every verb. Never a refusal (the data stage
 * refuses only a block that routes nothing at all); `vat resources check` reports them as findings,
 * and `vat resources query`, whose document carries only the data files its answer omits
 * (`DATA_FILE_NO_ROWS`), writes them to stderr.
 *
 * Each instance's are said only when a statement stages it (one of its relations, or a step over
 * it), and a document's only when one reads a relation made of what documents say: only then can a glob or a refused file shape an answer. A full
 * `vat resources check` says them whatever its checks name, so it passes no statements.
 *
 * @param root - The project root whose config routes the instance
 * @param projection - The run's projection
 * @param projection.resourceRealizations - Its realizations, the paths a glob can match
 * @param projection.resolutionContexts - What says which root each is under
 * @param projection.roots - Its roots, as hydration plans with them
 * @param statements - The statements whose answers the findings are about, or undefined to say them whatever is named
 * @returns The findings, resolved
 */
export function rowSetRoutingFindings(
  root: string,
  projection: Pick<PathProjection, 'resourceRealizations' | 'resolutionContexts' | 'roots'>,
  statements: readonly string[] | undefined,
): readonly ValidationIssue[] {
  const demand = statements === undefined ? undefined : planHydration({ statements, roots: projection.roots }).rowSets;
  const isAsked = (block: RowSetBlock): boolean => statements === undefined || (demand !== undefined && instanceDemanded(demand, block));
  const areDocumentsRead = statements === undefined || readsDocuments(statements);
  if (!areDocumentsRead && !ROW_SET_BLOCKS.some(isAsked)) return [];
  const config = loadConfigCached(root, 'source');
  const data = dataRoutingFor(config);
  const placed = { ...projection, roots: [settledRoot(root)] };
  return resolveFindings([
    ...(isAsked('data') ? [...dataIncludeGlobInertFindings(projection.resourceRealizations, data), ...dataCredentialFileFindings(placed, data)] : []),
    ...(isAsked('ts') ? tsCredentialFileFindings(placed, tsRoutingFor(config)) : []),
    ...(areDocumentsRead ? withheldDocumentFindings(placed) : []),
  ], config?.resources?.validation ?? {});
}

const ROW_SET_BLOCKS = ['data', 'ts'] as const;
/** A `resources.extractors` block that says which files the rows of an instance come from. */
type RowSetBlock = (typeof ROW_SET_BLOCKS)[number];

/** The `resources.extractors` blocks whose rows these statements read, by any relation made of them. */
export function blocksRead(statements: readonly string[]): readonly RowSetBlock[] {
  const demand = planHydration({ statements, roots: [] }).rowSets;
  return demand === undefined ? [] : ROW_SET_BLOCKS.filter((block) => instanceDemanded(demand, block));
}

/** The derived relations the row-set stage, the workspace and tsconfig steps over it and the git-content listing fill, by registry key. */
const DATA_DERIVED_NAMES: ReadonlyMap<string, string> = new Map(
  allDerivedSpecs().filter((spec) => spec.producer !== 'lens').map((spec) => [spec.key, spec.name] as const),
);

/**
 * Write the derived relations the row-set stage built (`data__routes`, `ts__routes`, `ts_imports`, the
 * steps' and `git_content`) into the run database, after hydration, and mark each written one held.
 *
 * @param runDatabase - The hydrated run database
 * @param derived - The stage's derived rows
 * @param absent - The relations the run database does not hold, by SQL name; each written one leaves it
 */
async function writeDataRelations(
  runDatabase: Pick<Awaited<ReturnType<typeof hydrateRunDatabase>>, 'writeDerived'>,
  derived: LensRows,
  absent: Set<string>,
): Promise<void> {
  const written = Object.keys(derived).flatMap((key) => DATA_DERIVED_NAMES.get(key) ?? []);
  if (written.length === 0) return;
  await runDatabase.writeDerived(derived);
  for (const name of written) absent.delete(name);
}

/**
 * Turn a rejected statement into a message that names the surface it missed.
 *
 * ## Why this wrapper exists
 *
 * VAT ships no schema version, by standing rule — the *cache* is safe across a
 * shape change because its digest self-invalidates, but submitted SQL is not: it
 * simply breaks. Pre-1.0 that is acceptable. A raw SQLite error reaching the
 * user is not, because `no such column: contentHash` says nothing about what the
 * column is called now. It matters more for a CHECK than for a query: a query's
 * author is at the keyboard, while a check's author wrote it months ago and the
 * person reading the failure is someone else.
 *
 * ⚠️ **A legibility wrapper, not a validator.** It does not parse SQL and does
 * not check a statement before running it — it reacts to a failure by listing
 * what the query COULD have named. When the statement mentions a known table,
 * that table's columns are listed, which is the case that actually answers "what
 * moved"; otherwise the table names are, which at least answers "what is there".
 *
 * 🪤 **Only a name that was not found gets the listing.** The engine also refuses
 * a write and this backend refuses a second statement, and neither is answered by
 * a column list — appending one says the problem is the schema when the problem
 * is what the caller asked for. A wrapper that decorates every failure identically
 * teaches the reader to skip the decoration, which costs the case it was written for.
 *
 * Matching is a plain lowercase substring test rather than a regex: the input is
 * user text, and a pattern built from it is both a lint failure here and a
 * needless hazard.
 *
 * @param sql - The statement that was submitted
 * @param message - What the engine said
 * @param unhydrated - The queryable relations the database does not hold, by SQL name
 * @returns The message to surface, with the queryable surface appended when the
 *   failure was a name this projection does not have
 */
export function describeQueryFailure(sql: string, message: string, unhydrated: UnhydratedRelations): string {
  if (!NAME_NOT_FOUND.some((prefix) => message.includes(prefix))) return message;

  // 🚨 AN UNHYDRATED RELATION IS NOT A TYPO — it is the refusal that makes
  // hydrating only the named relations safe. The run database holds a relation
  // only when the plan hydrated it or a lens filled it, so any other is absent,
  // and SQLite refuses it rather than answering `0` from an empty table
  // (indistinguishable from an empty tree, and for `vat resources check` a rule
  // that could no longer fail). Every unhydrated relation is treated alike, and
  // none of its columns is listed. Which relation is the one the ENGINE named
  // in `no such table` — never a word found elsewhere in the statement, which
  // may sit in a literal or a comment. The compile probe holds them all.
  const unheld = unhydratedRelationOf(message, unhydrated);
  if (unheld !== undefined) return `${message}\n\n${unheld}`;

  // 🪤 The derived relations belong in this listing even though they are not
  // projection tables. A user who mistypes `edge_resolution` gets "no such
  // table" and a list of everything they could have meant — and a list that
  // omitted the very relation they were reaching for would read as proof it
  // does not exist. What the listing answers is "what can I name here", which
  // is the queryable surface, not the registry.
  //
  // Which relations the statement names is read by the scan the planner and the gate share, so a
  // relation spelled only inside a literal or a comment is not listed as one the statement reads.
  const askable: readonly Pick<DerivedTableSpec, 'name' | 'columns'>[] = [...queryableRelationSpecs(), ...unhydrated.ofModules];
  const held = askable.filter((spec) => !unhydrated.absent.has(spec.name));
  const namedNames = new Set(relationsNamedBy(sql, held.map((spec) => spec.name)));
  const named = held.filter((spec) => namedNames.has(spec.name));
  const surface = named.length > 0
    ? named.map((spec) => `  ${spec.name}(${spec.columns.join(', ')})`).join('\n')
    : [...askable.map(({ name }) => name), ...unhydrated.idle].map((name) => `  ${name}`).join('\n');
  const heading = named.length > 0
    ? 'The tables this statement names hold these columns:'
    : 'This tree is queryable through these relations:';

  return `${message}\n\n${heading}\n${surface}`;
}

/** The first whitespace-free run of a message: the name SQLite put after `no such table: `. */
const LEADING_TOKEN = /^\S+/u;

/**
 * The name SQLite put in a `no such table` message, or undefined for any other message.
 * Schema-qualified (`main.edges`) is read as the relation it spells.
 *
 * @param message - What the engine said
 * @returns The name, in the statement's own case
 */
function missingNameOf(message: string): string | undefined {
  const at = message.indexOf(NO_SUCH_TABLE);
  if (at < 0) return undefined;
  const spelled = LEADING_TOKEN.exec(message.slice(at + NO_SUCH_TABLE.length))?.[0] ?? '';
  return spelled.slice(spelled.lastIndexOf('.') + 1);
}

/**
 * Why the engine found no table for a relation this run database does not hold, or undefined when
 * the table it named is no queryable relation. Read ONLY from the engine's `no such table`: a
 * withheld relation names its reason; any other names the spellings a statement reads it by. A
 * statement that names a table of a map or reduce as an identifier reaches it, so a table of an idle
 * one can be missing only because it was spelled as a string.
 *
 * @param message - What the engine said
 * @param unhydrated - What the run database does not hold
 * @returns The explanation, or undefined
 */
function unhydratedRelationOf(message: string, unhydrated: UnhydratedRelations): string | undefined {
  const spelled = missingNameOf(message);
  if (spelled === undefined) return undefined;
  const lower = spelled.toLowerCase();
  const missing = queryableRelationNames().find((name) => name.toLowerCase() === lower) ?? spelled;
  const reason = unhydrated.withheld.get(missing);
  if (reason !== undefined) return `This statement reads ${missing}, which this run withheld: ${reason}.`;
  if (!unhydrated.absent.has(missing) && !unhydrated.idle.some((relation) => lower.startsWith(relation.slice(0, relation.indexOf('__') + 2)))) return undefined;
  return `This statement reads ${missing}, which this run did not hydrate: a statement reads a relation only when`
    + ` it names it itself as an identifier — ${identifierSpellings(missing).join(', ')}.`
    + ` A single-quoted '${missing}' is a string, not a name. Name it as an identifier in this statement.`;
}
