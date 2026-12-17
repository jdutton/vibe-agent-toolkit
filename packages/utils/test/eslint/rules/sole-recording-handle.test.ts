/**
 * `sole-recording-handle` — a subject function's only input is the recording handle it is handed,
 * so everything its computation asked is on the record and a replay can answer it again.
 *
 * Reds, each over one invalid case below, named by the report it makes:
 * - `secondParameter`: a second parameter (a side channel the recording cannot see);
 * - `noHandle`: no parameter at all, so nothing is on the record;
 * - `plainParameter`: a default, rest or destructured parameter (the handle is one plain name);
 * - `stateReference`: a module-level `let`, `const` object, `Map` or class instance, a class with a
 *   static member, reached directly or through a helper in the module (a class without static
 *   members is a helper: its methods are examined like any function's);
 * - `bannedGlobal`: `globalThis`, `process`, `Date`, `Math.random`;
 * - `dynamicImport`: `import()` inside the function or a helper it calls;
 * - `missingFunction`: a configured name the file does not define, so a rename cannot switch the
 *   rule off.
 * A correct subject stays green on the same reports: it touches the handle, its locals, imports,
 * primitive constants and module-level functions that pass the same test.
 */

import { describe, it } from 'vitest';

import { RULE_TESTER_CASES, type RuleCases, expectRulePasses } from '../rule-tester.js';

const RULE = 'sole-recording-handle';
const FILE = '/repo/packages/resources/src/projection/tsconfig-subject.ts';
const options = [{ functions: ['subject'] }];
const reports = (...messageIds: string[]): Array<{ messageId: string }> => messageIds.map((messageId) => ({ messageId }));

const CASES: RuleCases = {
  valid: [
    { code: 'export function subject(handle) { return handle.subject; }', filename: FILE, options },
    { code: 'export const subject = (handle) => { const local = new Map(); local.set(1, handle.subject); return local; };', filename: FILE, options },
    { code: "import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nexport function subject(handle) { return [handle.subject].sort(compareCodeUnits); }", filename: FILE, options },
    { code: 'const LIMIT = 4 * 1024;\nconst NAME = `plain`;\nconst NEGATIVE = -1;\nexport function subject(handle) { return handle.subject.length + LIMIT + NEGATIVE + NAME.length; }', filename: FILE, options },
    { code: "const KIND = 'text' as const;\nexport function subject(handle) { return handle.read(KIND); }", filename: FILE, options },
    { code: 'function helper(handle) { return handle.subject; }\nexport function subject(handle) { return helper(handle); }', filename: FILE, options },
    { code: 'const helper = (handle) => handle.subject;\nexport function subject(handle) { return helper(handle); }', filename: FILE, options },
    { code: 'function helper(n) { return n === 0 ? 0 : helper(n - 1); }\nexport function subject(handle) { return helper(handle.subject.length); }', filename: FILE, options },
    // A local that shadows a module-level name or a banned global is the local.
    { code: 'const memo = new Map();\nexport function subject(handle) { const memo = []; const Date = handle.clock; return [memo, Date]; }', filename: FILE, options },
    // Math itself is fine; only Math.random is a source of the unrecorded.
    { code: 'export function subject(handle) { return Math.max(handle.subject.length, 1); }', filename: FILE, options },
    // A type reference to a module-level class is erased.
    { code: 'class Holder { value = 1 }\nexport function subject(handle: Holder): number { return 1; }', filename: FILE, options },
    // A module-level mutable thing the function never reaches is not its state.
    { code: 'let counter = 0;\nexport function bump() { counter++; }\nexport function subject(handle) { return handle.subject; }', filename: FILE, options },
    // A module-level class with no static state, made and used inside the subject, is a helper: its methods hold to the same test.
    { code: 'class Walk { #handle; constructor(handle) { this.#handle = handle; } run() { return this.#handle.subject; } }\nexport function subject(handle) { return new Walk(handle).run(); }', filename: FILE, options },
    // A file the option names no function for holds nothing to check.
    { code: 'export function anything(a, b = 1, ...rest) { return process.env; }', filename: FILE, options: [{ functions: [] }] },
  ],
  invalid: [
    { code: 'export function subject(handle, other) { return handle.subject; }', filename: FILE, options, errors: reports('secondParameter') },
    { code: 'export function subject() { return 1; }', filename: FILE, options, errors: reports('noHandle') },
    { code: 'export function subject(handle = fallback) { return handle.subject; }', filename: FILE, options, errors: reports('plainParameter') },
    { code: 'export function subject(...handles) { return handles; }', filename: FILE, options, errors: reports('plainParameter') },
    { code: 'export function subject({ subject }) { return subject; }', filename: FILE, options, errors: reports('plainParameter') },
    { code: 'let seen = 0;\nexport function subject(handle) { seen += 1; return handle.subject; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'var seen = 0;\nexport function subject(handle) { return seen + handle.subject.length; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'const config = { depth: 1 };\nexport function subject(handle) { return config.depth; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'const memo = new Map();\nexport function subject(handle) { return memo.get(handle.subject); }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'const list = [];\nexport function subject(handle) { list.push(handle.subject); return list; }', filename: FILE, options, errors: reports('stateReference', 'stateReference') },
    { code: 'class Holder {}\nconst held = new Holder();\nexport function subject(handle) { return held; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'class Holder { static value = 1 }\nexport function subject(handle) { return Holder.value; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'const re = /a/g;\nexport function subject(handle) { return re.test(handle.subject); }', filename: FILE, options, errors: reports('stateReference') },
    // A class the subject makes is examined: a method that reaches module state is reported where it does.
    { code: 'const memo = new Map();\nclass Walk { run() { return memo.size; } }\nexport function subject(handle) { return new Walk().run(); }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'class Walk { run() { return process.env; } }\nexport function subject(handle) { return new Walk().run(); }', filename: FILE, options, errors: reports('bannedGlobal') },
    // A static field or block is state shared by every subject.
    { code: 'class Walk { static seen = 0; run() { return 1; } }\nexport function subject(handle) { return new Walk().run(); }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'class Walk { static { globalThis.x = 1; } run() { return 1; } }\nexport function subject(handle) { return new Walk().run(); }', filename: FILE, options, errors: reports('stateReference') },
    // A nested function inside the subject reaches the same state.
    { code: 'let seen = 0;\nexport function subject(handle) { return () => seen; }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'export function subject(handle) { return globalThis.thing; }', filename: FILE, options, errors: reports('bannedGlobal') },
    { code: 'export function subject(handle) { return process.cwd(); }', filename: FILE, options, errors: reports('bannedGlobal') },
    { code: 'export function subject(handle) { return new Date().getTime(); }', filename: FILE, options, errors: reports('bannedGlobal') },
    { code: 'export function subject(handle) { return Math.random(); }', filename: FILE, options, errors: reports('bannedGlobal') },
    { code: "export async function subject(handle) { return await import('./other.js'); }", filename: FILE, options, errors: reports('dynamicImport') },
    // The same through a helper in the module, reported where the helper does it.
    { code: 'const memo = new Map();\nfunction helper(key) { return memo.get(key); }\nexport function subject(handle) { return helper(handle.subject); }', filename: FILE, options, errors: reports('stateReference') },
    { code: 'function helper() { return process.env; }\nexport function subject(handle) { return helper(); }', filename: FILE, options, errors: reports('bannedGlobal') },
    { code: "const helper = async () => import('./other.js');\nexport function subject(handle) { return helper(); }", filename: FILE, options, errors: reports('dynamicImport') },
    { code: 'let seen = 0;\nfunction inner() { return seen; }\nfunction outer() { return inner(); }\nexport function subject(handle) { return outer(); }', filename: FILE, options, errors: reports('stateReference') },
    // A helper that is itself state: a module-level function expression held in a `let`.
    { code: 'let helper = () => 1;\nexport function subject(handle) { return helper(); }', filename: FILE, options, errors: reports('stateReference') },
    // The rule reports when a configured name is missing, so a rename cannot switch it off.
    { code: 'export function renamed(handle) { return handle.subject; }', filename: FILE, options, errors: reports('missingFunction') },
    { code: 'export const subject = 1;', filename: FILE, options, errors: reports('missingFunction') },
  ],
};

describe(RULE, () => {
  it(RULE_TESTER_CASES, () => {
    expectRulePasses(RULE, CASES);
  });
});
