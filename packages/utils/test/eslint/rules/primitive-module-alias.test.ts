/**
 * The narrow rules that ban a node module's functions see an io primitives module as the node
 * module it wraps: `io/fs/primitives.js` stands for `node:fs` and `node:fs/promises`,
 * `io/process/primitives.js` for `node:child_process`. Primitives mirror Node's names, so without
 * the alias moving a call from `node:fs` to its primitive would silently take it out of every
 * rule's sight. The alias is decided on the RESOLVED specifier: `./primitives.js` beside a git file
 * is the git area's, not the fs area's.
 */

import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { localRulesConfig } from '../linter-harness.js';
import { loadLocalRule } from '../rule-tester.js';

// Relative, as the harness lints: an absolute path outside the working directory matches no config.
const IO = 'packages/x/src/io';
const FS_FILE = `${IO}/fs/walk.ts`;
const FS_NESTED_FILE = `${IO}/fs/tree-change/apply.ts`;
const GIT_FILE = `${IO}/git/run.ts`;
const OUTSIDE_IO_FILE = 'packages/x/src/lib/run.ts';
const TEST_FILE = 'packages/x/test/run.test.ts';
const UTILS_IO_FILE = 'packages/utils/src/io.ts';
const UTILS_IO = "'@vibe-agent-toolkit/utils/io'";

const RULES = [
  'no-link-following-fs',
  'no-existssync',
  'no-destructive-fs',
  'no-fs-mkdirSync',
  'no-fs-realpathSync',
  'no-child-process-execSync',
  'no-bare-symlink-in-tests',
] as const;

const CONFIG = localRulesConfig(Object.fromEntries(RULES.map((name) => [name, loadLocalRule(`${name}.cjs`)])));

/** The local rules that report anything in `code` linted as `filename`. */
function reportingRules(code: string, filename: string): string[] {
  const messages = new Linter().verify(code, CONFIG, { filename });
  // A message with no rule is the linter's own (a parse error, a file no config matches): the
  // rules did not run, so no answer below would mean anything.
  expect(messages.filter((message) => message.ruleId === null)).toEqual([]);
  return [...new Set(messages.map((message) => message.ruleId ?? ''))].sort((a, b) => a.localeCompare(b));
}

describe('an io primitives module is the node module it wraps', () => {
  it.each([
    ['a following stat', "import { statSync } from './primitives.js'; statSync(p);", FS_FILE, ['local/no-link-following-fs']],
    ['a following stat one directory down', "import { statSync } from '../primitives.js'; statSync(p);", FS_NESTED_FILE, ['local/no-link-following-fs']],
    ['a following stat by namespace', "import * as fs from './primitives.js'; fs.statSync(p);", FS_FILE, ['local/no-link-following-fs']],
    ['a following promise stat', "import { stat } from '../primitives.js'; await stat(p);", FS_NESTED_FILE, ['local/no-link-following-fs']],
    ['existsSync', "import { existsSync } from '../primitives.js'; existsSync(p);", FS_NESTED_FILE, ['local/no-existssync', 'local/no-link-following-fs']],
    ['a recursive rm', "import { rmSync } from '../primitives.js'; rmSync(p, { recursive: true });", FS_NESTED_FILE, ['local/no-destructive-fs']],
    ['a rename by namespace', "import * as fs from './primitives.js'; fs.renameSync(a, b);", FS_FILE, ['local/no-destructive-fs']],
    ['mkdirSync', "import { mkdirSync } from '../primitives.js'; mkdirSync(p);", FS_NESTED_FILE, ['local/no-fs-mkdirSync']],
    ['realpathSync', "import { realpathSync } from './primitives.js'; realpathSync(p);", FS_FILE, ['local/no-fs-realpathSync', 'local/no-link-following-fs']],
    ['execSync from the process primitives', "import { execSync } from '../process/primitives.js'; execSync(c);", GIT_FILE, ['local/no-child-process-execSync']],
    ['a fs primitive reached from outside io', "import { statSync } from '../io/fs/primitives.js'; statSync(p);", OUTSIDE_IO_FILE, ['local/no-link-following-fs']],
  ])('reports %s', (_label, code, filename, expected) => {
    expect(reportingRules(code, filename)).toEqual(expected);
  });

  it.each([
    ['another area\'s primitives under the same spelling', "import { statSync, rmSync } from './primitives.js'; statSync(p); rmSync(p, { recursive: true });", GIT_FILE],
    ['a primitives module outside io', "import { existsSync, mkdirSync } from './primitives.js'; existsSync(p); mkdirSync(p);", OUTSIDE_IO_FILE],
    ['an fs name from the process primitives', "import { existsSync } from '../process/primitives.js'; existsSync(p);", GIT_FILE],
    ['a child_process name from the fs primitives', "import { execSync } from './primitives.js'; execSync(c);", FS_FILE],
    ['what follows nothing', "import { lstatSync, readFileSync } from './primitives.js'; lstatSync(p); readFileSync(p);", FS_FILE],
  ])('does not report %s', (_label, code, filename) => {
    expect(reportingRules(code, filename)).toEqual([]);
  });
});

describe('a rewrite of a primitive call leaves no primitives import behind', () => {
  // The dead-import leg finds the declarations binding the banned module through the same alias
  // table as the scan, so the import a rewrite orphaned is removed, whichever spelling bound it.
  it.each([
    ['a fs primitives import', "import { mkdirSync } from '../primitives.js';\nmkdirSync(p);\n", FS_NESTED_FILE, '../primitives.js'],
    ['the published io subpath', `import { mkdirSync } from ${UTILS_IO};\nmkdirSync(p);\n`, OUTSIDE_IO_FILE, '@vibe-agent-toolkit/utils/io'],
  ])('%s', (_label, code, filename, specifier) => {
    const mkdir = localRulesConfig({ 'no-fs-mkdirSync': loadLocalRule('no-fs-mkdirSync.cjs') });
    const { output, messages } = new Linter().verifyAndFix(code, mkdir, { filename });
    expect(messages).toEqual([]);
    expect(output).toContain('mkdirSyncReal(p);');
    expect(output).not.toMatch(/\bmkdirSync\b/u);
    expect(output.includes(`'${specifier}'`)).toBe(specifier === '@vibe-agent-toolkit/utils/io');
  });
});

describe('the published io subpath is the fs module it re-exports', () => {
  it.each([
    ['a following stat', `import { statSync } from ${UTILS_IO}; statSync(p);`, OUTSIDE_IO_FILE, ['local/no-link-following-fs']],
    ['existsSync by namespace', `import * as io from ${UTILS_IO}; io.existsSync(p);`, OUTSIDE_IO_FILE, ['local/no-existssync', 'local/no-link-following-fs']],
    ['a recursive rm', `import { rmSync } from ${UTILS_IO}; rmSync(p, { recursive: true });`, OUTSIDE_IO_FILE, ['local/no-destructive-fs']],
    ['a rename', `import { rename } from ${UTILS_IO}; await rename(a, b);`, OUTSIDE_IO_FILE, ['local/no-destructive-fs']],
    ['mkdirSync', `import { mkdirSync } from ${UTILS_IO}; mkdirSync(p);`, OUTSIDE_IO_FILE, ['local/no-fs-mkdirSync']],
    ['realpathSync', `import { realpathSync } from ${UTILS_IO}; realpathSync(p);`, OUTSIDE_IO_FILE, ['local/no-fs-realpathSync', 'local/no-link-following-fs']],
    ['an untyped symlink in product source', `import { symlinkSync } from ${UTILS_IO}; symlinkSync(t, p);`, OUTSIDE_IO_FILE, ['local/no-bare-symlink-in-tests', 'local/no-link-following-fs']],
    ['a bare symlink in a test', `import { symlinkSync } from ${UTILS_IO}; symlinkSync(t, p, 'file');`, TEST_FILE, ['local/no-bare-symlink-in-tests']],
  ])('reports %s', (_label, code, filename, expected) => {
    expect(reportingRules(code, filename)).toEqual(expected);
  });

  it.each([
    ['what follows nothing', `import { lstatSync, readFileSync } from ${UTILS_IO}; lstatSync(p); readFileSync(p);`, OUTSIDE_IO_FILE],
    ['a one-file rm', `import { rmSync } from ${UTILS_IO}; rmSync(p, { force: true });`, OUTSIDE_IO_FILE],
    ['a typed symlink in product source, to the following rule', `import { symlink } from ${UTILS_IO}; await symlink(t, p, 'dir');`, 'packages/utils/src/io/fs/symlink.ts'],
  ])('does not report %s', (_label, code, filename) => {
    const rules = reportingRules(code, filename);
    expect(rules.filter((rule) => rule !== 'local/no-bare-symlink-in-tests')).toEqual([]);
  });

  it('judges the calls, not the re-export, in the module the subpath is', () => {
    const code =
      "export { existsSync, mkdirSync, realpath, realpathSync, rename, rm, rmdir, rmSync, stat, statSync, symlink, symlinkSync } from './io/fs/primitives.js';";
    expect(reportingRules(code, UTILS_IO_FILE)).toEqual([]);
  });

  it('still reports a re-export from node:fs in the module the subpath is', () => {
    expect(reportingRules("export { existsSync, rmSync } from 'node:fs';", UTILS_IO_FILE)).toEqual([
      'local/no-destructive-fs',
      'local/no-existssync',
      'local/no-link-following-fs',
    ]);
  });
});

describe('a purpose call is the node:fs call of the same name', () => {
  const OUTSIDE = "import { outside } from '../io/fs/primitives.js';";
  it.each([
    ['a following stat', `${OUTSIDE} outside.statSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-link-following-fs']],
    ['existsSync', `${OUTSIDE} outside.existsSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-existssync', 'local/no-link-following-fs']],
    ['outside from the subpath', `import { outside } from ${UTILS_IO}; outside.mkdirSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-fs-mkdirSync']],
    ['outside through the subpath namespace', `import * as io from ${UTILS_IO}; io.outside.realpathSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-fs-realpathSync', 'local/no-link-following-fs']],
    ['a native realpath', `${OUTSIDE} outside.realpathSync.native('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-fs-realpathSync', 'local/no-link-following-fs']],
    ['a recursive rm, options after the purpose', `${OUTSIDE} outside.rmSync('vatState', p, { recursive: true });`, OUTSIDE_IO_FILE, ['local/no-destructive-fs']],
    ['a rename', `${OUTSIDE} await outside.rename('vatState', a, b);`, OUTSIDE_IO_FILE, ['local/no-destructive-fs']],
    ['an untyped symlink: the third argument is the link path', `${OUTSIDE} outside.symlinkSync('vatState', t, p);`, OUTSIDE_IO_FILE, ['local/no-bare-symlink-in-tests', 'local/no-link-following-fs']],
    ['a destructured outside', `import { outside } from ${UTILS_IO}; const { existsSync } = outside; existsSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-existssync', 'local/no-link-following-fs']],
    ['outside read straight off an awaited import', `await (await import(${UTILS_IO})).outside.stat('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-link-following-fs']],
    ['outside read straight off a require', `require(${UTILS_IO}).outside.mkdirSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-fs-mkdirSync']],
    ['a destructure of outside read straight off an awaited import', `const { existsSync } = (await import(${UTILS_IO})).outside; existsSync('vatState', p);`, OUTSIDE_IO_FILE, ['local/no-existssync', 'local/no-link-following-fs']],
  ])('reports %s', (_label, code, filename, expected) => {
    expect(reportingRules(code, filename)).toEqual(expected);
  });

  it.each([
    ['a one-file rm: the options follow the purpose and the path', `${OUTSIDE} outside.rmSync('vatState', p, { force: true });`, OUTSIDE_IO_FILE],
    ['what follows nothing', `${OUTSIDE} outside.lstatSync('vatState', p); outside.readFileSync('vatState', p);`, OUTSIDE_IO_FILE],
    ['an outside from another module', "import { outside } from '../io/outside.js'; outside.statSync('vatState', p);", OUTSIDE_IO_FILE],
    ['any other name from the primitives', "import { elsewhere } from '../io/fs/primitives.js'; elsewhere.statSync('vatState', p);", OUTSIDE_IO_FILE],
    ['a local named outside', "const outside = { statSync() {} }; outside.statSync('vatState', p);", OUTSIDE_IO_FILE],
  ])('does not report %s', (_label, code, filename) => {
    expect(reportingRules(code, filename)).toEqual([]);
  });

  it('a typed symlink passes the following rule: the type follows the purpose and both paths', () => {
    const code = `${OUTSIDE} outside.symlinkSync('vatState', t, p, 'file');`;
    expect(reportingRules(code, OUTSIDE_IO_FILE)).toEqual(['local/no-bare-symlink-in-tests']);
  });

  it('offers no rewrite of a purpose call: the safe function takes no purpose', () => {
    const messages = new Linter().verify(`${OUTSIDE} outside.mkdirSync('vatState', p);`, CONFIG, { filename: OUTSIDE_IO_FILE });
    const mkdir = messages.filter((message) => message.ruleId === 'local/no-fs-mkdirSync');
    expect(mkdir).toHaveLength(1);
    expect(mkdir[0]?.fix).toBeUndefined();
    expect(mkdir[0]?.suggestions ?? []).toEqual([]);
  });
});
