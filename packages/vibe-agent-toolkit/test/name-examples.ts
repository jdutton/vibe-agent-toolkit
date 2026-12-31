/** What the two maps of `modules/` that ask what a name refers to say of small files: each text, and what is found, with its line. */

const P = "'@scope/connection'";

type Cases = readonly (readonly [text: string, found: readonly string[]])[];
const each = (found: readonly string[], texts: readonly string[]): Cases => texts.map((text) => [text, found]);

/** `bare-fetch.map.ts`: the module a `fetch` is imported from, or `global`. */
export const FETCHES: Cases = [
  ["import { fetch } from '@example/net';\nfetch('x');\nconst d = { fetch };\ntype D = { fetch: typeof fetch };\nconst make = (d: { fetch: typeof fetch }) => d.fetch('x');", ['@example/net 2', '@example/net 3']],
  ["import net = require('m');\nimport fetch = net.fetch;\nfetch('x');", ['global 3']],
  ["export import fetch = require('node-fetch'); fetch('x')", ['node-fetch 1']],
  ...each(['global 1'], [
    "fetch('x')", "globalThis.fetch('x')", "(globalThis as any).fetch('x')", "globalThis!.fetch('x')", "globalThis?.fetch('x')", "globalThis['fetch']('x')", "(window.self as any)['fetch']('x')", "window.window.fetch('x')",
    "const { fetch } = globalThis; fetch('x')", "const { fetch: send } = globalThis as any; send('x')", "const { 'fetch': send } = window; send('x')", "export {}; declare const fetch: any; fetch('x')", "import type { fetch } from 'm'; fetch('x')",
    'export function get(url: string, send = fetch) { return fetch(url); function fetch(u: string) { return send(u); } }', "globalThis[`fetch`]('x')", "const { ['fetch']: f } = globalThis; f('x')", 'const { [`fetch`]: f } = globalThis;',
    'const { fetch = 1 as any } = globalThis;', "(globalThis.fetch)('x')", 'globalThis.fetch = mock;', 'export default fetch;', 'export { fetch };', 'const f = fetch<string>; ', "const C = class fetch { @d(fetch('x')) m() {} };", "if (typeof fetch === 'undefined') {}", 'var fetch = globalThis.fetch;',
  ]),
  ...each([], [
    "api.fetch('x')", "const g = (fetch: any) => fetch('x')", "import { fetch as f } from 'm'; f('x')", "function f(globalThis: any) { globalThis.fetch('x'); }", 'class A implements fetch {}', 'interface A extends fetch {}', "import type { fetch } from 'm'; export type F = typeof fetch;",
    // What it misses.
    "const g = globalThis; g.fetch('x')", '({ fetch: send } = globalThis)', "const { ...all } = globalThis; all.fetch('x')", 'const { window: { fetch: send } } = globalThis', "const k = 'fetch'; globalThis[k]('x')", "Reflect.get(globalThis, 'fetch')('x')",
    "((send = globalThis) => send.fetch('x'))()", "(<any>globalThis).fetch('x')", "top.fetch('x')", "export { fetch } from 'node-fetch'", "export { fetch as default } from 'node-fetch';", "(globalThis ?? window).fetch('x')", "(0, globalThis).fetch('x')",
    "for (const { fetch } of [globalThis]) fetch('x')", "function f({ fetch } = globalThis) { fetch('x'); }", "import f = globalThis.fetch; f('x');", "globalThis['fetch' as const]('x')", "globalThis[('fetch')]('x')", "vi.spyOn(globalThis, 'fetch')",
    "async function f() { const { fetch } = await import('node-fetch'); fetch('x'); }", "const { fetch } = require('node-fetch'); fetch('x')",
  ]),
];

/** `guarded-calls.map.ts`: how a name of the package is used, and which. */
export const CALLS: Cases = [
  [`import { rawPool as p, other } from ${P};\nimport { rawPool } from './mine';\np(); rawPool();\nconst f = (p: () => void) => p();\nother;`, ['use rawPool 3', 'use other 5']],
  [`import * as c from ${P};\nc.rawPool();`, ['use * 2']],
  [`import c from ${P};\nc();`, ['use default 2']],
  [`import c, {} from ${P};\nc()`, ['use default 2']],
  [`import c = require(${P});\nc.rawPool();`, ['use * 2']],
  [`import type * as c from ${P};\nlet x: c.T;`, ['use * 2']],
  [`import defer * as c from ${P};\nc.x()`, ['use * 2']],
  [`export { rawPool, x as y } from ${P};`, ['reexport rawPool 1', 'reexport x 1']],
  [`import { rawPool } from ${P};\nexport { rawPool as z };`, ['use rawPool 2']],
  [`import { pool } from ${P};\nexport default pool;`, ['use pool 2']],
  [`import { 'a b' as q } from ${P};\nq();`, ['use a b 2']],
  [`namespace N { import c = require(${P}); c.x(); }`, ['use * 1']],
  [`declare module 'x' { import { p } from ${P}; const a: typeof p; }`, ['use p 1']],
  // A declaration in the function's body does not answer there.
  [`import { rawPool as p } from ${P};\nexport function f(a = p) { function p() {} return a; }`, ['use rawPool 2']],
  [`import { key as k } from ${P};\nexport const o = { [k()]() { const k = 1; return k; } };`, ['use key 2']],
  // The name of the package, written with an escape.
  ["import * as c from '\\x40scope/connection';\nc.x();", ['use * 2']],
  ["import c = require('@scope\\/connection');\nc.x();", ['use * 2']],
  ...each(['other * 1'], [
    `export * from ${P};`, `export * as c from ${P};`, `const { a } = await import(${P});`, `const c = require(${P});`, `let t: import(${P}).Pool;`, `import ${P};`, `export import c = require(${P});`, `declare const require: (n: string) => any; const c = require(${P});`,
    `import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); load(${P});`, `const f = (require: any) => require(${P});`, `const at = ${P};`, 'require.resolve(`@scope/connection`);', `mock(${P});`,
    `export {} from ${P};`, `import {} from ${P};`, `export type {} from ${P};`, "require('@scope/conn\\\nection');", `import {} from ${P} with { type: 'json' };`,
  ]),
  ...each([], ["import('@scope/' + 'connection'); import '@scope/connection/pool';", `import { a } from ${P};`, `import type { pool } from ${P};\npool();`, `import { type T } from ${P};`]),
];
