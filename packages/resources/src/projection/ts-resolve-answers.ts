/**
 * The resolve step's answers: what a resolve subject's recorded calls are answered from, for the
 * computation and the replay alike. TypeScript-free: it reads the root's tree, the tsconfig step's
 * documents and output map, and the resolve step's routed rows, and it takes TypeScript as a
 * capability only where a handle must build a host.
 *
 * ## One set of answers, two uses
 *
 * {@link resolveAnswersOf} is the function every recorded call is answered by. A computation asks it
 * through the recorder the handle holds; a replay of stored calls asks the same functions through
 * `firstChangedCall`. The only asynchronous answers are the row-set identities of `package.json`
 * and `ts` pairs, which `prepare` makes synchronous in one batch without reading rows.
 *
 * ## Spelling
 *
 * Every recorded question is root-relative with forward slashes. The handle takes TypeScript's
 * synthetic spelling in (`host.*`, `outputSources`, `isUnderOutput`, `contentPath`) and root-relative
 * spelling in (`facts`, `memberNamed`, `linkVisible`, `isReferencedSource`), as `subject-handle.ts`
 * documents.
 */

import { appendAll, compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { callsDigest, createCallRecorder, type CallAnswer, type CallAnswers, type CallRecorder, type RecordedCall, type RecordedCalls } from '@vibe-agent-toolkit/utils/recorded-calls';
import { ROOT_DEPENDENCE_ORDER } from '@vibe-agent-toolkit/utils/reduce-outcomes';

import type { TsFileRow, TsImportRow, TsImportsRow, TsRouteRow } from '../schemas/projection-ts.js';
import type { RootDependence } from '../schemas/reduce-outcomes.js';
import type { TsFacade } from '../ts-facade.js';

import { declaredPairKey, type DeclaredAnswer, type DeclaredPair } from './declared-reads.js';
import type { RootTree } from './root-answers.js';
import type { ReduceAnswers } from './stored-reduce.js';
import type { ReachedFacts, ResolveCall, ResolveHandle, ResolveRun } from './subject-handle.js';
import { foldedBy, isBelowWithoutTypeScript, joinedWithoutTypeScript, parentDirectoryWithoutTypeScript, syntheticPathsOf } from './synthetic-root.js';
import { isBuiltinSpecifier, isImportingKind, tsImportsRows } from './ts-imports.js';
import type { RunOutputMap } from './ts-output-map.js';
import { resolveSubjectHostOver } from './ts-resolve-host.js';
import { tsVariantOf } from './ts-variant.js';
import type { TsconfigOptions } from './tsconfig-parse.js';
import { jsonTextOf } from './tsconfig-step.js';
import { isHeldPackageJson, linkedPath, withCaseRule } from './workspace-links.js';

/** What the `ts` pair's read asks for. */
const TS_TABLES: { readonly tables: readonly ['tsFiles', 'tsImports'] } = { tables: ['tsFiles', 'tsImports'] };
/** What the `json` pair's read asks for. */
const NODES: { readonly tables: readonly ['dataNodes'] } = { tables: ['dataNodes'] };

const NODE_MODULES = 'node_modules';
/** Joins the parts of a two-part question: a NUL, which no path or package name holds. */
const SEPARATOR = String.fromCodePoint(0);
/** The identity of a path no `ts` pair can name (no TS/JS extension): the code the handle gives an unrouted pair. */
const UNROUTED = 'DATA_REQUEST_UNROUTED';

/** An output place of a config: a directory its outputs go under, or one bundle file. */
export interface OutputPlace {
  readonly kind: 'directory' | 'file';
  /** Root-relative. */
  readonly path: string;
}

/** The extensions TypeScript's `removeFileExtension` strips, in its order: a longer one before the shorter it ends with. */
const REMOVED_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts', '.mjs', '.mts', '.cjs', '.cts', '.ts', '.js', '.tsx', '.jsx', '.json'] as const;

/** @returns `path` without its extension when TypeScript's `removeFileExtension` would strip it: `app.bundle` has none, so its declaration is `app.bundle.d.ts` */
function withoutKnownExtension(path: string): string {
  const extension = REMOVED_EXTENSIONS.find((each) => path.endsWith(each));
  return extension === undefined ? path : path.slice(0, path.length - extension.length);
}

/** @returns `path` without trailing slashes */
function withoutTrailingSlash(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === '/') end--;
  return path.slice(0, end);
}

/**
 * The resolve step's tree answers: the listing and links, plus every output key of the root's
 * combined output map (`fileExists`) and every directory above one (`directoryExists`). Today's host
 * answers both, and TypeScript skips `fileExists` in a directory it found absent, so the clause
 * decides answers. Compute and replay call this one function; an output key outside the root is
 * dropped.
 *
 * @param tree - The root's tree
 * @param outputs - The run's combined output map, root-relative
 * @param leavesRoot - The synthetic root's decision of what leaves the root, never decided lexically here
 * @returns The two tree calls' answers
 */
export function resolveTreeAnswers(tree: RootTree, outputs: RunOutputMap, leavesRoot: (relative: string) => boolean): CallAnswers<'fileExists' | 'directoryExists'> {
  const fold = foldedBy(tree.facts.foldsCase);
  const directories = new Set<string>(['']);
  for (const key of outputs.outputs().filter((each) => !leavesRoot(each))) {
    for (let directory = parentDirectoryWithoutTypeScript(key); directory !== ''; directory = parentDirectoryWithoutTypeScript(directory)) directories.add(fold(directory));
  }
  // An output key is asked as the path a link maps to, as the tree answers a listed file.
  const isOutput = (question: string): boolean => !leavesRoot(question) && outputs.has(String(tree.answers.realpath(question)));
  return {
    fileExists: (question) => tree.answers.fileExists(question) === true || isOutput(question),
    directoryExists: (question) => tree.answers.directoryExists(question) === true || directories.has(fold(String(tree.answers.realpath(question)))),
  };
}

/**
 * Where a config that emits puts its outputs: `outDir` and `declarationDir`, and for an `outFile`
 * config the bundle and its declaration. Derived from the stored options, never stored.
 *
 * @param options - A document's root-relative options
 * @returns Its output places, root-relative
 */
export function outputPlacesOf(options: TsconfigOptions): readonly OutputPlace[] {
  if (options['noEmit'] === true) return [];
  const places: OutputPlace[] = [];
  for (const name of ['outDir', 'declarationDir'] as const) {
    const value = options[name];
    if (typeof value === 'string') places.push({ kind: 'directory', path: withoutTrailingSlash(value) });
  }
  const outFile = options['outFile'];
  if (typeof outFile === 'string' && outFile !== '') {
    places.push({ kind: 'file', path: outFile }, { kind: 'file', path: `${withoutKnownExtension(outFile)}.d.ts` });
  }
  return places;
}

/** An absent answer of the declared handle. */
type Absent = Extract<DeclaredAnswer<never>, { state: 'absent' }>;

/**
 * What one run's subjects share: decoded rows, identities and texts are read once behind it. A value
 * the caller makes once per run with {@link resolveResolveRunStateOf} and passes to every subject's
 * answers and handle; nothing is held at module level.
 */
export interface ResolveRunState {
  readonly rootId: string;
  readonly routes: ReadonlyMap<string, TsRouteRow>;
  readonly treeAnswers: CallAnswers<'fileExists' | 'directoryExists'>;
  readonly places: readonly OutputPlace[];
  readonly members: ReadonlyMap<string, string>;
  /** Row-set identity text or absence code, by declared pair key. */
  readonly identities: Map<string, string>;
  /** Each `package.json` with rows: its rebuilt text. */
  readonly texts: Map<string, string>;
  /** Each `package.json` the handle answered absent. */
  readonly absentPackages: Map<string, Absent>;
  readonly facts: Map<string, ReachedFacts>;
  readonly absentFiles: Map<string, Absent>;
  packagesLoaded: Promise<void> | undefined;
}

/**
 * The state one run's subjects share.
 *
 * @param run - The root's resolve inputs
 * @param leavesRoot - The synthetic root's decision of what leaves the root
 * @returns The state, to pass to {@link resolveAnswersOf} and {@link resolveHandleOf} for every subject of the run
 */
export function resolveRunStateOf(run: ResolveRun, leavesRoot: (relative: string) => boolean): ResolveRunState {
  const fold = foldedBy(run.tree.facts.foldsCase);
  const members = new Map<string, string>();
  for (const row of [...run.workspace?.packages ?? []].sort((left, right) => compareCodeUnits(left.dir, right.dir))) {
    if (row.name !== null && !members.has(row.name)) members.set(row.name, row.dir);
  }
  const places = [...run.tsconfig.documents.values()]
    .flatMap((stored) => outputPlacesOf(stored.document.options))
    .filter((place) => !leavesRoot(place.path))
    .map((place) => ({ ...place, path: fold(place.path) }));
  const state: ResolveRunState = {
    rootId: run.root,
    routes: new Map(run.tsRoutes.map((route) => [route.path, route])),
    treeAnswers: resolveTreeAnswers(run.tree, run.tsconfig.outputs, leavesRoot),
    places,
    members,
    identities: new Map(),
    texts: new Map(),
    absentPackages: new Map(),
    facts: new Map(),
    absentFiles: new Map(),
    packagesLoaded: undefined,
  };
  return state;
}

/** @returns The `json` pair of a git-content `package.json` */
function packagePair(state: ResolveRunState, path: string): DeclaredPair {
  return { root: state.rootId, path, instance: 'data', variant: 'json' };
}

/** @returns The `ts` pair of a path, or undefined when no TS/JS variant names it */
function tsPair(state: ResolveRunState, path: string): DeclaredPair | undefined {
  const variant = state.routes.get(path)?.variant ?? tsVariantOf(path);
  if (variant === undefined) return undefined;
  return { root: state.rootId, path, instance: 'ts', variant };
}

/** @returns The pair whose identity a call's answer is, if any */
function pairOfCall(state: ResolveRunState, call: RecordedCall<ResolveCall>): DeclaredPair | undefined {
  if (call.kind === 'facts') return tsPair(state, call.question);
  return call.kind === 'packageText' && isHeldPackageJson(call.question) ? packagePair(state, call.question) : undefined;
}

/** @returns A pair's recorded identity, from what `prepare` or the handle identified */
function identityOf(state: ResolveRunState, pair: DeclaredPair | undefined): CallAnswer {
  if (pair === undefined) return UNROUTED;
  const held = state.identities.get(declaredPairKey(pair));
  if (held === undefined) throw new Error(`The identity of '${pair.path}' (${pair.instance}) was asked before it was prepared.`);
  return held;
}

/**
 * Every answer a resolve subject's calls can ask, for one subject of one root.
 *
 * @param run - The root's resolve inputs
 * @param subject - The demanded config, root-relative
 * @param state - The run's shared state, from {@link resolveRunStateOf}
 * @returns The answers, and the preparation that makes them synchronous
 */
export function resolveAnswersOf(run: ResolveRun, subject: string, state: ResolveRunState): ReduceAnswers<ResolveCall> {
  const { tree } = run;
  const foldsCase = tree.facts.foldsCase;
  const fold = foldedBy(foldsCase);
  const links = withCaseRule(tree.facts.links, foldsCase);
  const referenced = new Set<string>();
  const closureMembers = new Set(run.closure.filter((row) => row.config === subject && row.member !== subject).map((row) => row.member));
  for (const member of closureMembers) {
    for (const path of run.tsconfig.documents.get(member)?.document.referenceOutputs ?? []) referenced.add(fold(path));
  }
  const answers: CallAnswers<ResolveCall> = {
    contentPath: tree.answers.contentPath,
    fileExists: state.treeAnswers.fileExists,
    directoryExists: state.treeAnswers.directoryExists,
    realpath: tree.answers.realpath,
    caseRule: tree.answers.caseRule,
    packageText: (path) => identityOf(state, isHeldPackageJson(path) ? packagePair(state, path) : undefined),
    facts: (path) => identityOf(state, tsPair(state, path)),
    output(path) {
      const found = run.tsconfig.outputs.lookup(path);
      if (found === undefined) return null;
      return JSON.stringify(found.kind === 'source' ? [found.source] : found.sources);
    },
    underOutput(path) {
      const folded = fold(path);
      return state.places.some((place) => (place.kind === 'file' ? place.path === folded : isBelowWithoutTypeScript(folded, place.path)));
    },
    member: (name) => state.members.get(name) ?? null,
    linkVisible(question) {
      const [from = '', name = ''] = question.split(SEPARATOR);
      for (let directory = from; ; directory = parentDirectoryWithoutTypeScript(directory)) {
        if (linkedPath(links, joinedWithoutTypeScript(directory, `${NODE_MODULES}/${name}`)) !== undefined) return true;
        if (directory === '') return false;
      }
    },
    config: (path) => {
      const stored = run.tsconfig.documents.get(path);
      return stored === undefined ? null : callsDigest(stored.text);
    },
    referencedSource: (path) => referenced.has(fold(path)),
    builtin: (specifier) => isBuiltinSpecifier(specifier),
    tsVersion: () => run.typescriptVersion,
  };
  return {
    answers,
    async prepare(calls: Iterable<RecordedCall<ResolveCall>>): Promise<void> {
      const pairs = new Map<string, DeclaredPair>();
      for (const call of calls) {
        const pair = pairOfCall(state, call);
        if (pair !== undefined && !state.identities.has(declaredPairKey(pair))) pairs.set(declaredPairKey(pair), pair);
      }
      if (pairs.size === 0) return;
      for (const [key, identity] of await run.declaredReads.identify([...pairs.values()])) state.identities.set(key, identity);
    },
  };
}

/** Loads every git-content `package.json` of the run together: identities and texts, on first need. */
function loadPackages(run: ResolveRun, state: ResolveRunState): Promise<void> {
  state.packagesLoaded ??= (async () => {
    const pairs = run.tree.facts.listing.filter((path) => isHeldPackageJson(path)).toSorted(compareCodeUnits).map((path) => packagePair(state, path));
    if (pairs.length === 0) return;
    for (const [key, identity] of await run.declaredReads.identify(pairs)) state.identities.set(key, identity);
    for (const answer of await run.declaredReads.read(pairs, NODES)) {
      if (answer.state === 'present') state.texts.set(answer.pair.path, jsonTextOf(answer.rows.dataNodes));
      else state.absentPackages.set(answer.pair.path, answer);
    }
  })();
  return state.packagesLoaded;
}

/** Reads the facts of the frontier's paths not yet held: identities first, then one read. */
async function holdFacts(run: ResolveRun, state: ResolveRunState, paths: readonly string[]): Promise<void> {
  const pairs = paths.filter((path) => !state.facts.has(path) && !state.absentFiles.has(path)).flatMap((path) => tsPair(state, path) ?? []);
  if (pairs.length === 0) return;
  for (const [key, identity] of await run.declaredReads.identify(pairs)) state.identities.set(key, identity);
  const imports: TsImportRow[] = [];
  const heads = new Map<string, TsFileRow>();
  // Files with the same bytes share one row set: its rows are taken once, and every route to it reads them.
  const taken = new Set<string>();
  for (const answer of await run.declaredReads.read(pairs, TS_TABLES)) {
    if (answer.state !== 'present') {
      state.absentFiles.set(answer.pair.path, answer);
      continue;
    }
    const [head] = answer.rows.tsFiles;
    if (head === undefined) continue;
    heads.set(answer.pair.path, head);
    const rowSet = [head.blob, head.variant].join(SEPARATOR);
    if (taken.has(rowSet)) continue;
    taken.add(rowSet);
    appendAll(imports, answer.rows.tsImports);
  }
  const routes = [...heads.keys()].flatMap((path) => state.routes.get(path) ?? []);
  const byPath = new Map<string, TsImportsRow[]>();
  for (const row of tsImportsRows(routes, imports)) {
    const held = byPath.get(row.path);
    if (held === undefined) byPath.set(row.path, [row]);
    else held.push(row);
  }
  for (const [path, file] of heads) state.facts.set(path, { variant: file.variant, file, imports: byPath.get(path) ?? [] });
}

/**
 * The recording handle of one resolve subject.
 *
 * @param run - The root's resolve inputs
 * @param subject - The demanded config, root-relative
 * @param ts - The TypeScript capability the handle builds its host over
 * @param answers - The calls' answers, from {@link resolveAnswersOf}
 * @param state - The run's shared state, the one the answers were made with
 * @returns The handle, and what it recorded and why it is root-dependent once the subject has run
 */
export function resolveHandleOf(
  run: ResolveRun,
  subject: string,
  ts: TsFacade,
  answers: CallAnswers<ResolveCall>,
  state: ResolveRunState,
): { readonly handle: ResolveHandle; recorded(): { readonly calls: RecordedCalls<ResolveCall>; readonly rootDependent: readonly RootDependence[]; readonly outsideAsked: readonly string[] } } {
  const stored = run.tsconfig.documents.get(subject);
  if (stored === undefined) throw new Error(`The resolve subject '${subject}' has no document among the run's demanded configs.`);
  const foldsCase = run.tree.facts.foldsCase;
  const paths = syntheticPathsOf(ts.internals, foldsCase);
  const recorder: CallRecorder<ResolveCall> = createCallRecorder(answers);
  const dependent = new Set<RootDependence>();
  const askedOutside = new Set<string>();
  const missed: string[] = [];
  // Read as a property by TypeScript, which no host call sees: recorded once, with the document it resolves under.
  recorder.ask('caseRule', '');
  recorder.ask('config', subject);
  recorder.ask('tsVersion', '');

  // Answered absent by rule at the fixed synthetic root, whatever the real root is, so a question outside it
  // (TypeScript's own climbs and its peer-dependency lookups among them) never makes the subject root-dependent.
  const outside = (asked: string): void => {
    recorder.outside();
    askedOutside.add(asked);
  };
  const rooted = <Answer>(synthetic: string, otherwise: Answer, answer: (relative: string) => Answer): Answer => {
    const relative = paths.inside(synthetic);
    if (relative === undefined) {
      outside(synthetic);
      return otherwise;
    }
    return answer(relative);
  };
  const host = resolveSubjectHostOver({
    paths,
    foldsCase,
    fileExists: (relative) => recorder.ask('fileExists', relative) === true,
    directoryExists: (relative) => recorder.ask('directoryExists', relative) === true,
    realpath: (relative) => String(recorder.ask('realpath', relative)),
    contentPath: (relative) => recorder.ask('contentPath', relative) as string | null,
    packageText(listed) {
      recorder.ask('packageText', listed);
      const text = state.texts.get(listed);
      if (text === undefined && !missed.includes(listed)) missed.push(listed);
      return text;
    },
    outside,
  });

  const handle: ResolveHandle = {
    subject,
    ts,
    config: stored.document,
    host,
    dependsOnRoot: (reason) => {
      dependent.add(reason);
    },
    async facts(requested) {
      await loadPackages(run, state);
      await holdFacts(run, state, requested);
      const found = new Map<string, ReachedFacts>();
      for (const path of requested) {
        recorder.ask('facts', path);
        const held = state.facts.get(path);
        if (held !== undefined) found.set(path, held);
      }
      return found;
    },
    outputSources(path) {
      return rooted<readonly string[]>(path, [], (relative) => {
        const answer = recorder.ask('output', relative);
        const sources = typeof answer === 'string' ? (JSON.parse(answer) as string[]) : [];
        return sources.filter((source) => !paths.leavesRoot(source)).map((source) => paths.synthetic(source));
      });
    },
    isUnderOutput: (path) => rooted(path, false, (relative) => recorder.ask('underOutput', relative) === true),
    memberNamed: (name) => {
      const answer = recorder.ask('member', name);
      return typeof answer === 'string' ? answer : undefined;
    },
    linkVisible: (from, name) => recorder.ask('linkVisible', `${from}${SEPARATOR}${name}`) === true,
    // A reference directive or an ambient declaration names no module to import, so no built-in is asked.
    isBuiltin: (kind, specifier) => isImportingKind(kind) && recorder.ask('builtin', specifier) === true,
    isReferencedSource: (path) => recorder.ask('referencedSource', path) === true,
    contentPath: (path) => rooted<string | null>(path, null, (relative) => recorder.ask('contentPath', relative) as string | null),
    missedPackages: () => [...missed],
  };
  return {
    handle,
    recorded: () => ({ calls: recorder.calls(), rootDependent: ROOT_DEPENDENCE_ORDER.filter((reason) => dependent.has(reason)), outsideAsked: [...askedOutside] }),
  };
}
