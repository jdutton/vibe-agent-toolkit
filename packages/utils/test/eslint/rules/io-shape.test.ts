/**
 * `io-shape`: a purpose handed to `outside.*` or to `utils/net`'s `fetch`, and a module name handed to a loader are string
 * literals, so a search of the source finds every one.
 */

import { describe, it } from 'vitest';

import { type CaseError, expectRulePasses, type InvalidCase, RULE_TESTER_CASES, type RuleCases, type ValidCase } from '../rule-tester.js';

const UTILS_IO = "'@vibe-agent-toolkit/utils/io'";
const IMPORT_OUTSIDE = `import { outside } from ${UTILS_IO};`;
const UTILS_NET = "'@vibe-agent-toolkit/utils/net'";
const IMPORT_FETCH = `import { fetch } from ${UTILS_NET};`;
const PRODUCT_FILE = 'packages/x/src/lib/run.ts';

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
    // The ordinary operations of the same modules take no purpose.
    valid(`import { statSync } from ${UTILS_IO}; statSync(p);`),
    valid(`import * as io from ${UTILS_IO}; io.statSync(p); const read = io.readFileSync;`),
    valid("import * as fs from 'node:fs'; fs.statSync(p); const read = fs.readFileSync;"),
    // Names that only look like the io ones.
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
    // Handed on, the call that states the purpose is somewhere this file does not show.
    invalid(`${IMPORT_OUTSIDE} const look = outside.stat;`, value('outside.stat')),
    invalid(`${IMPORT_OUTSIDE} run(outside.stat);`, value('outside.stat')),
  ],
};

const REQUESTS: RuleCases = {
  valid: [
    valid(`${IMPORT_FETCH} await fetch('webCheck', url, request);`),
    valid(`${IMPORT_FETCH} await fetch(\`webCheck\`, url, request);`),
    valid(`import { fetch as ask } from ${UTILS_NET}; await ask('webCheck', url, request);`),
    valid(`import * as net from ${UTILS_NET}; await net.fetch('webCheck', url, request);`),
    valid(`${IMPORT_FETCH} type Fetch = typeof fetch;`),
    valid(`import { NetError } from ${UTILS_NET}; throw new NetError(code, text);`),
    // Another fetch: the global, a local, a method, another module's.
    valid('await fetch(url);'),
    valid(`${IMPORT_FETCH} const f = (fetch) => fetch(url);`),
    valid('await client.fetch(url);'),
    valid("import { fetch } from './elsewhere.js'; await fetch(url);"),
    // The published entry passes the primitive on: its importers are judged, at their calls.
    valid("export { fetch } from './io/net/primitives.js';", 'packages/utils/src/net.ts'),
  ],
  invalid: [
    invalid(`${IMPORT_FETCH} await fetch(purpose, url, request);`, purpose('fetch')),
    invalid(`${IMPORT_FETCH} await fetch(ready ? 'webCheck' : 'webContent', url, request);`, purpose('fetch')),
    invalid(`${IMPORT_FETCH} await fetch(...args);`, purpose('fetch')),
    invalid(`${IMPORT_FETCH} await fetch();`, purpose('fetch')),
    invalid(`import { fetch as ask } from ${UTILS_NET}; await ask(purpose, url, request);`, purpose('fetch')),
    invalid(`import * as net from ${UTILS_NET}; await net.fetch(purpose, url, request);`, purpose('fetch')),
    invalid(`const { fetch } = await import(${UTILS_NET}); await fetch(purpose, url, request);`, purpose('fetch')),
    invalid("import { fetch } from '../io/net/primitives.js'; await fetch(purpose, url, request);", purpose('fetch')),
    invalid(`${IMPORT_FETCH} run(fetch);`, value('fetch')),
    invalid(`export { fetch } from ${UTILS_NET};`, value('fetch')),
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
  it(`${RULE_TESTER_CASES} for the purpose of a request`, () => { expectRulePasses('io-shape', REQUESTS); });
  it(`${RULE_TESTER_CASES} for a module name`, () => { expectRulePasses('io-shape', LOADERS); });
});
