/**
 * Warm against cold, over generated tsconfig graphs.
 *
 * Review rounds kept finding single differences between a run served from the store and the same tree
 * run store-off: the refusal named, the defects reported, the TypeScript version, the order. This is the
 * one test for the class. A seeded generator draws a small graph (a few invoked configs and `references`
 * chains up to depth 3, each config fine, unreadable, broken JSON, over the parse limit, refusing after
 * the parse, or referencing a config that is not in git) and a store state (empty; primed then one
 * edit; primed then several edits, one tree at a time). The stage runs warm on that store and cold with
 * the store off, over the final tree, and the two must be deeply equal in: each step's outcome, refusal
 * (code, path, message), TypeScript version and rows, and the defects reported.
 *
 * A failure prints the seed and the case. Re-run one with `STORED_REDUCE_DIFFERENTIAL_SEED=<n>`, or widen
 * the sweep with `STORED_REDUCE_DIFFERENTIAL_CASES=<n>`.
 *
 * The depth-ordering case is also pinned by name, over every way `d` and `e` can be broken: `a` references
 * `c`, `c` references `e`, `b` references `d`, and `a` or `b` is edited. A warm run that does not walk
 * breadth first names `e` (two levels from `a`) where a cold run names `d` (one level from `b`).
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { seededRandom } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import { rowSetDefectIssues, type RowSetDemand } from '../../src/projection/data-stage.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../../src/schemas/projection-tsconfig.js';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { extractorOf, inProcessTsconfigParse, stage, staged, type Realized } from '../helpers/data-stage-fixture.js';

const BOTH: RowSetDemand = { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: true };
/** Each case runs under both demands: a tsconfig-only run reports defects only for the places it declared, so it sees an order difference BOTH hides. */
const DEMANDS: readonly RowSetDemand[] = [BOTH, { ...BOTH, tsResolve: false }];

/** The input cap: a config padded past it is over the parse limit; every other file is far under. */
const INPUT_BYTES = 1000;

const typescript = await loadVendoredTypeScript();

/** How a generated config reads. */
type State = 'fine' | 'brokenJson' | 'unreadable' | 'overLimit' | 'refusing' | 'missingReference';

/** One generated config: its place in the graph, how it reads, and the edit mark that changes its text. */
interface Config {
  readonly name: string;
  readonly state: State;
  readonly references: readonly string[];
  readonly marked: boolean;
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

/** @returns One of `choices`, by weight */
function weighted<Choice>(random: () => number, choices: ReadonlyArray<readonly [Choice, number]>): Choice {
  let draw = random() * choices.reduce((sum, [, weight]) => sum + weight, 0);
  for (const [choice, weight] of choices) {
    draw -= weight;
    if (draw < 0) return choice;
  }
  throw new Error('no choice');
}

/** @returns The generated case for `seed` */
function generatedCase(seed: number): Case {
  const random = seededRandom(seed);
  const size = 3 + Math.floor(random() * 5);
  // Levels 0 to 3, so a chain of references is at most three deep; a config references only a deeper one.
  const levelOf = (index: number): number => Math.floor((index * 4) / size);
  const names = Array.from({ length: size }, (_, index) => `n${index}`);
  const configs: Config[] = names.map((name, index) => ({
    name,
    state: weighted(random, PRIMED_STATES),
    marked: false,
    references: names.filter((other, otherIndex) => levelOf(otherIndex) > levelOf(index) && random() < 0.4 && other !== name),
  }));
  const invoked = names.filter((_, index) => levelOf(index) === 0 || random() < 0.1);
  const kind = Math.floor(random() * 3);
  const trees: Array<readonly Config[]> = [configs];
  const steps = [0, 1, 2 + Math.floor(random() * 2)][kind] ?? 0;
  let current = configs;
  for (let step = 0; step < steps; step++) {
    const edits = kind === 1 ? 1 + Math.floor(random() * 2) : 1 + Math.floor(random() * 3);
    const picked = new Set(Array.from({ length: edits }, () => Math.floor(random() * size)));
    current = current.map((config, index) => (picked.has(index) ? { ...config, marked: !config.marked, state: random() < 0.3 ? config.state : weighted(random, EDITED_STATES) } : config));
    trees.push(current);
  }
  return { seed, invoked, configs, trees };
}

/** @returns The files of one tree */
function filesOf(invoked: readonly string[], configs: readonly Config[]): Realized[] {
  const build = invoked.map((name) => `tsc -p ${name}/tsconfig.json`).join(' && ');
  const files: Realized[] = [{ path: 'package.json', text: JSON.stringify({ name: 'root', scripts: { build } }) }];
  for (const config of configs) {
    const dir = config.name;
    files.push({ path: `${dir}/x.ts`, text: 'export const x = 1;\n' });
    const references = [...config.references.map((other) => ({ path: `../${other}` })), ...(config.state === 'missingReference' ? [{ path: '../absent' }] : [])];
    const options = { compilerOptions: { strict: config.marked } };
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
    extractor: { ...extractorOf(), limits: { ...DEFAULT_PARSE_LIMITS, inputBytes: INPUT_BYTES } },
    ...(store === undefined ? {} : { store }),
    tsconfig: { gitContent: files.map((file) => ({ root: file.root ?? 'root-1', repository: '', path: file.path })), compilers: DEFAULT_TSCONFIG_COMPILERS, parse: inProcessTsconfigParse(typescript) },
  }));
  return { tsconfig: result.tsconfig, tsResolve: result.tsResolve, defects: rowSetDefectIssues(result.defects) };
}

/** @returns The case's warm runs (the store carried across its trees) and cold runs (store off, final tree), one of each per demand */
async function warmAndCold(testCase: Case): Promise<{ warm: unknown; cold: unknown }> {
  const finalTree = testCase.trees.at(-1) ?? testCase.configs;
  const warm: unknown[] = [];
  const cold: unknown[] = [];
  for (const demand of DEMANDS) {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    let last: unknown;
    for (const tree of testCase.trees) last = await observed(filesOf(testCase.invoked, tree), store, demand);
    warm.push(last);
    cold.push(await observed(filesOf(testCase.invoked, finalTree), undefined, demand));
  }
  return { warm, cold };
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

/** @returns The seeds this sweep runs */
function seeds(): number[] {
  const pinned = process.env['STORED_REDUCE_DIFFERENTIAL_SEED'];
  if (pinned !== undefined) return [Number(pinned)];
  return Array.from({ length: Number(process.env['STORED_REDUCE_DIFFERENTIAL_CASES'] ?? '300') }, (_, index) => 1 + index);
}

describe('a run served from the store against the same tree store-off', () => {
  it('agrees in outcome, refusal, defects, TypeScript version and rows over generated tsconfig graphs', async () => {
    const failures: string[] = [];
    const outcomes = new Set<string>();
    for (const seed of seeds()) {
      const testCase = generatedCase(seed);
      const { warm, cold } = await warmAndCold(testCase);
      for (const each of warm as readonly { tsconfig?: { outcome?: string } }[]) outcomes.add(each.tsconfig?.outcome ?? 'none');
      const found = firstDifference(warm, cold, '$');
      if (found !== '') failures.push(`${describeCase(testCase)}\n${found}`);
    }
    // Not vacuous: the sweep reaches both an answer and a refusal.
    if (process.env['STORED_REDUCE_DIFFERENTIAL_SEED'] === undefined) expect([...outcomes].sort(compareCodeUnits)).toEqual(['refused', 'rows']);
    expect(failures).toEqual([]);
  });

  // `a` references `c`, `c` references `e`, `b` references `d`: `d` is one level from `b`, `e` two from `a`. Every way the
  // two can break in the edit, with either invoked config edited too. Red seen on the two-route step: warm named `e`, cold `d`.
  it('names the same refusal when a reaches e through c, b reaches d, and d and e are broken, whichever of a and b is edited', async () => {
    const broken: State[] = ['refusing', 'brokenJson', 'unreadable', 'overLimit'];
    const failures: string[] = [];
    for (const d of broken) for (const e of broken) for (const edited of ['a', 'b']) {
      const tree = (marked: boolean): Config[] => [
        { name: 'a', state: 'fine', references: ['c'], marked: marked && edited === 'a' },
        { name: 'b', state: 'fine', references: ['d'], marked: marked && edited === 'b' },
        { name: 'c', state: 'fine', references: ['e'], marked: false },
        // `d` and `e` break in the edit, so the primed store holds the `a`, `c` chain the warm run serves.
        { name: 'd', state: marked ? d : 'fine', references: [], marked },
        { name: 'e', state: marked ? e : 'fine', references: [], marked },
      ];
      const testCase: Case = { seed: -1, invoked: ['a', 'b'], configs: tree(false), trees: [tree(false), tree(true)] };
      const { warm, cold } = await warmAndCold(testCase);
      const found = firstDifference(warm, cold, '$');
      if (found !== '') failures.push(`d ${d}, e ${e}, edited ${edited}: ${found}`);
    }
    expect(failures).toEqual([]);
  });
});
