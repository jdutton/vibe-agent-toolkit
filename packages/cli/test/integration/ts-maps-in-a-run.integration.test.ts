/**
 * Maps of parsed TypeScript and JavaScript in a run of `vat resources check`, over one committed tree: the kind each file
 * arrives as beside what `ts` reads it as, a file newer than VAT's TypeScript, a map that lists the whole tree, and one that asks what a name refers to, below a reduce.
 */

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { askAll, checkRun, queryLaneDirs } from '../helpers/query-lane-asks.js';

const TOKEN = 'made-up-token-52';
/** Calls in a chain that TypeScript parses, and overflows on when it is asked about a name. */
const DEEP = 50_000;
/** The name of every class, by the tree. */
const CLASSES = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['ts', 'tsx', 'dts', 'js'] }, tables: { classes: { kind: { type: 'text', max: 8 }, name: { type: 'text', max: 80 } } },
  map: ({ kind, tree, ts }) => ({ classes: tree.statements.filter(ts.isClassDeclaration).map(({ name }) => ({ kind, name: name.text })) }) });
`;
const LENGTHS = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: { lengths: { length: { type: 'integer' } } }, map: ({ text }) => ({ lengths: [{ length: text.length }] }) });
`;

/** Every use of `fetch`, by whether it may be the global. */
const USES = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['ts'] }, tables: { uses: { status: { type: 'text', max: 20 } } },
  map: ({ tree, ts, globalStatus }) => {
    const uses = [];
    const visit = (node) => { if (ts.isIdentifier(node) && node.text === 'fetch') { try { uses.push({ status: globalStatus(node) ?? 'none' }); } catch {} } node.forEachChild(visit); };
    visit(tree.statements.at(-1));
    return { uses };
  } });
`;
/** How many files use each. */
const TALLY = `import { defineReduce } from 'vibe-agent-toolkit/authoring';
export default defineReduce({ input: { rows: { uses: { path: { type: 'text' }, status: { type: 'text' } } } }, tables: { tally: { status: { type: 'text', max: 20 }, files: { type: 'text', max: 200 } } },
  reduce: ({ rows }) => ({ tally: [...Map.groupBy(rows.uses, ({ status }) => status)].map(([status, uses]) => ({ status, files: uses.map(({ path }) => path).join(' ') })) }) });
`;

const MAPS = {
  every_class: { module: './tools/classes.ts', include: ['**'] },
  text_lengths: { module: './tools/lengths.ts', include: ['src/**'] },
};
const CHECKS = Object.fromEntries(Object.entries({
  every: 'SELECT path FROM every_class__classes WHERE name IS NULL',
  text: 'SELECT path FROM text_lengths__lengths WHERE length = 0',
}).map(([name, sql]) => [name, { description: name, sql } as ResourceCheck]));

const CONFIG_AND_TOOLS = {
  'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { maps: MAPS, extractors: { ts: { exclude: ['tools/**'] } }, checks: CHECKS } }),
  'tools/classes.ts': CLASSES,
  'tools/lengths.ts': LENGTHS,
};
const TREE = {
  ...CONFIG_AND_TOOLS,
  '.env': `KEY=${TOKEN}\n`,
  'src/a.ts': 'export class A {}\n',
  'src/b.tsx': 'export class B { view = <p>text</p>; }\n',
  'src/c.d.ts': 'export declare class C {}\n',
  'src/d.jsx': 'export class D { view = <p>text</p>; }\n',
  'src/e.mts': 'export class E {}\n',
};
const NEWER = 'src/newer.ts';
const dirs = queryLaneDirs();
let root = '';
beforeAll(() => {
  dirs.freshCache();
  root = dirs.plantTree(TREE);
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

describe('a map of scripts', () => {
  it('is given each file as the kind `ts` reads it as', async () => {
    const { rows: [mapped, routed], findings } = await askAll(root, ["SELECT path, variant, kind, name FROM every_class__classes WHERE path GLOB 'src/*' ORDER BY path", 'SELECT path, variant FROM ts__routes ORDER BY path']);
    expect(findings).toEqual([]);
    expect(mapped).toEqual([['a.ts', 'ts', 'A'], ['b.tsx', 'tsx', 'B'], ['c.d.ts', 'dts', 'C'], ['d.jsx', 'js', 'D'], ['e.mts', 'ts', 'E']]
      .map(([file, kind, name]) => ({ path: `src/${String(file)}`, variant: kind, kind, name })));
    expect((mapped as { path: string; variant: string }[]).map(({ path, variant }) => ({ path, variant }))).toEqual(routed);
  });

  it('may list the whole tree: a credential file is no script, so it is counted as dropped and the check passes', async () => {
    const { issues, maps } = await checkRun(root, CHECKS, []);
    expect(issues).toEqual([]);
    expect(maps['every_class']).toEqual({ files: 7, dropped: { '.env': 1, '.yaml': 1 } });
  });

  it('fails for a file with syntax newer than its TypeScript, at the line, which a map that lists only `raw` still reads', async () => {
    const text = 'export const a = 1;\nexport const b = a |> String;\n';
    const newer = dirs.plantTree({ ...TREE, [NEWER]: text });
    const { issues } = await checkRun(newer, CHECKS, []);
    expect(issues.map(({ code, location, message }) => [code, location, /every_class|text_lengths/gu.exec(message)?.[0], /at line \d+/u.exec(message)?.[0]])).toEqual([['MAP_FILE_NO_ROWS', NEWER, 'every_class', 'at line 2']]);
    const { rows } = await askAll(newer, [`SELECT state, code FROM every_class__routes WHERE path = '${NEWER}'`, `SELECT length FROM text_lengths__lengths WHERE path = '${NEWER}'`]);
    expect(rows).toEqual([[{ state: 'defective', code: 'TS_PARSE_ERROR' }], [{ length: text.length }]]);
  });

  it('that asks about a name gives a reduce the rows of every file but the one whose question overflowed TypeScript', async () => {
    const sql = 'SELECT status, files FROM fetch_tally__tally ORDER BY status';
    const checks = { tally: { description: 'tally', sql } as ResourceCheck };
    const resources = {
      maps: { fetch_uses: { module: './tools/uses.ts', include: ['src/**'] } },
      reduces: { fetch_tally: { module: './tools/tally.ts', rows: { uses: 'SELECT root, path, status FROM fetch_uses__uses' } } },
      checks,
    };
    const asked = dirs.plantTree({
      'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources }), 'tools/uses.ts': USES, 'tools/tally.ts': TALLY,
      'src/a.ts': "import { fetch } from 'm';\nfetch('x');\n", 'src/b.ts': "fetch('x');\n", 'src/c.ts': `const a = 1; a${'.b()'.repeat(DEEP)};\nfetch('x');\n`, 'src/d.ts': "const fetch = 1;\nfetch;\n",
    });
    const { issues, costs } = await checkRun(asked, checks, []);
    expect(issues.filter(({ code }) => code === 'MAP_FILE_NO_ROWS')).toMatchObject([
      { location: 'src/c.ts', message: expect.stringContaining("`fetch_uses` (refused PARSE_LIMIT_EXCEEDED): TypeScript ran out of the map's 4 MiB of stack answering a question about a name") as unknown },
    ]);
    expect(costs.find(({ name }) => name === 'tally')).toMatchObject({ rows: 3, examined: 3 });
    expect((await askAll(asked, [sql])).rows).toEqual([[{ status: 'hidden', files: 'src/d.ts' }, { status: 'imported', files: 'src/a.ts' }, { status: 'possiblyGlobal', files: 'src/b.ts' }]]);
  });

  it('stores of each file what it is alone, though the one before it on its thread overflowed the parser', async () => {
    vi.stubEnv('VAT_PARSE_POOL_SIZE', '1');
    const states = (from: string): Promise<unknown> => askAll(from, ['ts__routes', 'every_class__routes'].map((table) => `SELECT path, state FROM ${table} WHERE path GLOB 'src/*' ORDER BY path`)).then(({ rows }) => rows);
    const after = { ...CONFIG_AND_TOOLS, 'src/b.ts': '(a, b) => a;\n' };
    const [refused, facts] = [{ path: 'src/a.ts', state: 'refused' }, { path: 'src/b.ts', state: 'facts' }];
    // TypeScript remembers where it found no arrow function until a parse ends as it should.
    expect(await states(dirs.plantTree({ ...after, 'src/a.ts': `(a, b);${'!'.repeat(200_000)}a;\n` }))).toEqual([[refused, facts], [refused, facts]]);
    expect(await states(dirs.plantTree(after))).toEqual([[facts], [facts]]);
  });
});
