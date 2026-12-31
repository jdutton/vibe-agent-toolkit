/**
 * The declared-reads handle: the one way a resolve step reads data rows.
 *
 * A step's declared set is the `(root, path, variant)` pairs its own inputs name, never what the
 * routing happens to route. The handle answers a request in one fixed order:
 *
 * 1. a pair outside the declared set throws, naming it: a programming error, whether or not the pair
 *    is routed;
 * 2. a declared pair the run does not statically route under that variant is `absent`
 *    `DATA_REQUEST_UNROUTED`, saying why (unrouted, excluded, refused by the credentials rule, routed as another variant, or no
 *    routed file at the path in this run), so the step can refuse its family naming the requester,
 *    the path, the reason and the remedy; there is no extraction on request. One crossing is not a
 *    refusal: a `json` pair whose path the routing reads as `jsonc` (an adopter's
 *    `jsonc: ['**\/*.json']`) reads that path's `jsonc` row set, because valid JSON gives identical
 *    nodes under either variant; the answer's `pair` stays the requested `json` pair;
 * 3. a routed pair is `present` with the requested tables' rows of its row set, or `absent` with its
 *    `data__routes` code when it is `defective` or `refused`, carrying the remedy and retryability its
 *    own `DATA_FILE_NO_ROWS` finding is given, so a step refusing on it says the same.
 *
 * The rows come from the data stage's one backing, chosen once per run with the store: the run's
 * reader store on, the stage's rows in hand store off. A consumer cannot tell which it has. Many
 * pairs in one request are one backing read, so the reader reads each table once per row set.
 */

import type { DataRouteRow, DataVariant } from '../schemas/projection-data.js';
import type { TsVariant } from '../schemas/projection-ts.js';

import type { RootedExtents } from './extent-roots.js';
import { dataRouteDecision, tsRouteDecision } from './router.js';
import { rowSetIdText, type RowSetId, type RowSetInstanceId } from './row-set-id.js';
import type { RowSetRoutings } from './row-set-instances.js';
import type { RowSetRows, RowSetTableName } from './row-set-table-registry.js';
import type { RowSetRead, RowSetRequest } from './store.js';

/** One pair of one instance a step declares it reads: its own variants only, as {@link RowSetId} pairs them. */
export type DeclaredPair = {
  readonly [Instance in RowSetInstanceId]: {
    /** The root id the path is relative to. */
    readonly root: string;
    /** The path, relative to its root. */
    readonly path: string;
    /** The instance that reads the path. */
    readonly instance: Instance;
    /** How the instance reads it: one of the instance's own variants. */
    readonly variant: { readonly data: DataVariant; readonly ts: TsVariant }[Instance];
  };
}[RowSetInstanceId];

/** Why a declared pair is not statically routed under its variant. */
export type DataRequestUnroutedReason =
  /** No routing rule reads the path. */
  | { readonly kind: 'unrouted' }
  /** An `exclude` glob routes the path away. */
  | { readonly kind: 'excluded' }
  /** A routing glob reads the path, and the credentials rule refuses it: the file is never read. Only renaming it helps. */
  | { readonly kind: 'credentials' }
  /** The path is under `node_modules`: the `ts` instance never routes it. */
  | { readonly kind: 'node-modules' }
  /** The path is routed, as another variant. */
  | { readonly kind: 'routed-as'; readonly variant: DataVariant | TsVariant }
  /** The routing reads the path as this variant, and the run holds no file with content there. */
  | { readonly kind: 'not-in-run' };

/** One declared pair's answer, its rows typed to the requested tables. */
export type DeclaredAnswer<Table extends RowSetTableName> =
  | {
    readonly state: 'present';
    readonly pair: DeclaredPair;
    readonly rows: Pick<RowSetRows, Table>;
    /** Set when a `json` request is answered from the path's `jsonc` row set (the routing reads it as `jsonc`). */
    readonly readAs?: 'jsonc';
  }
  | {
    readonly state: 'absent';
    readonly cause: 'unrouted';
    readonly pair: DeclaredPair;
    readonly code: 'DATA_REQUEST_UNROUTED';
    readonly reason: DataRequestUnroutedReason;
    /** The pair and the reason, in words. */
    readonly detail: string;
    readonly remedy: string;
  }
  | {
    readonly state: 'absent';
    readonly cause: 'no-rows';
    readonly pair: DeclaredPair;
    /** The pair's `data__routes` code. */
    readonly code: string;
    readonly routeState: 'defective' | 'refused';
    /** What makes the file give rows: the fix of its `DATA_FILE_NO_ROWS` finding, word for word. */
    readonly remedy: string;
    /** Whether a rerun may give it rows: the run, not the bytes, decided. */
    readonly retryable: boolean;
  };

/** A step's handle over its declared set. */
export interface DeclaredReads {
  /**
   * Some declared pairs' rows, read in one backing read.
   *
   * @param pairs - The pairs, each in the declared set
   * @param request - The tables to read
   * @returns One answer per pair, in `pairs` order
   * @throws Error naming the first pair outside the declared set, before anything is read
   * @throws A `StoredRowsEvictedError` of the row-set tier, store on, when a routed pair's row set left the store
   */
  read<Table extends RowSetTableName>(pairs: readonly DeclaredPair[], request: RowSetRequest<Table>): Promise<Array<DeclaredAnswer<Table>>>;

  /**
   * Some declared pairs' identities, reading no rows: a stored answer that read them is valid while
   * these are equal, and the declared set is the same one `read` holds, so a served subject still
   * declares its places. A routed pair's identity is its row-set id text; a pair with no rows has the
   * code of its absence (`DATA_REQUEST_UNROUTED`, or its `data__routes` code), marked when the
   * credentials rule is the reason.
   *
   * @param pairs - The pairs, each in the declared set
   * @returns Each pair's identity, by {@link declaredPairKey}
   * @throws Error naming the first pair outside the declared set
   */
  identify(pairs: readonly DeclaredPair[]): Promise<ReadonlyMap<string, string>>;
}

/** Builds a handle over a declared set; the second argument names pairs it may only identify and read, never declaring them. */
export type DeclaredReadsFor = (declared: readonly DeclaredPair[], replayOnly?: readonly DeclaredPair[]) => DeclaredReads;

/**
 * The data stage's one read of its `facts` row sets, by row set: the requested tables, each in
 * primary-key order, through the run's reader or over the rows in hand.
 */
type HeldRowSetRead = <Table extends RowSetTableName>(ids: readonly RowSetId[], request: RowSetRequest<Table>) => Promise<RowSetRead<Table>>;

/** Any instance's routes row: every instance's routes relation has the one shape, its variant one the instance's own routing named. */
export type RouteRow = Omit<DataRouteRow, 'variant'> & { readonly variant: string };

/** One statically routed pair: its routes row, and the id of its row set, undefined when its bytes gave none. */
export interface RoutedPair {
  readonly row: RouteRow;
  readonly id: RowSetId | undefined;
}

/** What the handle is built over: the run's routing, its routes' states and its one read. */
interface DeclaredReadsBasis {
  /** Each instance's static routing. */
  readonly routing: RowSetRoutings;
  /** Every root of the run. */
  readonly roots: RootedExtents['roots'];
  /** Every statically routed pair of the `data` instance. */
  readonly routes: readonly RoutedPair[];
  /** Every statically routed pair of the `ts` instance; undefined when the run did not stage it. */
  readonly tsRoutes: readonly RoutedPair[] | undefined;
  readonly read: HeldRowSetRead;
  /** A `defective` or `refused` route's remedy and retryability, as the stage reports them for its instance. */
  readonly noRows: (instance: RowSetInstanceId, route: RouteRow) => { readonly remedy: string; readonly retryable: boolean };
}

/** The one remedy of a file the credentials rule refuses: routing cannot lift it. */
const RENAME_IT = 'rename the file so its name matches no credentials pattern (routing it cannot lift the refusal)';

/** @returns A text key for a path under a root */
function placeText(root: string, path: string): string {
  return `${root}\0${path}`;
}

/** @returns A text key for a declared pair: root, path, instance and variant, NUL-separated; the key of {@link DeclaredReads.identify}'s answer */
export function declaredPairKey(pair: DeclaredPair): string {
  return `${placeText(pair.root, pair.path)}\0${pair.instance}\0${pair.variant}`;
}

/**
 * The handle over one declared set.
 *
 * @param declared - The pairs the step's own inputs name
 * @param basis - The run's routing, routes and read
 * @param replayOnly - Pairs the handle may identify and read that the step does not declare: a stale stored answer's calls, replayed to find it changed. They add no place to what the run reports.
 * @returns The handle
 * @throws Error naming the first `ts` pair declared when the run did not stage the `ts` instance
 */
export function declaredReadsOver(declared: readonly DeclaredPair[], basis: DeclaredReadsBasis, replayOnly: readonly DeclaredPair[] = []): DeclaredReads {
  const unstaged = basis.tsRoutes === undefined ? [...declared, ...replayOnly].find((pair) => pair.instance === 'ts') : undefined;
  if (unstaged !== undefined) {
    throw new Error(`The pair '${unstaged.path}' as ${unstaged.variant} under root ${unstaged.root} is declared for the ts instance, and the ts instance is not staged in this run: the step's demand must stage it.`);
  }
  const declaredSet = new Set([...declared, ...replayOnly].map((pair) => declaredPairKey(pair)));
  const routeAt: RoutesByInstance = new Map([
    ['data', routesByPlace(basis.routes)],
    ['ts', routesByPlace(basis.tsRoutes ?? [])],
  ]);
  const assertDeclared = (pairs: readonly DeclaredPair[]): void => {
    const undeclared = pairs.find((pair) => !declaredSet.has(declaredPairKey(pair)));
    if (undeclared !== undefined) {
      throw new Error(`The pair '${undeclared.path}' as ${undeclared.variant} (${undeclared.instance} instance) under root ${undeclared.root} is not declared by this step: a step reads only the pairs its own inputs name.`);
    }
  };
  return {
    read: async <Table extends RowSetTableName>(pairs: readonly DeclaredPair[], request: RowSetRequest<Table>) => {
      assertDeclared(pairs);
      const resolved = pairs.map((pair) => resolvePair(pair, routeAt, basis));
      const ids = distinct(resolved.flatMap((entry) => ('id' in entry ? [entry.id] : [])));
      const byId: RowSetRead<Table> = ids.length === 0 ? new Map() : await basis.read(ids, request);
      return resolved.map((entry): DeclaredAnswer<Table> => {
        if (!('id' in entry)) return entry.absent;
        const rows = rowsOfFacts(byId, entry.id, entry.pair.path) as Pick<RowSetRows, Table>;
        return entry.pair.variant === entry.id.variant ? { state: 'present', pair: entry.pair, rows } : { state: 'present', pair: entry.pair, rows, readAs: 'jsonc' };
      });
    },
    // Nothing to await: the identities come from the routing and the routes in hand. A refusal is still a rejection.
    identify: (pairs) => Promise.resolve().then(() => {
      assertDeclared(pairs);
      const identities = pairs.map((pair) => {
        const entry = resolvePair(pair, routeAt, basis);
        return [declaredPairKey(pair), 'id' in entry ? rowSetIdText(entry.id) : absenceIdentity(entry.absent)] as const;
      });
      return new Map<string, string>(identities);
    }),
  };
}

/** An absence's identity: its code, and apart from every other unrouted pair one the credentials rule refuses, which a step may answer differently. */
function absenceIdentity(absent: Extract<DeclaredAnswer<never>, { state: 'absent' }>): string {
  return isRefusedCredential(absent) ? `${absent.code} credentials` : absent.code;
}

/** Whether a pair is absent because the credentials rule keeps its text from being read. */
export function isRefusedCredential(absent: Extract<DeclaredAnswer<never>, { state: 'absent' }>): boolean {
  return absent.cause === 'unrouted' && absent.reason.kind === 'credentials';
}

/**
 * One `facts` pair's rows in what the stage's read answered.
 *
 * @param read - The answer
 * @param id - The pair's row set
 * @param path - The pair's path, for the message
 * @returns The rows of the tables read
 * @throws Error when the answer holds none: never read as a file with no rows
 */
export function rowsOfFacts<Table extends RowSetTableName>(read: RowSetRead<Table>, id: RowSetId, path: string): NonNullable<ReturnType<typeof read.get>> {
  const rows = read.get(rowSetIdText(id));
  if (rows === undefined) throw new Error(`The run holds no rows of the routed pair '${path}', which is facts.`);
  return rows;
}

/** Each instance's routed pairs, by place. */
type RoutesByInstance = ReadonlyMap<RowSetInstanceId, ReadonlyMap<string, RoutedPair>>;

/** @returns One instance's routed pairs by place */
function routesByPlace(routes: readonly RoutedPair[]): ReadonlyMap<string, RoutedPair> {
  return new Map(routes.map((routed) => [placeText(routed.row.root, routed.row.path), routed] as const));
}

const NOT_IN_RUN = { kind: 'not-in-run' } as const satisfies DataRequestUnroutedReason;

/** A declared pair with its row set, or its absence. */
type ResolvedPair = { readonly pair: DeclaredPair; readonly id: RowSetId } | { readonly absent: Extract<DeclaredAnswer<never>, { state: 'absent' }> };

/**
 * One declared pair's row set, or why it has none: the routing first, then the pair's state.
 *
 * @param pair - The pair
 * @param routeAt - The run's routes, by instance and place
 * @param basis - The run's routing, and a route's remedy when it has no rows
 * @returns The resolved pair
 */
function resolvePair(pair: DeclaredPair, routeAt: RoutesByInstance, basis: Pick<DeclaredReadsBasis, 'routing' | 'roots' | 'noRows'>): ResolvedPair {
  const routed = routedAs(pair, basis);
  if ('reason' in routed) return unrouted(pair, routed.reason);
  const held = routeAt.get(pair.instance)?.get(placeText(pair.root, pair.path));
  if (held?.row.variant !== routed.readAs) return unrouted(pair, NOT_IN_RUN);
  const { row: route, id } = held;
  if (route.state === 'facts') {
    if (id === undefined) throw new Error(`The routed pair '${pair.path}' is facts with no row set.`);
    return { pair, id };
  }
  return { absent: { state: 'absent', cause: 'no-rows', pair, code: route.code ?? '', routeState: route.state, ...basis.noRows(pair.instance, route) } };
}

/**
 * The variant whose row set answers a pair, or why the routing reads none for it. A `json` data
 * request the routing reads as `jsonc` is answered from the `jsonc` row set, since valid JSON
 * parses to the same nodes under either; no other crossing exists, and the `ts` instance has none.
 *
 * @param pair - The pair
 * @param basis - Each instance's routing, and the run's roots
 * @returns The variant to read, or the reason it is not routed
 */
function routedAs(pair: DeclaredPair, { routing, roots }: Pick<DeclaredReadsBasis, 'routing' | 'roots'>): { readonly readAs: DataVariant | TsVariant } | { readonly reason: DataRequestUnroutedReason } {
  const root = roots.find(({ id }) => id === pair.root);
  if (root === undefined) return { reason: NOT_IN_RUN };
  if (pair.instance === 'ts') {
    const decision = tsRouteDecision({ root, path: pair.path }, routing.ts);
    if (!('variant' in decision)) return { reason: decision.unrouted === 'extension' ? { kind: 'unrouted' } : { kind: decision.unrouted } };
    return decision.variant === pair.variant ? { readAs: decision.variant } : { reason: { kind: 'routed-as', variant: decision.variant } };
  }
  const decision = dataRouteDecision({ root, path: pair.path }, routing.data);
  if (!('variant' in decision)) return { reason: { kind: decision.unrouted } };
  return answeredFrom(pair.variant, decision.variant) ? { readAs: decision.variant } : { reason: { kind: 'routed-as', variant: decision.variant } };
}

/** Whether a data request of `variant` is answered from the row set read as `readAs`: the same variant, or `json` from `jsonc`. */
function answeredFrom(variant: DataVariant, readAs: DataVariant): boolean {
  return variant === readAs || (variant === 'json' && readAs === 'jsonc');
}

/** @returns The reason in words, for the instance's own routing config */
function reasonWords(reason: DataRequestUnroutedReason, instance: RowSetInstanceId): string {
  switch (reason.kind) {
    case 'unrouted': return `no rule of resources.extractors.${instance} routes it`;
    case 'node-modules': return 'a file under node_modules is never routed';
    case 'credentials': return 'it is refused by the credentials rule, so the file is never read';
    case 'excluded': return `resources.extractors.${instance}.exclude routes it away`;
    case 'routed-as': return `it is routed as ${reason.variant}`;
    case 'not-in-run': return 'the run holds no file with content at the path';
  }
}

/** @returns What a user does to have the instance read the pair */
function unroutedRemedy(pair: DeclaredPair, reason: DataRequestUnroutedReason): string {
  if (reason.kind === 'credentials') return RENAME_IT;
  if (pair.instance === 'ts') return reason.kind === 'excluded' ? 'remove the glob that matches it from resources.extractors.ts.exclude' : 'route it in resources.extractors.ts';
  return `route it in resources.extractors.data as ${pair.variant}`;
}

/** @returns A declared pair's `DATA_REQUEST_UNROUTED` absence */
function unrouted(pair: DeclaredPair, reason: DataRequestUnroutedReason): ResolvedPair {
  const detail = `'${pair.path}' is not routed to the ${pair.instance} instance as ${pair.variant}: ${reasonWords(reason, pair.instance)}`;
  // A literal, so the emitted-codes doc test sees it.
  return { absent: { state: 'absent', cause: 'unrouted', pair, code: 'DATA_REQUEST_UNROUTED', reason, detail, remedy: unroutedRemedy(pair, reason) } };
}

/** @returns Each id once, in first-seen order */
function distinct(ids: readonly RowSetId[]): RowSetId[] {
  return [...new Map(ids.map((id) => [rowSetIdText(id), id] as const)).values()];
}
