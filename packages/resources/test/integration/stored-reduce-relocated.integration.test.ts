/**
 * Stored against cold, one tree at two real roots sharing one store.
 *
 * The workspace is primed at a root named `alpha-root`, two directories deep. The same files are then
 * run at roots of another name and another depth (one under a directory named `node_modules`), each
 * over a copy of that prime. Every root must publish the rows its own store-off run publishes, and
 * serve every subject that does not depend on where the root lives.
 *
 * Planted reds, each seen failing for the reason given, then reverted. A correct build is green because
 * TypeScript sees only the synthetic root, so no answer, call or row holds the real one.
 * - The recorder keeps an absolute realpath answer spelled with the real root (the answer is the real
 *   root joined with the relative path). Observable: the served count of `served at another root`
 *   drops, because the recorded answers differ between roots. Green: answers are root-relative.
 * - A path that spells the real root's own location (`../alpha-root/...`) is answered as inside the
 *   root. Observable: `re-entering import` is `resolved` at alpha-root and `unresolved` at the other
 *   roots. Green: every question outside the synthetic root is answered absent by rule.
 * - The real absolute path is passed to TypeScript. Observable: the tree under `node_modules/` publishes
 *   other rows than the same tree elsewhere (TypeScript treats the root as inside a package folder).
 *   Green: TypeScript is shown `/vat/vat-root` whatever the real path is.
 */
import { compareCodeUnits, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { beforeAll, describe, expect, it } from 'vitest';

import { WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { FilingStore, runStage, storeHolding, workspaceWith, type Files, type Primed, type RunResult } from '../helpers/stored-reduce-corpus.js';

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

describe.each([
  { name: 'every subject independent of the root', files: workspaceWith(EXTRAS, INDEPENDENT), dependent: [] as string[] },
  { name: 'an output outside the root', files: workspaceWith({ ...EXTRAS, ...OUTSIDE }, [...INDEPENDENT, 'packages/rshared/tsconfig.json']), dependent: ['packages/rshared/tsconfig.json'] },
  { name: 'an output on another drive', files: workspaceWith({ ...EXTRAS, ...OTHER_DRIVE }, [...INDEPENDENT, 'packages/rdrive/tsconfig.json']), dependent: ['packages/rdrive/tsconfig.json'] },
])('one tree at three roots: $name', ({ files, dependent }) => {
  let primed: Primed;
  const runs = new Map<string, { served: RunResult; off: RunResult }>();

  beforeAll(async () => {
    primed = await primeOver(files);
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
    const expected = dependent.length === 0 ? undefined : dependent.length;
    expect(counters['reduce.tsconfig.rootDependent.output']).toBe(expected);
    expect(counters['reduce.tsResolve.rootDependent.output']).toBe(expected);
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
});

/** @returns A config that spells the real root's own location in a `paths` target, which the write scan must refuse to file */
function spellingRoot(rootPath: string): Files {
  return {
    'packages/rscan/package.json': json({ name: '@acme/rscan', private: true }),
    'packages/rscan/tsconfig.json': json({ compilerOptions: { ...NO_EMIT, paths: { '#r/*': [`${rootPath}/packages/rscan/src/*`] } }, files: ['src/index.ts'] }),
    'packages/rscan/src/index.ts': 'export const scan = 1;\n',
  };
}

describe.each(ROOTS)('the write scan at %s', (rootPath) => {
  it('refuses to file a subject whose paths spell the real root, and reports it as absoluteInWrite', async () => {
    const files = workspaceWith(spellingRoot(rootPath), ['packages/rscan/tsconfig.json']);
    const store = new FilingStore(WIDE_STORE_BUDGETS);
    const run = await runStage({ files, demand: 'both', store, rootPath });
    expect(run.outcomes.tsconfig['root-1:packages/rscan/tsconfig.json']).toBe('rootDependent');
    expect(run.counters['reduce.tsconfig.rootDependent.absoluteInWrite']).toBe(1);
    expect(JSON.stringify(store.filed)).not.toContain('rscan');
  });
});

describe('the published spelling of a path option that leaves the root', () => {
  it.each(ROOTS)('is `../shared` for `../../../shared` and `D:/out` for `D:/out`, at %s', async (rootPath) => {
    const files = workspaceWith({ ...OUTSIDE, ...OTHER_DRIVE }, ['packages/rshared/tsconfig.json', 'packages/rdrive/tsconfig.json']);
    const run = await runStage({ files, demand: 'both', store: undefined, rootPath });
    const rows = (run.rows.tsconfig as { configs: Array<{ path: string; outDir: string }> }).configs;
    const outDirOf = (config: string): string | undefined => rows.find((row) => row.path === config)?.outDir;
    expect(outDirOf('packages/rshared/tsconfig.json')).toBe('../shared');
    expect(outDirOf('packages/rdrive/tsconfig.json')).toBe('D:/out');
  });
});

/** The prime of a workspace other than the corpus's own: one store over the first root. */
async function primeOver(files: Files): Promise<Primed> {
  const store = new FilingStore(WIDE_STORE_BUDGETS);
  const before = await runStage({ files, demand: 'both', store, rootPath: ROOTS[0] });
  return { filed: [...store.filed], before };
}
