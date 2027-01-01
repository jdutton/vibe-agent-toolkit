/**
 * Every stored-against-cold test that runs in memory over the stored-reduce corpus, in one file.
 *
 * The three parts below were three files. Each paid the vendored TypeScript import again (about 1.8 s)
 * for a few hundred milliseconds to a second and a half of tests, so they are one file: one import, and
 * the three together stay inside the 5 s integration file budget. The in-process seams and the corpus
 * are in ../helpers/stored-reduce-corpus.ts.
 *
 * - Part 1: one tree at several real roots sharing one store.
 * - Part 2: every call kind of both steps, one edit at a time.
 * - Part 3: a run served from the store against the same tree store-off, over generated tsconfig graphs.
 */

// First, before any module of src/: the corpus installs its `vi.mock` seams, which bind only the modules imported after it.
import '../helpers/stored-reduce-corpus.js';
import { compareCodeUnits, readWorkCounters, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { seededRandom } from '@vibe-agent-toolkit/utils/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import { rowSetDefectIssues } from '../../src/projection/data-stage.js';
import type { RowSetDemand } from '../../src/projection/row-set-instances.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../../src/schemas/projection-tsconfig.js';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { inProcessTsconfigParse, rememberingExtractor, stage, staged, type Realized } from '../helpers/data-stage-fixture.js';
import {
  CLASSES,
  FilingStore,
  casesOf,
  runStage,
  storeHolding,
  usePrime,
  workspaceWith,
  type Files,
  type Primed,
  type RunResult,
  type StepName,
} from '../helpers/stored-reduce-corpus.js';

// ====================================================================================================
// Part 1
//
// Stored against cold, one tree at two real roots sharing one store.
//
// The workspace is primed at a root named `alpha-root`, two directories deep. The same files are then
// run at roots of another name and another depth (one under a directory named `node_modules`), each
// over a copy of that prime. Every root must publish the rows its own store-off run publishes, and
// serve every subject that does not depend on where the root lives.
//
// Planted reds, each seen failing for the reason given, then reverted. A correct build is green because
// TypeScript sees only the synthetic root, so no answer, call or row holds the real one.
// - The recorder keeps an absolute realpath answer spelled with the real root (the answer is the real
//   root joined with the relative path). Observable: the served count of `served at another root`
//   drops, because the recorded answers differ between roots. Green: answers are root-relative.
// - A path that spells the real root's own location (`../alpha-root/...`) is answered as inside the
//   root. Observable: `re-entering import` is `resolved` at alpha-root and `unresolved` at the other
//   roots. Green: every question outside the synthetic root is answered absent by rule.
// - The real absolute path is passed to TypeScript. Observable: the tree under `node_modules/` publishes
//   other rows than the same tree elsewhere (TypeScript treats the root as inside a package folder).
//   Green: TypeScript is shown `/vat/vat-root` whatever the real path is.
//

const json = (value: unknown): string => JSON.stringify(value, null, 2);
const NO_EMIT = { module: 'nodenext', moduleResolution: 'nodenext', noEmit: true };

/** The members the roots do not agree on, each answering one question about where the root lives. */
const EXTRAS: Files = {
  // Imports a package nothing provides: not root-dependent.
  'packages/runinst/package.json': json({ name: '@acme/runinst', private: true }),
  'packages/runinst/tsconfig.json': json({ compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  'packages/runinst/src/index.ts': "import { nothing } from 'nothing-provides-this';\nexport const value = nothing;\n",
  // Climbs out of the root and back in by the first root's name.
  'packages/rreenter/package.json': json({ name: '@acme/rreenter', private: true }),
  'packages/rreenter/tsconfig.json': json({ compilerOptions: NO_EMIT, files: ['src/index.ts'] }),
  'packages/rreenter/src/index.ts': "import { own } from '../../../../alpha-root/packages/rreenter/src/own.js';\nexport const value = own;\n",
  'packages/rreenter/src/own.ts': 'export const own = 1;\n',
  // `${configDir}` in every spelling: substituted by TypeScript, relativized once.
  'packages/rconfigdir/package.json': json({ name: '@acme/rconfigdir', private: true }),
  'packages/rconfigdir/tsconfig.json': json({ compilerOptions: { ...NO_EMIT, paths: { '#c/*': ['${configDir}/src/lib/*'] } }, include: ['${configDir}/src'] }),
  'packages/rconfigdir/src/index.ts': "import { c } from '#c/c';\nexport const value = c;\n",
  'packages/rconfigdir/src/lib/c.ts': 'export const c = 1;\n',
};

/** An output outside the root: where it lives depends on where the root is. */
const OUTSIDE: Files = {
  'packages/rshared/package.json': json({ name: '@acme/rshared', private: true }),
  'packages/rshared/tsconfig.json': json({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', outDir: '../../../shared', rootDir: 'src', declaration: true }, files: ['src/index.ts'] }),
  'packages/rshared/src/index.ts': 'export const shared = 1;\n',
};

/** An output on another drive: absolute, so root-dependent whatever the root. */
const OTHER_DRIVE: Files = {
  'packages/rdrive/package.json': json({ name: '@acme/rdrive', private: true }),
  'packages/rdrive/tsconfig.json': json({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', outDir: 'D:/out', rootDir: 'src', declaration: true }, files: ['src/index.ts'] }),
  'packages/rdrive/src/index.ts': 'export const drive = 1;\n',
};

const ROOTS = ['/work/alpha-root', '/srv/build/agents/beta', '/work/node_modules/gamma', 'C:/work/alpha-root', 'D:/srv/beta'] as const;
const INDEPENDENT = ['packages/runinst/tsconfig.json', 'packages/rreenter/tsconfig.json', 'packages/rconfigdir/tsconfig.json'] as const;

/** @returns The subjects a run reported with `outcome`, by step */
function withOutcome(run: RunResult, step: 'tsconfig' | 'tsResolve', outcome: string): string[] {
  return Object.entries(run.outcomes[step]).filter(([, each]) => each === outcome).map(([name]) => name.slice('root-1:'.length)).sort(compareCodeUnits);
}

/** @returns The kinds a config's resolve rows reached, in row order */
function targetKindsOf(run: RunResult, config: string): string[] {
  const rows = run.rows.tsResolve as { targets?: Array<{ config: string; targetKind: string }> };
  return (rows.targets ?? []).filter((row) => row.config === config).map((row) => row.targetKind);
}

describe('one tree at every root', () => {
  const dependent = ['packages/rdrive/tsconfig.json', 'packages/rshared/tsconfig.json'];
  const files = workspaceWith({ ...EXTRAS, ...OUTSIDE, ...OTHER_DRIVE }, [...INDEPENDENT, ...dependent]);
  const runs = new Map<string, { served: RunResult; off: RunResult }>();

  beforeAll(async () => {
    const primed = await primeOver(files);
    for (const rootPath of ROOTS.slice(1)) {
      runs.set(rootPath, {
        served: await runStage({ files, demand: 'both', store: await storeHolding(primed.filed), rootPath }),
        off: await runStage({ files, demand: 'both', store: undefined, rootPath }),
      });
    }
    runs.set(ROOTS[0], { served: await runStage({ files, demand: 'both', store: await storeHolding(primed.filed), rootPath: ROOTS[0] }), off: primed.before });
  });

  it.each(ROOTS)('publishes the rows its own store-off run publishes at %s', (rootPath) => {
    const run = runs.get(rootPath);
    expect(run?.served.rows).toStrictEqual(run?.off.rows);
  });

  it.each(ROOTS)('publishes the same rows as the same tree at the first root: %s', (rootPath) => {
    expect(runs.get(rootPath)?.off.rows).toStrictEqual(runs.get(ROOTS[0])?.off.rows);
  });

  it.each(ROOTS.slice(1))('serves every subject that does not depend on the root, at %s', (rootPath) => {
    const run = runs.get(rootPath)?.served;
    if (run === undefined) throw new Error('run');
    for (const step of ['tsconfig', 'tsResolve'] as const) {
      expect(withOutcome(run, step, 'rootDependent'), `${step}: the subjects that depend on where the root is`).toStrictEqual(dependent);
      const recomputed = Object.entries(run.outcomes[step]).filter(([name, outcome]) => outcome !== 'served' && !dependent.includes(name.slice('root-1:'.length)));
      expect(recomputed, `${step}: nothing else recomputes`).toStrictEqual([]);
    }
  });

  it.each(ROOTS.slice(1))('names the reason each dependent subject recomputes: its output, at %s', (rootPath) => {
    const counters: Partial<Record<WorkCounter, number>> = runs.get(rootPath)?.served.counters ?? {};
    expect(counters['reduce.tsconfig.rootDependent.output']).toBe(dependent.length);
    expect(counters['reduce.tsResolve.rootDependent.output']).toBe(dependent.length);
    expect(counters['reduce.tsconfig.rootDependent.absoluteInWrite']).toBeUndefined();
  });

  it('answers a re-entering import `unresolved` at every root, a package nothing provides `external`, and `${configDir}` resolved', () => {
    for (const rootPath of ROOTS) {
      const run = runs.get(rootPath)?.served;
      if (run === undefined) throw new Error('run');
      expect(targetKindsOf(run, 'packages/rreenter/tsconfig.json'), rootPath).toStrictEqual(['unresolved']);
      expect(targetKindsOf(run, 'packages/runinst/tsconfig.json'), rootPath).toStrictEqual(['external']);
      expect(targetKindsOf(run, 'packages/rconfigdir/tsconfig.json'), rootPath).toStrictEqual(['file']);
    }
  });

  it.each(ROOTS)('publishes an output that leaves the root as `../shared`, and one on another drive as `D:/out`, at %s', (rootPath) => {
    const rows = (runs.get(rootPath)?.off.rows.tsconfig as { configs: Array<{ path: string; outDir: string }> }).configs;
    const outDirOf = (config: string): string | undefined => rows.find((row) => row.path === config)?.outDir;
    expect(outDirOf('packages/rshared/tsconfig.json')).toBe('../shared');
    expect(outDirOf('packages/rdrive/tsconfig.json')).toBe('D:/out');
  });
});

/** @returns A config that spells the real root's own location in a `paths` target, which the write scan must refuse to file */
function spellingRoot(rootPath: string): Files {
  return {
    'packages/rscan/package.json': json({ name: '@acme/rscan', private: true }),
    'packages/rscan/tsconfig.json': json({ compilerOptions: { ...NO_EMIT, paths: { '#r/*': [`${rootPath}/packages/rscan/src/*`] } }, files: ['src/index.ts'] }),
    'packages/rscan/src/index.ts': 'export const scan = 1;\n',
  };
}

// The scan compares texts, so a root is its spelling: one of each system's.
describe.each([ROOTS[0], 'C:/work/alpha-root'])('the write scan at %s', (rootPath) => {
  it('refuses to file a subject whose paths spell the real root, and reports it as absoluteInWrite', async () => {
    const files = workspaceWith(spellingRoot(rootPath), ['packages/rscan/tsconfig.json']);
    const store = new FilingStore(WIDE_STORE_BUDGETS);
    const run = await runStage({ files, demand: 'both', store, rootPath });
    expect(run.outcomes.tsconfig['root-1:packages/rscan/tsconfig.json']).toBe('rootDependent');
    expect(run.counters['reduce.tsconfig.rootDependent.absoluteInWrite']).toBe(1);
    expect(JSON.stringify(store.filed)).not.toContain('rscan');
  });
});

/** The prime of a workspace other than the corpus's own: one store over the first root. */
async function primeOver(files: Files): Promise<Primed> {
  const store = new FilingStore(WIDE_STORE_BUDGETS);
  const before = await runStage({ files, demand: 'both', store, rootPath: ROOTS[0] });
  return { filed: [...store.filed], before };
}


// ====================================================================================================
// Part 2
//
// Stored against cold, every call kind of both steps.
//
// One edit per case over a primed copy of the same in-memory workspace. Each case holds: the rows
// differ from the rows before the edit; the served rows equal the store-off rows; the recomputed
// subjects are exactly the named ones, with the call kinds that moved; every moved kind blanked
// together serves stale rows that differ from store-off (so the class could fail); and with several
// kinds moved, each left standing alone still catches the edit.
//
// One file runs every kind of `CLASSES[step]` (the kinds are read from the record, never listed
// here), so a new kind cannot go unrun. It is one file because each spec file pays the TypeScript
// import again (about 1.8 s) for a few hundred milliseconds of tests.
//
// The in-process seams and the corpus are in ../helpers/stored-reduce-corpus.ts.
//
// Planted reds, each seen failing for the reason given, then reverted:
// - The `output` answer lists the first emitter only. Observable: after the `output` case the served rows
//   lack `TS_OUTPUT_REDIRECT_AMBIGUOUS` (asserted by `rowsContain`, since a cold run under the same defect
//   lacks it too and equality cannot see it). A correct build stays green because the answer lists every
//   emitter, so adding one moves it.
// - The `packageText` answer is a projection of the manifest that omits the edited field (modelled as a
//   constant for the `typesVersions` member). Observable: after the `typesVersions` case the served rows keep
//   resolving to `types-a/` and differ from store-off. A correct build stays green because the answer is
//   the manifest's whole content identity.
// - The resolve subject reads `RootFacts.listing` directly for `fileExists` instead of asking the recorder.
//   Observable: after the `fileExists` case the served rows still resolve to `x.d.ts` and differ from store-off.
//   A correct build stays green because the call is recorded, so `x.ts` appearing moves it.
// - The replay answers `directoryExists` from the listing alone, not from the listing and the output map.
//   Observable: after the case where another config's outDir moves onto a probed directory the served rows
//   keep the stale `unresolved` and differ from store-off (other cases there also report `changed`, as collateral).
//   A correct build stays green because replay and compute answer from the same function.
//

describe.each(['tsconfig', 'tsResolve'] as const satisfies readonly StepName[])('stored against cold: the %s step', (step) => {
  const check = usePrime(step);
  it.each(casesOf(step, Object.keys(CLASSES[step])))('$title', async ({ edit }) => check(edit));
});


// ====================================================================================================
// Part 3
//
// Warm against cold, over generated tsconfig graphs.
//
// Review rounds kept finding single differences between a run served from the store and the same tree
// run store-off: the refusal named, the defects reported, the TypeScript version, the order. This is the
// one test for the class. A seeded generator draws a small graph (a few invoked configs and `references`
// chains up to depth 3, each config fine, unreadable, broken JSON, over the parse limit, refusing after
// the parse, or referencing a config that is not in git) and a store state (empty; primed then one
// edit; primed then several edits, one tree at a time). Each config also has a source file that imports other configs' sources relatively
// (readable, unreadable or deleted, with an edit that changes its text but no import), a `package.json`
// TypeScript reads (none, fine or unreadable) and sometimes an `extends` of an earlier config, so the resolve
// step meets a refusal of its own, and a mix of served and recomputed subjects, as well as the tsconfig step's.
// An edit moves each of these with some chance. The stage runs warm on that store and cold with
// the store off, over the final tree, and the two must be deeply equal in: each step's outcome, refusal
// (code, path, message), TypeScript version and rows, and the defects reported.
//
// A failure prints the seed and the case. Re-run one with `STORED_REDUCE_DIFFERENTIAL_SEED=<n>`, or widen
// the sweep with `STORED_REDUCE_DIFFERENTIAL_CASES=<n>`, which runs every one of the first n seeds.
//
// The depth-ordering case is also pinned by name, over every way `d` and `e` can be broken: `a` references
// `c`, `c` references `e`, `b` references `d`, and `a` or `b` is edited. A warm run that does not walk
// breadth first names `e` (two levels from `a`) where a cold run names `d` (one level from `b`).
//

const BOTH: RowSetDemand = { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: true };
const TSCONFIG_ONLY: RowSetDemand = { ...BOTH, tsResolve: false };
/** Each case runs under both demands: a tsconfig-only run reports defects only for the places it declared, so it sees an order difference BOTH hides. */
const DEMANDS: readonly RowSetDemand[] = [BOTH, TSCONFIG_ONLY];

/** The input cap: a config padded past it is over the parse limit; every other file is far under. */
const INPUT_BYTES = 1000;

const typescript = await loadVendoredTypeScript();
const EXTRACTOR = rememberingExtractor();

/** How a generated config reads. */
type State = 'fine' | 'brokenJson' | 'unreadable' | 'overLimit' | 'refusing' | 'missingReference';

/** How a config's source file (`x.ts`) and its `package.json` read. */
type SourceState = 'fine' | 'unreadable' | 'absent';
type PackageState = 'none' | 'fine' | 'unreadable';

/** One generated config: its place in the graph, how it reads, and the edit marks that change its text. */
interface Config {
  readonly name: string;
  readonly state: State;
  readonly references: readonly string[];
  readonly marked: boolean;
  /** How the config's `x.ts` reads: a source the resolve step cannot read refuses it, a deleted one is only unresolved. */
  readonly source: SourceState;
  /** An edit mark on `x.ts` that changes its text but no import, so a stored resolve answer still holds. */
  readonly sourceMarked: boolean;
  /** The configs whose `x.ts` this one's `x.ts` imports, relatively. */
  readonly imports: readonly string[];
  /** The earlier config this one `extends`; its options then come from that base. */
  readonly extendsName: string | undefined;
  /** The config directory's `package.json`, which resolution reads; the mark toggles its `type`. */
  readonly pkg: PackageState;
  readonly pkgMarked: boolean;
}

/** One generated case. */
interface Case {
  readonly seed: number;
  readonly invoked: readonly string[];
  readonly configs: readonly Config[];
  /** The trees to run warm, in order: the first primes the store; the last is compared with cold. Empty-store cases hold one. */
  readonly trees: readonly (readonly Config[])[];
}

/** A primed tree is mostly sound, so the store holds answers a later edit's breakage runs warm against: an order bug needs something served. */
const PRIMED_STATES: ReadonlyArray<readonly [State, number]> = [['fine', 85], ['brokenJson', 3], ['unreadable', 3], ['overLimit', 3], ['refusing', 3], ['missingReference', 3]];
/** An edit breaks a config more often than it heals one. */
const EDITED_STATES: ReadonlyArray<readonly [State, number]> = [['fine', 30], ['brokenJson', 15], ['unreadable', 14], ['overLimit', 14], ['refusing', 15], ['missingReference', 12]];

const PRIMED_SOURCES: ReadonlyArray<readonly [SourceState, number]> = [['fine', 92], ['unreadable', 4], ['absent', 4]];
const EDITED_SOURCES: ReadonlyArray<readonly [SourceState, number]> = [['fine', 45], ['unreadable', 35], ['absent', 20]];
const PACKAGES: ReadonlyArray<readonly [PackageState, number]> = [['none', 55], ['fine', 40], ['unreadable', 5]];

/** @returns One of `choices`, by weight */
function weighted<Choice>(random: () => number, choices: ReadonlyArray<readonly [Choice, number]>): Choice {
  let draw = random() * choices.reduce((sum, [, weight]) => sum + weight, 0);
  for (const [choice, weight] of choices) {
    draw -= weight;
    if (draw < 0) return choice;
  }
  throw new Error('no choice');
}

/** @returns `config` after one edit: always a mark on its tsconfig, and each other file of it moved with some chance, so a resolve answer is served after one kind of edit and recomputed after another */
function editedConfig(config: Config, index: number, names: readonly string[], random: () => number): Config {
  const redrawn = <Value>(current: Value, draw: () => Value, chance: number): Value => (random() < chance ? draw() : current);
  return {
    ...config,
    marked: !config.marked,
    state: random() < 0.3 ? config.state : weighted(random, EDITED_STATES),
    source: redrawn(config.source, () => weighted(random, EDITED_SOURCES), 0.5),
    sourceMarked: random() < 0.3 ? !config.sourceMarked : config.sourceMarked,
    imports: redrawn(config.imports, () => names.filter((other) => other !== config.name && random() < 0.4), 0.3),
    extendsName: redrawn(config.extendsName, () => (index > 0 && random() < 0.5 ? names[Math.floor(random() * index)] : undefined), 0.2),
    pkg: redrawn(config.pkg, () => weighted(random, PACKAGES), 0.15),
    pkgMarked: random() < 0.2 ? !config.pkgMarked : config.pkgMarked,
  };
}

/** @returns A config with nothing but its tsconfig: a readable `x.ts` that imports nothing, no base, no `package.json` */
function plain(name: string, state: State, references: readonly string[], marked: boolean): Config {
  return { name, state, references, marked, source: 'fine', sourceMarked: false, imports: [], extendsName: undefined, pkg: 'none', pkgMarked: false };
}

/** @returns The generated case for `seed` */
function generatedCase(seed: number): Case {
  const random = seededRandom(seed);
  const size = 3 + Math.floor(random() * 5);
  // Levels 0 to 3, so a chain of references is at most three deep; a config references only a deeper one.
  const levelOf = (index: number): number => Math.floor((index * 4) / size);
  const names = Array.from({ length: size }, (_, index) => `n${index}`);
  const importsOf = (name: string): string[] => names.filter((other) => other !== name && random() < 0.4);
  const extendsOf = (index: number): string | undefined => (index > 0 && random() < 0.15 ? names[Math.floor(random() * index)] : undefined);
  const configs: Config[] = names.map((name, index) => ({
    name,
    state: weighted(random, PRIMED_STATES),
    marked: false,
    references: names.filter((other, otherIndex) => levelOf(otherIndex) > levelOf(index) && random() < 0.4 && other !== name),
    source: weighted(random, PRIMED_SOURCES),
    sourceMarked: false,
    imports: importsOf(name),
    extendsName: extendsOf(index),
    pkg: weighted(random, PACKAGES),
    pkgMarked: false,
  }));
  const invoked = names.filter((_, index) => levelOf(index) === 0 || random() < 0.1);
  const kind = Math.floor(random() * 3);
  const trees: Array<readonly Config[]> = [configs];
  const steps = [0, 1, 2 + Math.floor(random() * 2)][kind] ?? 0;
  let current = configs;
  for (let step = 0; step < steps; step++) {
    const edits = kind === 1 ? 1 + Math.floor(random() * 2) : 1 + Math.floor(random() * 3);
    const picked = new Set(Array.from({ length: edits }, () => Math.floor(random() * size)));
    current = current.map((config, index) => (picked.has(index) ? editedConfig(config, index, names, random) : config));
    trees.push(current);
  }
  return { seed, invoked, configs, trees };
}

/** @returns The config's `x.ts` and `package.json`, as far as each exists */
function sourceFilesOf(config: Config): Realized[] {
  const files: Realized[] = [];
  const dir = config.name;
  if (config.source === 'unreadable') files.push({ path: `${dir}/x.ts`, state: 'unreadable' });
  if (config.source === 'fine') {
    const imports = config.imports.map((other) => `import '../${other}/x';\n`).join('');
    files.push({ path: `${dir}/x.ts`, text: `${imports}export const x = ${config.sourceMarked ? 2 : 1};\n` });
  }
  if (config.pkg === 'unreadable') files.push({ path: `${dir}/package.json`, state: 'unreadable' });
  if (config.pkg === 'fine') files.push({ path: `${dir}/package.json`, text: JSON.stringify({ name: `p-${dir}`, type: config.pkgMarked ? 'module' : 'commonjs' }) });
  return files;
}

/** @returns The files of one tree */
function filesOf(invoked: readonly string[], configs: readonly Config[]): Realized[] {
  const build = invoked.map((name) => `tsc -p ${name}/tsconfig.json`).join(' && ');
  const files: Realized[] = [{ path: 'package.json', text: JSON.stringify({ name: 'root', scripts: { build } }) }];
  for (const config of configs) {
    const dir = config.name;
    files.push(...sourceFilesOf(config));
    const references = [...config.references.map((other) => ({ path: `../${other}` })), ...(config.state === 'missingReference' ? [{ path: '../absent' }] : [])];
    // An extending config takes its strictness from its base, so an edit to the base reaches it.
    const options = config.extendsName === undefined
      ? { compilerOptions: { strict: config.marked } }
      : { extends: `../${config.extendsName}/tsconfig.json`, compilerOptions: { noEmit: config.marked } };
    switch (config.state) {
      case 'unreadable':
        files.push({ path: `${dir}/tsconfig.json`, state: 'unreadable' });
        break;
      case 'brokenJson':
        files.push({ path: `${dir}/tsconfig.json`, text: `{"files": [${' '.repeat(config.marked ? 3 : 0)}\n` });
        break;
      case 'refusing':
        files.push({ path: `${dir}/tsconfig.json`, text: `{"include": ["nothing/**"]${config.marked ? ', "compilerOptions": {"strict": true}' : ''}}\n` });
        break;
      case 'overLimit':
        files.push({ path: `${dir}/tsconfig.json`, text: `${JSON.stringify({ files: ['x.ts'], references, ...options })}${' '.repeat(INPUT_BYTES + 200)}\n` });
        break;
      case 'fine':
      case 'missingReference':
        files.push({ path: `${dir}/tsconfig.json`, text: `${JSON.stringify({ files: ['x.ts'], references, ...options })}\n` });
    }
  }
  return files;
}

/** @returns What one run published: every field the comparison holds equal */
async function observed(files: readonly Realized[], store: FakeFactStore | undefined, demand: RowSetDemand): Promise<unknown> {
  const result = staged(await stage(files, {
    demand,
    extractor: { ...EXTRACTOR, limits: { ...DEFAULT_PARSE_LIMITS, inputBytes: INPUT_BYTES } },
    ...(store === undefined ? {} : { store }),
    tsconfig: { gitContent: files.map((file) => ({ root: file.root ?? 'root-1', repository: '', path: file.path })), compilers: DEFAULT_TSCONFIG_COMPILERS, declaredConfigs: () => [], parse: inProcessTsconfigParse(typescript) },
  }));
  return { tsconfig: result.tsconfig, tsResolve: result.tsResolve, defects: rowSetDefectIssues(result.defects) };
}

/** What a run published, as far as {@link reachOf} reads it. */
interface Published {
  readonly tsconfig?: { readonly outcome: string; readonly refusal?: { readonly code: string } };
  readonly tsResolve?: { readonly outcome: string; readonly refusal?: { readonly code: string } };
}

/** @returns For each step that answered, its outcome and refusal code, and whether it served subjects, computed them, or both */
function reachOf(run: Published, before: ReturnType<typeof readWorkCounters>, after: ReturnType<typeof readWorkCounters>): string[] {
  return (['tsconfig', 'tsResolve'] as const).flatMap((step) => {
    const answer = run[step];
    if (answer === undefined) return [];
    const moved = (counter: WorkCounter): boolean => after[counter] > before[counter];
    const work = [moved(`reduce.${step}.subjectsServed`) ? 'served' : '', moved(`reduce.${step}.subjectsRecomputed`) ? 'computed' : ''];
    return [[step, answer.outcome, answer.refusal?.code ?? '', ...work].filter((part) => part !== '').join(' ')];
  });
}

/** @returns The case's warm runs (the store carried across its trees) and cold runs (store off, final tree), one of each per demand */
async function warmAndCold(testCase: Case, demands = DEMANDS): Promise<{ warm: unknown[]; cold: unknown[]; reach: string[] }> {
  const finalTree = testCase.trees.at(-1) ?? testCase.configs;
  const warm: unknown[] = [];
  const reach: string[] = [];
  const cold: unknown[] = [];
  for (const demand of demands) {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    let last: unknown;
    let before = readWorkCounters();
    for (const tree of testCase.trees) {
      before = readWorkCounters();
      last = await observed(filesOf(testCase.invoked, tree), store, demand);
    }
    warm.push(last);
    reach.push(...reachOf(last as Published, before, readWorkCounters()));
    cold.push(await observed(filesOf(testCase.invoked, finalTree), undefined, demand));
  }
  return { warm, cold, reach };
}

/** @returns A line saying what the case was */
function describeCase(testCase: Case): string {
  const show = (configs: readonly Config[]): string => configs.map((each) => `${each.name}:${each.state}${each.marked ? '*' : ''}->[${each.references.join(',')}]`).join(' ');
  return `seed ${testCase.seed}; invoked ${testCase.invoked.join(',')}; ${testCase.trees.map(show).join(' | then | ')}`;
}

/** @returns Where two values first differ, and what each holds there; empty when they agree. A key that holds `undefined` and an absent key are one answer, as in the published JSON. */
function firstDifference(warm: unknown, cold: unknown, at: string): string {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
  if (isObject(warm) && isObject(cold)) {
    for (const key of new Set([...Object.keys(warm), ...Object.keys(cold)])) {
      const found = firstDifference(warm[key], cold[key], `${at}.${key}`);
      if (found !== '') return found;
    }
    return '';
  }
  return Object.is(warm, cold) ? '' : `${at}: warm ${JSON.stringify(warm)?.slice(0, 200)} cold ${JSON.stringify(cold)?.slice(0, 200)}`;
}

/** @returns What a case exercises: its store state, and how each config's files moved in its last edit */
function traitsOf(testCase: Case): string[] {
  const last = testCase.trees.at(-1) ?? [];
  const before = testCase.trees.at(-2);
  if (before === undefined) return ['empty store', ...last.flatMap(({ state, source, pkg }) => [`cold ${state}`, `cold source ${source}`, `cold package ${pkg}`])];
  const textMoved = new Set(last.filter((config, index) => config.marked !== before[index]?.marked).map(({ name }) => name));
  return [`${String(Math.min(testCase.trees.length, 3))} trees`, ...last.flatMap((config, index) => {
    const was = before[index] ?? config;
    return [
      `${was.state} to ${config.state}`,
      `source ${was.source} to ${config.source}`,
      `package ${was.pkg} to ${config.pkg}`,
      ...(config.sourceMarked === was.sourceMarked ? [] : ['source text moved']),
      ...(config.pkgMarked === was.pkgMarked ? [] : ['package text moved']),
      ...(config.extendsName !== undefined && textMoved.has(config.extendsName) ? ['base edited'] : []),
      ...(config.references.some((name) => textMoved.has(name)) ? ['reference edited'] : []),
      ...(config.imports.some((name) => textMoved.has(name)) ? ['import edited'] : []),
    ];
  })];
}

/** The runs that both serve and compute, which an order or merge defect shows in: every way each step can end. */
const MIXED_RUNS = [
  'tsconfig rows served computed',
  'tsconfig refused TSCONFIG_PARSE_ERRORS served computed',
  'tsconfig refused DATA_PARSE_ERROR served computed',
  'tsconfig refused BLOB_UNREADABLE served computed',
  'tsResolve rows served computed',
  'tsResolve refused BLOB_UNREADABLE served computed',
];

/** How many cases must hold a trait before a case is run for something else. */
const CASES_PER_TRAIT = 4;

/** @returns The cases this sweep runs: of the seeds generated, each that holds a trait too few earlier ones do. Every trait any seed holds is run. */
function sweptCases(): Case[] {
  const pinned = process.env['STORED_REDUCE_DIFFERENTIAL_SEED'];
  if (pinned !== undefined) return [generatedCase(Number(pinned))];
  const every = process.env['STORED_REDUCE_DIFFERENTIAL_CASES'];
  const cases = Array.from({ length: Number(every ?? '300') }, (_, index) => generatedCase(1 + index));
  if (every !== undefined) return cases;
  const held = new Map<string, number>();
  return cases.filter((testCase) => {
    const traits = new Set(traitsOf(testCase));
    if ([...traits].every((trait) => (held.get(trait) ?? 0) >= CASES_PER_TRAIT)) return false;
    for (const trait of traits) held.set(trait, (held.get(trait) ?? 0) + 1);
    return true;
  });
}

describe('a run served from the store against the same tree store-off', () => {
  it('agrees in outcome, refusal, defects, TypeScript version and rows over generated tsconfig graphs', async () => {
    const failures: string[] = [];
    const reached = new Set<string>();
    /** Runs whose tsconfig step answered rows and whose resolve step refused: a refusal of the resolve step's own, not one it carries. */
    let resolveOwnRefusals = 0;
    for (const testCase of sweptCases()) {
      const { warm, cold, reach } = await warmAndCold(testCase);
      for (const each of reach) reached.add(each);
      resolveOwnRefusals += (warm as Published[]).filter((each) => each.tsconfig?.outcome === 'rows' && each.tsResolve?.outcome === 'refused').length;
      const found = firstDifference(warm, cold, '$');
      if (found !== '') failures.push(`${describeCase(testCase)}\n${found}`);
    }
    // Not vacuous: each step answers and refuses, by each code, in a run that served some subjects and
    // computed others, and the resolve step refuses on its own (an unreadable source or `package.json`).
    if (process.env['STORED_REDUCE_DIFFERENTIAL_SEED'] === undefined) {
      expect([...reached]).toEqual(expect.arrayContaining(MIXED_RUNS));
      expect(resolveOwnRefusals).toBeGreaterThan(0);
    }
    expect(failures).toEqual([]);
  });

  // `a` references `c`, `c` references `e`, `b` references `d`: `d` is one level from `b`, `e` two from `a`. Every way the
  // two can break in the edit, with either invoked config edited too. Red seen on the two-route step: warm named `e`, cold `d`.
  it('names the same refusal when a reaches e through c, b reaches d, and d and e are broken, whichever of a and b is edited', async () => {
    const broken: State[] = ['refusing', 'brokenJson', 'unreadable', 'overLimit'];
    const failures: string[] = [];
    for (const d of broken) for (const e of broken) for (const edited of ['a', 'b']) {
      const tree = (marked: boolean): Config[] => [
        plain('a', 'fine', ['c'], marked && edited === 'a'),
        plain('b', 'fine', ['d'], marked && edited === 'b'),
        plain('c', 'fine', ['e'], false),
        // `d` and `e` break in the edit, so the primed store holds the `a`, `c` chain the warm run serves.
        plain('d', marked ? d : 'fine', [], marked),
        plain('e', marked ? e : 'fine', [], marked),
      ];
      const testCase: Case = { seed: -1, invoked: ['a', 'b'], configs: tree(false), trees: [tree(false), tree(true)] };
      // Of the tsconfig step alone: it is the one that names these.
      const { warm, cold } = await warmAndCold(testCase, [TSCONFIG_ONLY]);
      const found = firstDifference(warm, cold, '$');
      if (found !== '') failures.push(`d ${d}, e ${e}, edited ${edited}: ${found}`);
    }
    expect(failures).toEqual([]);
  });

  // The resolve step's own refusal order. `a` and `b` both import `c`'s source, `d` is untouched: after the edit
  // makes that source (or a `package.json` it reads) unreadable, `a`, `b` and `c` are computed and refuse while `d` is
  // served. Red seen: a walk that reverses its order when it served anything names `c` where cold names `a`.
  it('names the same refusal when several computed subjects refuse over a served one', async () => {
    const failures: string[] = [];
    for (const broken of ['source', 'package'] as const) {
      const tree = (marked: boolean): Config[] => [
        { ...plain('a', 'fine', ['c'], false), imports: ['c'] },
        { ...plain('b', 'fine', [], false), imports: ['c'] },
        { ...plain('c', 'fine', [], false), source: marked && broken === 'source' ? 'unreadable' : 'fine', pkg: marked && broken === 'package' ? 'unreadable' : 'fine' },
        plain('d', 'fine', [], false),
      ];
      const testCase: Case = { seed: -1, invoked: ['a', 'b', 'd'], configs: tree(false), trees: [tree(false), tree(true)] };
      const { warm, cold } = await warmAndCold(testCase);
      const found = firstDifference(warm, cold, '$');
      if (found !== '') failures.push(`${broken}: ${found}`);
    }
    expect(failures).toEqual([]);
  });
});
