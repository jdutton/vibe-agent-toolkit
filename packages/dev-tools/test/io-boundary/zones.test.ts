/**
 * The reduce-zone checks, over planted trees. Each plant changes one clean tree in one way and
 * states every finding that change makes, so a check that stops working fails its own plant. The
 * real tree is judged in `test/integration/io-boundary.integration.test.ts`.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import { describe, expect, it } from 'vitest';

import { zoneFindings, type ZoneInputs } from '../../src/io-boundary/zones.js';

const PROJECTION = 'packages/resources/src/projection';
const SUBJECT = `${PROJECTION}/plant-subject.ts`;
const HELPER = `${PROJECTION}/plant-helper.ts`;
const DEEP = `${PROJECTION}/plant-deep.ts`;
const STEP = `${PROJECTION}/plant-step.ts`;
const OTHER = `${PROJECTION}/plant-other.ts`;
const STORE = `${PROJECTION}/store.ts`;
const ROOT_ANSWERS = `${PROJECTION}/root-answers.ts`;
const TEXT = 'packages/utils/src/text.ts';
const PATH = 'packages/utils/src/path.ts';
const IO = 'packages/utils/src/io.ts';
const CALLS = 'packages/utils/src/recorded-calls.ts';
const LIST = 'reduce-subjects.cjs';
const NEW_REDUCE = 'planted';

const ROW = { reduce: 'plant', step: STEP, subject: SUBJECT, fn: 'parsePlant' };
const ZONE = [SUBJECT, HELPER, DEEP, TEXT, PATH, CALLS];
const HEADING = 'Stored schema verdicts use their own key instead of recorded calls';
const DEBT = `# Debt\n\n### ${HEADING}\n`;
const STORE_TEXT = "export type ReduceName = 'plant';\nexport type StoredReduceName = ReduceName | 'dataSchemaVerdict';\n";
const STEP_TEXT = "import { parsePlant } from './plant-subject.js';\nexport type Result = ReturnType<typeof parsePlant>;\nexport const run = (handle) => parsePlant(handle);\n";
const SUBJECT_TEXT = "import { helped } from './plant-helper.js';\nexport function parsePlant(handle) { return helped(handle); }\n";

const built = (name: string): { import: string } => ({ import: `./dist/${name}.js` });
const UTILS_EXPORTS = { '.': built('index'), './text': built('text'), './path': built('path'), './recorded-calls': built('recorded-calls'), './io': built('io'), './gone': built('gone') };

/** A tree that breaks no rule, and uses each thing a zone may use. */
const CLEAN: Readonly<Record<string, string>> = {
  [STORE]: STORE_TEXT,
  [ROOT_ANSWERS]: "import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';\nexport const answer = (path) => toForwardSlashAnyPlatform(path);\n",
  [STEP]: STEP_TEXT,
  [SUBJECT]: SUBJECT_TEXT,
  [HELPER]: [
    "import type { Stats } from 'node:fs';",
    "import type { Root } from '@vibe-agent-toolkit/utils';",
    "import { deep } from './plant-deep.js';",
    "const NAMES: ReadonlySet<string> = new Set(['a']);",
    "const PAIRS = [['a', 1]] as const;",
    'const FROZEN = Object.freeze(PAIRS.map((pair) => pair[0]));',
    'const LIMIT = 4;',
    'const RUN = /a+/g;',
    'interface Date { readonly process: Stats; readonly root: Root }',
    'export class Walk { static readonly kind = LIMIT; readonly #seen = new Map(); add(k) { this.#seen.set(k, Math.max(1, 2)); return this; } }',
    'export function helped(handle) { const out = []; out.push(NAMES, FROZEN, handle.text.replaceAll(RUN, String(LIMIT))); return deep(out); }',
    '',
  ].join('\n'),
  [DEEP]: "import { callsDigest } from '@vibe-agent-toolkit/utils/recorded-calls';\nimport { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nexport const deep = (names) => callsDigest(names.toSorted(compareCodeUnits));\n",
  [TEXT]: "import { safePath } from './path.js';\nexport const compareCodeUnits = (a, b) => (safePath.join(a) < b ? -1 : 1);\n",
  [PATH]: "import path from 'node:path';\nexport const safePath = { join: (a) => path.join(a) } as const;\nexport const toForwardSlashAnyPlatform = (a) => a;\n",
  [IO]: "export { readText } from './io/fs/text-file.js';\n",
  [CALLS]: "import { createHash } from 'node:crypto';\nexport const callsDigest = (text) => createHash('sha256').update(text).digest('hex');\n",
};

/** The clean tree with `files` over it and `changed` inputs. */
function planted(files: Readonly<Record<string, string>> = {}, changed: Partial<ZoneInputs> = {}): ZoneInputs {
  return {
    sources: new Map(Object.entries({ ...CLEAN, ...files })),
    manifests: new Map([['utils', { exports: UTILS_EXPORTS }]]),
    subjects: [ROW],
    zones: { [SUBJECT]: ZONE },
    debt: DEBT,
    ...changed,
  };
}

/** The clean tree less one file. */
function without(file: string): ZoneInputs {
  return planted({}, { sources: new Map(Object.entries(CLEAN).filter(([each]) => each !== file)) });
}

function expectFindings(inputs: ZoneInputs, expected: readonly string[]): void {
  expect(zoneFindings(inputs)).toEqual([...expected].toSorted(compareCodeUnits));
}

/** Lines added to the module two imports below the subject, each with the findings it makes there. */
type LinePlants = readonly (readonly [line: string, ...findings: string[]])[];

function eachLine(title: string, plants: LinePlants): void {
  it.each(plants.map(([line, ...findings]) => ({ line, findings })))(`${title}: $line`, ({ line, findings }) => {
    expect(findings).not.toEqual([]);
    expectFindings(planted({ [DEEP]: `${line}\n${CLEAN[DEEP] ?? ''}` }), findings.map((finding) => `${DEEP}: ${finding}`));
  });
}

const builtin = (specifier: string): string => `value-imports the built-in '${specifier}'; a zone may use only node:path and createHash of node:crypto`;
const npm = (specifier: string): string => `value-imports the package '${specifier}'; a zone holds no code nobody here has checked`;
const impure = (name: string): string => `uses the global '${name}', which is not on the pure list; ask the recording handle instead`;
const locale = (name: string): string => `names the locale-dependent member '${name}': two machines would store different answers for one key`;
const reaching = (name: string): string => `names the member '${name}', which reaches code, host paths or a shared built-in`;
const hostPath = (names: string, specifier = '@vibe-agent-toolkit/utils/path'): string => `takes ${names} from '${specifier}', which can ask the host; every synthetic path goes through synthetic-root.ts`;
const state = (name: string, why: string): string => `module-level state \`${name}\` is ${why}`;
const writes = (name: string): string => `writes into \`${name}\`, which outlives the subject`;
const unlisted = (file: string): string => `${file}: joined the zone of ${SUBJECT} unlisted; review it, then add it to REDUCE_ZONES`;
const position = (regex: string): string => `holds the regex ${regex} at module level, where its position outlasts a subject; pass the constant straight to replace, replaceAll, matchAll or split, or write the regex where it is used`;
const MATH = 'uses Math other than as a plain `Math.<member>`, or uses Math.random';
const LITERAL = 'a literal a subject could write into; make it `as const` or annotate it with a type that is readonly all the way down';
const EMPTY = 'an empty collection, a memo in waiting';
const DYNAMIC = 'loads a module with import(), which the closure cannot hold';
const SPELLED = 'builds a member name from text, so the member cannot be read off the source';
const STATEMENT = 'runs a statement when the module loads; a zone module only declares';

describe('the reduce zones, over planted trees', () => {
  it('a clean tree has no finding', () => {
    expectFindings(planted(), []);
  });

  describe('imports', () => {
    eachLine('Z1 refuses any built-in but node:path and createHash', [
      ["import process from 'node:process';", builtin('node:process')],
      ["import { readFile } from 'fs/promises';", builtin('fs/promises')],
      ["import { type Stats, statSync } from 'node:fs';", builtin('node:fs')],
      ["import 'node:sqlite';", builtin('node:sqlite')],
      ["import { randomUUID } from 'node:crypto';", builtin('node:crypto')],
      ["import { createHash, randomBytes as hash } from 'node:crypto';", builtin('node:crypto')],
      ["import * as crypto from 'node:crypto';", builtin('node:crypto')],
      ["export * from 'node:os';", builtin('node:os')],
      ["export { hostname } from 'node:os';", builtin('node:os')],
    ]);
    eachLine('Z2 refuses every npm package', [
      ["import picomatch from 'picomatch';", npm('picomatch')],
      ["export { z } from 'zod';", npm('zod')],
      ["import { x } from '#internal';", npm('#internal')],
    ]);
    eachLine('Z4 refuses the counted I/O module', [
      ["import { readText } from '@vibe-agent-toolkit/utils/io';", "imports '@vibe-agent-toolkit/utils/io', a utils/io module: counted I/O is still I/O"],
    ]);
    eachLine('an import that cannot be followed is a finding', [
      ["import { x } from './not-written.js';", "imports './not-written.js', which resolves to no source the closure can follow"],
      ["import ts from '../vendor/typescript.cjs';", "imports '../vendor/typescript.cjs', which resolves to no source the closure can follow"],
      ["import { x } from '@vibe-agent-toolkit/utils/gone';", "imports '@vibe-agent-toolkit/utils/gone', which names no source the closure can follow"],
      ["import { x } from '@vibe-agent-toolkit/nowhere/x';", "imports '@vibe-agent-toolkit/nowhere/x', which names no source the closure can follow"],
    ]);
    eachLine('Z11 refuses the root barrel and every path function that asks the host', [
      ["import { safePath } from '@vibe-agent-toolkit/utils';", "imports the root barrel '@vibe-agent-toolkit/utils', whose closure holds module state; import the subpath that owns the name"],
      ["import { join } from 'node:path';", "value-imports 'node:path'; every synthetic path goes through synthetic-root.ts"],
      ["import { safePath as p } from '@vibe-agent-toolkit/utils/path';", hostPath('safePath')],
      ["import { toAbsolutePath, toNfc } from '@vibe-agent-toolkit/utils/path';", hostPath('toAbsolutePath')],
      ["import * as paths from '@vibe-agent-toolkit/utils/path';", hostPath('every name')],
      ["export { safePath } from '@vibe-agent-toolkit/utils/path';", hostPath('safePath')],
    ]);

    it.each([
      ["export { safePath } from './path.js';", 'safePath'],
      ["export { safePath as joiner } from './path.js';", 'joiner'],
      ["export * from './path.js';", 'safePath'],
      ["export * as paths from './path.js';", 'paths'],
      ['export { safePath };', 'safePath'],
      ['export const joiner = safePath;', 'joiner'],
      ['export const { join } = safePath;', 'join'],
      ['export const join = safePath.join;', 'join'],
      ["export { join } from 'node:path';", 'join'],
      ["import path from 'node:path';\nexport const { resolve } = path;", 'resolve'],
    ])('Z11 refuses one that another utils module passes on: %s', (line, name) => {
      const files = { [TEXT]: `${CLEAN[TEXT] ?? ''}${line}\n` };
      const text = '@vibe-agent-toolkit/utils/text';
      expectFindings(planted({ ...files, [HELPER]: `import { ${name} as taken } from '${text}';\n${CLEAN[HELPER] ?? ''}` }), [`${HELPER}: ${hostPath(name, text)}`]);
      expect(zoneFindings(planted({ ...files, [HELPER]: `import * as all from '${text}';\n${CLEAN[HELPER] ?? ''}` }))).toEqual([expect.stringContaining(`${HELPER}: takes `)]);
    });

    it('Z11 leaves the host-free names of a module that passes others on', () => {
      const text = "export * from './path.js';\nexport const own = (a) => safePath.join(a);\n";
      expectFindings(planted({ [TEXT]: `${CLEAN[TEXT] ?? ''}${text}`, [HELPER]: `import { compareCodeUnits as c, own, toForwardSlashAnyPlatform as t } from '@vibe-agent-toolkit/utils/text';\n${CLEAN[HELPER] ?? ''}` }), []);
    });

    it('Z4 names an io module reached from inside utils, and does not follow it', () => {
      const io = 'packages/utils/src/io/env.ts';
      expectFindings(planted({ [TEXT]: `import { readEnv } from './io/env.js';\n${CLEAN[TEXT] ?? ''}`, [io]: "import { env } from 'node:process';" }), [
        `${TEXT}: imports './io/env.js', a utils/io module: counted I/O is still I/O`,
      ]);
    });

    it('Z4 refuses the io timer: a reduce step may not read a clock through it', () => {
      const timer = 'packages/utils/src/io/place/io-timing.ts';
      expectFindings(planted({ [TEXT]: `import { ioTimer } from './io/place/io-timing.js';\n${CLEAN[TEXT] ?? ''}`, [timer]: 'export const ioTimer = performance;\n' }), [
        `${TEXT}: imports './io/place/io-timing.js', a utils/io module: counted I/O is still I/O`,
      ]);
    });

    it('Z11 holds root-answers.ts, which is in no zone, to the path rule, and to existing', () => {
      expectFindings(planted({ [ROOT_ANSWERS]: "import { resolve } from 'node:path';" }), [`${ROOT_ANSWERS}: value-imports 'node:path'; every synthetic path goes through synthetic-root.ts`]);
      expectFindings(without(ROOT_ANSWERS), [`${ROOT_ANSWERS}: is not a shipping source; renamed or moved?`]);
    });
  });

  describe('Z3 the zone equals its list', () => {
    it('names a module that joined, and a row that no longer belongs', () => {
      expectFindings(planted({ [OTHER]: 'export const other = 1;\n', [DEEP]: `import { other } from './plant-other.js';\n${CLEAN[DEEP] ?? ''}` }), [unlisted(OTHER)]);
      expectFindings(planted({}, { zones: { [SUBJECT]: [...ZONE, OTHER] } }), [`${OTHER}: is listed in the zone of ${SUBJECT} but no longer in it; remove the row`]);
    });

    it('names a subject with no list, and a list with no subject', () => {
      expectFindings(planted({}, { zones: {} }), [`${SUBJECT}: has no listed zone; add it to REDUCE_ZONES`]);
      expectFindings(planted({}, { zones: { [SUBJECT]: ZONE, [OTHER]: [] } }), [`${OTHER}: has a listed zone but no row in ${LIST}`]);
    });
  });

  describe('Z5 module-level state', () => {
    eachLine('a binding that can hold a memo', [
      ['const memo = new Map();', state('memo', 'a `new Map` held at module level')],
      ['const memo: Memo = new WeakMap();', state('memo', 'a `new WeakMap` held at module level')],
      ['const memo: Readonly<Map<string, string>> = new Map();', state('memo', 'a `new Map` held at module level')],
      ["const memo: ReadonlyMap<string, Set<string>> = new Map([['a', new Set()]]);", state('memo', 'a `new Set` held at module level')],
      ["interface Row { hits: string[] }\nconst memo: ReadonlyMap<string, Row> = new Map([['a', { hits: [] }]]);\nexport const f = () => { const row = memo.get('a'); row?.hits.push('b'); };", state('memo', LITERAL)],
      ['const memo: readonly { n: number }[] = [{ n: 0 }];\nexport const f = () => { for (const each of memo) each.n++; };', state('memo', LITERAL)],
      ['type Row = { readonly a: Inner };\ninterface Inner { b: string }\nconst memo: readonly Row[] = [{ a: { b: "c" } }];', state('memo', LITERAL)],
      ["import type { Gone } from './not-written.js';\nconst memo: ReadonlySet<Gone> = new Set([{ n: 0 }]);", state('memo', LITERAL)],
      ["const memo: Readonly<Record<string, string[]>> = { a: ['b'] };", state('memo', LITERAL)],
      ['const memo: ReadonlySet<Row> = new Set(rows());\nfunction rows() { return []; }', state('memo', 'the result of `rows()`, which can hold a memo')],
      ['const memo = Object.freeze([1].map((n) => ({ n })));', state('memo', LITERAL)],
      ['const memo = [[1].map((n) => n)] as const;', state('memo', 'the result of `[1].map()`, which can hold a memo')],
      ['const SQL = compareCodeUnits`a`;', state('SQL', 'the result of `compareCodeUnits()`, which can hold a memo')],
      ['let seen = 0;', state('seen', 'a reassignable `let` or `var`')],
      ['var seen = 0;', state('seen', 'a reassignable `let` or `var`')],
      ['let held: TsStandIns | undefined;', state('held', 'a reassignable `let` or `var` (a TsStandIns held across subjects)')],
      ['const held = [];', state('held', EMPTY)],
      ['const held = { a: 1 };', state('held', LITERAL)],
      ['const held = { cache: new Map() } as const;', state('held', 'a `new Map` held at module level')],
      ['const held = Object.freeze({ cache: [] });', state('held', EMPTY)],
      ['const lookup = memoize((k) => k);', impure('memoize'), state('lookup', 'the result of `memoize()`, which can hold a memo')],
      ['const lookup = (() => { const m = new Map(); return (k) => m.get(k); })();', state('lookup', 'the result of `a function()`, which can hold a memo')],
      ['export default new Set();', 'module-level state: the default export is a `new Set` held at module level'],
      ['class Held { static cache = 1; }', 'module-level state: class Held has a static `cache` that is not readonly'],
      ['class Held { static readonly cache = new Map(); }', 'module-level state: class Held has a static `cache`: a `new Map` held at module level'],
      ['class Held { static { Held.x = 1; } }', 'module-level state: class Held has a class static block, which runs when the module loads', writes('Held')],
      ['if (1) { deep(); }', STATEMENT],
    ]);
    eachLine('a write into something that outlives the subject, whatever its type says', [
      ["const T: ReadonlyMap<string, string> = new Map();\nexport const f = () => T.set('a', 'b');", writes('T')],
      ["const T = { a: 1 } as const;\nexport const f = () => { T['a'] = 2; };", writes('T')],
      ['const T = [[1]] as const;\nexport const f = () => T.at(0).push(2);', writes('T')],
      ['const T = [1] as const;\nexport const f = (v) => { [T[0]] = v; };', writes('T')],
      ['export function f(k) { return (f.memo ??= k); }', writes('f')],
      ['export function f(k) { f.count++; delete f.count; }', writes('f')],
      ['export const f = (v) => Object.assign(deep, v);', writes('deep')],
      ['export const f = (v) => { Array.memo = v; };', writes('Array')],
      ['export const f = (v) => { compareCodeUnits.memo = v; };', writes('compareCodeUnits')],
      ['const T: ReadonlySet<string> = new Set();\nexport const f = () => T as Set<string>;', 'asserts the module-level `T` to a type that is not readonly'],
      ['const T: readonly { readonly n: number }[] = [{ n: 0 }];\nexport const f = () => T as readonly { n: number }[];', 'asserts the module-level `T` to a type that is not readonly'],
    ]);

    eachLine('a regex that keeps its position between subjects', [
      ['const RE = /a/g;\nexport const f = (t) => RE.test(t);', position('/a/g')],
      ["const RE = /a/y;\nexport const f = (t) => RE['test'](t);", position('/a/y')],
      ['const RES = { js: /a/g } as const;\nexport const f = (t) => RES.js.test(t);', position('/a/g')],
      ['const RES = [/a/g] as const;\nexport const f = (t) => RES.some((re) => re.test(t));', position('/a/g')],
      ['const RE = /a/g;\nexport const f = (t) => { const re = RE; return re.test(t); };', position('/a/g')],
      ['const RE = /a/g;\nexport const f = (t) => t.replace(RE, "").search(RE);', position('/a/g')],
      ['export const RE = /a/g;', position('/a/g')],
      ['const RE = /a/g;\nexport { RE };', position('/a/g')],
      ['const RE = /a/y;\nexport const f = (t) => t.match(RE);', position('/a/y')],
      ['const RE = /a/y;\nexport const f = (t) => t.replace(RE, "");', position('/a/y')],
      ['class Held { static readonly re = /a/g; }', position('/a/g')],
    ]);

    it('a regex is free where nothing can keep its position', () => {
      const uses = "const G = /a/g;\nconst Y = /b/y;\nconst PLAIN = /c/;\nconst PARTS: readonly string[] = 'a b'.split(/ /g);\nexport const f = (t) => [t.replace(G, ''), t.replaceAll(G, ''), t.matchAll(G), t.split((G)), t.split(Y), PLAIN.test(t), /d/g.test(t), PARTS];\n";
      expectFindings(planted({ [DEEP]: `${uses}${CLEAN[DEEP] ?? ''}` }), []);
    });

    it('a constant whose type is readonly all the way down is no state, however it is made', () => {
      const schemas = 'packages/resources/src/schemas/plant.ts';
      const lines = [
        "import type { Kind } from '../schemas/plant.js';",
        "import type { Named } from './plant-other.js';",
        "interface Row extends Named { readonly kind: Kind; readonly tags: readonly string[]; readonly next?: Row }",
        "const ROWS: readonly Row[] = ['a'].flatMap((name) => rowsOf(name));",
        'const BY_NAME: ReadonlyMap<string, Row | null> = new Map(ROWS.map((row) => [row.name, row]));',
        "const GROUPS: Readonly<Record<string, readonly [key: keyof Row, at?: number]>> = { a: ['kind'] };",
        "const JOINED: string = ['a'].join('|');",
        "const DECODERS: ReadonlyMap<string, InstanceType<typeof TextDecoder>> = new Map([['a', new TextDecoder()]]);",
        'const RAW = String.raw`a`;',
        'export const rowsOf = (name) => [{ name, kind: RAW, tags: [GROUPS, JOINED, DECODERS, BY_NAME] }];',
        '',
      ];
      expectFindings(planted({
        [schemas]: "import { z } from 'zod';\nexport const KindSchema = z.enum(['x']).describe('A kind');\nexport type Kind = z.infer<typeof KindSchema>;\n",
        [OTHER]: 'export interface Named { readonly name: string }\n',
        [DEEP]: `${lines.join('\n')}${CLEAN[DEEP] ?? ''}`,
      }), []);
    });

    it('a local of the same name as a constant is not the constant', () => {
      expectFindings(planted({ [DEEP]: `const T = [1] as const;\nexport const f = () => { const T = []; T.push(1); return T; };\nexport const g = () => T;\n${CLEAN[DEEP] ?? ''}` }), []);
    });
  });

  describe('Z6 and Z7 globals and members, two imports below the subject', () => {
    eachLine('Z6 an impure global, however it is reached', [
      ['export const f = () => Date.now();', impure('Date')],
      ['export const f = () => new Date();', impure('Date')],
      ['export const f = () => process.env.HOME;', impure('process')],
      ["export const f = () => globalThis['process'];", impure('globalThis')],
      ['export const f = (at = performance) => at.now();', impure('performance')],
      ['export const f = () => ({ crypto });', impure('crypto')],
      ["export const f = () => fetch('x');", impure('fetch')],
      ['export const f = () => { const { random } = Math; return random(); };', MATH],
      ['export const f = () => Math.random();', MATH],
      ["export const f = () => Math['random']();", MATH],
      ["export const f = () => import('./plant-helper.js');", DYNAMIC],
      ['export const f = (name) => import(name);', DYNAMIC],
      ["export const f = () => require('node:fs');", impure('require')],
      ["import fs = require('node:fs');", 'loads with `import x = `, which the closure cannot follow'],
      ['export const f = () => import.meta.url;', "reads import.meta, which names this machine's paths"],
      ["export const f = () => eval('process');", impure('eval')],
      ["export const f = () => (() => 1).constructor('return process')();", reaching('constructor')],
      ['export const f = () => new Error().stack;', reaching('stack')],
      ['interface Date { readonly at: number }\nexport const f = () => Date.now();', impure('Date')],
      ['declare const Date: any;\nexport const f = () => Date.now();', impure('Date')],
      ['export const f = (process) => process;\nexport const g = () => process.cwd();', impure('process')],
      ["import type { env } from './plant-helper.js';\nexport const f = () => env;", impure('env')],
      ['export { performance };', impure('performance')],
      ['export const f = (decoder, bytes) => decoder.decode(bytes, { stream: true });', "names the option 'stream', with which a shared TextDecoder keeps bytes between subjects"],
    ]);
    eachLine('Z7 a locale-dependent member, however it is spelled', [
      ['export const f = (names) => names.sort((a, b) => a.localeCompare(b));', locale('localeCompare')],
      ['export const f = (n) => n.toLocaleString();', locale('toLocaleString')],
      ["export const f = (a, b) => a['localeCompare'](b);", locale('localeCompare')],
      ["export const f = (a, b) => { const k = 'localeCompare'; return a[k](b); };", locale('localeCompare')],
      ['export const f = (a) => { const { toLocaleUpperCase: up } = a; return up; };', locale('toLocaleUpperCase')],
      ["export const f = (a, b) => a['locale' + 'Compare'](b);", SPELLED],
      ['export const f = (a, k) => a[`locale${k}`];', SPELLED],
      ['export const f = () => new Intl.Collator();', impure('Intl')],
    ]);
  });

  describe('Z8 the subject list matches the code', () => {
    it('an empty list is a finding, and so is every reduce it leaves out', () => {
      expectFindings(planted({}, { subjects: [], zones: {} }), [
        `${LIST}: lists no subject, so no zone is checked`,
        `${LIST}: ReduceName 'plant' has no row, so none of the zone checks run on it`,
        `${STEP}: value-imports ${SUBJECT}, which ${LIST} does not list`,
      ]);
    });

    it('a ReduceName with no row, a row with no ReduceName, and a second row', () => {
      expectFindings(planted({ [STORE]: STORE_TEXT.replace("'plant'", `'plant' | '${NEW_REDUCE}'`) }), [`${LIST}: ReduceName '${NEW_REDUCE}' has no row, so none of the zone checks run on it`]);
      expectFindings(planted({}, { subjects: [ROW, { ...ROW, reduce: NEW_REDUCE }] }), [`${LIST}: '${NEW_REDUCE}' is no ReduceName`]);
      expectFindings(planted({}, { subjects: [ROW, ROW] }), [`${LIST}: 'plant' has two rows`]);
    });

    it('a union that cannot be read, and a missing store module', () => {
      const unread = (name: string): string => `${STORE}: ${name} has a member that is not a string literal, so the subject list cannot be held to it`;
      expectFindings(planted({ [STORE]: STORE_TEXT.replace("'plant'", "'plant' | `x${string}`") }), [unread('ReduceName')]);
      expectFindings(planted({ [STORE]: STORE_TEXT.replace("ReduceName = 'plant'", "Renamed = 'plant'") }), [
        `${STORE}: declares no type ReduceName, so the subject list cannot be held to it`,
        `${LIST}: 'plant' is no ReduceName`,
      ]);
      expectFindings(without(STORE), [`${STORE}: is not a shipping source; the reduce names cannot be read`]);
    });

    it('a step that imports another name, only the type, or is gone', () => {
      const missing = `${STEP}: does not import parsePlant from ${SUBJECT}`;
      expectFindings(planted({ [STEP]: "import { limits } from './plant-subject.js';\nexport const run = limits;" }), [missing]);
      expectFindings(planted({ [STEP]: "import { type parsePlant } from './plant-subject.js';" }), [missing]);
      expectFindings(planted({}, { subjects: [{ ...ROW, step: OTHER }] }), [`${OTHER}: is not a shipping source; renamed or moved?`, `${STEP}: imports parsePlant; only ${OTHER} runs it, under recording`]);
    });

    it('a subject that is gone, or no longer exports the function', () => {
      expectFindings(without(SUBJECT), [
        `${SUBJECT}: is not a shipping source; renamed or moved?`,
        `${STEP}: does not import parsePlant from ${SUBJECT}`,
        ...ZONE.map((file) => `${file}: is listed in the zone of ${SUBJECT} but no longer in it; remove the row`),
      ]);
      expectFindings(planted({ [SUBJECT]: SUBJECT_TEXT.replace('export function', 'function') }), [`${SUBJECT}: exports no function parsePlant`]);
    });

    it('a subject file the list does not name, and a subject named so its importers cannot be found', () => {
      const hidden = `${PROJECTION}/hidden-subject.ts`;
      expectFindings(planted({ [hidden]: 'export const x = 1;', [OTHER]: "import { x } from './hidden-subject.js';" }), [`${OTHER}: value-imports ${hidden}, which ${LIST} does not list`]);
      const row = { ...ROW, subject: OTHER };
      expect(zoneFindings(planted({ [OTHER]: SUBJECT_TEXT }, { subjects: [row], zones: { [OTHER]: ZONE } }))).toContain(`${OTHER}: a subject module is ${PROJECTION}/<name>-subject.ts, so its importers can be found`);
    });
  });

  describe('Z9 only the step reaches the subject function', () => {
    const onlyStep = `only ${STEP} runs it, under recording`;
    it.each([
      ["import { parsePlant } from './plant-subject.js';", `imports parsePlant; ${onlyStep}`],
      ["import { parsePlant as other } from './plant-subject.js';", `imports parsePlant; ${onlyStep}`],
      ["export { parsePlant } from './plant-subject.js';", `re-exports parsePlant; ${onlyStep}`],
      ["export * from './plant-subject.js';", `takes the whole of ${SUBJECT}, parsePlant with it; import names`],
      ["import * as subject from './plant-subject.js';", `takes the whole of ${SUBJECT}, parsePlant with it; import names`],
      ["export const load = () => import('./plant-subject.js');", `takes the whole of ${SUBJECT}, parsePlant with it; import names`],
      ["const s = require('./plant-subject.js');", `names ${SUBJECT} in a call; only a static import by the step may reach a subject`],
      ["import s = require('./plant-subject.js');", `names ${SUBJECT} in a call; only a static import by the step may reach a subject`],
    ])('another module: %s', (body, finding) => {
      expectFindings(planted({ [OTHER]: body }), [`${OTHER}: ${finding}`]);
    });

    it('another name or the type of the subject is free to import', () => {
      expectFindings(planted({ [OTHER]: "import type { parsePlant } from './plant-subject.js';\nimport { limits } from './plant-subject.js';" }), []);
    });

    it('the step may call the function, not pass it on; the subject may not rename it', () => {
      const passes = `${STEP}: passes parsePlant on instead of only calling it, so it can run without recording`;
      expectFindings(planted({ [STEP]: `${STEP_TEXT}export { parsePlant };\n` }), [passes]);
      expectFindings(planted({ [STEP]: `${STEP_TEXT}export const table = { parsePlant };\n` }), [passes]);
      expectFindings(planted({ [STEP]: `import { parsePlant as again } from './plant-subject.js';\n${STEP_TEXT}export const table = [again];\n` }), [passes]);
      expectFindings(planted({ [SUBJECT]: `${SUBJECT_TEXT}export const again = parsePlant;\n` }), [`${SUBJECT}: gives parsePlant a second name; only the step may reach it`]);
    });

    it('no package exports a subject module', () => {
      const manifests = new Map([['utils', { exports: UTILS_EXPORTS }], ['resources', { exports: { './plant': { default: './dist/projection/plant-subject.js' } } }]]);
      expectFindings(planted({}, { manifests }), [`packages/resources/package.json: exports ${SUBJECT} as './plant'; only the step may reach a subject`]);
    });
  });

  describe('Z10 the stored results that record no calls', () => {
    it('a fourth name, a stale exception, and an exception with no debt heading', () => {
      expectFindings(planted({ [STORE]: STORE_TEXT.replace("'dataSchemaVerdict'", `'dataSchemaVerdict' | '${NEW_REDUCE}'`) }), [`${STORE}: StoredReduceName '${NEW_REDUCE}' records no calls and is no named exception; make it a ReduceName with a subject`]);
      expectFindings(planted({ [STORE]: STORE_TEXT.replace(" | 'dataSchemaVerdict'", '') }), [`${STORE}: 'dataSchemaVerdict' is a named exception but no unrecorded StoredReduceName; remove the exception`]);
      expectFindings(planted({}, { debt: '# Debt\n' }), [`docs/contributing/debt.md: has no heading '${HEADING}', the reason 'dataSchemaVerdict' records no calls`]);
    });
  });
});
