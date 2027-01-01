/**
 * The stored-against-cold differential's corpus: one small workspace in which every call kind of both
 * reduce steps has a subject that asks it, the edit that moves that kind's answer, and the runner
 * that holds a served run to a store-off one.
 *
 * - {@link FIXTURE}: the workspace, in memory (the data stage's own fixture shape, `/repo`).
 * - {@link CLASSES}: a record keyed by step and call kind over every member of `TsconfigCall` and
 *   `ResolveCall`, so a new kind without a class does not compile. A kind has one or more
 *   {@link EditCase}s, each one edit and the subjects it moves, by name, with the call kinds that moved.
 * - {@link mutate}: the ONLY way a case changes state no file edit can change alone (the links, the
 *   workspace's member names, the case rule, the document limits). Both arms of a case apply it: the
 *   served arm to the state its run builds, the store-off arm to the state its own run builds, through
 *   the seams of `stored-reduce-seam.ts`, so a mutation is never seen by one arm only.
 * - {@link runCase}: run served, run store-off, run each kind blanked, and hold them to each other.
 *
 * What the mutation classes prove: `realpath`, `linkVisible`, `member`, `caseRule` and `limits` change
 * state no file edit can change alone, so their store-off answer runs VAT's own code under the same
 * mutation and no compiler oracle can see them. They prove that serving equals recomputing for that
 * state, not that recomputing equals tsc; the file-edit classes, which the oracle covers, carry that.
 *
 * `caseRule` is the one class whose kind blanking is not run: flipping the case rule changes the
 * answer of every path call, so it cannot move alone. Its case asserts the recompute by name and rows
 * equal to store-off. The base rule is "folds case" (the mutation function owns it), so the case-only
 * rename classes need no other state and every class runs on every platform.
 */

import { readWorkCounters, type WorkCounter } from '@vibe-agent-toolkit/utils';
import semver from 'semver';
import { beforeAll, expect, vi } from 'vitest';

import { resolveParseLimits } from '../../src/parse-limits.js';
import { runDataStage } from '../../src/projection/data-stage.js';
import type { RootFacts } from '../../src/projection/root-answers.js';
import { dataRoutingFor, tsRoutingFor } from '../../src/projection/router.js';
import type { RowSetDemand } from '../../src/projection/row-set-instances.js';
import type { ReduceWrite } from '../../src/projection/store.js';
import type * as StoredReduce from '../../src/projection/stored-reduce.js';
import type { ResolveCall, TsconfigCall } from '../../src/projection/subject-handle.js';
import type * as TsImports from '../../src/projection/ts-imports.js';
import { declaredTsconfigsOf } from '../../src/projection/tsconfig-declared.js';
import { parseTsconfigs, type TsconfigJobAnswer, type TsconfigJobInput, type TsconfigTextLimits } from '../../src/projection/tsconfig-parse.js';
import * as WorkspaceLinks from '../../src/projection/workspace-links.js';
import type * as WorkspacePackages from '../../src/projection/workspace-packages.js';
import type { ProjectConfig } from '../../src/schemas/project-config.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../../src/schemas/projection-tsconfig.js';
import { testDecision } from '../../src/testing/test-content-key.js';
import { tsFacadeOver } from '../../src/ts-facade.js';
import { loadVendoredTypeScript, vendoredTypeScriptVersion } from '../../src/vendored-typescript.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';

import { rememberingExtractor, stageInput, staged } from './data-stage-fixture.js';
import { rootAt } from './run-root.js';
import { seamState, sequence } from './stored-reduce-seam.js';

// The three seams, installed by whoever imports this module first (vitest hoists these above the imports
// below, so no step module has been loaded unmocked). See `stored-reduce-seam.ts`.
vi.mock('../../src/projection/stored-reduce.js', async (importOriginal) => {
  const actual = await importOriginal<typeof StoredReduce>();
  const { reduceServing } = await import('./stored-reduce-seam.js');
  return { ...actual, serveReduce: reduceServing(actual.serveReduce as never) };
});
vi.mock('../../src/projection/workspace-links.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceLinks>();
  const { linksMutating } = await import('./stored-reduce-seam.js');
  return { ...actual, workspaceLinks: linksMutating(actual.workspaceLinks) };
});
vi.mock('../../src/projection/workspace-packages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspacePackages>();
  const { workspaceMutating } = await import('./stored-reduce-seam.js');
  return { ...actual, resolveWorkspace: workspaceMutating(actual.resolveWorkspace) };
});
vi.mock('../../src/projection/ts-imports.js', async (importOriginal) => {
  const actual = await importOriginal<typeof TsImports>();
  const { builtinMutating } = await import('./stored-reduce-seam.js');
  return { ...actual, isBuiltinSpecifier: builtinMutating(actual.isBuiltinSpecifier) };
});
vi.mock('../../src/vendored-typescript.js', async (importOriginal) => {
  const actual = await importOriginal<{ vendoredTypeScriptVersion: typeof vendoredTypeScriptVersion }>();
  const { versionMutating } = await import('./stored-reduce-seam.js');
  return { ...actual, vendoredTypeScriptVersion: versionMutating(actual.vendoredTypeScriptVersion) };
});

// ── The workspace ───────────────────────────────────────────────────────────

/** The root's files, by root-relative path. */
export type Files = Readonly<Record<string, string>>;

/** The one root every run is over. */
export const ROOT_ID = 'root-1';

/** @returns `value` as the pretty JSON text a fixture file holds */
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const NODENEXT = { module: 'nodenext', moduleResolution: 'nodenext' } as const;
const NO_EMIT = { ...NODENEXT, noEmit: true } as const;

/** Options of a config that emits declarations to `outDir` from `src`. */
const emitting = (outDir: string): Record<string, unknown> => ({ ...NODENEXT, outDir, rootDir: 'src', declaration: true });

/** The demanded configs: every one a member's `tsc -p` invokes. */
const DEMANDED = [
  'ta', 'ta/tsconfig.test.json', 'tb', 'tc', 'td', 'te', 'tf', 'tg', 'tk',
  'rcase', 'rfile', 'rdir', 'rout-app', 'emitter', 'rreal-app', 'rlink-app', 'rmember-app', 'rtv-app', 'rty-app', 'rex-app',
  'rfacts-app', 'rbuiltin-app', 'rcfg-app', 'emit-one', 'emit-two', 'rout-consumer', 'runder-app', 'runder-emit', 'rref-lib', 'rref-app',
].map((name) => (name.includes('/') ? `packages/${name}` : `packages/${name}/tsconfig.json`));

/** A member manifest. */
const manifest = (dir: string, name: string, fields: Readonly<Record<string, unknown>> = {}): readonly [string, string] => [`packages/${dir}/package.json`, json({ name, private: true, ...fields })];

/** A member's file. */
const file = (dir: string, path: string, text: string): readonly [string, string] => [`packages/${dir}/${path}`, text];

/** A member's `tsconfig.json`. */
const config = (dir: string, value: unknown, name = 'tsconfig.json'): readonly [string, string] => [`packages/${dir}/${name}`, json(value)];

/** A source file exporting one constant. */
const constant = (dir: string, path: string, name: string): readonly [string, string] => file(dir, path, `export const ${name} = 1;\n`);

/** A declaration file exporting one constant. */
const declaration = (dir: string, path: string, name: string): readonly [string, string] => file(dir, path, `export declare const ${name}: number;\n`);

/** What a member needs to import `names`: a dependency on each, linked by the workspace. */
const depends = (...names: readonly string[]): Record<string, unknown> => ({ dependencies: Object.fromEntries(names.map((name) => [name, 'workspace:*'])) });

/** Excludes that make one config's rebuilt text larger than any other config's (a comment would not survive the rebuild from rows). */
const PADDING = Array.from({ length: 40 }, (_, index) => `generated-output-directory-${String(index)}`);

/** The workspace: every member, and the one VAT config the routing reads. */
export const FIXTURE: Files = Object.freeze(Object.fromEntries([
  ['package.json', json({ name: 'root', private: true, packageManager: 'yarn@4.1.0', workspaces: ['packages/*'], scripts: { build: DEMANDED.map((path) => `tsc -p ${path}`).join(' && ') } })],
  // JSON is YAML: the runner reads this file as the project config, and a real `vat` run reads it too.
  ['vibe-agent-toolkit.config.yaml', json({ resources: { extractors: { data: { jsonc: ['packages/tc/cfg/tsconfig.shared'] }, ts: { exclude: [] } } } })],

  // tsconfig step: `text`. Two configs extend one base.
  manifest('ta', '@acme/ta'),
  config('ta', { compilerOptions: { ...NO_EMIT, allowJs: false } }, 'tsconfig.base.json'),
  config('ta', { extends: './tsconfig.base.json', include: ['src'] }),
  config('ta', { extends: './tsconfig.base.json', include: ['test'] }, 'tsconfig.test.json'),
  constant('ta', 'src/a.ts', 'a'),
  constant('ta', 'test/a.test.ts', 'at'),
  // `contentPath`: a config names a file by the spelling it has now.
  manifest('tb', '@acme/tb'),
  config('tb', { compilerOptions: NO_EMIT, files: ['src/Main.ts'] }),
  constant('tb', 'src/Main.ts', 'main'),
  // `fileExists`: `./cfg/tsconfig.shared` is asked as a file before `./cfg/tsconfig.shared.json`.
  manifest('tc', '@acme/tc'),
  config('tc', { extends: './cfg/tsconfig.shared', include: ['src'] }),
  config('tc', { compilerOptions: NO_EMIT }, 'cfg/tsconfig.shared.json'),
  constant('tc', 'src/c.ts', 'c'),
  // `directoryExists`: `gen` is probed and absent. `entries`: `src` gains a matched file.
  manifest('td', '@acme/td'),
  config('td', { compilerOptions: NO_EMIT, include: ['src', 'gen'] }),
  constant('td', 'src/d.ts', 'd'),
  manifest('te', '@acme/te'),
  config('te', { compilerOptions: NO_EMIT, include: ['src'] }),
  constant('te', 'src/e.ts', 'e'),
  // `realpath`: an `extends` through a link.
  manifest('tf', '@acme/tf', depends('@acme/cfg')),
  config('tf', { extends: '@acme/cfg/tsconfig.json', include: ['src'] }),
  constant('tf', 'src/f.ts', 'f'),
  manifest('cfg', '@acme/cfg'),
  config('cfg', { compilerOptions: NO_EMIT }),
  manifest('cfg2', '@acme/cfg2'),
  config('cfg2', { compilerOptions: NO_EMIT }),
  // `limits`: one config larger than the rest.
  manifest('tg', '@acme/tg'),
  config('tg', { compilerOptions: NO_EMIT, include: ['src'], exclude: PADDING }),
  constant('tg', 'src/g.ts', 'g'),
  // `caseRule`: a config spells its file in another case than git lists it.
  manifest('tk', '@acme/tk'),
  config('tk', { compilerOptions: NO_EMIT, files: ['src/KEY.ts'] }),
  constant('tk', 'src/key.ts', 'key'),

  // resolve step: `contentPath`.
  manifest('rcase', '@acme/rcase'),
  config('rcase', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rcase', 'src/index.ts', "import { helper } from './Helper.js';\nexport const value = helper;\n"),
  constant('rcase', 'src/Helper.ts', 'helper'),
  // `fileExists`: `./x.js` finds `x.d.ts` because `x.ts` is not there.
  manifest('rfile', '@acme/rfile'),
  config('rfile', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rfile', 'src/index.ts', "import { x } from './x.js';\nexport const value = x;\n"),
  declaration('rfile', 'src/x.d.ts', 'x'),
  // `directoryExists`: `./gen` is a directory import, probed and absent.
  manifest('rdir', '@acme/rdir'),
  config('rdir', { compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true }, files: ['src/index.ts'] }),
  file('rdir', 'src/index.ts', "import { g } from './gen';\nexport const value = g;\n"),
  // A directory a package's `types` names gains an output.
  manifest('outpkg', '@acme/outpkg', { types: './dist/index.d.ts' }),
  manifest('emitter', '@acme/emitter'),
  config('emitter', { compilerOptions: emitting('dist'), files: ['src/index.ts'] }),
  constant('emitter', 'src/index.ts', 'emitted'),
  manifest('rout-app', '@acme/rout-app', depends('@acme/outpkg')),
  config('rout-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rout-app', 'src/index.ts', "import { emitted } from '@acme/outpkg';\nexport const value = emitted;\n"),
  // `realpath`, `linkVisible`, `member`.
  manifest('dupe-a', '@acme/dupe-a', { types: './index.d.ts' }),
  declaration('dupe-a', 'index.d.ts', 'dupe'),
  manifest('dupe-b', '@acme/dupe-b', { types: './index.d.ts' }),
  declaration('dupe-b', 'index.d.ts', 'dupe'),
  manifest('rreal-app', '@acme/rreal-app', depends('@acme/dupe-a')),
  config('rreal-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rreal-app', 'src/index.ts', "import { dupe } from '@acme/dupe-a';\nexport const value = dupe;\n"),
  manifest('dep2', '@acme/dep2', { exports: { '.': './index.d.ts' } }),
  declaration('dep2', 'index.d.ts', 'z'),
  manifest('rlink-app', '@acme/rlink-app', depends('@acme/dep2')),
  config('rlink-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rlink-app', 'src/index.ts', "import { z } from '@acme/dep2/missing';\nexport const value = z;\n"),
  manifest('lonely', '@acme/lonely', { types: './index.d.ts' }),
  declaration('lonely', 'index.d.ts', 'l'),
  manifest('rmember-app', '@acme/rmember-app'),
  config('rmember-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rmember-app', 'src/index.ts', "import { l } from '@acme/lonely';\nexport const value = l;\n"),
  // `packageText`: three dependencies whose `package.json` decides where an import lands.
  manifest('tv', '@acme/tv', { typesVersions: { '*': { '*': ['types-a/*'] } } }),
  declaration('tv', 'types-a/feature.d.ts', 'fromA'),
  declaration('tv', 'types-b/feature.d.ts', 'fromB'),
  manifest('rtv-app', '@acme/rtv-app', depends('@acme/tv')),
  config('rtv-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rtv-app', 'src/index.ts', "import { fromA } from '@acme/tv/feature';\nexport const value = fromA;\n"),
  manifest('ty', '@acme/ty', { types: './a.d.ts' }),
  declaration('ty', 'a.d.ts', 'ty'),
  declaration('ty', 'b.d.ts', 'ty'),
  manifest('rty-app', '@acme/rty-app', depends('@acme/ty')),
  config('rty-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rty-app', 'src/index.ts', "import { ty } from '@acme/ty';\nexport const value = ty;\n"),
  manifest('ex', '@acme/ex', { exports: { '.': './a.d.ts' } }),
  declaration('ex', 'a.d.ts', 'ex'),
  declaration('ex', 'b.d.ts', 'ex'),
  manifest('rex-app', '@acme/rex-app', depends('@acme/ex')),
  config('rex-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rex-app', 'src/index.ts', "import { ex } from '@acme/ex';\nexport const value = ex;\n"),
  // `tsVersion`: a manifest declaring the major VAT answers with, so a vendored copy of another major makes a skew row.
  manifest('rts', '@acme/rts', { devDependencies: { typescript: `^${String(semver.major(vendoredTypeScriptVersion()))}.0.0` } }),
  // `builtin`: an import no file answers, which only the running Node can say is a built-in module.
  manifest('rbuiltin-app', '@acme/rbuiltin-app'),
  config('rbuiltin-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rbuiltin-app', 'src/index.ts', "import { readFileSync } from 'fs';\nexport const value = readFileSync;\n"),
  // `facts`: a reached file's imports, and its routing.
  manifest('rfacts-app', '@acme/rfacts-app'),
  config('rfacts-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rfacts-app', 'src/index.ts', "import { one } from './one.js';\nimport { two } from './two.js';\nexport const value = [one, two];\n"),
  constant('rfacts-app', 'src/one.ts', 'one'),
  constant('rfacts-app', 'src/two.ts', 'two'),
  constant('rfacts-app', 'src/three.ts', 'one'),
  // `config`: a `paths` alias.
  manifest('rcfg-app', '@acme/rcfg-app'),
  config('rcfg-app', { compilerOptions: { ...NO_EMIT, paths: { '@a/*': ['./src/a/*'] } }, files: ['src/index.ts'] }),
  file('rcfg-app', 'src/index.ts', "import { q } from '@a/q';\nexport const value = q;\n"),
  constant('rcfg-app', 'src/a/q.ts', 'q'),
  constant('rcfg-app', 'src/b/q.ts', 'q'),
  // `output`: two configs, one output.
  manifest('emit-one', '@acme/emit-one', { types: './dist/index.d.ts' }),
  config('emit-one', { compilerOptions: emitting('dist'), files: ['src/index.ts'] }),
  constant('emit-one', 'src/index.ts', 'one'),
  manifest('emit-two', '@acme/emit-two'),
  config('emit-two', { compilerOptions: emitting('dist-two'), files: ['src/index.ts'] }),
  constant('emit-two', 'src/index.ts', 'two'),
  manifest('rout-consumer', '@acme/rout-consumer', depends('@acme/emit-one')),
  config('rout-consumer', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('rout-consumer', 'src/index.ts', "import { one } from '@acme/emit-one';\nexport const value = one;\n"),
  // `underOutput`: a directory the subject's imports reach becomes another config's output.
  manifest('runder-app', '@acme/runder-app'),
  config('runder-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  file('runder-app', 'src/index.ts', "import { v } from '../lib/v.js';\nexport const value = v;\n"),
  constant('runder-app', 'lib/v.ts', 'v'),
  manifest('runder-emit', '@acme/runder-emit'),
  config('runder-emit', { compilerOptions: emitting('dist'), files: ['src/index.ts'] }),
  constant('runder-emit', 'src/index.ts', 'emit'),
  // `referencedSource`: a referenced config's include.
  manifest('rref-lib', '@acme/rref-lib'),
  config('rref-lib', { compilerOptions: { ...emitting('dist'), composite: true }, include: ['src'] }),
  constant('rref-lib', 'src/a.ts', 'a'),
  constant('rref-lib', 'src/b.ts', 'b'),
  manifest('rref-app', '@acme/rref-app'),
  config('rref-app', { compilerOptions: NO_EMIT, files: ['src/index.ts'], references: [{ path: '../rref-lib' }] }),
  file('rref-app', 'src/index.ts', "import { b } from '../../rref-lib/src/b.js';\nexport const value = b;\n"),
] as ReadonlyArray<readonly [string, string]>));

// ── State no file edit changes alone ────────────────────────────────────────

/** The case rule every run starts from: the disk folds case, so a case-only rename moves `contentPath` alone. */
export const BASE_FOLDS_CASE = true;

/** The document limits every run starts from. */
const DEFAULT_LIMITS = resolveParseLimits(undefined);
export const BASE_LIMITS: TsconfigTextLimits = {
  inputBytes: DEFAULT_LIMITS.inputBytes,
  outputRows: DEFAULT_LIMITS.outputRows,
  outputBytes: DEFAULT_LIMITS.outputBytes,
  outputDepth: DEFAULT_LIMITS.outputDepth,
};

/** One in-process mutation of the state a run builds its answers from. */
export type Mutation =
  | { readonly kind: 'foldsCase'; readonly folds: boolean }
  | { readonly kind: 'inputBytes'; readonly bytes: number }
  /** Point the link at `link` (a root-relative `<dir>/node_modules/<name>`) at another member's directory. */
  | { readonly kind: 'repoint'; readonly link: string; readonly target: string }
  /** Remove the link at `link`, leaving the member it pointed at. */
  | { readonly kind: 'unlink'; readonly link: string }
  /** Rename a workspace member in the workspace step's answer, keeping its directory and texts. */
  | { readonly kind: 'rename-member'; readonly from: string; readonly to: string }
  /** The vendored TypeScript says it is another version, as a dev checkout that changes the vendored copy would. */
  | { readonly kind: 'tsVersion'; readonly version: string }
  /** The running Node answers differently whether `specifier` is a built-in module. */
  | { readonly kind: 'builtin'; readonly specifier: string; readonly answer: boolean };

/** What a mutation may change: the root's facts, the document limits and the workspace step's answer. */
export interface MutableState {
  readonly facts: RootFacts;
  readonly limits: TsconfigTextLimits;
  readonly workspace: WorkspacePackages.WorkspaceAnswer | undefined;
  /** The vendored TypeScript version when mutated; none leaves the real one. */
  readonly tsVersion: string | undefined;
  /** The built-in answers a mutation overrides, by specifier. */
  readonly builtins: Readonly<Record<string, boolean>>;
}

/**
 * @returns The link table without or with a changed link; the empty table (the stand-in a caller that reads only the case rule or the limits passes) is left alone, and
 *   a mutation of a link a built table does not hold throws
 */
function linksUnder(table: WorkspaceLinks.WorkspaceLinkTable, mutation: Mutation): WorkspaceLinks.WorkspaceLinkTable {
  if (Object.keys(table.links).length === 0) return table;
  if (mutation.kind === 'unlink') {
    const { [mutation.link]: removed, ...kept } = table.links;
    if (removed === undefined) throw new Error(`no link at ${mutation.link}`);
    return { ...table, links: kept };
  }
  if (mutation.kind === 'repoint') {
    const link = table.links[mutation.link];
    if (link === undefined) throw new Error(`no link at ${mutation.link} among ${Object.keys(table.links).join(', ')}`);
    return { ...table, links: { ...table.links, [mutation.link]: { ...link, target: mutation.target } } };
  }
  return table;
}

/**
 * The ONLY way a case changes state no file edit can change alone. Pure; both arms call it.
 *
 * @param state - The state a run built
 * @param mutation - The case's mutation, or none
 * @returns The state under the mutation
 */
export function mutate(state: MutableState, mutation: Mutation | undefined): MutableState {
  if (mutation === undefined) return state;
  switch (mutation.kind) {
    case 'foldsCase': return { ...state, facts: { ...state.facts, foldsCase: mutation.folds } };
    case 'inputBytes': return { ...state, limits: { ...state.limits, inputBytes: mutation.bytes } };
    case 'repoint':
    case 'unlink': return { ...state, facts: { ...state.facts, links: linksUnder(state.facts.links, mutation) } };
    case 'rename-member': {
      const { workspace } = state;
      if (workspace?.outcome !== 'rows') return state;
      const packages = workspace.packages.map((row) => (row.name === mutation.from ? { ...row, name: mutation.to } : row));
      return { ...state, workspace: { ...workspace, packages } };
    }
    case 'tsVersion': return { ...state, tsVersion: mutation.version };
    case 'builtin': return { ...state, builtins: { ...state.builtins, [mutation.specifier]: mutation.answer } };
  }
}

/** The state a run starts from, before a mutation. */
const BASE_STATE: MutableState = { facts: { listing: [], links: WorkspaceLinks.NO_WORKSPACE_LINKS, foldsCase: BASE_FOLDS_CASE }, limits: BASE_LIMITS, workspace: undefined, tsVersion: undefined, builtins: {} };

// ── The classes ─────────────────────────────────────────────────────────────

/** Which steps a case runs. The resolve step needs the tsconfig step, so it runs both and publishes both. */
export type CaseDemand = 'tsconfig' | 'both';

/** The two steps. */
export type StepName = 'tsconfig' | 'tsResolve';

/** One edit of a kind, and what it must move. */
export interface EditCase {
  readonly name: string;
  readonly demand: CaseDemand;
  /** The file edit, or none for a case that only mutates. */
  readonly edit?: (files: Files) => Files;
  readonly mutation?: Mutation;
  /**
   * Every subject the edit makes the step recompute as `changed`, by step and config path, with the call
   * kinds whose answer moved for it. A subject not named here must be served.
   */
  readonly changed: Readonly<Partial<Record<StepName, Readonly<Record<string, readonly string[]>>>>>;
  /** Text the served rows must hold: what a defective answer loses from the cold run and the served run alike, so equality cannot see it. */
  readonly rowsContain?: readonly string[];
  /**
   * Why no compiler oracle judges this case's rows: `refuses`, the edit makes the real `vat` refuse the step (the
   * in-process run holds the refusal equal); `programMembership`, the rows agree with the compiler's but the
   * compiler's program holds a file under another config's output directory that the relation's program files omit.
   */
  readonly oracle?: 'refuses' | 'programMembership';
  /**
   * `none` for a case whose kind cannot be blanked on its own (`caseRule`: it changes every path call's
   * answer) or never reports a change (`config`: the subject's anchor moves first, see its class).
   */
  readonly blank?: 'none';
}

/** A step's call kind and its edits. */
export interface EditClass<Kind extends string> {
  readonly kind: Kind;
  readonly cases: readonly [EditCase, ...EditCase[]];
}

/** @returns The files with `path` set to `text` */
export const put = (files: Files, path: string, text: string): Files => ({ ...files, [path]: text });

/** @returns The files without `path` */
export function drop(files: Files, path: string): Files {
  const { [path]: removed, ...kept } = files;
  if (removed === undefined) throw new Error(`no file ${path}`);
  return kept;
}

/** @returns The files with `from` renamed to `to` (what `git mv` records) */
export function move(files: Files, from: string, to: string): Files {
  const text = files[from];
  if (text === undefined) throw new Error(`no file ${from}`);
  return put(drop(files, from), to, text);
}

/** @returns The files with the JSON at `path` changed by `change` (which edits a parsed copy) */
export function patchJson(files: Files, path: string, change: (value: any) => void): Files {
  const text = files[path];
  if (text === undefined) throw new Error(`no file ${path}`);
  const value = JSON.parse(text) as Record<string, any>;
  change(value);
  return put(files, path, json(value));
}

/** @returns The files with one replacement made in `path`'s text, which must hold it */
export function replace(files: Files, path: string, from: string, to: string): Files {
  const text = files[path];
  if (!text?.includes(from)) throw new Error(`${path} does not hold ${from}`);
  return put(files, path, text.replace(from, to));
}

// ── The classes ─────────────────────────────────────────────────────────────

/** Every demanded config with the same moved kinds. */
const everySubject = (kinds: readonly string[], extra: Readonly<Record<string, readonly string[]>> = {}): Record<string, readonly string[]> => ({ ...Object.fromEntries(DEMANDED.map((path) => [path, kinds])), ...extra });

/** The recompute of a config whose own text changed: its anchor finds no stored answer, so no call is replayed. */
const ABSENT_KIND = ['absent'] as const;

/** Flip the case rule from the base (folds) to a case-sensitive disk. */
const CASE_SENSITIVE: Mutation = { kind: 'foldsCase', folds: false };

/** One package's `package.json`, edited. */
const editManifest = (dir: string, change: (value: any) => void) => (files: Files): Files => patchJson(files, `packages/${dir}/package.json`, change);

/** One member's `tsconfig.json`, edited. */
const editConfig = (dir: string, change: (value: any) => void) => (files: Files): Files => patchJson(files, `packages/${dir}/tsconfig.json`, change);

/** The one `tsVersion` case both steps' classes hold: the mutation moves every subject of both steps. */
const OTHER_TS_VERSION: EditCase = {
  name: 'the vendored TypeScript is another version: every config recomputes',
  demand: 'both',
  mutation: { kind: 'tsVersion', version: '0.0.0-other' },
  blank: 'none',
  changed: { tsconfig: everySubject(['tsVersion']), tsResolve: everySubject(['tsVersion']) },
};

/**
 * Every call kind of both steps, one class each, so a new kind with no class does not compile.
 *
 * Findings against the plan, held by these cases rather than hidden by them:
 * - A repoint (`realpath`) also moves `contentPath`, and an unlink (`linkVisible`) also moves `contentPath`,
 *   `directoryExists` and `fileExists`: a path through a link is answered as the member's own path. The
 *   cases name every kind that moves, and the runner shows each of them catches the edit alone.
 * - The first file of a probed directory (`directoryExists`) also moves that directory's `entries`: an
 *   `include` asks both.
 * - `config` never reports a change: the subject's anchor is the same digest, so an edit of its config
 *   finds no candidate (`absent`) before any call is replayed.
 */
export const CLASSES = {
  tsconfig: {
    text: { kind: 'text', cases: [{
      name: 'a base config edited; the configs that extend it recompute',
      demand: 'tsconfig',
      edit: (files) => patchJson(files, 'packages/ta/tsconfig.base.json', (value) => { value.compilerOptions.allowJs = true; }),
      changed: { tsconfig: { 'packages/ta/tsconfig.json': ['text'], 'packages/ta/tsconfig.test.json': ['text'] } },
    }] },
    contentPath: { kind: 'contentPath', cases: [{
      name: 'an included file renamed in case only',
      demand: 'tsconfig',
      edit: (files) => move(files, 'packages/tb/src/Main.ts', 'packages/tb/src/main.ts'),
      changed: { tsconfig: { 'packages/tb/tsconfig.json': ['contentPath'] } },
    }] },
    fileExists: { kind: 'fileExists', cases: [{
      name: 'a file `tsconfig.shared` appears beside `tsconfig.shared.json`, which `extends` asked for second',
      demand: 'tsconfig',
      edit: (files) => put(files, 'packages/tc/cfg/tsconfig.shared', json({ compilerOptions: { noEmit: true, allowJs: true } })),
      changed: { tsconfig: { 'packages/tc/tsconfig.json': ['fileExists'] } },
    }] },
    directoryExists: { kind: 'directoryExists', cases: [{
      name: 'the first file of a probed, absent directory',
      demand: 'tsconfig',
      edit: (files) => put(files, 'packages/td/gen/g.ts', 'export const g = 1;\n'),
      changed: { tsconfig: { 'packages/td/tsconfig.json': ['directoryExists', 'entries'] } },
    }] },
    entries: { kind: 'entries', cases: [{
      name: 'a file an include matches',
      demand: 'tsconfig',
      edit: (files) => put(files, 'packages/te/src/b.ts', 'export const b = 1;\n'),
      changed: { tsconfig: { 'packages/te/tsconfig.json': ['entries'] } },
    }] },
    realpath: { kind: 'realpath', cases: [{
      name: 'a link an `extends` passes through repointed at another member',
      demand: 'tsconfig',
      mutation: { kind: 'repoint', link: 'packages/tf/node_modules/@acme/cfg', target: 'packages/cfg2' },
      changed: { tsconfig: { 'packages/tf/tsconfig.json': ['contentPath', 'realpath'] } },
    }] },
    limits: { kind: 'limits', cases: [{
      name: 'an input limit below one config\'s size: that config is a defect, every subject recomputes',
      demand: 'tsconfig',
      mutation: { kind: 'inputBytes', bytes: 512 },
      changed: { tsconfig: everySubject(['limits']) },
    }] },
    // No subject's rows depend on the version in this corpus (the skew row is made per run, outside every
    // subject), so a stale `tsVersion` is invisible in the rows by construction and the kind cannot be
    // blanked. The case runs both steps for the skew row, which makes the rows move, and holds that every
    // subject recomputes on `tsVersion` alone and that served rows equal store-off.
    // `projection-tsconfig-parse.test.ts` and `ts-resolve-answers.test.ts` hold that the kind is recorded.
    tsVersion: { kind: 'tsVersion', cases: [OTHER_TS_VERSION] },
    caseRule: { kind: 'caseRule', cases: [{
      name: 'the disk stops folding case',
      demand: 'tsconfig',
      mutation: CASE_SENSITIVE,
      blank: 'none',
      changed: { tsconfig: everySubject(['caseRule'], { 'packages/tk/tsconfig.json': ['caseRule', 'contentPath'] }) },
    }] },
  },
  tsResolve: {
    contentPath: { kind: 'contentPath', cases: [{
      name: 'a resolved file renamed in case only',
      demand: 'both',
      edit: (files) => move(files, 'packages/rcase/src/Helper.ts', 'packages/rcase/src/helper.ts'),
      changed: { tsResolve: { 'packages/rcase/tsconfig.json': ['contentPath', 'facts'] } },
    }] },
    fileExists: { kind: 'fileExists', cases: [{
      name: '`x.ts` appears beside the `x.d.ts` an import resolved to, outside every include',
      demand: 'both',
      edit: (files) => put(files, 'packages/rfile/src/x.ts', 'export const x = 1;\n'),
      changed: { tsResolve: { 'packages/rfile/tsconfig.json': ['fileExists'] } },
    }] },
    directoryExists: { kind: 'directoryExists', cases: [
      {
        name: 'a probed directory no config includes appears',
        demand: 'both',
        edit: (files) => put(files, 'packages/rdir/src/gen/index.ts', 'export const g = 1;\n'),
        changed: { tsResolve: { 'packages/rdir/tsconfig.json': ['directoryExists'] } },
      },
      {
        name: 'another config\'s outDir moves to the directory a package\'s `types` points at, which the walk probed as absent',
        demand: 'both',
        edit: editConfig('emitter', (value) => { value.compilerOptions.outDir = '../outpkg/dist'; }),
        changed: { tsconfig: { 'packages/emitter/tsconfig.json': ABSENT_KIND }, tsResolve: { 'packages/emitter/tsconfig.json': ABSENT_KIND, 'packages/rout-app/tsconfig.json': ['directoryExists'] } },
      },
    ] },
    caseRule: { kind: 'caseRule', cases: [{
      name: 'the disk stops folding case',
      demand: 'both',
      mutation: CASE_SENSITIVE,
      blank: 'none',
      changed: { tsconfig: everySubject(['caseRule'], { 'packages/tk/tsconfig.json': ['caseRule', 'contentPath'] }), tsResolve: everySubject(['caseRule'], { 'packages/tk/tsconfig.json': ABSENT_KIND }) },
    }] },
    realpath: { kind: 'realpath', cases: [{
      name: 'a link repointed at another member',
      demand: 'both',
      mutation: { kind: 'repoint', link: 'packages/rreal-app/node_modules/@acme/dupe-a', target: 'packages/dupe-b' },
      changed: { tsResolve: { 'packages/rreal-app/tsconfig.json': ['contentPath', 'realpath'] } },
    }] },
    linkVisible: { kind: 'linkVisible', cases: [{
      name: 'the importing member\'s link to a dependency removed, the member left',
      demand: 'both',
      mutation: { kind: 'unlink', link: 'packages/rlink-app/node_modules/@acme/dep2' },
      changed: { tsResolve: { 'packages/rlink-app/tsconfig.json': ['contentPath', 'directoryExists', 'fileExists', 'linkVisible'] } },
    }] },
    member: { kind: 'member', cases: [{
      name: 'a member renamed, its directory and texts kept',
      demand: 'both',
      mutation: { kind: 'rename-member', from: '@acme/lonely', to: '@acme/lonely-renamed' },
      changed: { tsResolve: { 'packages/rmember-app/tsconfig.json': ['member'] } },
    }] },
    packageText: { kind: 'packageText', cases: [
      { name: '`typesVersions` changed', demand: 'both', edit: editManifest('tv', (value) => { value.typesVersions['*']['*'] = ['types-b/*']; }), changed: { tsResolve: { 'packages/rtv-app/tsconfig.json': ['packageText'] } } },
      { name: '`types` changed', demand: 'both', edit: editManifest('ty', (value) => { value.types = './b.d.ts'; }), changed: { tsResolve: { 'packages/rty-app/tsconfig.json': ['packageText'] } } },
      { name: '`exports` changed', demand: 'both', edit: editManifest('ex', (value) => { value.exports['.'] = './b.d.ts'; }), changed: { tsResolve: { 'packages/rex-app/tsconfig.json': ['packageText'] } } },
    ] },
    facts: { kind: 'facts', cases: [
      { name: 'one import specifier changed', demand: 'both', edit: (files) => replace(files, 'packages/rfacts-app/src/index.ts', './one.js', './three.js'), changed: { tsResolve: { 'packages/rfacts-app/tsconfig.json': ['facts'] } } },
      {
        name: 'a reached file routed away',
        demand: 'both',
        oracle: 'refuses',
        edit: (files) => patchJson(files, 'vibe-agent-toolkit.config.yaml', (value) => { value.resources.extractors.ts.exclude = ['packages/rfacts-app/src/two.ts']; }),
        changed: { tsResolve: { 'packages/rfacts-app/tsconfig.json': ['facts'] } },
      },
    ] },
    output: { kind: 'output', cases: [{
      name: 'a second config emits an existing output',
      demand: 'both',
      edit: editConfig('emit-two', (value) => { value.compilerOptions.outDir = '../emit-one/dist'; }),
      rowsContain: ['TS_OUTPUT_REDIRECT_AMBIGUOUS'],
      changed: { tsconfig: { 'packages/emit-two/tsconfig.json': ABSENT_KIND }, tsResolve: { 'packages/emit-two/tsconfig.json': ABSENT_KIND, 'packages/rout-consumer/tsconfig.json': ['output'] } },
    }] },
    underOutput: { kind: 'underOutput', cases: [{
      name: 'another config\'s outDir moves over a directory the subject\'s imports reach',
      demand: 'both',
      oracle: 'programMembership',
      edit: editConfig('runder-emit', (value) => { value.compilerOptions.outDir = '../runder-app/lib'; }),
      changed: { tsconfig: { 'packages/runder-emit/tsconfig.json': ABSENT_KIND }, tsResolve: { 'packages/runder-emit/tsconfig.json': ABSENT_KIND, 'packages/runder-app/tsconfig.json': ['underOutput'] } },
    }] },
    referencedSource: { kind: 'referencedSource', cases: [{
      name: 'the referenced config\'s include drops a file the subject imports through the reference',
      demand: 'both',
      edit: editConfig('rref-lib', (value) => { value.include = ['src/a.ts']; }),
      changed: { tsconfig: { 'packages/rref-lib/tsconfig.json': ABSENT_KIND }, tsResolve: { 'packages/rref-lib/tsconfig.json': ABSENT_KIND, 'packages/rref-app/tsconfig.json': ['referencedSource'] } },
    }] },
    builtin: { kind: 'builtin', cases: [{
      name: 'the running Node stops calling an unresolved import a built-in module',
      demand: 'both',
      mutation: { kind: 'builtin', specifier: 'fs', answer: false },
      changed: { tsResolve: { 'packages/rbuiltin-app/tsconfig.json': ['builtin'] } },
    }] },
    tsVersion: { kind: 'tsVersion', cases: [OTHER_TS_VERSION] },
    config: { kind: 'config', cases: [{
      name: '`paths` changed: the subject\'s own config is its anchor, so it never replays a `config` call',
      demand: 'both',
      edit: editConfig('rcfg-app', (value) => { value.compilerOptions.paths['@a/*'] = ['./src/b/*']; }),
      blank: 'none',
      changed: { tsconfig: { 'packages/rcfg-app/tsconfig.json': ABSENT_KIND }, tsResolve: { 'packages/rcfg-app/tsconfig.json': ABSENT_KIND } },
    }] },
  },
} as const satisfies { readonly tsconfig: { readonly [K in TsconfigCall]: EditClass<K> }; readonly tsResolve: { readonly [K in ResolveCall]: EditClass<K> } };

// ── The corpus on a real disk ───────────────────────────────────────────────

/** The members only the tsconfig step's cases use. */
const TSCONFIG_SIDE = ['ta', 'tb', 'tc', 'td', 'te', 'tf', 'tg', 'tk', 'cfg', 'cfg2'];

/** @returns The member directory a root-relative path is under, or the empty string */
function memberOf(path: string): string {
  return /^packages\/([^/]+)\//.exec(path)?.[1] ?? '';
}

/** @returns The workspace without the members only the tsconfig step's cases use, its build script naming only what is left */
function resolveSideOf(files: Files): Files {
  const kept = Object.fromEntries(Object.entries(files).filter(([path]) => !TSCONFIG_SIDE.includes(memberOf(path))));
  const root = JSON.parse(kept['package.json'] ?? '{}') as { scripts: { build: string } };
  root.scripts.build = root.scripts.build.split(' && ').filter((script) => !TSCONFIG_SIDE.some((dir) => script.includes(`packages/${dir}/`))).join(' && ');
  return { ...kept, 'package.json': json(root) };
}

/**
 * The resolve side of the workspace, and the same with every resolve file-edit class applied at once:
 * what a compiler oracle can judge. The in-process mutations (links, member names, case rule, limits)
 * have no disk form, and the case-only rename is the host's to fold, so they are left out.
 *
 * @returns The files before and after the edits, and the names of the cases applied
 */
export function resolveSideEdited(): { readonly before: Files; readonly after: Files; readonly applied: readonly string[] } {
  const cases = Object.values(CLASSES.tsResolve as Readonly<Record<string, EditClass<string>>>).flatMap((each) => (each.kind === 'contentPath' ? [] : each.cases))
    .filter((each) => each.edit !== undefined && each.mutation === undefined && each.oracle === undefined);
  const edited = cases.reduce((files, each) => each.edit?.(files) ?? files, FIXTURE);
  return { before: resolveSideOf(FIXTURE), after: resolveSideOf(edited), applied: cases.map((each) => each.name) };
}

/** @returns The links an isolated install presents for `files`: one per declared dependency on a member, as link path to member directory */
export function installLinksOf(files: Files): Readonly<Record<string, string>> {
  const manifests = Object.entries(files).filter(([path]) => /^packages\/[^/]+\/package\.json$/.test(path)).map(([path, text]) => ({ dir: path.slice(0, -'/package.json'.length), value: JSON.parse(text) as { name?: string; dependencies?: Record<string, string> } }));
  const byName = new Map(manifests.map((each) => [each.value.name ?? '', each.dir]));
  return Object.fromEntries(manifests.flatMap((each) => Object.keys(each.value.dependencies ?? {}).flatMap((name) => {
    const target = byName.get(name);
    return target === undefined ? [] : [[`${each.dir}/node_modules/${name}`, target] as const];
  })));
}

// ── The runner ──────────────────────────────────────────────────────────────

/** TypeScript, loaded once for the file that imports this module. */
const typescript = await loadVendoredTypeScript();
const facade = tsFacadeOver(typescript);
/** One for every run: each is over nearly the same files. */
const EXTRACTOR = rememberingExtractor();

/** The demand of each {@link CaseDemand}. */
const DEMANDS: Readonly<Record<CaseDemand, RowSetDemand>> = {
  tsconfig: { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: false },
  both: { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: true },
};

/** A store double that keeps what it was asked to file, so a copy of it is a store holding the same answers. */
export class FilingStore extends FakeFactStore {
  /** Every answer filed, in order. */
  readonly filed: ReduceWrite[] = [];

  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    this.filed.push(...writes);
    return super.writeReduces(writes, held);
  }
}

/** @returns A new store holding `answers`, as a copy of the store that filed them */
export async function storeHolding(answers: readonly ReduceWrite[]): Promise<FilingStore> {
  const store = new FilingStore(WIDE_STORE_BUDGETS);
  await store.writeReduces(answers, []);
  return store;
}

/** One run's observable: the rows both steps published, each subject's outcome, and the call kinds that moved. */
export interface RunResult {
  readonly rows: Readonly<Record<StepName, unknown>>;
  readonly outcomes: Readonly<Record<StepName, Readonly<Record<string, string>>>>;
  readonly moved: Readonly<Record<string, readonly string[]>>;
  /** Each work counter the run moved, by name. */
  readonly counters: Readonly<Partial<Record<WorkCounter, number>>>;
}

/** What one run is made of. */
interface RunInput {
  readonly files: Files;
  readonly demand: CaseDemand;
  /** The store the run reads and files into; none is store off. */
  readonly store: FilingStore | undefined;
  readonly mutation?: Mutation | undefined;
  /** Where the root lives on this machine, as the stage is told; `/repo` unless the case relocates the tree. */
  readonly rootPath?: string;
  /** The directory the project config's `resources.typescript.configs` entries resolve from; the root path unless given. */
  readonly configDir?: string;
  readonly observe?: boolean;
  /** Replace this kind's answers of this step by the recorded ones. */
  readonly blank?: { readonly step: StepName; readonly kinds: readonly string[] } | undefined;
}

/** @returns The project config the fixture's `vibe-agent-toolkit.config.yaml` declares */
function projectConfigOf(files: Files): ProjectConfig {
  return JSON.parse(files['vibe-agent-toolkit.config.yaml'] ?? '{}') as ProjectConfig;
}

/** @returns The published rows of one step, or what refused it */
function publishedOf(answer: { readonly outcome: string; readonly rows?: unknown; readonly refusal?: { readonly code: string } } | undefined): unknown {
  if (answer === undefined) return null;
  return answer.outcome === 'rows' ? structuredClone(answer.rows) : { refused: answer.refusal?.code, message: (answer.refusal as { message?: string } | undefined)?.message };
}

/** @returns The counters that moved since `before`, by name */
function movedSince(before: Readonly<Record<WorkCounter, number>>): Partial<Record<WorkCounter, number>> {
  const after = readWorkCounters();
  const deltas = (Object.keys(after) as WorkCounter[]).map((name) => [name, after[name] - before[name]] as const);
  return Object.fromEntries(deltas.filter(([, delta]) => delta !== 0));
}

/**
 * The workspace with more members, demanded or not.
 *
 * @param extras - Files to add, by root-relative path
 * @param demanded - The configs of the extras a `tsc -p` invokes
 * @returns The files, with the root manifest's build script naming the extra configs too
 */
export function workspaceWith(extras: Files, demanded: readonly string[]): Files {
  const root = JSON.parse(FIXTURE['package.json'] ?? '{}') as { scripts: { build: string } };
  root.scripts.build = [root.scripts.build, ...demanded.map((path) => `tsc -p ${path}`)].join(' && ');
  return { ...FIXTURE, ...extras, 'package.json': json(root) };
}

/** The one root the data stage's fixture knows. */
const FIXTURE_ROOT_PATH = '/repo';

/** @returns The stage's input with its root living at `rootPath`: the roots say so, and the reader answers for the new location */
function relocated(input: Parameters<typeof runDataStage>[0], rootPath: string): Parameters<typeof runDataStage>[0] {
  if (rootPath === FIXTURE_ROOT_PATH) return input;
  const home = (absolute: string): string => (absolute.startsWith(`${rootPath}/`) ? `${FIXTURE_ROOT_PATH}${absolute.slice(rootPath.length)}` : absolute);
  return {
    ...input,
    projection: { ...input.projection, roots: input.projection.roots.map(({ id }) => rootAt(rootPath, { id })) },
    content: {
      placeOf: () => 'look',
      read: (entry) => input.content.read({ ...entry, absolutePath: home(entry.absolutePath) }),
      readUnkeyed: (file) => input.content.readUnkeyed(testDecision(home(file.path), file.parserKind, file.filedAs)),
    },
  };
}

/**
 * One run of the data stage over `files`, under the mutation, with the seams set for it and cleared after.
 *
 * @param input - The files, the demand, the store and the seams
 * @returns What the run published
 */
export async function runStage(input: RunInput): Promise<RunResult> {
  const mutated = mutate(BASE_STATE, input.mutation);
  const limitsOf = (state: MutableState): TsconfigTextLimits => state.limits;
  seamState.observe = input.observe === true;
  seamState.blank = input.blank === undefined ? undefined : { reduce: input.blank.step, kinds: input.blank.kinds };
  seamState.moved.clear();
  const countersBefore = readWorkCounters();
  seamState.version = mutated.tsVersion === undefined ? undefined : () => mutated.tsVersion as string;
  seamState.builtin = (specifier) => mutated.builtins[specifier];
  seamState.links = (table) => mutate({ ...BASE_STATE, facts: { ...BASE_STATE.facts, links: table } }, input.mutation).facts.links;
  seamState.workspace = (answer) => mutate({ ...BASE_STATE, workspace: answer }, input.mutation).workspace ?? answer;
  try {
    const paths = Object.keys(input.files);
    const realized = paths.map((path) => ({ path, text: input.files[path] ?? '' }));
    const limits = limitsOf(mutated);
    const config = projectConfigOf(input.files);
    const parse = (job: TsconfigJobInput): Promise<TsconfigJobAnswer> => Promise.resolve(parseTsconfigs(facade, { ...job, limits }));
    const configDir = input.configDir ?? input.rootPath ?? FIXTURE_ROOT_PATH;
    const built = stageInput(realized, {
      demand: DEMANDS[input.demand],
      ...(input.store === undefined ? {} : { store: input.store }),
      extractor: { ...EXTRACTOR, limits: resolveParseLimits({ inputBytes: limits.inputBytes }) },
      routing: dataRoutingFor(config),
      tsRouting: tsRoutingFor(config),
      tsconfig: {
        gitContent: paths.map((path) => ({ root: ROOT_ID, repository: '', path })),
        compilers: DEFAULT_TSCONFIG_COMPILERS,
        declaredConfigs: (roots) => declaredTsconfigsOf(config.resources?.typescript?.configs ?? [], configDir, roots),
        parse,
        foldsCase: () => mutated.facts.foldsCase,
      },
    });
    const result = staged(await runDataStage(relocated(built, input.rootPath ?? FIXTURE_ROOT_PATH)));
    return {
      rows: { tsconfig: publishedOf(result.tsconfig), tsResolve: publishedOf(result.tsResolve) },
      outcomes: { tsconfig: Object.fromEntries(result.reduces.tsconfig), tsResolve: Object.fromEntries(result.reduces.tsResolve) },
      moved: Object.fromEntries(seamState.moved),
      counters: movedSince(countersBefore),
    };
  } finally {
    seamState.observe = false;
    seamState.blank = undefined;
    seamState.links = undefined;
    seamState.workspace = undefined;
    seamState.version = undefined;
    seamState.builtin = undefined;
  }
}

// ── One case ────────────────────────────────────────────────────────────────

/** The prime: both steps over the unedited workspace, into a store, and what they published. */
export interface Primed {
  readonly filed: readonly ReduceWrite[];
  readonly before: RunResult;
}

/** @returns The prime of the unedited workspace */
export async function prime(): Promise<Primed> {
  const store = new FilingStore(WIDE_STORE_BUDGETS);
  const before = await runStage({ files: FIXTURE, demand: 'both', store });
  return { filed: [...store.filed], before };
}

/** @returns The steps a demand publishes */
function stepsOf(demand: CaseDemand): readonly StepName[] {
  return demand === 'both' ? ['tsconfig', 'tsResolve'] : ['tsconfig'];
}

/** The marker of a subject recomputed because it had no stored answer for its own config text. */
const ABSENT = 'absent';

/**
 * @returns Every subject a run recomputed, by step: with the call kinds that moved for it, or `absent`
 *   when its own config changed (the anchor then finds no candidate, so no call is replayed). A step
 *   that refused before it reported has no outcomes; what the observation saw move stands for them.
 */
function changedOf(result: RunResult, demand: CaseDemand): Record<StepName, Record<string, readonly string[]>> {
  const changed: Record<StepName, Record<string, readonly string[]>> = { tsconfig: {}, tsResolve: {} };
  for (const step of stepsOf(demand)) changed[step] = changedIn(result, step);
  return changed;
}

/** @returns One step's recomputed subjects: from its outcomes, or from what the observation saw move when it reported none */
function changedIn(result: RunResult, step: StepName): Record<string, readonly string[]> {
  const changed: Record<string, readonly string[]> = {};
  const sorted = (subject: string): string[] => [...result.moved[`${step}:${subject}`] ?? []].sort((left, right) => left.localeCompare(right));
  const outcomes = Object.entries(result.outcomes[step]);
  if (outcomes.length === 0) {
    for (const key of Object.keys(result.moved).filter((each) => each.startsWith(`${step}:`))) {
      const subject = key.slice(step.length + 1);
      if (sorted(subject).length > 0) changed[subject] = sorted(subject);
    }
    return changed;
  }
  for (const [name, outcome] of outcomes) {
    const subject = name.slice(`${ROOT_ID}:`.length);
    if (outcome === 'absent') changed[subject] = [ABSENT];
    else if (outcome !== 'served') changed[subject] = sorted(subject);
  }
  return changed;
}

/** What one case ran. */
export interface CaseRun {
  readonly changed: Readonly<Record<StepName, Readonly<Record<string, readonly string[]>>>>;
  readonly served: RunResult;
  readonly off: RunResult;
  /** The kinds that moved for the subjects the edit reached (not `absent`): what blanking acts on. */
  readonly moved: readonly string[];
  /** Every moved kind blanked at once: the stale answers a defective build would serve. */
  readonly stale: RunResult | undefined;
  /** For a case with several moved kinds, each kind left standing alone, the rest blanked. */
  readonly alone: Readonly<Record<string, RunResult>>;
}

/**
 * Run one case: the served run over a copy of the prime (observing which kinds moved), the store-off
 * run (computed once; the equality and every blanking reuse it), then the blanked runs, each over its
 * own copy of the prime taken before any served run wrote anything.
 *
 * @param primed - The prime
 * @param step - The step the case's class is of
 * @param edit - The case
 * @returns What it observed
 */
export async function runCase(primed: Primed, step: StepName, edit: EditCase): Promise<CaseRun> {
  const files = edit.edit?.(FIXTURE) ?? FIXTURE;
  const base = { files, demand: edit.demand, mutation: edit.mutation } as const;
  const copy = (): Promise<FilingStore> => storeHolding(primed.filed);
  const served = await runStage({ ...base, store: await copy(), observe: true });
  const off = await runStage({ ...base, store: undefined });
  const changed = changedOf(served, edit.demand);
  const moved = [...new Set(Object.values(changed[step]).flat().filter((kind) => kind !== ABSENT))].sort((left, right) => left.localeCompare(right));
  const blanking = edit.blank === 'none' || moved.length === 0;
  const stale = blanking ? undefined : await runStage({ ...base, store: await copy(), blank: { step, kinds: moved } });
  const standing = blanking || moved.length < 2 ? [] : moved;
  const aloneRuns = await sequence(standing, async (kind) => runStage({ ...base, store: await copy(), blank: { step, kinds: moved.filter((each) => each !== kind) } }));
  const alone: Record<string, RunResult> = Object.fromEntries(standing.map((kind, index) => [kind, aloneRuns[index] as RunResult]));
  return { changed, served, off, moved, stale, alone };
}

/** @returns The rows of a run as the steps of a demand published them */
export function publishedRows(result: RunResult, demand: CaseDemand): unknown {
  return Object.fromEntries(stepsOf(demand).map((step) => [step, result.rows[step]]));
}

/** @returns The subjects of a run a step reported `served` that the observation nonetheless saw a call move for */
export function servedButMoved(run: CaseRun, demand: CaseDemand): string[] {
  return stepsOf(demand).flatMap((step) => Object.entries(run.served.outcomes[step])
    .filter(([name, outcome]) => outcome === 'served' && (run.served.moved[`${step}:${name.slice(ROOT_ID.length + 1)}`]?.length ?? 0) > 0)
    .map(([name]) => `${step}:${name}`));
}

/**
 * Register one test per case of each named kind of a step: prime once, run the case, and hold it to
 * the plan's assertions. Rows differ from the rows before the edit (an edit that changes no row could
 * not make blanking fail); rows equal the store-off answer; the recomputed subjects are exactly those
 * the case names, with the kinds that moved; every moved kind, blanked together, serves stale rows that
 * differ from the store-off answer; and with several kinds moved, each left standing alone catches the
 * edit (its rows equal the store-off answer).
 *
 * @param step - The step
 * @param kinds - The call kinds of its classes to run
 */
export function casesOf(step: StepName, kinds: readonly string[]): Array<{ readonly title: string; readonly edit: EditCase }> {
  const classes = CLASSES[step] as Readonly<Record<string, EditClass<string>>>;
  return kinds.flatMap((kind) => (classes[kind]?.cases ?? []).map((edit) => ({ title: `${kind}: ${edit.name}`, edit })));
}

/**
 * Register, in the calling suite, the prime its cases share, and the check of one case against it.
 *
 * @param step - The step
 * @returns The check
 */
export function usePrime(step: StepName): (edit: EditCase) => Promise<void> {
  let primed: Primed | undefined;
  beforeAll(async () => {
    primed = await sharedPrime();
  });
  return async (edit) => {
    if (primed === undefined) throw new Error('the prime did not run');
    await checkCase(primed, step, edit);
  };
}

/** The one both-steps prime of this test file's module instance, built on first use and shared by every step. */
let sharedPrimed: Promise<Primed> | undefined;
function sharedPrime(): Promise<Primed> {
  sharedPrimed ??= prime();
  return sharedPrimed;
}

/**
 * Hold one case to the plan's assertions (see {@link casesOf}).
 *
 * @param primed - The prime
 * @param step - The step
 * @param edit - The case
 */
export async function checkCase(primed: Primed, step: StepName, edit: EditCase): Promise<void> {
  const run = await runCase(primed, step, edit);
  const rows = (result: RunResult): unknown => publishedRows(result, edit.demand);
  expect(rows(run.served), 'served rows equal the store-off answer').toStrictEqual(rows(run.off));
  for (const text of edit.rowsContain ?? []) expect(JSON.stringify(rows(run.served)), `served rows hold ${text}`).toContain(text);
  expect(rows(run.served), 'the edit changes the rows, so blanking has something to miss').not.toStrictEqual(rows(primed.before));
  expect(run.changed, 'the recomputed subjects, with the kinds that moved').toStrictEqual({ tsconfig: edit.changed.tsconfig ?? {}, tsResolve: edit.changed.tsResolve ?? {} });
  expect(servedButMoved(run, edit.demand), 'a subject served while a call of it moved').toStrictEqual([]);
  if (run.stale !== undefined) expect(rows(run.stale), `blanking ${run.moved.join(' + ')} serves stale rows`).not.toStrictEqual(rows(run.off));
  for (const [alone, result] of Object.entries(run.alone)) expect(rows(result), `${alone} alone catches the edit`).toStrictEqual(rows(run.off));
}
