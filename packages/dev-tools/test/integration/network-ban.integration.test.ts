/**
 * The network ban of `eslint.config.js`, fired on fixtures: in a published package's `src`, a request
 * is made with `fetch` from `@vibe-agent-toolkit/utils/net`, and only `io/net/primitives.ts` reaches the
 * network itself. A file with a temporary entry for a network use is let through for that name alone.
 *
 * Integration tier: it loads the repo's whole ESLint config. The rules read syntax alone, so a fixture
 * need not exist on disk.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { NETWORK, networkExemptions } from '../../src/io-boundary/network-set.cjs';
import { readScanSources } from '../../src/io-boundary/scan.js';
import { IO_BOUNDARY_TEMPORARY } from '../../src/io-boundary/temporary-entries.generated.js';
import { readWorkspaceGraph } from '../../src/workspace-graph.js';
import { syntaxRuleLinter } from '../eslint-clean-files.js';

const IMPORTS = '@typescript-eslint/no-restricted-imports';
const LOADS = 'no-restricted-syntax';
const GLOBALS = 'no-restricted-globals';
const MEMBERS = 'no-restricted-properties';
const REMEDY = '@vibe-agent-toolkit/utils/net';

const findingsOf = syntaxRuleLinter(PROJECT_ROOT, [IMPORTS, LOADS, GLOBALS, MEMBERS]);

const FILE = 'packages/cli/src/commands/planted.ts';
const PRIMITIVES = 'packages/utils/src/io/net/primitives.ts';
const STATIC_HTTPS = "import https from 'node:https';\nexport const get = https.get;\n";
const LAZY_HTTPS = "export const load = (): Promise<unknown> => import('node:https');\n";
const BARE_FETCH = "export const answer = fetch('http://127.0.0.1/');\n";

/** Every spelling of every banned module: a built-in with and without `node:`, a package and a file of it. */
const SPECIFIERS = [
  ...NETWORK.builtins.flatMap((name) => [name, `node:${name}`]),
  ...NETWORK.packages.flatMap((name) => [name, `${name}/dist/index.js`]),
];

describe('the network ban', () => {
  it.each(SPECIFIERS)('refuses %s, imported and loaded', async (specifier) => {
    expect(await findingsOf(FILE, `import * as taken from '${specifier}';\nexport const x = taken;\n`)).toEqual([expect.stringContaining(`${IMPORTS}: `)]);
    expect(await findingsOf(FILE, `export const x: unknown = import('${specifier}');\n`)).toEqual([expect.stringContaining(`${LOADS}: `)]);
  });

  it.each(NETWORK.globals)('refuses the global %s, bare, as a member and destructured', async (name) => {
    expect(await findingsOf(FILE, `export const x: unknown = ${name};\n`)).toEqual([expect.stringContaining(`${GLOBALS}: `)]);
    expect(await findingsOf(FILE, `export const x: unknown = globalThis.${name};\n`)).toEqual([expect.stringContaining(`${MEMBERS}: `)]);
    expect(await findingsOf(FILE, `const { ${name}: x } = globalThis;\nexport { x };\n`)).toEqual([expect.stringContaining(`${MEMBERS}: `)]);
  });

  it.each<readonly [what: string, code: string, rule: string]>([
    ['a call of fetch', BARE_FETCH, GLOBALS],
    ['a constructor', "export const socket = new WebSocket('ws://127.0.0.1/');\n", GLOBALS],
    ['fetch by a string member', "export const x: unknown = globalThis['fetch'];\n", MEMBERS],
    ['fetch off global', 'export const x: unknown = global.fetch;\n', MEMBERS],
    ['fetch destructured by its own name', 'const { fetch } = globalThis;\nexport const x: unknown = fetch;\n', MEMBERS],
    ['a named import', "import { request } from 'node:http';\nexport const x = request;\n", IMPORTS],
    ['a value beside a type', "import { type Server, createServer } from 'node:http';\nexport const x = (): Server => createServer();\n", IMPORTS],
    ['a bare import', "import 'undici';\n", IMPORTS],
    ['a re-export', "export { request } from 'node:http';\n", IMPORTS],
    ['a star re-export', "export * from 'node:net';\n", IMPORTS],
    ['an import-equals', "import http = require('node:http');\nexport const x = http.get;\n", IMPORTS],
    ['a template literal', 'export const x: unknown = import(`node:tls`);\n', LOADS],
    ['a require', "export const x: unknown = require('https');\n", LOADS],
    ['createRequire called in place', "import { createRequire } from 'node:module';\nexport const x: unknown = createRequire(import.meta.url)('undici');\n", LOADS],
  ])('refuses %s', async (_what, code, rule) => {
    const findings = await findingsOf(FILE, code);
    expect(findings).toEqual([expect.stringContaining(`${rule}: `)]);
    expect(findings[0]).toContain(REMEDY);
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
    expect(await findingsOf(file, STATIC_HTTPS)).toEqual([expect.stringContaining(`${IMPORTS}: `)]);
    expect(await findingsOf(file, "export const load = () => import('node:https');\n")).toEqual([expect.stringContaining(`${LOADS}: `)]);
    expect(await findingsOf(file, BARE_FETCH)).toEqual([expect.stringContaining(`${GLOBALS}: `)]);
  });

  it('holds in a CommonJS file, which has no import to refuse', async () => {
    const file = 'packages/cli/src/planted.cjs';
    expect(await findingsOf(file, "module.exports = require('node:https');\n")).toEqual([expect.stringContaining(`${LOADS}: `)]);
    expect(await findingsOf(file, "module.exports = fetch('http://127.0.0.1/');\n")).toEqual([expect.stringContaining(`${GLOBALS}: `)]);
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
    expect(await findingsOf(FILE, code)).toEqual([]);
  });

  it.each([
    PRIMITIVES,
    'packages/cli/test/planted.test.ts',
    'packages/cli/test/helpers/planted.ts',
    'packages/utils/src/testing/planted.ts',
    'packages/dev-tools/src/planted.ts',
  ])('says nothing in %s', async (file) => {
    expect(await findingsOf(file, STATIC_HTTPS + LAZY_HTTPS + BARE_FETCH)).toEqual([]);
  });

  it('keeps the other restrictions of the one file that may reach the network', async () => {
    expect(await findingsOf(PRIMITIVES, "export const load = (): Promise<unknown> => import('tar');\n")).toEqual([expect.stringContaining(`${LOADS}: `)]);
    expect(await findingsOf(PRIMITIVES, 'export class Refused extends Error {}\n')).toEqual([expect.stringContaining(`${LOADS}: `)]);
  });
});

const ALL = Object.values(NETWORK).flat();
/** A file that imports every banned module and names every banned global. */
const EVERY_NAME = [
  ...[...NETWORK.builtins, ...NETWORK.packages].map((name, at) => `import * as m${String(at)} from '${name}';`),
  `export const globals = [${NETWORK.globals.join(', ')}];`,
].join('\n');

/** The network names `file` may import or name: those no finding quotes. */
async function letThroughIn(file: string): Promise<string[]> {
  const findings = await findingsOf(file, EVERY_NAME);
  expect(findings.filter((finding) => finding.startsWith('fatal'))).toEqual([]);
  return ALL.filter((name) => !findings.some((finding) => finding.includes(`'${name}'`)));
}

/** The name in an entry's label: `https` of `builtin node:https#get`. */
function nameIn(label: string): string {
  const [use = ''] = label.split('#');
  return use.slice(use.indexOf(' ') + 1).replace('node:', '');
}

describe('the exemptions of the network ban', () => {
  it('are the temporary entries for a network use, name by name and both ways, over every file the scan reads', async () => {
    const files = [...readScanSources(readWorkspaceGraph(PROJECT_ROOT).packages).keys()].filter((file) => file.includes('/src/'));
    const exempt: Record<string, string[]> = {};
    for (const file of files) {
      const names = await letThroughIn(file);
      if (names.length > 0) exempt[file] = names;
    }

    // Off the parsed list, not the reader the config uses, so a name that reader misses shows here.
    const entered: Record<string, string[]> = {};
    for (const [file, labels] of Object.entries(IO_BOUNDARY_TEMPORARY)) {
      const used = new Set(labels.map((label) => nameIn(label)));
      const names = ALL.filter((name) => used.has(name));
      if (names.length > 0 && files.includes(file)) entered[file] = names;
    }

    expect(exempt).toEqual({ ...entered, [PRIMITIVES]: ALL });
  });

  it('let an exempt file import or name what it has an entry for, and no other, and load nothing late', async () => {
    const text = readFileSync(safePath.join(PROJECT_ROOT, 'packages/dev-tools/src/io-boundary/temporary-entries.generated.ts'), 'utf8');
    for (const { file, names } of networkExemptions(text)) {
      expect(await findingsOf(file, BARE_FETCH)).toHaveLength(names.includes('fetch') ? 0 : 1);
      expect(await findingsOf(file, STATIC_HTTPS)).toHaveLength(names.includes('https') ? 0 : 1);
      expect(await findingsOf(file, "import net from 'node:net';\nexport const x = net;\n")).toHaveLength(names.includes('net') ? 0 : 1);
      expect(await findingsOf(file, LAZY_HTTPS)).toHaveLength(1);
    }
  });
});
