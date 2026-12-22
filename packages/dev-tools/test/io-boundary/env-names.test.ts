/**
 * ENV_NAMES held to its uses, both ways, planted in memory. The real tree is held by the integration tier.
 */

import { describe, expect, it } from 'vitest';

import { envNameFindings } from '../../src/io-boundary/env-names.js';
import { scanSources } from '../../src/io-boundary/scan.js';

const ENV = 'packages/utils/src/io/env.ts';
const FILE = 'packages/planted/src/a.ts';
const IMPORT = "import { readEnv, setEnv } from '@vibe-agent-toolkit/utils/io';";

const REGISTRY = `export const CACHE_ENV = 'VAT_CACHE';
export const ENV_NAMES = ['VAT_CACHE'] as const;
export function readEnv(name) { return process.env[name]; }`;

function findingsFor(body: string, registry = REGISTRY): string[] {
  const sources = new Map([[ENV, registry], [FILE, body]]);
  return envNameFindings({ sources, uses: scanSources(sources).uses });
}

const UNUSED = `${ENV}: ENV_NAMES lists 'VAT_CACHE', which no scanned source reads or writes; delete it`;

describe('a name in ENV_NAMES is used', () => {
  it.each([
    ['a literal read', `${IMPORT} readEnv('VAT_CACHE');`],
    ['a literal write', `${IMPORT} setEnv('VAT_CACHE', '0');`],
    ['a literal handed to a helper', "knob('VAT_CACHE');"],
    ['the constant that holds it', "import { CACHE_ENV } from '@vibe-agent-toolkit/utils/io'; readFlag(CACHE_ENV);"],
    ['an unmigrated read', 'process.env.VAT_CACHE;'],
    ['an unmigrated write', "process.env.VAT_CACHE = '0';"],
  ])('by %s', (_form, body) => {
    expect(findingsFor(body)).toEqual([]);
  });

  it.each([
    ['nothing', ''],
    ['a comment', '// VAT_CACHE'],
    ['a type', "type Name = 'VAT_CACHE';"],
    ['a type-only import of the constant', "import { type CACHE_ENV } from '@vibe-agent-toolkit/utils/io';"],
    ['a re-export of the constant', "export { CACHE_ENV } from './env.js';"],
  ])('red: only %s names it', (_form, body) => {
    expect(findingsFor(body)).toEqual([UNUSED]);
  });
});

describe('a name VAT uses is in ENV_NAMES', () => {
  const used = "knob('VAT_CACHE');";
  const computed = (call: string): string =>
    `${FILE}:1: ${call}() is given a name that cannot be read off the source; pass a literal of ENV_NAMES or its exported constant`;

  it.each([
    ['a constant', "import { CACHE_ENV, readEnv } from '@vibe-agent-toolkit/utils/io'; readEnv(CACHE_ENV);"],
    ['a local const', `${IMPORT} const name = 'VAT_CACHE'; readEnv(name);`],
    ['a choice of literals', `${IMPORT} readEnv(a ? 'VAT_CACHE' : 'VAT_CACHE');`],
    ['a constant off a namespace', "import * as io from '@vibe-agent-toolkit/utils/io'; knob('VAT_CACHE'); io.readEnv(io.CACHE_ENV);"],
    ['a readEnv that is not VAT\'s', `${used} function readEnv(name) {} readEnv(some);`],
  ])('accepts %s', (_form, body) => {
    expect(findingsFor(body)).toEqual([]);
  });

  it.each([
    ['a variable', `${IMPORT} ${used} readEnv(someVariable);`, 'readEnv'],
    ['a parameter', `${IMPORT} ${used} const f = (name) => readEnv(name);`, 'readEnv'],
    ['a built name', `${IMPORT} ${used} setEnv('VAT_' + x, '1');`, 'setEnv'],
    ['one branch of a choice', `${IMPORT} readEnv(a ? 'VAT_CACHE' : b);`, 'readEnv'],
    ['a renamed import', `import { readEnv as r } from './env.js'; ${used} r(x);`, 'readEnv'],
    ['a const alias', `${IMPORT} ${used} const read = readEnv; read(x);`, 'readEnv'],
    ['a namespace', `import * as io from './env.js'; ${used} io.readEnv(x);`, 'readEnv'],
    ['no argument', `${IMPORT} ${used} readEnv();`, 'readEnv'],
  ])('red: %s', (_form, body, call) => {
    expect(findingsFor(body)).toEqual([computed(call)]);
  });

  it.each([
    ['to a function', `${IMPORT} ${used} names.map(readEnv);`],
    ['in a let', `${IMPORT} ${used} let read = readEnv;`],
    ['in an object', `${IMPORT} ${used} const deps = { readEnv };`],
    ['off a namespace', `import * as io from './env.js'; ${used} const deps = { read: io.readEnv };`],
  ])('red: readEnv handed on %s', (_form, body) => {
    expect(findingsFor(body)).toEqual([`${FILE}:1: hands readEnv on, so the names it is given cannot be read off the source; call it here with a literal of ENV_NAMES`]);
  });

  it('red: a name nobody declared, read either way', () => {
    expect(findingsFor(`${IMPORT} ${used} readEnv('VAT_NEW' as never); process.env.VAT_OLD;`)).toEqual([
      `${FILE}:1: names 'VAT_NEW', which ENV_NAMES does not list; add it to ${ENV}`,
      `${FILE}:1: names 'VAT_OLD', which ENV_NAMES does not list; add it to ${ENV}`,
    ]);
  });

  const unlisted = `${FILE}:1: names 'VAT_NEW', which ENV_NAMES does not list; add it to ${ENV}`;

  it.each([
    ['a parameter named env', "const f = (env) => env['VAT_NEW'];"],
    ['a member', 'const f = (env) => env?.VAT_NEW;'],
    ['a value whose name ends in Env', "const f = (childEnv) => { childEnv['VAT_NEW'] = '1'; };"],
    ['a property named env', "const f = (options) => options.env['VAT_NEW'];"],
    ['a value typed as an environment', "function f(source: NodeJS.ProcessEnv) { return source['VAT_NEW']; }"],
    ['a name in a const', "const NAME = 'VAT_NEW'; const f = (env) => env[NAME];"],
    ['a destructuring', 'function f(env) { const { VAT_NEW: value } = env; }'],
  ])('red: a name read off a copied environment, by %s', (_form, body) => {
    expect(findingsFor(`${used} ${body}`)).toEqual([unlisted]);
  });

  it.each([
    ['a listed name', "const f = (env) => env['VAT_CACHE'];"],
    ['a constant', "import { CACHE_ENV } from './env.js'; const f = (env) => env[CACHE_ENV];"],
    ['a member no variable is called', `${used} const f = (env) => env.length;`],
    ['a name the operator chose', `${used} const f = (env, name) => env[name];`],
    ['a value that is no environment', `${used} const f = (table) => table['VAT_NEW'];`],
  ])('accepts %s read off a value', (_form, body) => {
    expect(findingsFor(body)).toEqual([]);
  });

  it('red: a constant of env.ts that ENV_NAMES leaves out', () => {
    expect(findingsFor(used, `${REGISTRY} export const NEW_ENV = 'VAT_NEW';`)).toEqual([`${ENV}: NEW_ENV holds 'VAT_NEW', which ENV_NAMES does not list; add it`]);
  });

  it('red: with no names to look for, it says so instead of passing', () => {
    expect(envNameFindings({ sources: new Map(), uses: [] })).toEqual([`${ENV}: no name could be read from ENV_NAMES, so nothing was checked`]);
  });
});
