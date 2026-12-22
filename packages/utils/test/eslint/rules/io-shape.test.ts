/**
 * `io-shape`: a purpose handed to `outside.*` (or to the io network `fetch`) and a module name handed
 * to a loader are string literals, so a search of the source finds every one.
 */

import { describe, it } from 'vitest';

import { type CaseError, expectRulePasses, type InvalidCase, RULE_TESTER_CASES, type RuleCases, type ValidCase } from '../rule-tester.js';

const UTILS_IO = "'@vibe-agent-toolkit/utils/io'";
const IMPORT_OUTSIDE = `import { outside } from ${UTILS_IO};`;
const PRODUCT_FILE = 'packages/x/src/lib/run.ts';
const NET = "'../io/net/primitives.js'";

const purpose = (call: string): CaseError => ({ messageId: 'purposeNotLiteral', data: { call } });
const value = (call: string): CaseError => ({ messageId: 'purposeCallAsValue', data: { call } });
const loader = (name: string): CaseError => ({ messageId: 'moduleNotLiteral', data: { loader: name } });

const valid = (code: string, filename = PRODUCT_FILE): ValidCase => ({ code, filename });
const invalid = (code: string, ...errors: CaseError[]): InvalidCase => ({ code, filename: PRODUCT_FILE, errors });

const PURPOSES: RuleCases = {
  valid: [
    valid(`${IMPORT_OUTSIDE} outside.statSync('vatState', p);`),
    valid(`${IMPORT_OUTSIDE} outside.statSync(\`vatState\`, p);`),
    valid(`${IMPORT_OUTSIDE} outside.realpathSync.native('vatState', p);`),
    valid(`${IMPORT_OUTSIDE} (outside.statSync as Stat)('vatState', p);`),
    valid(`import { outside as away } from ${UTILS_IO}; await away.stat('vatState', p);`),
    valid(`${IMPORT_OUTSIDE} const { statSync } = outside; statSync('vatState', p);`),
    valid(`${IMPORT_OUTSIDE} type Stat = typeof outside.statSync;`),
    valid(`${IMPORT_OUTSIDE} const { statSync } = outside; type Stat = typeof statSync;`),
    valid(`import { fetch } from ${UTILS_IO}; await fetch('webContent', url);`),
    valid(`import { fetch } from ${NET}; await fetch('webContent', url);`),
    // The ordinary operations of the same modules take no purpose.
    valid(`import { statSync } from ${UTILS_IO}; statSync(p);`),
    valid(`import * as io from ${UTILS_IO}; io.statSync(p); const read = io.readFileSync;`),
    valid("import * as fs from 'node:fs'; fs.statSync(p); const read = fs.readFileSync;"),
    // The global fetch, and names that only look like the io ones.
    valid('await fetch(url);'),
    valid("import { fetch } from 'undici'; await fetch(url);"),
    valid("import { fetch } from '../http/primitives.js'; await fetch(url);"),
    valid('const outside = { statSync() {} }; outside.statSync(p);'),
    valid("import { outside } from './elsewhere.js'; outside.statSync(why, p);"),
  ],
  invalid: [
    invalid(`${IMPORT_OUTSIDE} outside.stat(purpose, p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside?.stat(purpose, p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside['stat'](purpose, p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside[name](purpose, p);`, purpose('outside[...]')),
    invalid(`${IMPORT_OUTSIDE} outside.stat!(purpose, p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside.realpathSync.native(purpose, p);`, purpose('outside.realpathSync')),
    invalid(`${IMPORT_OUTSIDE} outside.stat(ready ? 'vatState' : 'vatAsset', p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside.stat(\`vat\${kind}\`, p);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside.stat(...args);`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside.stat();`, purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} outside.stat(1, p);`, purpose('outside.stat')),
    invalid(`import { outside as away } from ${UTILS_IO}; away.stat(purpose, p);`, purpose('outside.stat')),
    invalid(`import * as io from ${UTILS_IO}; io.outside.stat(purpose, p);`, purpose('outside.stat')),
    invalid(`const io = await import(${UTILS_IO}); io.outside.stat(purpose, p);`, purpose('outside.stat')),
    invalid(`(await import(${UTILS_IO})).outside.stat(purpose, p);`, purpose('outside.stat')),
    invalid("import { outside } from '../io/fs/primitives.js'; outside.stat(purpose, p);", purpose('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} const { stat: look } = outside; look(purpose, p);`, purpose('outside.stat')),
    invalid(`import { fetch } from ${UTILS_IO}; await fetch(purpose, url);`, purpose('fetch')),
    invalid(`import { fetch as get } from ${NET}; await get(purpose, url);`, purpose('fetch')),
    invalid(`import * as net from ${NET}; await net.fetch(purpose, url);`, purpose('fetch')),
    // Handed on, the call that states the purpose is somewhere this file does not show.
    invalid(`${IMPORT_OUTSIDE} const look = outside.stat;`, value('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} run(outside.stat);`, value('outside.stat')),
    invalid(`import { fetch } from ${UTILS_IO}; run({ fetch });`, value('fetch')),
  ],
};

const LOADERS: RuleCases = {
  valid: [
    valid("await import('./a.js');"),
    valid('await import(`./a.js`);'),
    valid("const fs = require('node:fs');"),
    valid("import.meta.resolve('some-package');"),
    valid("import fs = require('node:fs');"),
    valid("type A = import('./a.js').A;"),
    valid('registry.require(name); path.resolve(name); import.meta.dirname;'),
  ],
  invalid: [
    invalid('await import(name);', loader('import()')),
    invalid('await import(`./${name}.js`);', loader('import()')),
    invalid("await import('./' + name);", loader('import()')),
    invalid('await import(pathToFileURL(p).href);', loader('import()')),
    invalid('require(name);', loader('require()')),
    invalid('require();', loader('require()')),
    invalid('const require = createRequire(import.meta.url); require(name);', loader('require()')),
    invalid('import.meta.resolve(name);', loader('import.meta.resolve()')),
    invalid("import.meta['resolve'](name);", loader('import.meta.resolve()')),
  ],
};

describe('io-shape', () => {
  it(`${RULE_TESTER_CASES} for a purpose`, () => { expectRulePasses('io-shape', PURPOSES); });
  it(`${RULE_TESTER_CASES} for a module name`, () => { expectRulePasses('io-shape', LOADERS); });
});
