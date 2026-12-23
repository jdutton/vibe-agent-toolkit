/**
 * The run-time half of the I/O boundary against planted rows: direct I/O the scan did not list, and
 * an `io.*` count that is not what the process did. The real commands are the system tier's
 * (`system/io-lab-attribution.system.test.ts`).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { type CallSite, countReadings, directIo, memberFindings, PART_OF } from '../../src/io-boundary/attribution.js';
import type { PermanentEntry } from '../../src/io-boundary/entries.js';
import { classifyModule } from '../../src/io-boundary/io-set.cjs';

const PRIMITIVES = 'packages/utils/dist/io/fs/primitives.js';
const SPAWNER = 'packages/utils/dist/io/process/primitives.js';
const IO_MODULE = safePath.join(PROJECT_ROOT, 'packages/utils/src/io');
const LISTED = 'packages/cli/dist/listed.js';
const UNLISTED = 'packages/cli/dist/unlisted.js';
const READ_FILE = 'fs.readFileSync';
const LSTAT = 'fs.lstatSync';
const HANDLE_OPEN = 'fs.promises.open';
const STAT = 'fs.statSync';
const GIT_LIBRARY = 'node_modules/@vibe-validate/git/dist/git-executor.js:90';
const LOADING_LIBRARY = 'node_modules/ajv/dist/core.js:4';
const ISEXE = 'node_modules/isexe/dist/index.js:1';
const CP = 'fs.cpSync';
const SPAWN = 'child_process.spawn';
const SPAWN_SYNC = 'child_process.spawnSync';

/** The manifest of a package that `utils` depends on. */
function manifestOf(name: string): { readonly dependencies?: Readonly<Record<string, string>> } {
  const fromUtils = createRequire(safePath.join(PROJECT_ROOT, 'packages/utils/package.json'));
  return JSON.parse(readFileSync(fromUtils.resolve(`${name}/package.json`), 'utf-8')) as ReturnType<typeof manifestOf>;
}

/** The built lines the planted sites point at. */
const LINES: Readonly<Record<string, string>> = {
  [`${PRIMITIVES}:1`]: 'return nodeFs.lstatSync(path, options);',
  [`${PRIMITIVES}:2`]: 'const bytes = nodeFs.readFileSync(path);',
  [`${PRIMITIVES}:3`]: 'const handle = await nodeFs.promises.open(path, flags, mode);',
  [`${PRIMITIVES}:4`]: 'return nodeFs.statSync(path, options);',
  [`${PRIMITIVES}:5`]: 'nodeFs.truncateSync(path);',
  [`${PRIMITIVES}:6`]: 'return nodeFs.realpathSync.native(path);',
  [`${PRIMITIVES}:7`]: 'const { cpSync } = nodeFs; cpSync(from, to);',
  [`${PRIMITIVES}:8`]: 'perform(nodeFs.cpSync, from, to);',
  [`${PRIMITIVES}:9`]: 'await nodeFs.promises.rm(path, options);',
  [`${PRIMITIVES}:10`]: 'const mod = await import(pathToFileURL(path).href);',
  [`${SPAWNER}:1`]: 'return nodeChildProcess.spawn(command, args, options);',
  [`${LISTED}:1`]: 'const text = readFileSync(file);',
  [`${UNLISTED}:1`]: 'const text = readFileSync(file);',
  [`${UNLISTED}:2`]: "audit: async () => (await import('./commands/audit.js')).createAuditCommand(),",
  [`${UNLISTED}:3`]: "const both = [await import('./a.js'), readFileSync(file)];",
  [`${UNLISTED}:4`]: "const jsonc = createRequire(import.meta.url)('jsonc-parser');",
  [`${UNLISTED}:5`]: 'spawnSync(command);',
  [`${LISTED}:2`]: 'process.stdout.write(text);',
  [LOADING_LIBRARY]: "const codegen_1 = require('./codegen');",
  [`${ISEXE}`]: "const fs = require('fs'); const stat = fs.statSync;",
};

const builtLine = (file: string, line: number): string => LINES[`${file}:${String(line)}`] ?? '';

function row(site: string, method: string, count = 1): CallSite {
  return { site, method, count };
}

const TEMPORARY = { 'packages/cli/src/listed.ts': ['builtin node:fs#readFileSync', 'process cwd'] };

/** What {@link directIo} says of `sites` under the planted lists. */
function direct(sites: readonly CallSite[], permanent: readonly PermanentEntry[] = []): ReturnType<typeof directIo> {
  return directIo({ sites, builtLine, temporary: TEMPORARY, permanent });
}

/** What {@link countReadings} finds when the process counted `counters` and made `sites`; every other count is 0. */
function counted(counters: Readonly<Record<string, number>>, sites: readonly CallSite[]): readonly string[] {
  const zero = countReadings({ sites: [], counters: new Map(), builtLine }).readings.map(({ op }) => [op, 0] as const);
  return countReadings({ sites, counters: new Map([...zero, ...Object.entries(counters)]), builtLine }).findings;
}

describe('direct I/O at run time', () => {
  it('names the source, the call and the built line of a file with no entry', () => {
    expect(direct([row(`${LISTED}:1`, READ_FILE), row(`${UNLISTED}:1`, READ_FILE, 3)]).findings).toEqual([
      `packages/cli/src/unlisted.ts: called ${READ_FILE} 3 time(s) at ${UNLISTED}:1 and has no entry for it; the scan does not see how, so fix the scan, or do it through @vibe-agent-toolkit/utils/io`,
    ]);
  });

  it('an entry excuses only calls to the member it names', () => {
    const chdir: PermanentEntry = { file: 'packages/cli/src/unlisted.ts', kind: 'process', member: 'chdir', reason: 'planted', debt: 'planted' };

    expect(direct([row(`${LISTED}:1`, SPAWN_SYNC)]).findings).toEqual([expect.stringContaining(`called ${SPAWN_SYNC}`)]);
    expect(direct([row(`${LISTED}:1`, 'fs.rmSync', 3)]).findings).toEqual([expect.stringContaining('called fs.rmSync 3 time(s)')]);
    expect(direct([row(`${LISTED}:1`, 'fs.promises.readFile')]).findings).toEqual([expect.stringContaining('called fs.promises.readFile')]);
    expect(direct([row(`${UNLISTED}:1`, READ_FILE)], [chdir]).findings).toHaveLength(1);
  });

  it.each([
    ['node:fs#readFileSync', [READ_FILE]],
    ['node:fs#realpathSync', ['fs.realpathSync', 'fs.realpathSync.native']],
    ['node:fs#promises', ['fs.promises.lstat']],
    ['node:fs/promises#lstat', ['fs.promises.lstat']],
    ['node:fs/promises#*', ['fs.promises.lstat', 'fs.promises.rm']],
    ['node:fs#*', [READ_FILE, 'fs.promises.lstat']],
    ['node:child_process#spawn', [SPAWN]],
  ])('a permanent entry %s excuses what it names', (member, methods) => {
    const entry: PermanentEntry = { file: 'packages/cli/src/unlisted.ts', kind: 'builtin', member, reason: 'planted', debt: 'planted' };
    const calls = [...methods, 'fs.cpSync', 'child_process.fork'].map((method) => row(`${UNLISTED}:1`, method));
    const others = member === 'node:fs#*' ? ['child_process.fork'] : ['fs.cpSync', 'child_process.fork'];

    expect(direct(calls, [entry]).findings).toEqual(others.map((method) => expect.stringContaining(`called ${method} `)));
  });

  it("lists what a node function calls inside itself, and judges the same call made alone", () => {
    const outer = row(`${LISTED}:1`, READ_FILE);
    const inner = [row(`${LISTED}:1`, 'fs.openSync'), row(`${LISTED}:1`, 'fs.closeSync'), row(`${LISTED}:2`, 'fs.writeSync')];

    expect(direct([outer, ...inner])).toEqual({ findings: [], notCompared: inner });
    expect(direct([row(`${LISTED}:1`, 'fs.openSync')]).findings).toEqual([expect.stringContaining('called fs.openSync')]);
  });

  it("lists what Node's loader did at a line that loads a module, and compares a call that line makes itself", () => {
    const lazy = [row(`${UNLISTED}:2`, READ_FILE, 11), row(`${UNLISTED}:2`, 'fs.realpathSync', 19), row(`${UNLISTED}:4`, READ_FILE)];
    const alsoReads = row(`${UNLISTED}:3`, READ_FILE);

    expect(direct([row(`${LISTED}:1`, READ_FILE), ...lazy])).toEqual({ findings: [], notCompared: lazy });
    expect(direct([alsoReads]).findings).toEqual([expect.stringContaining(`${UNLISTED}:3`)]);
  });

  it('leaves the primitives to the count and lists a library', () => {
    const library = row(GIT_LIBRARY, SPAWN_SYNC);

    expect(direct([row(`${LISTED}:1`, READ_FILE), row(`${PRIMITIVES}:1`, LSTAT), library])).toEqual({ findings: [], notCompared: [library] });
  });

  it('a library may do I/O only when io-set.ts says so, or as part of one that does; loading it is no use', () => {
    const vat = row(`${LISTED}:1`, READ_FILE);
    const fine = [row(LOADING_LIBRARY, READ_FILE), row(LOADING_LIBRARY, 'fs.realpathSync'), row('node_modules/which/lib/index.js:3', STAT), row(ISEXE, STAT)];

    expect(direct([vat, ...fine])).toEqual({ findings: [], notCompared: fine });
    expect(direct([vat, row(LOADING_LIBRARY, 'fs.rmSync'), row('node_modules/unheard-of/index.js:1', STAT)]).findings).toEqual([
      `${LOADING_LIBRARY}: the library 'ajv' called fs.rmSync 1 time(s), and io-set.ts does not say it does I/O; move it to \`io\``,
      "node_modules/unheard-of/index.js:1: the library 'unheard-of' called fs.statSync 1 time(s), and io-set.ts does not say it does I/O; move it to `io`",
    ]);
  });

  it('refuses code it cannot place', () => {
    const foreign = '/elsewhere/tool.js:4';

    expect(direct([row(foreign, READ_FILE)]).findings).toEqual([expect.stringContaining(`called ${READ_FILE} 1 time(s) at ${foreign}`)]);
  });

  it('a run with no call of its own outside the libraries is a finding, not a pass', () => {
    expect(direct([row(GIT_LIBRARY, SPAWN_SYNC)]).findings).toEqual([expect.stringContaining('no call from VAT')]);
  });
});

describe('the io counters against the calls the primitives made', () => {
  it('names a count that is one off, either way', () => {
    const sites = [row(`${PRIMITIVES}:1`, LSTAT, 4)];

    expect(counted({ 'io.fs.lstat': 4 }, sites)).toEqual([]);
    expect(counted({ 'io.fs.lstat': 5 }, sites)).toEqual(['io.fs.lstat: counted 5, but the primitives made 4 such call(s)']);
    expect(counted({ 'io.fs.lstat': 3 }, sites)).toEqual(['io.fs.lstat: counted 3, but the primitives made 4 such call(s)']);
  });

  it("does not count the calls Node's own function makes at a primitive's line", () => {
    expect(counted({ 'io.fs.reads': 1 }, [row(`${PRIMITIVES}:2`, READ_FILE), row(`${PRIMITIVES}:2`, 'fs.openSync'), row(`${PRIMITIVES}:2`, 'fs.readSync')])).toEqual([]);
  });

  it('tells a native realpath from the JavaScript one', () => {
    expect(counted({ 'io.fs.realpath': 2 }, [row(`${PRIMITIVES}:6`, 'fs.realpathSync.native', 2)])).toEqual([]);
    expect(counted({ 'io.fs.realpath': 2 }, [row(`${PRIMITIVES}:6`, 'fs.realpathSync.native', 2), row(`${PRIMITIVES}:6`, 'fs.realpathSync')])).toEqual([expect.stringContaining('called fs.realpathSync 1 time(s)')]);
  });

  it.each([7, 8])('refuses a call whose spelling it does not read, line %i', (line) => {
    expect(counted({}, [row(`${PRIMITIVES}:${String(line)}`, CP, 9)])).toEqual([
      `${PRIMITIVES}:${String(line)}: called ${CP} 9 time(s) in a spelling attribution.ts does not read; call it as \`nodeFs.<member>(...)\` or \`nodeChildProcess.<member>(...)\``,
    ]);
  });

  it("leaves out a removal's own look at its target, and what Node's loader read", () => {
    const sites = [row(`${PRIMITIVES}:9`, 'fs.promises.rm'), row(`${PRIMITIVES}:9`, 'fs.lstat', 2), row(`${PRIMITIVES}:10`, READ_FILE)];

    expect(counted({ 'io.fs.remove': 1 }, sites)).toEqual([]);
  });

  it('ignores the same call made outside the primitives', () => {
    expect(counted({ 'io.fs.reads': 0 }, [row(`${LISTED}:1`, READ_FILE)])).toEqual([]);
  });

  it('an open handle hides its own operations: more may be counted, never fewer', () => {
    const [open, stat] = [row(`${PRIMITIVES}:3`, HANDLE_OPEN), row(`${PRIMITIVES}:4`, STAT, 2)];

    expect(counted({ 'io.fs.open': 1, 'io.fs.stat': 3 }, [open, stat])).toEqual([]);
    expect(counted({ 'io.fs.open': 1, 'io.fs.stat': 1 }, [open, stat])).toEqual([expect.stringContaining('io.fs.stat: counted 1')]);
    expect(counted({ 'io.fs.stat': 3 }, [stat])).toEqual([expect.stringContaining('io.fs.stat: counted 3')]);
  });

  it("bounds the spawns by the git library's own", () => {
    const sites = [row(`${SPAWNER}:1`, SPAWN), row(GIT_LIBRARY, SPAWN_SYNC, 5)];

    expect(counted({ 'io.process.spawns': 4 }, sites)).toEqual([]);
    expect(counted({ 'io.process.spawns': 0 }, sites)).toEqual([expect.stringContaining('io.process.spawns: counted 0')]);
    expect(counted({ 'io.process.spawns': 7 }, sites)).toEqual([expect.stringContaining('io.process.spawns: counted 7')]);
  });

  it('refuses a call no counter is stated for, and a dump that lacks a counter', () => {
    expect(counted({}, [row(`${PRIMITIVES}:5`, 'fs.truncateSync')])).toEqual([expect.stringContaining('fs.truncateSync')]);
    expect(countReadings({ sites: [], counters: new Map(), builtLine }).findings).toContain('io.fs.lstat: the work dump does not carry it');
  });
});

describe('the members the count knows', () => {
  it('are the ones the primitives call, both ways', () => {
    const findings = memberFindings(new Map([['packages/utils/src/io/fs/primitives.ts', 'nodeFs.lstatSync(path); nodeFs.truncateSync(path); nodeFs.constants.O_RDONLY;']]));

    expect(findings).toContain("packages/utils/src/io/fs/primitives.ts: calls fs.truncateSync, which attribution.ts gives no counter; add it to MEMBERS");
    expect(findings).toContain('attribution.ts: no primitive calls fs.statSync; delete it from MEMBERS');
    expect(findings).not.toContainEqual(expect.stringContaining('fs.lstatSync'));
    expect(findings).not.toContainEqual(expect.stringContaining('constants'));
  });

  it.each([
    ['const { cpSync } = nodeFs;', '`nodeFs` other than'],
    ['perform(nodeFs.cpSync, a, b);', '`nodeFs` other than'],
    ["nodeChildProcess['fork'](a);", '`nodeChildProcess` other than'],
    ["import fsPromises from 'node:fs/promises';", "imports from 'node:fs/promises'"],
    ["import nodeFs, { cpSync } from 'node:fs';", "imports from 'node:fs'"],
    ["import nodeFs, {\n  type Stats,\n  cpSync,\n} from 'node:fs';", "imports from 'node:fs'"],
    ["import * as other from 'fs';", "imports from 'fs'"],
  ])('refuses a spelling neither side of the check reads: %s', (text, finding) => {
    expect(memberFindings(new Map([['packages/utils/src/io/fs/primitives.ts', text]]))).toContainEqual(expect.stringContaining(finding));
  });

  it('reads past comments and types', () => {
    const text = "// const { a } = nodeFs\n/** perform(nodeFs.cpSync) */\nimport nodeFs, { type Stats } from 'node:fs';\nimport type { ChildProcess } from 'node:child_process';\nnodeFs.constants.O_RDONLY;\n";
    expect(memberFindings(new Map([['a.ts', text]])).filter((finding) => finding.startsWith('a.ts'))).toEqual([]);
  });

  it('are the ones the real primitives call', () => {
    const primitives = readdirSync(IO_MODULE).map((area) => safePath.join(IO_MODULE, area, 'primitives.ts')).filter((file) => existsSync(file));

    expect(memberFindings(new Map(primitives.map((file) => [safePath.relative(PROJECT_ROOT, file), readFileSync(file, 'utf-8')])))).toEqual([]);
  });

  it('a library judged as part of another is a dependency of it', () => {
    for (const [part, whole] of PART_OF) {
      expect(classifyModule(whole).rule).toBe('io');
      expect(Object.keys(manifestOf(whole).dependencies ?? {})).toContain(part);
    }
  });
});
