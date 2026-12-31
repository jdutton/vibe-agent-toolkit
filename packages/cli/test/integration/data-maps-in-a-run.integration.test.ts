/**
 * Maps of parsed data files in a run of `vat resources check` and of a query, over one committed tree: a check over marks
 * whose number is known, what a map is given beside what `data` says of the same file, and what a map takes no kind of.
 */

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PUBLIC_MARKS, publicMarksSql } from '../helpers/public-marks.js';
import { askAll, checkRun, queryLaneDirs } from '../helpers/query-lane-asks.js';

const TOKEN = 'made-up-token-41';
const VALUES = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['json', 'jsonc', 'yaml'] }, tables: { roots: { value: { type: 'text', max: 1024 } } },
  map: ({ tree }) => ({ roots: tree.documents.map(({ value }) => ({ value: JSON.stringify(value) })) }) });
`;
/** The kind each file arrives as, for a map that takes them all, and for one of YAML alone beside `raw`. */
const KINDS = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['json', 'jsonc', 'jsonl', 'yaml', 'raw'] }, tables: { given: { kind: { type: 'text', max: 8 } } }, map: ({ kind }) => ({ given: [{ kind }] }) });
`;
const LISTS_YAML = VALUES.replace("['json', 'jsonc', 'yaml']", "['yaml']");

/** Each file a collection types, its type, what a map is given it as and what `data` reads it as. A type VAT does not name says nothing, nor does any for a file read as a default says. */
const TYPED: readonly (readonly [path: string, mimeType: string, map: string, data: string | undefined])[] = [
  ['typed/app.conf', 'application/json', 'json', undefined],
  ['typed/page.json', 'text/markdown', 'raw', 'json'],
  ['typed/plain.yaml', 'text/yaml', 'yaml', 'yaml'],
  ['typed/shape.json', 'application/schema+json', 'json', 'json'],
  ['typed/tsconfig.json', 'text/markdown', 'jsonc', 'jsonc'],
];
const COLLECTIONS = Object.fromEntries(TYPED.map(([path, mimeType], at) => [`typed-${String(at)}`, { include: [`${path.slice(0, path.lastIndexOf('.'))}.*`], mimeType }]));

const DATA_FILES = ['**/*.{json,yaml,yml}'];
const names = { kind_property: 'mark.kind', reason_property: 'mark.justification' };
const marks = (module: string): object => ({ module: `./tools/${module}.ts`, include: DATA_FILES, exclude: ['locked/**', 'typed/**', 'bytes/**'], parameters: names });
const MAPS = {
  public_marks: marks('public-marks'), no_marks: marks('no-marks'), first_documents: marks('first-documents'),
  data_values: { module: './tools/values.ts', include: ['shapes/**', 'locked/**'] },
  any_kind: { module: './tools/kinds.ts', include: ['typed/**'] },
  yaml_or_raw: { module: './tools/yaml-or-raw.ts', include: ['bytes/**'] },
  yaml_only: { module: './tools/yaml-only.ts', include: ['other/**'] },
  yaml_nowhere: { module: './tools/yaml-only.ts', include: ['other/*.md'] },
  yaml_perhaps: { module: './tools/yaml-only.ts', include: ['other/*.md'], allowEmpty: true },
};
/** Files the other tests are about, which the marks' maps do not read: the check has them on its list of such files. */
const APART = {
  'bytes/text.yaml': 'a: 1\n',
  'bytes/zero.yaml': 'a: "\0"\n',
  'locked/a.json': '{}',
  'locked/prod.tfvars.json': `{"password": "${TOKEN}"}`,
  ...Object.fromEntries(TYPED.map(([path]) => [path, '{}'])),
};
const UNREAD = "VALUES ('fixtures/broken.json', 'invalid on purpose')";
const marksSql = (map: string): string => publicMarksSql(map).replace(UNREAD, [UNREAD, ...Object.keys(APART).map((path) => `('${path}', 'of another test')`)].join(', '));
const rootsOf = (map: string): object => ({ sql: `SELECT value FROM ${map}__roots WHERE 0` });
const CHECKS = Object.fromEntries(Object.entries({
  ...Object.fromEntries(['public_marks', 'no_marks', 'first_documents'].map((map) => [map, { sql: marksSql(map) }])),
  yaml: rootsOf('yaml_only'), nowhere: rootsOf('yaml_nowhere'), 'nowhere-stated': { ...rootsOf('yaml_nowhere'), examined: 'SELECT 1' }, perhaps: rootsOf('yaml_perhaps'),
}).map(([name, check]) => [name, { description: name, ...check } as ResourceCheck]));

const MARK = '{"properties": [{"property": "mark.kind", "value": "public"}, {"property": "mark.justification", "value": "why"}]}';
/** Each file with a mark, and how many it has. */
const MARKED: Readonly<Record<string, readonly [number, string]>> = {
  'marks/property.json': [2, `[${MARK}, ${MARK}]`],
  'marks/direct.yaml': [1, 'columns:\n  classification:\n    kind: public\n    justification: it is on the site\n'],
  'marks/tsconfig.json': [1, '{ // a comment, and a last comma\n  "kind": "public", "justification": "ok",\n}\n'],
  'marks/repeated.json': [1, '{"kind": "private", "kind": "public", "justification": "ok"}'],
  'marks/alias.yaml': [2, 'a: &m {kind: public, justification: ok}\nb: *m\nc: {kind: public, justification: ok}\n'],
  'marks/second.yaml': [1, 'a: 1\n---\nkind: public\njustification: ok\n'],
};
const APPROVED = Object.entries(MARKED).map(([path, [sites]]) => `  - {path: ${path}, sites: ${String(sites)}, source: a list, approvedBy: owner}\n`).join('');
/** What `data` says of every value of `shapes` that holds no other; SQL has no true or false, so the type says which. */
const BY_DATA = "SELECT path, doc, pointer, CASE type WHEN 'boolean' THEN iif(value, 'true', 'false') ELSE json_quote(value) END AS value FROM data__values WHERE path GLOB 'shapes/*' AND type NOT IN ('object', 'array')";
interface Leaf { readonly path: string; readonly doc: number; readonly pointer: string; readonly value: string }

const TREE = {
  'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { collections: COLLECTIONS, maps: MAPS, checks: CHECKS, unmapped: ['fixtures/**'], extractors: { data: { include: ['approved-marks.yaml', 'shapes/**', 'locked/**', 'typed/**'] } } } }),
  'tools/public-marks.ts': PUBLIC_MARKS,
  'tools/no-marks.ts': PUBLIC_MARKS.replace('sites: sites.map', 'sites: sites.slice(0, 0).map'),
  'tools/first-documents.ts': PUBLIC_MARKS.replace('of tree.documents)', 'of tree.documents.slice(0, 1))'),
  'tools/values.ts': VALUES,
  'tools/yaml-only.ts': LISTS_YAML,
  'tools/kinds.ts': KINDS,
  'tools/yaml-or-raw.ts': KINDS.replace("'json', 'jsonc', 'jsonl', ", ''),
  'approved-marks.yaml': `approvals:\n${APPROVED}`,
  'fixtures/broken.json': '{',
  ...Object.fromEntries(Object.entries(MARKED).map(([path, [, text]]) => [path, text])),
  'marks/none.json': '{"kind": "private"}',
  'shapes/a.yaml': 'a: &x {k: [1, 2]}\nb: *x\nx y: &n name\n*n : 1\n<<: *x\n__proto__: {p: 1}\n1: one\n? [l, m]\n: list\na: again\n---\nsecond: true\n',
  'shapes/b.json': '{"__proto__": 1, "a": {"b": 1}, "a": {"c": -0.0}}',
  ...APART,
  'other/a.yaml': 'a: 1\n',
  'other/b.md': 'b\n',
  'other/.env': `KEY=${TOKEN}\n`,
  'other/.yarnrc.yml': `npmAuthToken: ${TOKEN}\n`,
};

/** Each value that holds no other, by its pointer. */
function leavesOf(value: unknown, pointer = ''): (readonly [string, unknown])[] {
  if (typeof value !== 'object' || value === null) return [[pointer, value]];
  return Object.entries(value).flatMap(([key, each]) => leavesOf(each, `${pointer}/${key}`));
}
const sorted = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row)).toSorted((a, b) => (a < b ? -1 : 1));

const dirs = queryLaneDirs();
let root = '';
let ran: Awaited<ReturnType<typeof checkRun>>;
beforeAll(async () => {
  dirs.freshCache();
  root = dirs.plantTree(TREE);
  ran = await checkRun(root, CHECKS, []);
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});
const problemsOf = (check: string): unknown[] => ran.issues.filter((issue) => issue.check === check).map(({ code, location }) => [code, location]);
const mismatched = (check: string, paths: readonly string[]): unknown[] => paths.map((path) => [`CUSTOM:${check}`, path]);

describe('a check over marks whose number is known', () => {
  it('passes when the map finds each of them', () => {
    expect(problemsOf('public_marks')).toEqual([]);
  });

  it('fails for a map that finds none, once for each file with a mark', () => {
    expect(problemsOf('no_marks')).toEqual(Object.keys(MARKED).map(() => ['CUSTOM:no_marks', 'approved-marks.yaml']));
  });

  it('fails for a map that misses one', () => {
    expect(problemsOf('first_documents')).toEqual(mismatched('first_documents', ['approved-marks.yaml']));
  });
});

describe('what a map of data is given', () => {
  it('is what `data` says of the same file: each value of each document', async () => {
    const { rows: [leaves, roots] } = await askAll(root, [BY_DATA, "SELECT path, seq AS doc, value FROM data_values__roots WHERE path GLOB 'shapes/*'"]) as unknown as { rows: [Leaf[], Omit<Leaf, 'pointer'>[]] };
    const given = roots.flatMap(({ path, doc, value }) => leavesOf(JSON.parse(value)).map((leaf) => [path, doc, ...leaf]));
    const said = leaves.map(({ path, doc, pointer, value }) => [path, doc, pointer, JSON.parse(value)]);
    expect(given.length).toBeGreaterThan(12);
    expect(sorted(given)).toEqual(sorted(said));
  });
});

describe('the kind of a file', () => {
  const given = (map: string): string => `SELECT path, variant, kind FROM ${map}__given ORDER BY path`;

  it('is what `data` reads it as, unless a collection gives it a type VAT names', async () => {
    const { rows } = await askAll(root, [given('any_kind'), "SELECT path, variant FROM data__routes WHERE path GLOB 'typed/*' ORDER BY path"]);
    expect(rows).toEqual([
      TYPED.map(([path, , kind]) => ({ path, variant: kind, kind })),
      TYPED.flatMap(([path, , , variant]) => (variant === undefined ? [] : [{ path, variant }])),
    ]);
  });

  it('is `raw` for bytes that are no text, in every table, on a first run and from the store alike', async () => {
    const mapped: number[] = [];
    for (let run = 0; run < 2; run += 1) {
      const before = readWorkCounters()['map.filesMapped'];
      const { rows, findings } = await askAll(root, [given('yaml_or_raw'), 'SELECT path, variant, state FROM yaml_or_raw__routes ORDER BY path']);
      mapped.push(readWorkCounters()['map.filesMapped'] - before);
      expect(findings).toEqual([]);
      expect(rows).toEqual([
        [{ path: 'bytes/text.yaml', variant: 'yaml', kind: 'yaml' }, { path: 'bytes/zero.yaml', variant: 'raw', kind: 'raw' }],
        [{ path: 'bytes/text.yaml', variant: 'yaml', state: 'facts' }, { path: 'bytes/zero.yaml', variant: 'raw', state: 'facts' }],
      ]);
    }
    expect(mapped).toEqual([2, 0]);
  });
});

describe('a credential file with a data kind', () => {
  it('is refused by its name to `data` and to a map alike', async () => {
    const routes = (relation: string): string => `SELECT * FROM ${relation}__routes WHERE path GLOB 'locked/*' ORDER BY path`;
    const answered = await askAll(root, [routes('data'), routes('data_values')]);
    // `data` gives it no route and a warning; a map of the author's own fails on it.
    expect(answered.rows.map((rows) => (rows as { path: string; state: string; code: string | null }[]).map(({ path, state, code }) => [path, state, code])))
      .toEqual([[['locked/a.json', 'facts', null]], [['locked/a.json', 'facts', null], ['locked/prod.tfvars.json', 'refused', 'MAP_CREDENTIAL_FILE']]]);
    expect(JSON.stringify(answered)).not.toContain(TOKEN);
  });
});

describe('a file of no kind the map takes', () => {
  it('is counted, but a credential file of a kind it takes fails it', () => {
    expect(ran.maps['yaml_only']).toEqual({ files: 1, dropped: { '.env': 1, '.md': 1 } });
    expect(ran.issues.filter(({ code }) => code === 'MAP_FILE_NO_ROWS').map(({ location }) => location)).toEqual(['other/.yarnrc.yml']);
    expect(JSON.stringify(ran)).not.toContain(TOKEN);
  });

  it('leaves a map that gets no other as one no file reaches: it breaks its checks, whatever they examine, unless it may be empty', () => {
    expect(ran.issues.filter(({ check }) => check?.startsWith('nowhere')).map(({ check, code, reason }) => [check, code, (reason as { refusal: string }).refusal]))
      .toEqual(['nowhere', 'nowhere-stated'].map((check) => [check, 'RESOURCE_CHECK_BROKEN', 'CONFIG_INVALID']));
    expect(ran.issues.find(({ check }) => check === 'nowhere')?.message).toContain('.md (1)');
    expect([problemsOf('perhaps'), ran.maps['yaml_perhaps']]).toEqual([[], { files: 0, dropped: { '.md': 1 } }]);
  });
});
