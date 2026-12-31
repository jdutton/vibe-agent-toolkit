/**
 * Per-claim data-schema verdicts: routing and the run's refusals decided before the verdict seam,
 * the seam asked "row set id + compiled schema (+ a lazy loader of the rows) -> verdict", the row
 * set's own defects (a parse defect, a repeated YAML key) answered behind it, and every verdict
 * rendered to issues only when reported. Fakes only: the extraction is handed rows built in memory,
 * so no worker and no file read runs.
 */

import type { DataSchemaUnvalidatedKind, ValidationIssue } from '@vibe-agent-toolkit/schema';
import { FS_CONCURRENCY, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import {
  type ClaimedFile,
  type ClaimedPath,
  type ClaimExtraction,
  type ClaimVerdict,
  type ClaimVerdicts,
  COMPUTED_VERDICTS,
  createClaimVerdicts,
  renderClaimVerdict,
  type UnadmittedClaimedPath,
  type UnvalidatedReason,
  validateClaimedData,
  validateRowSet,
  type VerdictSource,
  type VerdictsFor,
} from '../src/collection-data-validation.js';
import type { DataClaim } from '../src/projection/data-claims.js';
import { PAIR_FAILURE_WORDS } from '../src/projection/pair-failure-codes.js';
import type { DataRouting } from '../src/projection/router.js';
import { type RowSetIdOf, rowSetIdOf } from '../src/projection/row-set-id.js';
import { runStoredReads } from '../src/projection/stored-reads.js';
import { type CompiledSchema, compileSchema, type LoadedSchema, tryLoadSchema } from '../src/schema-loader.js';
import type { DataVariant } from '../src/schemas/projection-data.js';
import { storedVerdictSource } from '../src/stored-data-verdicts.js';
import { testContentKey } from '../src/testing.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { claimingRouting } from './helpers/claiming-routing.js';
import { rowsOf } from './helpers/data-rows.js';
import { rootAt } from './helpers/run-root.js';

const BASE_DIR = safePath.join(normalizedTmpdir(), 'vat-claimed-data');
/** The one schema every verdict here is asked against: compiled once, before the first test, never at collect time. */
let COMPILED: CompiledSchema;
beforeAll(() => {
  COMPILED = compileSchema({ type: 'object' }, { mode: 'permissive', strictSchema: false });
});
const CLAIM: DataClaim = { collection: 'cfg', dataSchema: 's.json', validation: { dataSchema: 's.json' } };

/** Listed files by their key: one whose name says nothing of it, a link to one, and the one kind `data` reads for its settings. */
const WITHHELD_BY_KEY: ReadonlySet<string> = new Set(['config/linked.json', 'config/.npmrc']);

function claimed(relativePath: string, claims: readonly DataClaim[] = [CLAIM]): ClaimedFile {
  return { absolutePath: safePath.join(BASE_DIR, relativePath), root: rootAt(BASE_DIR), relativePath, contentKey: testContentKey(WITHHELD_BY_KEY.has(relativePath) ? 'withheld' : 'none', relativePath), claims };
}

/** A fake extraction answering each path from a table, recording every call. */
function fakeExtract(answers: Readonly<Record<string, ClaimExtraction>>): {
  readonly calls: string[];
  readonly extract: (file: ClaimedFile, rowSetId: RowSetIdOf<'data'>) => Promise<ClaimExtraction>;
} {
  const calls: string[] = [];
  return {
    calls,
    extract: async (file) => {
      calls.push(file.relativePath);
      const answer = answers[file.relativePath];
      if (answer === undefined) throw new Error(`no fake extraction for ${file.relativePath}`);
      return answer;
    },
  };
}

/** A verdict source that records the row set ids it is planned and asked about, then answers as the real seam does. */
function recordingSource(): { readonly planned: unknown[]; readonly asked: unknown[]; readonly source: VerdictSource } {
  const planned: unknown[] = [];
  const asked: unknown[] = [];
  const verdictsFor: VerdictsFor = (rowSetId, compiled, loadRows) => {
    asked.push(rowSetId);
    return validateRowSet(rowSetId, compiled, loadRows);
  };
  return {
    planned,
    asked,
    source: {
      open: (pairs) => {
        planned.push(...pairs.map(({ rowSetId }) => rowSetId));
        return Promise.resolve(verdictsFor);
      },
      settle: () => Promise.resolve(),
    },
  };
}

/** Each path as a claimed file planned against the one compiled schema. */
const plannedFor = (paths: readonly string[]) => paths.map((path) => ({ file: claimed(path), compiled: COMPILED }));

/** The row set id a claimed file at `path` is extracted as. */
const rowSetOf = (path: string, variant: DataVariant = 'json') => rowSetIdOf(testContentKey('none', path), 'data', variant);

const rowsFor = (text: string, variant: 'json' | 'jsonl' | 'yaml' = 'json'): ClaimExtraction => ({ rows: rowsOf(text, variant) });

/** `rowsFor` with its conditions in reverse: the reason is read in document and report order, never in row order. */
function reversedConditions(text: string): ClaimExtraction {
  const rows = rowsOf(text, 'yaml');
  return { rows: { ...rows, conditions: rows.conditions.toReversed() } };
}

/**
 * Each path's extraction, built once before the first test (never at collect time). The YAML cases
 * are condition -> reason only: which keys YAML holds equal is `data-yaml.test.ts`'s claim.
 */
function buildAnswers(): Record<string, ClaimExtraction> {
  return {
    'config/ok.json': rowsFor('{}'),
    'config/arr.json': rowsFor('[1]'),
    // JSON keeps `JSON.parse`'s meaning of a repeated key: the last one wins, and the file is checked.
    'config/repeat.json': rowsFor('{"a": 1, "a": 2}'),
    // A non-string key alone (DATA_NON_STRING_KEY, no repeat) refuses nothing.
    'config/distinct.yaml': rowsFor('a: 1\n~: 2\n', 'yaml'),
    // No condition across two documents: both are checked.
    'config/perdoc.yaml': rowsFor('~: 1\n---\n~: 2\n', 'yaml'),
    // JSON Lines: one document per record, the blank line none; both checked.
    'config/records.jsonl': rowsFor('{}\n\n{"a": 1}\n', 'jsonl'),
    // DATA_DUPLICATE_KEY and DATA_YAML_DUPLICATE_KEY at one node: a duplicate key.
    'config/dup.yaml': rowsFor('name: 5\nname: ok\n', 'yaml'),
    // DATA_YAML_DUPLICATE_KEY alone (`~` and `null`: text apart, one key to YAML): a duplicate key.
    'config/nullkeys.yaml': rowsFor('a: 0\n~: 1\nnull: 2\n', 'yaml'),
    // DATA_DUPLICATE_KEY alone (the string `~` and null): two keys YAML holds apart, keyed alike.
    'config/indistinct.yaml': rowsFor('"~": 1\n~: 2\n', 'yaml'),
    // Both kinds in one mapping: the first in report order decides, here the indistinct pair.
    'config/order.yaml': rowsFor('"~": 1\n~: 2\na: 1\na: 2\n', 'yaml'),
    // A repeat in document 0 and an indistinct pair in document 1, conditions handed over in reverse:
    // document order decides, so the repeat at line 2.
    'config/twodocs.yaml': reversedConditions('a: 1\na: 2\n---\n"~": 1\n~: 2\n'),
    // An indistinct pair in document 0 and a repeat in document 1 at the same node ordinal: a node is
    // its document's, so the YAML repeat in document 1 never makes document 0's pair a repeat.
    'config/twodocs-indistinct.yaml': rowsFor('"~": 1\n~: 2\n---\na: 1\na: 2\n', 'yaml'),
    'config/bad.json': { failure: { state: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 3, column: 7 }, cause: 'malformed', decidedBy: 'bytes' } },
    // A worker that died mid-extraction: the run's failure, not the file's, so `refused`, and unplaced.
    'config/lost.json': { failure: { state: 'refused', code: 'PARSE_WORKER_DIED', cause: 'worker-died', decidedBy: 'run' } },
    // A parse past the time limit: the run's, and its message names the limit.
    'config/slow.json': { failure: { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', cause: 'time-cap', decidedBy: 'run' } },
  };
}

let ANSWERS: Record<string, ClaimExtraction>;
beforeAll(() => {
  ANSWERS = buildAnswers();
});

interface Row {
  readonly path: string;
  readonly verdict: ClaimVerdict;
  readonly rendered: string;
}

const ROUTED_AWAY: readonly Row[] = [
  { path: 'config/x.json', verdict: { kind: 'unvalidated', reason: { kind: 'excluded' } }, rendered: 'resources.extractors.data.exclude routes it away' },
  { path: 'config/credentials.json', verdict: { kind: 'unvalidated', reason: { kind: 'credentials' } }, rendered: 'it is a credentials file, whose values VAT never extracts' },
  { path: 'config/linked.json', verdict: { kind: 'unvalidated', reason: { kind: 'credentials' } }, rendered: 'it is a credentials file, whose values VAT never extracts' },
  { path: 'config/.npmrc', verdict: { kind: 'unvalidated', reason: { kind: 'allowlist' } }, rendered: 'key allowlist, so its value is partial' },
  { path: 'config/.yarnrc.yml', verdict: { kind: 'unvalidated', reason: { kind: 'allowlist' } }, rendered: 'key allowlist, so its value is partial' },
];

const REPEATS = 'and YAML requires the keys of a mapping to be unique.';

/** The words of an `indistinct-keys` reason at a line and column. */
const indistinctAt = (line: number, column: number): string =>
  `the key at line ${String(line)}, column ${String(column)} and an earlier key of its mapping are two keys to YAML, but VAT's data facts key them alike (by the same text), so VAT cannot tell them apart.`;

/** The row sets' own refusals: answered behind the verdict seam, so a stored verdict can hold them. */
const ROW_SET_REFUSALS: readonly Row[] = [
  {
    path: 'config/bad.json',
    verdict: { kind: 'unvalidated', reason: { kind: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 3, column: 7 }, cause: 'malformed' } },
    rendered: 'defective DATA_PARSE_ERROR at line 3, column 7: it does not parse as its format.',
  },
  { path: 'config/dup.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'duplicate-key', at: { line: 2, column: 1 } } }, rendered: `a key repeats at line 2, column 1, ${REPEATS}` },
  { path: 'config/nullkeys.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'duplicate-key', at: { line: 3, column: 1 } } }, rendered: `a key repeats at line 3, column 1, ${REPEATS}` },
  { path: 'config/indistinct.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'indistinct-keys', at: { line: 2, column: 1 } } }, rendered: indistinctAt(2, 1) },
  { path: 'config/order.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'indistinct-keys', at: { line: 2, column: 1 } } }, rendered: indistinctAt(2, 1) },
  { path: 'config/twodocs.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'duplicate-key', at: { line: 2, column: 1 } } }, rendered: `a key repeats at line 2, column 1, ${REPEATS}` },
  { path: 'config/twodocs-indistinct.yaml', verdict: { kind: 'unvalidated', reason: { kind: 'indistinct-keys', at: { line: 2, column: 1 } } }, rendered: indistinctAt(2, 1) },
];

/** The run's refusals: answered in front of the seam, never a property of the row set. */
const RUN_REFUSALS: readonly Row[] = [
  {
    path: 'config/lost.json',
    verdict: { kind: 'unvalidated', reason: { kind: 'refused', code: 'PARSE_WORKER_DIED', cause: 'worker-died' } },
    rendered: 'refused PARSE_WORKER_DIED: the worker extracting it died.',
  },
  {
    path: 'config/slow.json',
    verdict: { kind: 'unvalidated', reason: { kind: 'refused', code: 'PARSE_LIMIT_EXCEEDED', cause: 'time-cap' } },
    rendered: 'refused PARSE_LIMIT_EXCEEDED: it is past a parse limit (timeMs, the time its parse may take).',
  },
];

const FILE_REFUSALS: readonly Row[] = [...ROW_SET_REFUSALS, ...RUN_REFUSALS];
const UNVALIDATED: readonly Row[] = [...ROUTED_AWAY, ...FILE_REFUSALS];
const CHECKED_PATHS = [
  'config/ok.json', 'config/arr.json', 'config/repeat.json', 'config/distinct.yaml', 'config/perdoc.yaml', 'config/records.jsonl',
];
/** The documents each checked path holds, where it is not 1. */
const DOCUMENTS: Readonly<Record<string, number>> = { 'config/perdoc.yaml': 2, 'config/records.jsonl': 2 };
const ROUTED_PATHS = [...CHECKED_PATHS, ...FILE_REFUSALS.map(({ path }) => path)];
const VERDICT_CALL_PATHS = [...CHECKED_PATHS, ...UNVALIDATED.map(({ path }) => path)];
/** The variant each routed path's extension reads as: this file's own table, independent of the router. */
const ROUTED_VARIANT: Readonly<Record<string, DataVariant>> = { json: 'json', yaml: 'yaml', jsonl: 'jsonl' };
/** A routed path's row set, under the variant its extension reads as. */
const idOfPath = (path: string): RowSetIdOf<'data'> => {
  const variant = ROUTED_VARIANT[path.slice(path.lastIndexOf('.') + 1)];
  if (variant === undefined) throw new Error(`no routed variant for ${path} in this file's table`);
  return rowSetOf(path, variant);
};

describe('createClaimVerdicts and renderClaimVerdict: the decision table', () => {
  const routing = claimingRouting({ data: { exclude: ['config/x.json'] } });
  let calls: string[];
  let planned: unknown[];
  let asked: unknown[];
  let verdicts: Map<string, ClaimVerdict>;

  beforeAll(async () => {
    const fake = fakeExtract(ANSWERS);
    const recording = recordingSource();
    calls = fake.calls;
    planned = recording.planned;
    asked = recording.asked;
    const verdictOf = await createClaimVerdicts({ routing, extract: fake.extract, source: recording.source }).open(plannedFor(VERDICT_CALL_PATHS));
    verdicts = new Map();
    for (const path of VERDICT_CALL_PATHS) verdicts.set(path, await verdictOf(claimed(path), COMPILED));
  });

  const render = (path: string): ValidationIssue[] => renderClaimVerdict(claimed(path), CLAIM, verdicts.get(path) as ClaimVerdict, BASE_DIR);

  it.each(CHECKED_PATHS.filter((path) => path !== 'config/arr.json'))('%s: checked, no errors, renders nothing', (path) => {
    expect(verdicts.get(path)).toStrictEqual({ kind: 'checked', documents: DOCUMENTS[path] ?? 1, errors: [] });
    expect(render(path)).toEqual([]);
  });

  it.each(UNVALIDATED.map((row) => row.path))('%s: unvalidated, one DATA_SCHEMA_UNVALIDATED naming the reason', (path) => {
    const row = UNVALIDATED.find((candidate) => candidate.path === path) as Row;
    expect(verdicts.get(path)).toStrictEqual(row.verdict);
    const issues = render(path);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('DATA_SCHEMA_UNVALIDATED');
    expect(issues[0]?.location).toBe(path);
    expect(issues[0]?.message).toContain(`'${path}' is claimed by collection 'cfg' (validation.dataSchema) and has no value to validate: `);
    expect(issues[0]?.message).toContain(row.rendered);
  });

  it('config/arr.json: checked, exactly one structured error at line 1, rendered with no field', () => {
    expect(verdicts.get('config/arr.json')).toStrictEqual({
      kind: 'checked',
      documents: 1,
      errors: [{ doc: 0, keyword: 'type', instancePath: '', params: { type: 'object' }, line: 1 }],
    });
    const issues = render('config/arr.json');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'DATA_SCHEMA_ERROR', location: 'config/arr.json', line: 1 });
    expect(issues[0]?.field).toBeUndefined();
    expect(issues[0]?.message).toBe("Data validation failed for '(root)'. Expected type: \"object\" (schema: s.json, mode: permissive)");
  });

  it('never extracts a file routing sends away', () => {
    expect(calls).toEqual(ROUTED_PATHS);
  });

  it('plans and asks the verdict seam about every routed file, by row set id, and nothing routing sends away', () => {
    expect(planned).toEqual(ROUTED_PATHS.map(idOfPath));
    expect(asked).toEqual(ROUTED_PATHS.map(idOfPath));
  });

  it('a verdict survives a JSON round trip unchanged', () => {
    for (const verdict of verdicts.values()) {
      const serialized = JSON.stringify(verdict);
      expect(JSON.parse(serialized)).toStrictEqual(verdict);
    }
  });
});

describe('validateRowSet: a JSON Lines row set', () => {
  it('checks each record as a document and places an error at its record\'s real line', async () => {
    const rows = rowsOf('{}\n\n[1]\n', 'jsonl');
    const verdict = await validateRowSet(rowSetOf('config/r.jsonl', 'jsonl'), COMPILED, async () => ({ rows }));
    expect(verdict).toStrictEqual({
      kind: 'checked',
      documents: 2,
      errors: [{ doc: 1, keyword: 'type', instancePath: '', params: { type: 'object' }, line: 3 }],
    });
  });

  it('checks a file of no records as one null document, never a pass by default', async () => {
    const rows = rowsOf('\n\n', 'jsonl');
    const verdict = await validateRowSet(rowSetOf('config/empty.jsonl', 'jsonl'), COMPILED, async () => ({ rows }));
    expect(verdict).toMatchObject({ kind: 'checked', documents: 1, errors: [{ doc: 0, keyword: 'type', instancePath: '' }] });
  });
});

describe('renderClaimVerdict: fields, documents and paths', () => {
  it('names the field and prefixes the document index on a multi-document file', () => {
    const verdict: ClaimVerdict = {
      kind: 'checked',
      documents: 2,
      errors: [{ doc: 1, keyword: 'required', instancePath: '/a', params: { missingProperty: 'b' }, line: 4 }],
    };
    const [issue, ...rest] = renderClaimVerdict(claimed('config/s.yaml'), CLAIM, verdict, BASE_DIR);
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ code: 'DATA_SCHEMA_ERROR', line: 4, field: '/a' });
    expect(issue?.message).toBe("Document 2 of 2: Data validation failed for '/a'. Missing required property: \"b\" (schema: s.json, mode: permissive)");
  });

  it('places an unvalidated defect at its line and column, as fields and in words', () => {
    const verdict: ClaimVerdict = { kind: 'unvalidated', reason: { kind: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 2, column: 5 }, cause: 'malformed' } };
    const [issue] = renderClaimVerdict(claimed('config/bad.yaml'), CLAIM, verdict, BASE_DIR);
    expect(issue).toMatchObject({ code: 'DATA_SCHEMA_UNVALIDATED', line: 2, column: 5 });
    expect(issue?.message).toMatch(/: defective DATA_PARSE_ERROR at line 2, column 5: it does not parse as its format\.$/);
  });

  it('places an unplaced failure on no line', () => {
    const verdict: ClaimVerdict = { kind: 'unvalidated', reason: { kind: 'refused', code: 'PARSE_WORKER_DIED', cause: 'worker-died' } };
    const [issue] = renderClaimVerdict(claimed('config/new.json'), CLAIM, verdict, BASE_DIR);
    expect(issue?.line).toBeUndefined();
  });

  it('renders a claimed symbolic link as unvalidated, since VAT does not follow it', () => {
    const link: ClaimedPath = { absolutePath: safePath.join(BASE_DIR, 'config/link.json'), root: rootAt(BASE_DIR), relativePath: 'config/link.json', claims: [CLAIM] };
    const [issue, ...rest] = renderClaimVerdict(link, CLAIM, { kind: 'unvalidated', reason: { kind: 'symlink' } }, BASE_DIR);
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ code: 'DATA_SCHEMA_UNVALIDATED', location: 'config/link.json' });
    expect(issue?.message).toMatch(/: it is a symbolic link, which VAT does not follow\.$/);
  });
});

describe('createClaimVerdicts: seams and counts', () => {
  beforeEach(() => {
    __resetWorkCountersForTest();
  });

  it('rejects, naming the path, when routing answers unrouted for a claimed file', async () => {
    const routing: DataRouting = { ...claimingRouting(), claims: { declared: ['cfg'], claimsOf: () => [CLAIM] } };
    const fake = fakeExtract({});
    const verdicts = createClaimVerdicts({ routing, extract: fake.extract, source: COMPUTED_VERDICTS });
    await expect(verdicts.open([{ file: claimed('node_modules/x.json'), compiled: COMPILED }])).rejects.toThrow('node_modules/x.json');
    expect(fake.calls).toEqual([]);
  });

  it('extracts a file once across its claims, and counts a verdict per claim', async () => {
    const other: DataClaim = { collection: 'other', dataSchema: 't.json', validation: { dataSchema: 't.json' } };
    const fake = fakeExtract(ANSWERS);
    const file = claimed('config/ok.json', [CLAIM, other]);
    const verdictOf = await createClaimVerdicts({ routing: claimingRouting(), extract: fake.extract, source: COMPUTED_VERDICTS }).open([{ file, compiled: COMPILED }]);
    await verdictOf(file, COMPILED);
    await verdictOf(file, COMPILED);
    expect(fake.calls).toEqual(['config/ok.json']);
    expect(readWorkCounters()['dataSchema.extracted']).toBe(1);
    expect(readWorkCounters()['dataSchema.validated']).toBe(2);
  });

  /** A claimed file at `path` holding the same bytes as every other file this makes: one row set. */
  const sameBytes = (path: string, claims: readonly DataClaim[] = [CLAIM]): ClaimedFile => ({ ...claimed(path, claims), contentKey: testContentKey('none', 'shared') });

  it('computes each (row set, schema set) pair once across claims and paths, with the store off', async () => {
    const other: DataClaim = { collection: 'other', dataSchema: 't.json', validation: { dataSchema: 't.json' } };
    const fake = fakeExtract(ANSWERS);
    const [first, second] = [sameBytes('config/ok.json', [CLAIM, other]), sameBytes('config/repeat.json')];
    const verdictOf = await createClaimVerdicts({ routing: claimingRouting(), extract: fake.extract, source: COMPUTED_VERDICTS })
      .open([first, first, second].map((file) => ({ file, compiled: COMPILED })));
    const verdicts = await Promise.all([verdictOf(first, COMPILED), verdictOf(first, COMPILED), verdictOf(second, COMPILED)]);
    expect(new Set(verdicts.map((verdict) => JSON.stringify(verdict))).size).toBe(1);
    expect(fake.calls).toEqual(['config/ok.json']);
    expect([readWorkCounters()['dataSchema.verdicts.computed'], readWorkCounters()['dataSchema.validated']]).toEqual([1, 3]);
  });

  it.each([
    ['off', (): VerdictSource => COMPUTED_VERDICTS],
    ['on', (): VerdictSource => storedVerdictSource(runStoredReads().of(new FakeFactStore(WIDE_STORE_BUDGETS)))],
  ])('never hands one path\'s run refusal to another path holding the same bytes, store %s', async (_, sourceOf) => {
    const fake = fakeExtract(ANSWERS);
    const [refused, admitted] = [sameBytes('config/lost.json'), sameBytes('config/ok.json')];
    const verdictOf = await createClaimVerdicts({ routing: claimingRouting(), extract: fake.extract, source: sourceOf() })
      .open([refused, admitted].map((file) => ({ file, compiled: COMPILED })));
    // Asked together: the second path's ask meets the first's in flight.
    const [lost, ok] = await Promise.all([verdictOf(refused, COMPILED), verdictOf(admitted, COMPILED)]);
    expect(lost).toMatchObject({ kind: 'unvalidated', reason: { kind: 'refused', code: 'PARSE_WORKER_DIED' } });
    expect(ok).toEqual({ kind: 'checked', documents: 1, errors: [] });
    expect(fake.calls).toEqual(['config/lost.json', 'config/ok.json']);
    // Neither served nor computed: the run refused it.
    expect(readWorkCounters()['dataSchema.verdicts.computed']).toBe(1);
  });
});

describe('validateClaimedData', () => {
  let failedLoad: LoadedSchema;
  let LOADED: LoadedSchema;

  beforeAll(() => {
    // BASE_DIR is never created: the specifier resolves to no file, so the load fails without a write.
    failedLoad = tryLoadSchema('missing.json', BASE_DIR, { mode: 'permissive', strictSchema: false });
    LOADED = { ok: true, compiled: COMPILED };
  });

  beforeEach(() => {
    __resetWorkCountersForTest();
  });

  /** The real claim pipeline over the fake answers. */
  const verdictOver = (answers: Readonly<Record<string, ClaimExtraction>> = ANSWERS): ClaimVerdicts =>
    createClaimVerdicts({ routing: claimingRouting(), extract: fakeExtract(answers).extract, source: COMPUTED_VERDICTS });

  it('tryLoadSchema answers a load failure as a value', () => {
    expect(failedLoad.ok).toBe(false);
  });

  it('renders one DATA_SCHEMA_ERROR per claimed file when the schema fails to load, never opening the verdicts', async () => {
    let asked = 0;
    const issues = await validateClaimedData({
      files: [claimed('config/ok.json'), claimed('config/arr.json')],
      unadmitted: [],
      declared: ['cfg'],
      verdicts: {
        open: () => {
          asked += 1;
          return Promise.reject(new Error('opened'));
        },
        settle: () => {
          asked += 1;
          return Promise.resolve();
        },
      },
      schemaFor: () => failedLoad,
      inert: 'report',
      baseDir: BASE_DIR,
    });
    expect(asked).toBe(0);
    expect(issues.map(({ code, location, line }) => [code, location, line])).toEqual([
      ['DATA_SCHEMA_ERROR', 'config/ok.json', 1],
      ['DATA_SCHEMA_ERROR', 'config/arr.json', 1],
    ]);
    if (failedLoad.ok) throw new Error('expected a failed load');
    expect(issues[0]?.message).toBe(`Failed to load or parse data schema 's.json': ${failedLoad.error.withinSchema}`);
  });

  it.each([
    ['report', ['DATA_SCHEMA_ERROR', 'DATA_SCHEMA_INERT']],
    ['skip', ['DATA_SCHEMA_ERROR']],
  ] as const)('inert %s: a second declared collection no file claims', async (inert, codes) => {
    const issues = await validateClaimedData({
      files: [claimed('config/arr.json')],
      unadmitted: [],
      declared: ['cfg', 'unused'],
      verdicts: verdictOver(),
      schemaFor: () => LOADED,
      inert,
      baseDir: BASE_DIR,
    });
    expect(issues.map(({ code }) => code)).toEqual(codes);
    const inertIssue = issues.find(({ code }) => code === 'DATA_SCHEMA_INERT');
    if (inertIssue !== undefined) {
      expect(inertIssue.field).toBe('resources.collections.unused.validation.dataSchema');
      expect(inertIssue.location).toBeUndefined();
    }
  });

  it.each([
    ['a symbolic link', { kind: 'symlink' }, 'it is a symbolic link, which VAT does not follow'],
    ['a file the run could not admit', { kind: 'unreadable', code: 'RESOURCE_UNREADABLE' }, 'the run could not admit it (RESOURCE_UNREADABLE)'],
  ] as const)('reports %s after the files, never asking for a verdict, and counts its collection as claiming', async (_, reason, words) => {
    const other: DataClaim = { collection: 'other', dataSchema: 's.json', validation: { dataSchema: 's.json' } };
    const path: UnadmittedClaimedPath = { absolutePath: safePath.join(BASE_DIR, 'config/link.json'), root: rootAt(BASE_DIR), relativePath: 'config/link.json', claims: [CLAIM], reason };
    const issues = await validateClaimedData({
      files: [claimed('config/arr.json', [other])],
      unadmitted: [path],
      declared: ['cfg', 'other'],
      verdicts: verdictOver(),
      schemaFor: () => LOADED,
      inert: 'report',
      baseDir: BASE_DIR,
    });
    expect(issues.map(({ code, location }) => [code, location])).toEqual([
      ['DATA_SCHEMA_ERROR', 'config/arr.json'],
      ['DATA_SCHEMA_UNVALIDATED', 'config/link.json'],
    ]);
    expect(issues[1]?.message).toContain(words);
    expect(readWorkCounters()['dataSchema.validated']).toBe(1);
  });

  it('holds in-flight verdicts to FS_CONCURRENCY across more files than that, keeping file order', async () => {
    const paths = Array.from({ length: FS_CONCURRENCY * 2 + 1 }, (_, index) => `config/n${String(index)}.json`);
    let inFlight = 0;
    let peak = 0;
    const extract = async (): Promise<ClaimExtraction> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return rowsFor('[1]');
    };
    const issues = await validateClaimedData({
      files: paths.map((path) => claimed(path)),
      unadmitted: [],
      declared: ['cfg'],
      verdicts: createClaimVerdicts({ routing: claimingRouting(), extract, source: COMPUTED_VERDICTS }),
      schemaFor: () => LOADED,
      inert: 'report',
      baseDir: BASE_DIR,
    });
    expect(peak).toBe(FS_CONCURRENCY);
    expect(issues.map(({ location }) => location)).toEqual(paths);
  });

  it('answers nothing, counting nothing, with no files and no declared collection', async () => {
    const issues = await validateClaimedData({
      files: [],
      unadmitted: [],
      declared: [],
      verdicts: verdictOver({}),
      schemaFor: () => LOADED,
      inert: 'report',
      baseDir: BASE_DIR,
    });
    expect(issues).toEqual([]);
    const counts = readWorkCounters();
    expect([counts['dataSchema.extracted'], counts['dataSchema.validated']]).toEqual([0, 0]);
  });
});

/** Every path's rendered findings from `source`, in path order, and the paths extracted. */
async function findingsOver(paths: readonly string[], source: VerdictSource): Promise<{ issues: ValidationIssue[]; extracted: string[] }> {
  const fake = fakeExtract(ANSWERS);
  const issues = await validateClaimedData({
    files: paths.map((path) => claimed(path)),
    unadmitted: [],
    declared: ['cfg'],
    verdicts: createClaimVerdicts({ routing: claimingRouting(), extract: fake.extract, source }),
    schemaFor: () => ({ ok: true, compiled: COMPILED }),
    inert: 'skip',
    baseDir: BASE_DIR,
  });
  return { issues, extracted: fake.calls };
}

describe('the verdict seam: wrapped by the store of verdicts', () => {
  it('serves every verdict the bytes decided with the same findings, loading no row; a run refusal is never stored', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const computed = await findingsOver(ROUTED_PATHS, storedVerdictSource(runStoredReads().of(store)));
    expect(computed.issues).toEqual((await findingsOver(ROUTED_PATHS, COMPUTED_VERDICTS)).issues);

    const served = await findingsOver(ROUTED_PATHS, storedVerdictSource(runStoredReads().of(store)));
    expect(served.issues).toEqual(computed.issues);
    expect(served.extracted).toEqual(RUN_REFUSALS.map(({ path }) => path));
    expect(served.issues.length).toBeGreaterThan(ROW_SET_REFUSALS.length);
  });
});

describe('renderClaimVerdict: every reason and failure code in words', () => {
  it.each(Object.entries(PAIR_FAILURE_WORDS) as [keyof typeof PAIR_FAILURE_WORDS, string][])('%s renders the data stage\'s words', (code, words) => {
    const [issue] = renderClaimVerdict(claimed('config/f.json'), CLAIM, { kind: 'unvalidated', reason: { kind: 'defective', code, cause: 'malformed' } }, BASE_DIR);
    expect(issue?.message.endsWith(`: defective ${code}: ${words}.`)).toBe(true);
  });

  it.each([
    ['bytes-cap', 'a cap its bytes reach on every run'],
    ['time-cap', 'timeMs, the time its parse may take'],
    ['memory-cap', 'heapMb or stackMb, the heap or stack its parse may use'],
    ['held-cap', 'the bytes of rows a run with the projection store off may hold'],
  ] as const)('names the limit a %s parse refusal is past', (cause, limit) => {
    const reason: UnvalidatedReason = { kind: 'refused', code: 'PARSE_LIMIT_EXCEEDED', cause };
    const [issue] = renderClaimVerdict(claimed('config/f.json'), CLAIM, { kind: 'unvalidated', reason }, BASE_DIR);
    expect(issue?.message.endsWith(`: refused PARSE_LIMIT_EXCEEDED: it is past a parse limit (${limit}).`)).toBe(true);
  });

  it('renders a filesystem fault with the fault\'s own words and fix', () => {
    const reason: UnvalidatedReason = { kind: 'defective', code: 'BLOB_UNREADABLE', fault: 'refused', cause: 'fs' };
    const [issue] = renderClaimVerdict(claimed('config/f.json'), CLAIM, { kind: 'unvalidated', reason }, BASE_DIR);
    expect(issue?.message).toMatch(/: defective BLOB_UNREADABLE: it could not be read: permission was refused; grant read permission on the file\.$/);
  });

  it('reports exactly the reason kinds the code registry has a remedy for', () => {
    expectTypeOf<UnvalidatedReason['kind']>().toEqualTypeOf<DataSchemaUnvalidatedKind>();
  });
});
