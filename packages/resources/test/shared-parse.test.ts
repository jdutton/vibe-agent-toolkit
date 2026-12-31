/**
 * Two consumers of one file cost one parse: counted at the parser libraries themselves, over every
 * kind of parse a job may share, and at the stage, where two instances that read one file one way
 * make one job and one read. The second consumer is a synthetic one; the production lists hold one each.
 */

import { inspect } from 'node:util';

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import jsonc from 'jsonc-parser';
import type ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Parser } from 'yaml';

import { DEFAULT_PARSE_LIMITS, resolveDataOutputCaps } from '../src/parse-limits.js';
import type { RowSetJob } from '../src/parse-pool.js';
import { DATA_CONSUMERS, extractDataRowSets } from '../src/projection/data-extractor.js';
import { runDataStageWithReads, type DataStageResult } from '../src/projection/data-stage.js';
import { ROW_SET_INSTANCES, type RowSetDemand } from '../src/projection/row-set-instances.js';
import type { FactStore } from '../src/projection/store.js';
import { extractTsRowSets, TS_CONSUMERS } from '../src/projection/ts-extractor.js';
import type { DataVariant } from '../src/schemas/projection-data.js';
import { testKeyed } from '../src/testing/test-content-key.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { extractDataRows } from './helpers/data-rows.js';
import { EVERYTHING, extractorOf, staged, stageInput, type FixtureConsumers, type Realized } from './helpers/data-stage-fixture.js';
import { OUTLINE, outlineOf } from './helpers/outline-entry.js';
import { extractTsRows } from './helpers/ts-rows.js';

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
  it.each<[DataVariant, string, () => { readonly mock: { readonly calls: ReadonlyArray<readonly [text: string, ...unknown[]]> } }, number]>([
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
    // The rest are of texts of VAT's own (`utils/yaml`).
    expect(parser.mock.calls.filter(([read]) => text.includes(read))).toHaveLength(parses);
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

  it.each<[DataVariant, string]>([
    ['ini', '//registry.example/:_authToken=made-up-token\nengine-strict=true\n'],
    ['yarnrc', 'npmAuthToken: made-up-token\nnodeLinker: node-modules\n'],
  ])('and hands no consumer of an %s file more than the rows kept of it', (variant, text) => {
    const handed: unknown[] = [];
    const [rows] = extractDataRowSets({ text, variant, bom: false }, CAPS, ['data', 'nosy'], { ...DATA, nosy: (parse) => {
      handed.push(parse, ...Object.values(parse).flatMap((member: unknown) => (typeof member === 'function' && member.length === 0 ? [member() as unknown] : [])));
      return { outcome: 'rows', rows: {}, bytes: 2 };
    } });
    expect(rows?.outcome).toBe('rows');
    expect(inspect(handed, { depth: Infinity })).not.toContain('made-up-token');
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

/** What {@link stagedTogether} takes beside the defaults. */
interface Together {
  readonly files?: readonly Realized[];
  readonly store?: FactStore;
  readonly tables?: readonly string[];
  /** The second instance's consumer; the synthetic entry's own unless given. */
  readonly outline?: FixtureConsumers['data'][string];
}

/** The stage over both instances: its answer, the jobs it dispatched and the reads it made. */
async function stagedTogether({ files = FILES, store, tables = DEMAND.tables, outline = outlineOf }: Together): Promise<{ readonly result: Extract<DataStageResult, { outcome: 'staged' }>; readonly jobs: readonly RowSetJob[]; readonly reads: number; readonly parses: number }> {
  const jobs: RowSetJob[] = [];
  const extractor = extractorOf(undefined, { data: { ...DATA_CONSUMERS, outline }, ts: TS_CONSUMERS });
  const contentReads = new Map<string, number>();
  const parser = vi.spyOn(jsonc, 'parseTree');
  const input = stageInput(files, {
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

/** The rows a run holds of one table. */
function rowsIn(result: Extract<DataStageResult, { outcome: 'staged' }>, key: string): readonly object[] {
  const source = result.sources.get(key);
  return source !== undefined && 'rows' in source ? source.rows : [];
}

/** Each finding's instance and code. */
function findingsOf(result: Extract<DataStageResult, { outcome: 'staged' }>): readonly string[] {
  return result.defects.map(({ instance, code }) => `${instance} ${code}`).toSorted(compareCodeUnits);
}

describe('two instances that read one file by one parser, as one variant', () => {
  it.each([['store off', () => ({})], ['store on', () => ({ store: new FakeFactStore(WIDE_STORE_BUDGETS, [OUTLINE]) })]] as const)('make one job, one read and one parse of it, %s', async (_arm, stored) => {
    const { result, jobs, reads, parses } = await stagedTogether(stored());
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
    await stagedTogether({ store, tables: EVERYTHING.tables });
    const { jobs } = await stagedTogether({ store });
    expect(jobs).toStrictEqual([{ parser: 'data', variant: 'json', consumers: ['outline'] }]);
  });

  it.each<[string, Realized, string]>([
    ['is gone by its read', { path: 'package.json', recorded: testKeyed(TEXT, 'none').key }, 'BLOB_UNREADABLE'],
    ['does not parse', { path: 'package.json', text: '{"a":' }, 'DATA_PARSE_ERROR'],
  ])('each get the finding of a file that %s, and neither a row', async (_what, file, code) => {
    const { result, jobs } = await stagedTogether({ files: [file] });
    expect(findingsOf(result)).toStrictEqual([`data ${code}`, `outline ${code}`]);
    expect([rowsIn(result, 'dataFiles'), rowsIn(result, 'outlineFiles')]).toStrictEqual([[], []]);
    expect(jobs.length).toBeLessThanOrEqual(1);
  });

  it('keep the rows of the one when the rows of the other alone pass an output cap', async () => {
    const { result } = await stagedTogether({ files: FILES.slice(0, 1), outline: () => ({ outcome: 'breach', limit: 'outputRows', found: 9 }) });
    expect(findingsOf(result)).toStrictEqual(['outline PARSE_LIMIT_EXCEEDED']);
    expect([rowsIn(result, 'dataFiles').length, rowsIn(result, 'outlineFiles').length]).toStrictEqual([1, 0]);
  });
});
