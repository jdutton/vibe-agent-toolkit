/**
 * The reduces an adopter wrote (`resources.reduces`), in one run of the query lane: each that its statements reach is run
 * once, after all it reads, over the run's own database, and its tables written there. A run that reaches none does
 * nothing here.
 */

import { type DerivedTableSpec, type filesOfModules, type PopulationRun, type ReachedReduce, reduceLoader, runReachedReduce } from '@vibe-agent-toolkit/resources';
import { appendAll, forEachInOrder } from '@vibe-agent-toolkit/utils';
import { z } from 'zod';

import { mapModulesDirFor } from './config-loader.js';
import { formatDurationSecs } from './duration.js';
import type { LensRefusal, StatementRefusal } from './projection-lenses.js';
import { loadingAsUnit, type ModulesTold, type ModulesWatch, type PrintedSink, reachIn, resourcesIn } from './projection-maps.js';
import type { hydrateRunDatabase } from './projection-store.js';

const count = z.int().nonnegative();
/** What one reduce did in a run, all its roots as one. What else it says depends on `state`. */
const TALLY = {
  /** It was run on the rows its statements gave it. */
  state: z.literal('ran'),
  /** The rows its statements gave it. */
  rowsIn: count,
  /** The rows of all its tables. */
  rowsOut: count,
};
/** As a report states it. */
export const ReduceReportSchema = z.strictObject({ ...TALLY, secs: z.number().nonnegative() });
/** As a progress line carries it. */
export const ReduceTallySchema = z.strictObject({ ...TALLY, ms: z.number().nonnegative() });

/** Each reduce a run ran, by name, in the order they ran: empty when no statement reaches one. */
export type ReduceTally = Readonly<z.infer<typeof ReduceTallySchema>>;
export type ReduceTallies = Readonly<Record<string, ReduceTally>>;

/** Told of each reduce as its turn comes, its module long loaded, and once its tables are written or it is known to have none. */
export interface ReducesWatch extends ModulesWatch {
  readonly reduceStarts: (name: string) => void;
  readonly reduceEnds: (name: string, did: ReduceTally | LensRefusal) => void;
}

/** The tallies as a report states them: absent when there are none. */
export function reducesField(tallies: ReduceTallies): { reduces?: Record<string, z.infer<typeof ReduceReportSchema>> } {
  const entries = Object.entries(tallies);
  return entries.length === 0 ? {} : { reduces: Object.fromEntries(entries.map(([name, { ms, ...did }]) => [name, { ...did, secs: formatDurationSecs(ms) }])) };
}

/** What a statement of the run may ask of the adopter's maps and reduces, as it stands. Each reduce that has run adds to it. */
export interface AskableModules {
  /** Why no statement that reaches a map or reduce is answered, by its name. */
  readonly refusals: Map<string, LensRefusal>;
  /** The relations of those that have rows. */
  readonly relations: DerivedTableSpec[];
}

/** A reduce the run's statements reach, loaded, or why it cannot be used and what its modules printed. */
type LoadedReduce = { readonly ok: true; readonly reached: ReachedReduce } | { readonly ok: false; readonly refused: LensRefusal; readonly printed: readonly string[] };

/** Each of them by its name, after all it reads, and how long it took to load. */
export type LoadedReduces = ReadonlyMap<string, { readonly load: LoadedReduce; readonly ms: number }>;

interface ReducesToLoad extends ModulesTold {
  readonly root: string;
  /** The reduces the run's statements reach, each after all it reads. */
  readonly names: readonly string[];
  readonly populationRun: PopulationRun;
  /** The files the modules of the run are among. */
  readonly around: ReturnType<typeof filesOfModules>;
  readonly gitNoAnswer: (error: unknown) => LensRefusal;
}

/** Loads them one after another, before the tree is populated, as {@link loadReachedMaps} does the maps. */
export async function loadReachedReduces({ root, names, populationRun, around, gitNoAnswer, ...told }: ReducesToLoad): Promise<LoadedReduces> {
  const loadOne = reduceLoader({ reduces: resourcesIn(root).reduces ?? {}, configDir: mapModulesDirFor(root), around, runJob: populationRun.dispatcher.moduleJob });
  const loading = loadingAsUnit(told, 'reduces');
  const loaded = new Map<string, { load: LoadedReduce; ms: number }>();
  await forEachInOrder(names, async (name) => {
    const start = performance.now();
    const load = await loading(name, () => loadOne(name)).then(
      (answer): LoadedReduce => (answer.ok ? answer : { ok: false, refused: { refusal: answer.refusal.code, refused: answer.refusal.message }, printed: answer.refusal.printed }),
      (error: unknown): LoadedReduce => ({ ok: false, refused: gitNoAnswer(error), printed: [] }),
    );
    loaded.set(name, { load, ms: performance.now() - start });
  });
  return loaded;
}

/** Adds to `refusals`, those of the maps, each reduce that has no rows to give whatever the tree holds. */
export function refuseUnusable(loaded: LoadedReduces, refusals: Map<string, LensRefusal>, refusedBy: ReducesRun['refusedBy']): void {
  for (const [name, { load }] of loaded) {
    const refused = load.ok ? refusalBelow(load.reached, refusedBy) : load.refused;
    if (refused !== undefined) refusals.set(name, refused);
  }
}

interface ReducesRun {
  readonly root: string;
  readonly loaded: LoadedReduces;
  /** The id of every root of the run. */
  readonly roots: readonly string[];
  readonly populationRun: PopulationRun;
  readonly database: Pick<Awaited<ReturnType<typeof hydrateRunDatabase>>, 'fixedColumns' | 'fixedRows' | 'writeReduce'>;
  readonly askable: AskableModules;
  /** Why a statement is not run, by what it reads and what {@link askable} says of it by now. */
  readonly refusedBy: (sql: string) => StatementRefusal | undefined;
  /** The error to throw for a statement that failed. */
  readonly failureOf: (sql: string, error: unknown) => Error;
  /** Whether a map read a credential file. */
  readonly readsCredentials: (map: string) => boolean;
  readonly modulesPrinted: PrintedSink | undefined;
  readonly watched: ReducesWatch | undefined;
}

/** Runs them one after another, each as one unit of the run's clock. One that has no rows is refused, with whatever reaches it, and the others still run. */
export async function runReduces(run: ReducesRun): Promise<ReduceTallies> {
  const { loaded, askable: { refusals }, watched } = run;
  const tallies: Record<string, ReduceTally> = {};
  await forEachInOrder([...loaded], async ([name, { load, ms }]) => {
    watched?.reduceStarts(name);
    const start = performance.now() - ms;
    const did = await runOne(run, load);
    if ('refused' in did) {
      refusals.set(name, did);
      watched?.reduceEnds(name, did);
      return;
    }
    const tally: ReduceTally = { state: 'ran', ...did, ms: performance.now() - start };
    tallies[name] = tally;
    watched?.reduceEnds(name, tally);
  });
  return tallies;
}

/** The refusal of the first of its statements that is wrong as it is written, else of the first that reads what has no rows to give, saying which statement that is. */
function refusalBelow({ name, statements }: ReachedReduce, refusedBy: ReducesRun['refusedBy']): LensRefusal | undefined {
  const refusals = Object.entries(statements).flatMap(([list, sql]) => {
    const refused = refusedBy(sql);
    return refused === undefined ? [] : [{ refused, said: `resources.reduces.${name}.rows.${list}: ${refused.message}` }];
  });
  const first = refusals.find(({ refused }) => refused.isStatementsFault) ?? refusals[0];
  if (first === undefined) return undefined;
  const { refused: { refusal, path, isStatementsFault }, said } = first;
  if (isStatementsFault) return { refusal: 'CONFIG_INVALID', refused: `The reduce \`${name}\` cannot be used. ${said}` };
  return { refusal, refused: said, ...(path === undefined ? {} : { path }) };
}

/** Gives one its rows and writes its tables: the rows it was given and gave, or why it has none. */
function runOne(run: ReducesRun, load: LoadedReduce): LensRefusal | Promise<LensRefusal | Omit<ReduceTally, 'ms' | 'state'>> {
  if (load.ok) return refusalBelow(load.reached, run.refusedBy) ?? runLoaded(run, load.reached);
  run.modulesPrinted?.(load.printed);
  return load.refused;
}

async function runLoaded({ root, roots, populationRun, database, askable, failureOf, readsCredentials, modulesPrinted }: ReducesRun, reached: ReachedReduce): Promise<LensRefusal | Omit<ReduceTally, 'ms' | 'state'>> {
  function* rowsOf(sql: string): Generator<Readonly<Record<string, unknown>>, void> {
    try {
      yield* database.fixedRows(sql);
    } catch (error) {
      throw failureOf(sql, error);
    }
  }
  const answer = await runReachedReduce(reached, {
    roots,
    columnsOf: (sql) => {
      try {
        return database.fixedColumns(sql);
      } catch (error) {
        throw failureOf(sql, error);
      }
    },
    rowsOf,
    runJob: populationRun.dispatcher.moduleJob,
    isWithheld: reachIn(root, Object.values(reached.statements)).maps.some(readsCredentials),
    keepPrinted: modulesPrinted !== undefined,
  });
  modulesPrinted?.(answer.printed);
  if (!answer.ok) return { refusal: answer.refusal, refused: answer.message };
  await database.writeReduce(answer.tables);
  appendAll(askable.relations, answer.tables.map(({ spec }) => spec));
  return answer.tally;
}
