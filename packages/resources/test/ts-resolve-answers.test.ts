/**
 * The resolve subject's answers and its handle: `resolveTreeAnswers`, `outputPlacesOf`,
 * `resolveAnswersOf` and `resolveHandleOf`, over a small in-memory run.
 *
 * Planted reds, each seen failing before the fix and reverted. Every red names the observable that
 * moves and why a correct build stays green on it:
 *
 * - Drop the directory clause of `resolveTreeAnswers`. Observable: `directoryExists('packages/b/dist')`
 *   goes false. A correct build answers true because TypeScript skips `fileExists` in a directory it
 *   found absent.
 * - Answer `fileExists` from the listing alone. Observable: `fileExists` of an output key goes false.
 * - Keep an output key outside the root. Observable: `directoryExists('..')` goes true. A correct
 *   build drops the key, and no in-root question names `..`.
 * - Answer `packageText` from the path alone, or from any projection of the text. Observable: the
 *   answer is equal after an edit to `typesVersions` or an unrelated field. A correct build records the
 *   identity of the whole text, which changes with any edit.
 * - Answer `output` from the first emitter only. Observable: the `output` answer and
 *   `outputSources` list one source after a second emitter appears. A correct build lists both.
 * - Mark every outside question root-dependent. Observable: `rootDependent` of an ancestor probe
 *   (`/node_modules`) is non-empty. A correct build treats the probes every resolution makes as
 *   root-independent, and the question that spells a place beside the root as dependent.
 * - Read `package.json` rows before the first `facts` call. Observable: the count of `data` reads
 *   before `facts` is nonzero. A correct build reads none until a frontier is asked.
 * - Let `prepare` read rows. Observable: the count of row reads after `prepare` is nonzero. A
 *   correct build identifies only.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { firstChangedCall } from '@vibe-agent-toolkit/utils/recorded-calls';
import { beforeAll, describe, expect, it } from 'vitest';

import type { DeclaredAnswer, DeclaredPair, DeclaredReads } from '../src/projection/declared-reads.js';
import { rootTreeOf } from '../src/projection/root-answers.js';
import type { ResolveCall, ResolveRun, StoredDocument } from '../src/projection/subject-handle.js';
import { syntheticPathsOf } from '../src/projection/synthetic-root.js';
import { combineOutputMaps, type RunOutputMap } from '../src/projection/ts-output-map.js';
import { outputPlacesOf, resolveAnswersOf as answersOver, resolveHandleOf as handleOver, resolveRunStateOf, resolveTreeAnswers } from '../src/projection/ts-resolve-answers.js';
import { workspaceLinks } from '../src/projection/workspace-links.js';
import type { WorkspaceDependencyRow, WorkspacePackageRow } from '../src/schemas/projection-workspace.js';
import type { TsconfigDocument } from '../src/schemas/stored-reduce.js';
import { tsFacadeOver, type TsFacade } from '../src/ts-facade.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { rowsOf } from './helpers/data-rows.js';

const ROOT_ID = 'r';
const LISTING = ['package.json', 'packages/a/package.json', 'packages/a/src/x.ts', 'packages/b/package.json', 'packages/b/src/index.ts', 'packages/a/data.json'];

function pkg(dir: string, name: string): WorkspacePackageRow {
  return { root: ROOT_ID, path: `${dir}/package.json`, dir, name, version: null, private: null, workspaceRoot: false };
}

const PACKAGES = [pkg('packages/a', '@acme/a'), pkg('packages/b', '@acme/b')];
const DEPENDENCIES: WorkspaceDependencyRow[] = [
  { root: ROOT_ID, path: 'packages/a/package.json', field: 'dependencies', name: '@acme/b', range: 'workspace:*', targetPath: 'packages/b/package.json', protocol: 'workspace' },
];

function outputMap(entries: Readonly<Record<string, readonly string[]>>): RunOutputMap {
  return combineOutputMaps([{ config: 'packages/b/tsconfig.json', entries: new Map(Object.entries(entries).map(([output, sources]) => [output, [...sources]])) }], false);
}

const B_OUTPUTS = { 'packages/b/dist/index.d.ts': ['packages/b/src/index.ts'] };

function document(path: string, over: Partial<TsconfigDocument> = {}): StoredDocument<TsconfigDocument> {
  const value: TsconfigDocument = { path, options: {}, fileNames: [], projectReferences: [], extends: [], errors: [], reachesOutsideGit: [], outsideAsks: [], outputs: [], referenceOutputs: [], ...over };
  return { document: value, text: JSON.stringify(value) };
}

/** Counts what the fake handle was asked, and answers identities from `texts`. */
interface Reads {
  readonly reads: DeclaredReads;
  readonly counts: { identify: number; readData: number; readTs: number };
  texts: Record<string, string>;
  absent: Set<string>;
}

function absentAnswer(pair: DeclaredPair): Extract<DeclaredAnswer<never>, { state: 'absent' }> {
  return { state: 'absent', cause: 'no-rows', pair, code: 'DATA_FILE_NO_ROWS', routeState: 'defective', remedy: 'fix it', retryable: false };
}

function fakeReads(texts: Record<string, string>): Reads {
  const state: Reads = {
    counts: { identify: 0, readData: 0, readTs: 0 },
    texts,
    absent: new Set(),
    reads: {
      identify: (pairs) => {
        state.counts.identify++;
        return Promise.resolve(new Map(pairs.map((pair) => [`${pair.root}\0${pair.path}\0${pair.instance}\0${pair.variant}`, state.absent.has(pair.path) ? 'DATA_FILE_NO_ROWS' : `id:${pair.path}:${state.texts[pair.path] ?? ''}`])));
      },
      read: ((pairs: readonly DeclaredPair[], request: { tables: readonly string[] }) => {
        if (request.tables.includes('dataNodes')) state.counts.readData++;
        else state.counts.readTs++;
        return Promise.resolve(pairs.map((pair) => {
          if (state.absent.has(pair.path)) return absentAnswer(pair);
          if (pair.instance === 'data') return { state: 'present', pair, rows: { dataNodes: rowsOf(state.texts[pair.path] ?? '{}').nodes } };
          return { state: 'present', pair, rows: { tsFiles: [{ blob: `blob:${pair.path}`, variant: pair.variant }], tsImports: [{ blob: `blob:${pair.path}`, variant: pair.variant, ordinal: 0, specifier: './y' }] } };
        }));
      }) as unknown as DeclaredReads['read'],
    },
  };
  return state;
}

let ts: TsFacade;
beforeAll(async () => {
  ts = tsFacadeOver(await loadVendoredTypeScript());
});

const TEXTS = { 'package.json': '{"name":"root"}', 'packages/a/package.json': '{"name":"@acme/a"}', 'packages/b/package.json': '{"name":"@acme/b","types":"./dist/index.d.ts"}' };

function runOf(reads: Reads, over: { outputs?: RunOutputMap; documents?: Record<string, StoredDocument<TsconfigDocument>>; foldsCase?: boolean; closure?: ResolveRun['closure'] } = {}): ResolveRun {
  const foldsCase = over.foldsCase ?? false;
  const documents = new Map(Object.entries(over.documents ?? { 'packages/a/tsconfig.json': document('packages/a/tsconfig.json'), 'packages/b/tsconfig.json': document('packages/b/tsconfig.json', { options: { outDir: 'packages/b/dist' } }) }));
  return {
    root: ROOT_ID,
    tree: rootTreeOf({ listing: LISTING, links: workspaceLinks(PACKAGES, DEPENDENCIES, foldsCase), foldsCase }),
    tsconfig: { documents, outputs: over.outputs ?? outputMap(B_OUTPUTS), outcomes: new Map() },
    closure: over.closure ?? [],
    workspace: { outcome: 'rows', packages: PACKAGES, dependencies: DEPENDENCIES, conditions: [] },
    declaredReads: reads.reads,
    tsRoutes: LISTING.filter((path) => path.endsWith('.ts')).map((path) => ({ root: ROOT_ID, path, variant: 'ts', state: 'facts', blob: `blob:${path}`, code: null })) as unknown as ResolveRun['tsRoutes'],
    typescriptVersion: '6.0.3',
  };
}

/** The state one run's subjects share, made as a caller would. */
const sharedBy = new WeakMap<ResolveRun, ReturnType<typeof resolveRunStateOf>>();
function stateFor(run: ResolveRun): ReturnType<typeof resolveRunStateOf> {
  const held = sharedBy.get(run) ?? resolveRunStateOf(run, syntheticPathsOf(ts.internals, run.tree.facts.foldsCase).leavesRoot);
  sharedBy.set(run, held);
  return held;
}
const resolveAnswersOf = (run: ResolveRun, subject: string): ReturnType<typeof answersOver> => answersOver(run, subject, stateFor(run));
const resolveHandleOf = (run: ResolveRun, subject: string, facade: TsFacade, answers: Parameters<typeof handleOver>[3]): ReturnType<typeof handleOver> => handleOver(run, subject, facade, answers, stateFor(run));

describe('resolveTreeAnswers', () => {
  let answers: ReturnType<typeof resolveTreeAnswers>;
  beforeAll(() => {
    answers = resolveTreeAnswers(runOf(fakeReads(TEXTS)).tree, outputMap({ ...B_OUTPUTS, '../out/x.js': ['packages/a/src/x.ts'] }), syntheticPathsOf(ts.internals, false).leavesRoot);
  });

  it('holds an in-root output key as a file and every directory above it', () => {
    expect(answers.fileExists('packages/b/dist/index.d.ts')).toBe(true);
    expect(answers.fileExists('packages/b/dist/other.d.ts')).toBe(false);
    expect(answers.directoryExists('packages/b/dist')).toBe(true);
    expect(answers.directoryExists('packages/a/dist')).toBe(false);
  });

  it('drops an output key outside the root', () => {
    expect(answers.directoryExists('..')).toBe(false);
  });
});

describe('outputPlacesOf', () => {
  it('names outDir, declarationDir and an outFile bundle with its declaration; noEmit has none', () => {
    expect(outputPlacesOf({ outDir: 'dist/', declarationDir: 'types' })).toEqual([{ kind: 'directory', path: 'dist' }, { kind: 'directory', path: 'types' }]);
    expect(outputPlacesOf({ outFile: 'out/all.js' })).toEqual([{ kind: 'file', path: 'out/all.js' }, { kind: 'file', path: 'out/all.d.ts' }]);
    // Only an extension TypeScript removes is removed: `app.bundle` has none, so its declaration is `app.bundle.d.ts`.
    expect(outputPlacesOf({ outFile: 'app.bundle' })).toEqual([{ kind: 'file', path: 'app.bundle' }, { kind: 'file', path: 'app.bundle.d.ts' }]);
    expect(outputPlacesOf({ outFile: 'out.v2/all' }).at(1)).toEqual({ kind: 'file', path: 'out.v2/all.d.ts' });
    expect(outputPlacesOf({ outFile: 'a.mjs' }).at(1)).toEqual({ kind: 'file', path: 'a.d.ts' });
    expect(outputPlacesOf({ outDir: 'dist', noEmit: true })).toEqual([]);
  });
});

describe('resolveAnswersOf', () => {
  it('answers each call from the run, root-relative', () => {
    const { answers } = resolveAnswersOf(runOf(fakeReads(TEXTS), { closure: [{ root: ROOT_ID, config: 'packages/a/tsconfig.json', member: 'packages/b/tsconfig.json', distance: 1 }, { root: ROOT_ID, config: 'packages/a/tsconfig.json', member: 'packages/a/tsconfig.json', distance: 0 }], documents: { 'packages/a/tsconfig.json': document('packages/a/tsconfig.json'), 'packages/b/tsconfig.json': document('packages/b/tsconfig.json', { options: { outDir: 'packages/b/dist' }, referenceOutputs: ['packages/b/src/index.ts'] }) } }), 'packages/a/tsconfig.json');
    expect(answers.output('packages/b/dist/index.d.ts')).toBe(JSON.stringify(['packages/b/src/index.ts']));
    expect(answers.output('packages/b/dist/nothing.js')).toBeNull();
    expect(answers.underOutput('packages/b/dist/index.d.ts')).toBe(true);
    expect(answers.underOutput('packages/b/src/index.ts')).toBe(false);
    expect(answers.member('@acme/b')).toBe('packages/b');
    expect(answers.member('left-pad')).toBeNull();
    expect(answers.linkVisible(`packages/a/src\0@acme/b`)).toBe(true);
    expect(answers.linkVisible(`packages/b/src\0@acme/a`)).toBe(false);
    expect(answers.referencedSource('packages/b/src/index.ts')).toBe(true);
    expect(answers.referencedSource('packages/a/src/x.ts')).toBe(false);
    expect(answers.config('packages/a/tsconfig.json')).toMatch(/^[\w-]+$/u);
    expect(answers.caseRule('')).toBe(false);
  });

  it('answers a new emitter of an existing output key with both sources', () => {
    const run = (sources: string[]): CallAnswerLike => resolveAnswersOf(runOf(fakeReads(TEXTS), { outputs: outputMap({ 'packages/b/dist/index.d.ts': sources }) }), 'packages/a/tsconfig.json').answers.output('packages/b/dist/index.d.ts');
    expect(run(['packages/b/src/index.ts', 'packages/b/src/index.tsx'])).not.toBe(run(['packages/b/src/index.ts']));
  });

  it('records the identity of the whole package.json: any edit moves the answer', async () => {
    const answerFor = async (text: string): Promise<unknown> => {
      const reads = fakeReads({ ...TEXTS, 'packages/b/package.json': text });
      const prepared = resolveAnswersOf(runOf(reads), 'packages/a/tsconfig.json');
      await prepared.prepare([{ kind: 'packageText', question: 'packages/b/package.json', answer: null }]);
      return prepared.answers.packageText('packages/b/package.json');
    };
    const base = await answerFor('{"name":"@acme/b","typesVersions":{"*":{"*":["a"]}},"other":1}');
    expect(await answerFor('{"name":"@acme/b","typesVersions":{"*":{"*":["b"]}},"other":1}')).not.toBe(base);
    expect(await answerFor('{"name":"@acme/b","typesVersions":{"*":{"*":["a"]}},"other":2}')).not.toBe(base);
  });

  it('prepares identities in one identify and reads no rows; an unprepared question is an error', async () => {
    const reads = fakeReads(TEXTS);
    const prepared = resolveAnswersOf(runOf(reads), 'packages/a/tsconfig.json');
    expect(() => prepared.answers.facts('packages/a/src/x.ts')).toThrow(/before it was prepared/u);
    await prepared.prepare([{ kind: 'facts', question: 'packages/a/src/x.ts', answer: null }, { kind: 'packageText', question: 'packages/a/package.json', answer: null }, { kind: 'fileExists', question: 'x', answer: true }]);
    expect(reads.counts).toEqual({ identify: 1, readData: 0, readTs: 0 });
    expect(prepared.answers.facts('packages/a/src/x.ts')).toBe('id:packages/a/src/x.ts:');
    expect(prepared.answers.facts('packages/a/data.json')).toBe('DATA_REQUEST_UNROUTED');
  });
});

type CallAnswerLike = string | boolean | null;

const EVERY_CALL: Readonly<Record<ResolveCall, true>> = {
  contentPath: true, fileExists: true, directoryExists: true, realpath: true, caseRule: true, packageText: true, facts: true,
  output: true, underOutput: true, member: true, linkVisible: true, config: true, referencedSource: true, builtin: true, tsVersion: true,
};

function handleOf(reads = fakeReads(TEXTS)): ReturnType<typeof resolveHandleOf> & { reads: Reads } {
  const run = runOf(reads);
  const made = resolveHandleOf(run, 'packages/a/tsconfig.json', ts, resolveAnswersOf(run, 'packages/a/tsconfig.json').answers);
  return { ...made, reads };
}

describe('the built-in and TypeScript-version answers', () => {
  it('answers a specifier by the running Node, and the version the run was given', () => {
    const { answers } = resolveAnswersOf(runOf(fakeReads(TEXTS)), 'packages/a/tsconfig.json');
    expect(answers.builtin('fs')).toBe(true);
    expect(answers.builtin('node:whatever')).toBe(true);
    expect(answers.builtin('left-pad')).toBe(false);
    expect(answers.tsVersion('')).toBe('6.0.3');
  });

  it('records the built-in answer of an unresolved import and the version, so a stored answer that differs is a changed call', () => {
    const { answers } = resolveAnswersOf(runOf(fakeReads(TEXTS)), 'packages/a/tsconfig.json');
    const { handle, recorded } = handleOf();
    expect(handle.isBuiltin('import', 'fs')).toBe(true);
    expect(handle.isBuiltin('import', 'left-pad')).toBe(false);
    // A reference directive imports no module, so no built-in is asked.
    expect(handle.isBuiltin('referencePath', 'fs')).toBe(false);
    const calls = recorded().calls;
    expect(calls.calls.filter((call) => call.kind === 'builtin')).toEqual([{ kind: 'builtin', question: 'fs', answer: true }, { kind: 'builtin', question: 'left-pad', answer: false }]);
    expect(calls.calls).toContainEqual({ kind: 'tsVersion', question: '', answer: '6.0.3' });
    expect(firstChangedCall(calls, answers)).toBeUndefined();
    const stale = { ...calls, calls: calls.calls.map((call) => (call.kind === 'builtin' && call.question === 'fs' ? { ...call, answer: false } : call)) };
    expect(firstChangedCall(stale, answers)).toEqual({ kind: 'builtin', question: 'fs', answer: false });
    const older = { ...calls, calls: calls.calls.map((call) => (call.kind === 'tsVersion' ? { ...call, answer: '5.9.0' } : call)) };
    expect(firstChangedCall(older, answers)?.kind).toBe('tsVersion');
  });
});

describe('resolveHandleOf', () => {
  it('records every ResolveCall member from one corpus of questions', async () => {
    const { handle, recorded } = handleOf();
    await handle.facts(['packages/a/src/x.ts']);
    const { host } = handle;
    host.fileExists('/vat/vat-root/packages/a/src/x.ts');
    host.directoryExists('/vat/vat-root/packages/b/dist');
    host.realpath('/vat/vat-root/packages/a/node_modules/@acme/b');
    host.readFile('/vat/vat-root/packages/b/package.json');
    handle.contentPath('/vat/vat-root/packages/a/src/x.ts');
    handle.outputSources('/vat/vat-root/packages/b/dist/index.d.ts');
    handle.isUnderOutput('/vat/vat-root/packages/b/dist/index.d.ts');
    handle.memberNamed('@acme/b');
    handle.linkVisible('packages/a/src', '@acme/b');
    handle.isReferencedSource('packages/b/src/index.ts');
    handle.isBuiltin('import', 'node:fs');
    const kinds = new Set(recorded().calls.calls.map((call) => call.kind));
    expect([...kinds].toSorted(compareCodeUnits)).toEqual(Object.keys(EVERY_CALL).toSorted(compareCodeUnits));
    expect(handle.host.useCaseSensitiveFileNames).toBe(true);
    expect(handle.host.getCurrentDirectory()).toBe('/vat/vat-root');
  });

  it('loads package.json texts together on the first facts call, never before, and a frontier is one read', async () => {
    const { handle, reads } = handleOf();
    expect(reads.counts).toEqual({ identify: 0, readData: 0, readTs: 0 });
    const found = await handle.facts(['packages/a/src/x.ts', 'packages/b/src/index.ts', 'packages/a/data.json']);
    expect(reads.counts.readData).toBe(1);
    expect(reads.counts.readTs).toBe(1);
    expect([...found.keys()]).toEqual(['packages/a/src/x.ts', 'packages/b/src/index.ts']);
    expect(handle.host.readFile('/vat/vat-root/packages/b/package.json')).toBe(TEXTS['packages/b/package.json']);
    await handle.facts(['packages/a/src/x.ts']);
    expect(reads.counts.readData).toBe(1);
    expect(reads.counts.readTs).toBe(1);
  });

  it('answers outside the root absent, as asked for realpath, and is never root-dependent for it', () => {
    const { handle, recorded } = handleOf();
    const { host } = handle;
    for (const outside of ['/node_modules', '/', '/package.json', '/node_modules/@types']) {
      expect(host.directoryExists(outside)).toBe(false);
      expect(host.realpath(outside)).toBe(outside);
    }
    expect(host.fileExists('D:/x/y.ts')).toBe(false);
    expect(recorded().calls.outside).toBe(true);
    // A question outside the fixed synthetic root is answered by rule, so it says nothing about the real root.
    expect(recorded().rootDependent).toEqual([]);
    expect(recorded().outsideAsked).toContain('D:/x/y.ts');
    expect(() => host.getDirectories('/vat/vat-root')).toThrow(/getDirectories/u);
  });

  it('keeps ancestor probes root-independent', () => {
    const { handle, recorded } = handleOf();
    handle.host.directoryExists('/node_modules');
    handle.host.fileExists('/package.json');
    expect(recorded().calls.outside).toBe(true);
    expect(recorded().rootDependent).toEqual([]);
  });

  it('names a package.json with no rows, in the order asked, and answers it absent', async () => {
    const reads = fakeReads(TEXTS);
    reads.absent.add('packages/b/package.json');
    const { handle } = handleOf(reads);
    await handle.facts(['packages/a/src/x.ts']);
    expect(handle.host.readFile('/vat/vat-root/packages/b/package.json')).toBeUndefined();
    expect(handle.host.readFile('/vat/vat-root/packages/a/package.json')).toBe(TEXTS['packages/a/package.json']);
    expect(handle.missedPackages()).toEqual(['packages/b/package.json']);
  });

  it('holds sticky root dependence in the order output, outside question, absolute in write', () => {
    const { handle, recorded } = handleOf();
    handle.dependsOnRoot('absolute-in-write');
    handle.dependsOnRoot('output');
    handle.dependsOnRoot('output');
    expect(recorded().rootDependent).toEqual(['output', 'absolute-in-write']);
  });

  it('refuses a subject with no document', () => {
    const run = runOf(fakeReads(TEXTS));
    expect(() => resolveHandleOf(run, 'nope/tsconfig.json', ts, resolveAnswersOf(run, 'nope/tsconfig.json').answers)).toThrow(/no document/u);
  });
});
