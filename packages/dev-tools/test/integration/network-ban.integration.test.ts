/**
 * `io/only-in-io-files` on the names that reach the network: in shipping code a request is made with
 * `fetch` from `@vibe-agent-toolkit/utils/net`, and every direct one is told so.
 *
 * Integration tier: it loads the repo's whole ESLint config. The rule reads syntax alone, so a fixture
 * need not exist on disk.
 */

import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { NETWORK } from '../../src/io-boundary/io-set.cjs';
import { syntaxRuleLinter } from '../eslint-clean-files.js';

const RULE = 'io/only-in-io-files';
const LOADS = 'no-restricted-syntax';
const REMEDY = 'make a request with fetch from @vibe-agent-toolkit/utils/net';

const ruleFindingsOf = syntaxRuleLinter(PROJECT_ROOT, [RULE]);
const loadFindingsOf = syntaxRuleLinter(PROJECT_ROOT, [LOADS]);

/** The network uses the rule refuses in `code`, each as `<kind> <member>`; every other finding is dropped. */
async function networkUsesOf(file: string, code: string): Promise<string[]> {
  const findings = await ruleFindingsOf(file, code);
  expect(findings.filter((finding) => finding.startsWith('fatal'))).toEqual([]);
  return findings.filter((finding) => finding.includes(REMEDY)).map((finding) => /`([^`]+)`/.exec(finding)?.[1] ?? finding);
}

const FILE = 'packages/cli/src/commands/planted.ts';
const PRIMITIVES = 'packages/utils/src/io/net/primitives.ts';
const STATIC_HTTPS = "import https from 'node:https';\nexport const get = https.get;\n";
const LAZY_HTTPS = "export const load = (): Promise<unknown> => import('node:https');\n";
const HTTPS_USE = 'builtin node:https#*';
const BARE_FETCH = "export const answer = fetch('http://127.0.0.1/');\n";

/** Every spelling of every banned module: a built-in with and without `node:`, a package and a file of it. */
const SPECIFIERS = [
  ...NETWORK.builtins.flatMap((name) => [name, `node:${name}`]),
  ...NETWORK.packages.flatMap((name) => [name, `${name}/dist/index.js`]),
];

describe('a direct use of the network', () => {
  it.each(SPECIFIERS)('refuses %s, imported and loaded', async (specifier) => {
    const use = NETWORK.builtins.some((name) => specifier === name || specifier === `node:${name}`)
      ? `builtin node:${specifier.replace('node:', '')}#*`
      : `package ${specifier.replace('/dist/index.js', '')}`;
    expect(await networkUsesOf(FILE, `import * as taken from '${specifier}';\nexport const x = taken;\n`)).toEqual([use]);
    expect(await networkUsesOf(FILE, `export const x: unknown = import('${specifier}');\n`)).toEqual([use]);
  });

  it.each(NETWORK.globals)('refuses the global %s, bare, as a member and destructured', async (name) => {
    expect(await networkUsesOf(FILE, `export const x: unknown = ${name};\n`)).toEqual([`global ${name}`]);
    expect(await networkUsesOf(FILE, `export const x: unknown = globalThis.${name};\n`)).toEqual([`global ${name}`]);
    expect(await networkUsesOf(FILE, `const { ${name}: x } = globalThis;\nexport { x };\n`)).toEqual([`global ${name}`]);
  });

  it.each<readonly [what: string, code: string, use: string]>([
    ['a call of fetch', BARE_FETCH, 'global fetch'],
    ['a constructor', "export const socket = new WebSocket('ws://127.0.0.1/');\n", 'global WebSocket'],
    ['fetch by a string member', "export const x: unknown = globalThis['fetch'];\n", 'global fetch'],
    ['fetch off global', 'export const x: unknown = global.fetch;\n', 'global fetch'],
    ['fetch destructured by its own name', 'const { fetch } = globalThis;\nexport const x: unknown = fetch;\n', 'global fetch'],
    ['a named import', "import { request } from 'node:http';\nexport const x = request;\n", 'builtin node:http#request'],
    ['a value beside a type', "import { type Server, createServer } from 'node:http';\nexport const x = (): Server => createServer();\n", 'builtin node:http#createServer'],
    ['a bare import', "import 'undici';\n", 'package undici'],
    ['a re-export', "export { request } from 'node:http';\n", 'builtin node:http#request'],
    ['a star re-export', "export * from 'node:net';\n", 'builtin node:net#*'],
    ['an import-equals', "import http = require('node:http');\nexport const x = http.get;\n", 'builtin node:http#*'],
    ['a template literal', 'export const x: unknown = import(`node:tls`);\n', 'builtin node:tls#*'],
    ['a require', "export const x: unknown = require('https');\n", 'builtin node:https#*'],
    ['createRequire called in place', "import { createRequire } from 'node:module';\nexport const x: unknown = createRequire(import.meta.url)('undici');\n", 'package undici'],
  ])('refuses %s', async (_what, code, use) => {
    expect(await networkUsesOf(FILE, code)).toEqual([use]);
  });

  it.each([
    'packages/utils/src/planted.ts',
    'packages/utils/src/io/net/policy.ts',
    'packages/utils/src/io/fs/primitives.ts',
    'packages/utils/src/io/archive/primitives.ts',
    'packages/utils/src/git-no-answer.ts',
    'packages/utils/src/errors/vat-error.ts',
    'packages/resources/src/parse-pool.ts',
    'packages/cli/src/planted.cts',
    'packages/cli/src/planted.mts',
    'packages/cli/src/planted.js',
    'packages/cli/src/planted.mjs',
  ])('holds in %s, whatever else that file is let do', async (file) => {
    expect(await networkUsesOf(file, STATIC_HTTPS)).toEqual([HTTPS_USE]);
    expect(await networkUsesOf(file, "export const load = () => import('node:https');\n")).toEqual([HTTPS_USE]);
    expect(await networkUsesOf(file, BARE_FETCH)).toEqual(['global fetch']);
  });

  it('holds in a CommonJS file, which has no import to refuse', async () => {
    const file = 'packages/cli/src/planted.cjs';
    expect(await networkUsesOf(file, "module.exports = require('node:https');\n")).toEqual([HTTPS_USE]);
    expect(await networkUsesOf(file, "module.exports = fetch('http://127.0.0.1/');\n")).toEqual(['global fetch']);
  });

  it.each<readonly [what: string, code: string]>([
    ['a parameter', 'export const f = (fetch: (url: string) => string): string => fetch("x");\n'],
    ['a local', 'export function f(): number {\n  const fetch = (): number => 1;\n  return fetch();\n}\n'],
    ['a function', 'function fetch(): number { return 1; }\nexport const x = fetch();\n'],
    ['the approved fetch', "import { fetch } from '@vibe-agent-toolkit/utils/net';\nexport const x = fetch;\n"],
    ['a property', 'export const f = (client: { fetch(): void }): void => { client.fetch(); };\n'],
    // Types are erased: the boundary scan reads none of these as a use either.
    ['a type-only import', "import type { IncomingMessage } from 'node:http';\nexport type A = IncomingMessage;\n"],
    ['a name marked type', "import { type IncomingMessage } from 'node:http';\nexport type A = IncomingMessage;\n"],
    ['a type-only namespace', "import type * as Library from 'proxy-agent';\nexport type A = typeof Library;\n"],
    ['a type re-export', "export type { IncomingMessage } from 'node:http';\n"],
    ['an inline type', "export type A = import('node:http').IncomingMessage;\n"],
    ['the type of the global', 'export type A = typeof fetch;\n'],
    ['a name that only looks like one', "import a from './http.js';\nimport b from 'undici-types';\nimport c from 'node:path';\nexport const all = [a, b, c];\n"],
  ])('says nothing about %s', async (_what, code) => {
    expect(await ruleFindingsOf(FILE, code)).toEqual([]);
  });

  it('lets the network primitives use what their row names, and nothing else that reaches the network', async () => {
    expect(await networkUsesOf(PRIMITIVES, STATIC_HTTPS + LAZY_HTTPS + BARE_FETCH)).toEqual(['global fetch']);
  });

  it.each([
    'packages/cli/test/planted.test.ts',
    'packages/cli/test/helpers/planted.ts',
    'packages/utils/src/testing/planted.ts',
    'packages/dev-tools/src/planted.ts',
  ])('says nothing in %s', async (file) => {
    expect(await ruleFindingsOf(file, STATIC_HTTPS + LAZY_HTTPS + BARE_FETCH)).toEqual([]);
  });

  it('keeps the other restrictions of the one file that may reach the network', async () => {
    expect(await loadFindingsOf(PRIMITIVES, "export const load = (): Promise<unknown> => import('tar');\n")).toEqual([expect.stringContaining(`${LOADS}: `)]);
    expect(await loadFindingsOf(PRIMITIVES, 'export class Refused extends Error {}\n')).toEqual([expect.stringContaining(`${LOADS}: `)]);
  });
});
