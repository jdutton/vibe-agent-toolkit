/**
 * Two consumers of one file cost one parse: counted at the parser libraries themselves, over every
 * kind of parse a job may share, and at the stage, where two instances that read one file one way
 * make one job and one read. The second consumer is a synthetic one; the production lists hold one each.
 */

import jsonc from 'jsonc-parser';
import type ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Parser } from 'yaml';

import { DEFAULT_PARSE_LIMITS, resolveDataOutputCaps } from '../src/parse-limits.js';
import type { RowSetJob } from '../src/parse-pool.js';
import { DATA_CONSUMERS, extractDataRows, extractDataRowSets } from '../src/projection/data-extractor.js';
import { runDataStageWithReads, type DataStageResult } from '../src/projection/data-stage.js';
import { ROW_SET_INSTANCES, type RowSetDemand } from '../src/projection/row-set-instances.js';
import type { FactStore } from '../src/projection/store.js';
import { extractTsRows, extractTsRowSets, TS_CONSUMERS } from '../src/projection/ts-extractor.js';
import type { DataVariant } from '../src/schemas/projection-data.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { EVERYTHING, extractorOf, staged, stageInput, type FixtureConsumers, type Realized } from './helpers/data-stage-fixture.js';
import { OUTLINE, outlineOf } from './helpers/outline-entry.js';

const CAPS = resolveDataOutputCaps(undefined);

/** The `data` instance's consumer, and a second one of the same parse. */
const DATA: FixtureConsumers['data'] = { ...DATA_CONSUMERS, twin: (parse) => {
  const rowsOf = DATA_CONSUMERS['data'];
  if (rowsOf === undefined) throw new Error('the data parse has no consumer of its own name');
  return rowsOf(parse);
} };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a job of two consumers makes each parse once', () => {
  it.each<[DataVariant, string, () => { readonly mock: { readonly calls: readonly unknown[] } }, number]>([
    ['json', '{"a":[1,2]}', () => vi.spyOn(jsonc, 'parseTree'), 1],
    ['jsonc', '{"a":1,/* b */}', () => vi.spyOn(jsonc, 'parseTree'), 1],
    // One parse a record.
    ['jsonl', '{"a":1}\n{"b":2}\n', () => vi.spyOn(jsonc, 'parseTree'), 2],
    ['yaml', 'a: 1\n---\nb: 2\n', () => vi.spyOn(Parser.prototype, 'parse'), 1],
    ['yarnrc', 'nodeLinker: node-modules\n', () => vi.spyOn(Parser.prototype, 'parse'), 1],
  ])('of a %s file', (variant, text, spyOnParser, parses) => {
    const input = { text, variant, bom: false };
    const alone = extractDataRows(input, CAPS);
    expect(alone.outcome).toBe('rows');
    const parser = spyOnParser();
    expect(extractDataRowSets(input, CAPS, ['data', 'twin'], DATA)).toStrictEqual([alone, alone]);
    expect(parser.mock.calls).toHaveLength(parses);
  });

  it('of a ts file', async () => {
    const typescript = await loadVendoredTypeScript();
    const input = { text: 'import a from \'./a.js\';\nexport const b = a;\n', variant: 'ts' } as const;
    // The first extraction also checks the parser once a thread, so it runs before the count.
    const alone = extractTsRows(typescript, input, DEFAULT_PARSE_LIMITS);
    const parsed: string[] = [];
    const createSourceFile: typeof ts.createSourceFile = (name, ...rest) => {
      parsed.push(name);
      return typescript.createSourceFile(name, ...rest);
    };
    const counting = Object.create(typescript, { createSourceFile: { value: createSourceFile } }) as typeof typescript;
    const consumers: FixtureConsumers['ts'] = {
      ...TS_CONSUMERS,
      statements: (parse) => {
        const tree = parse.tree();
        return tree.outcome === 'parsed' ? { outcome: 'rows', rows: { statements: tree.sourceFile.statements.length }, bytes: 1 } : tree;
      },
    };
    expect(extractTsRowSets(counting, input, DEFAULT_PARSE_LIMITS, ['ts', 'statements'], consumers)).toStrictEqual([alone, { outcome: 'rows', rows: { statements: 2 }, bytes: 1 }]);
    expect(parsed).toStrictEqual(['vat.ts']);
  });

  it('and gives every one of them a defect of the file, one of them its own breach', () => {
    const broken = extractDataRowSets({ text: '{"a":', variant: 'json', bom: false }, CAPS, ['data', 'twin'], DATA);
    expect(broken.map(({ outcome }) => outcome)).toStrictEqual(['defect', 'defect']);
    const breach = { outcome: 'breach', limit: 'outputRows', found: 9 } as const;
    const [whole, breached] = extractDataRowSets({ text: '{}', variant: 'json', bom: false }, CAPS, ['data', 'greedy'], { ...DATA, greedy: () => breach });
    expect([whole?.outcome, breached]).toStrictEqual(['rows', breach]);
  });

  it('and refuses a consumer the parse has none of', () => {
    expect(() => extractDataRowSets({ text: '{}', variant: 'json', bom: false }, CAPS, ['data', 'absent'], DATA)).toThrow(/names the consumer "absent"/u);
  });
});

/** Both instances' tables. */
const DEMAND: RowSetDemand = { ...EVERYTHING, tables: [...EVERYTHING.tables, ...OUTLINE.tables.map(({ key }) => key)] };

/** One file both instances read, and one of the same bytes that only the `data` instance does, as another variant. */
const TEXT = '{"name":"@acme/app","private":true}';
const FILES: readonly Realized[] = [{ path: 'package.json', text: TEXT }, { path: 'tsconfig.json', text: TEXT }];

/** The stage over both instances: its answer, the jobs it dispatched and the reads it made. */
async function stagedTogether(store?: FactStore, tables: readonly string[] = DEMAND.tables): Promise<{ readonly result: Extract<DataStageResult, { outcome: 'staged' }>; readonly jobs: readonly RowSetJob[]; readonly reads: number; readonly parses: number }> {
  const jobs: RowSetJob[] = [];
  const extractor = extractorOf(undefined, { data: { ...DATA_CONSUMERS, outline: outlineOf }, ts: TS_CONSUMERS });
  const contentReads = new Map<string, number>();
  const parser = vi.spyOn(jsonc, 'parseTree');
  const input = stageInput(FILES, {
    demand: { ...DEMAND, tables },
    contentReads,
    extractor: { rowSets: (job, keyed) => { jobs.push(job); return extractor.rowSets(job, keyed); } },
    ...(store === undefined ? {} : { store }),
  });
  const { result } = await runDataStageWithReads(input, [...ROW_SET_INSTANCES, OUTLINE]);
  const parses = parser.mock.calls.length;
  parser.mockRestore();
  return { result: staged(result), jobs, reads: [...contentReads.values()].reduce((total, count) => total + count, 0), parses };
}

describe('two instances that read one file by one parser, as one variant', () => {
  it.each([['store off', undefined], ['store on', new FakeFactStore(WIDE_STORE_BUDGETS, [OUTLINE])]] as const)('make one job, one read and one parse of it, %s', async (_arm, store) => {
    const { result, jobs, reads, parses } = await stagedTogether(store);
    expect(result.defects).toStrictEqual([]);
    // package.json is strict JSON to both; tsconfig.json is JSONC, which the second instance does not read.
    expect(jobs).toStrictEqual([
      { parser: 'data', variant: 'json', consumers: ['data', 'outline'] },
      { parser: 'data', variant: 'jsonc', consumers: ['data'] },
    ]);
    expect([reads, parses]).toStrictEqual([2, 2]);
  });

  it('asks a job of the one whose rows the store does not hold', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS, [OUTLINE]);
    await stagedTogether(store, EVERYTHING.tables);
    const { jobs } = await stagedTogether(store);
    expect(jobs).toStrictEqual([{ parser: 'data', variant: 'json', consumers: ['outline'] }]);
  });
});
