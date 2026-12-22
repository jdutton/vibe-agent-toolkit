/**
 * The `io` facet's counter — the piece that is injected into the *measured*
 * process, so every property it has is a property nothing else can restore.
 *
 * Four things are pinned here, each because getting it wrong yields a number
 * that looks authoritative and is not:
 *
 * 1. **Dependency purity.** The counter is loaded by `--require` inside a vat
 *    that may be running from a temp dir via `npx`, where nothing of the lab's
 *    is installed. One non-builtin `require` makes it crash the process it was
 *    supposed to observe. Scanned, on the *emitted* file, not asserted by
 *    convention.
 * 2. **Identity dedupe.** `require('fs/promises') === require('fs').promises`.
 *    Wrapping "both" wraps one function twice, and every promise-API number
 *    doubles. The fixture below reaches one function object through two names
 *    and carries its own positive control: it shows the un-deduped answer is
 *    *2* before asserting the real one is *1*, so it cannot pass vacuously.
 * 3. **The promise API is patched at all.** Measured on `vat resources scan
 *    docs/`: sync-only attribution reported 40 calls where the truth was 436.
 *    The end-to-end child in `system/io-counter.system.test.ts`
 *    reads through `fs/promises` and through `fs.promises`, and asserts a total
 *    that is 0 under a sync-only counter.
 * 4. **Attribution.** 6,371 of 6,411 fs calls on a real run came from Node's own
 *    module loader. A raw total is not a measurement of vat. Loader rows are
 *    bucketed separately, keep an empty site, and are never dropped.
 *
 * The tests here run against the BUILT `dist/facets/io/counter.cjs` in-process:
 * the emitted `.cjs` is the artifact that ships. Anything that spawns a process
 * lives in the system half.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { toForwardSlash } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import {
  COUNTER_DIST,
  CP_SPAWN_SYNC,
  type DumpRow,
  FS_PROMISES_READ_FILE,
  FS_READ_FILE,
  FS_READ_FILE_SYNC,
  FS_REALPATH_SYNC,
  internals,
} from './io-counter-fixtures.js';

/** A function the counter has wrapped, or is about to. */
type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const COUNTER_SRC = fileURLToPath(new URL('../src/facets/io/counter.cts', import.meta.url));

/** A stand-in for the real `fs` surface, so unit tests never patch this process. */
function makeFixtureObject(): { readFile: AnyFunction; calls: string[] } {
  const calls: string[] = [];
  const readFile: AnyFunction = (...args: unknown[]) => {
    calls.push(String(args[0]));
    return 'contents';
  };
  return { readFile, calls };
}

/**
 * Source text with comments removed.
 *
 * Mandatory before scanning for `require`: the counter's own documentation
 * *quotes* `require('fs/promises')` while explaining why the two objects are
 * one, and `tsc` copies JSDoc into the emitted `.cjs` verbatim. A scan over raw
 * text reads those quotations as dependencies and reports a violation that does
 * not exist — the same false-reading class that has bitten import-graph
 * analysis in this repo before.
 *
 * @param source - File contents
 * @returns The same text with block and line comments blanked out
 */
function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\S\s]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

/**
 * Every `require(...)` literal in a source text.
 *
 * @param source - File contents, comments already stripped
 * @returns The specifier of each `require` call with a literal argument
 */
function requireSpecifiers(source: string): string[] {
  const found: string[] = [];
  const pattern = /require\(\s*(["'])([^"']*)\1\s*\)/g;
  let match = pattern.exec(source);
  while (match !== null) {
    found.push(match[2] ?? '');
    match = pattern.exec(source);
  }
  return found;
}

/**
 * Every module specifier the authored `.cts` imports.
 *
 * Line-oriented rather than one multi-line regex: an `import\s+[^;]*?["']`
 * pattern backtracks super-linearly, and the whole point of this file is that
 * an instrument must not be the expensive part of the thing it measures.
 *
 * @param source - `.cts` contents, comments already stripped
 * @returns Specifiers, from both `import x from '…'` and `import x = require('…')`
 */
function importSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split('\n')) {
    if (!line.trimStart().startsWith('import ')) {
      continue;
    }
    const quoted = /["']([^"']+)["']/.exec(line);
    if (quoted !== null) {
      found.push(quoted[1] ?? '');
    }
  }
  return found;
}

describe('dependency purity — the counter runs where nothing of ours is installed', () => {
  it('the EMITTED .cjs requires only node: builtins', () => {
    const code = stripComments(readFileSync(COUNTER_DIST, 'utf8'));
    const specifiers = requireSpecifiers(code);

    // Control: a regex that matched nothing would pass the assertion below
    // while proving nothing. The counter genuinely requires several builtins.
    expect(specifiers.length).toBeGreaterThanOrEqual(3);
    expect(specifiers.filter((s) => !s.startsWith('node:'))).toEqual([]);
  });

  it('CONTROL: the same scan over the un-stripped file would misread the prose', () => {
    // Proof that the stripping above is load-bearing rather than decorative:
    // the raw file really does contain non-builtin `require(...)` text, all of
    // it inside documentation.
    const raw = readFileSync(COUNTER_DIST, 'utf8');
    expect(requireSpecifiers(raw).some((s) => !s.startsWith('node:'))).toBe(true);
  });

  it('the emitted .cjs has no dynamic require and no bundler-style interop copy', () => {
    const code = stripComments(readFileSync(COUNTER_DIST, 'utf8'));

    // Every `require(` occurrence must be one of the literal ones counted above
    // — a computed specifier would escape the check entirely.
    const total = (code.match(/require\(/g) ?? []).length;
    expect(total).toBe(requireSpecifiers(code).length);

    // `import * as fs from 'node:fs'` emits `__importStar(require('node:fs'))`,
    // which hands back a COPY whose properties are getters onto the original.
    // Patching that copy patches nothing, silently, and every count becomes 0.
    // The counter uses `import fs = require('node:fs')` to avoid it.
    expect(code).not.toContain('__importStar');
  });

  it('the AUTHORED .cts imports nothing outside node:', () => {
    const imports = importSpecifiers(stripComments(readFileSync(COUNTER_SRC, 'utf8')));

    expect(imports.length).toBeGreaterThanOrEqual(1);
    expect(imports.filter((s) => !s.startsWith('node:'))).toEqual([]);
  });
});

describe('inertness — a stray NODE_OPTIONS must not perturb an unrelated process', () => {
  it('requiring the counter without VAT_LAB_IO_LOG leaves this process fs untouched', () => {
    // `internals` was produced by requiring the built counter at module load.
    // If it had activated, it would have replaced fs.readFileSync with a tagged
    // wrapper — in the very process running this assertion.
    expect(process.env[internals.LOG_DIR_ENV]).toBeUndefined();
    const tagged = Reflect.get(readFileSync as unknown as object, internals.WRAPPED_TAG);
    expect(tagged).toBeUndefined();
  });
});

describe('parseFrameLocation', () => {
  const cases = [
    {
      name: 'a named CJS frame, dropping the column',
      frame: '    at Object.readFileSync (/repo/packages/cli/dist/scan.js:141:22)',
      expected: '/repo/packages/cli/dist/scan.js:141',
    },
    {
      name: 'an anonymous frame with no parentheses',
      frame: '    at /repo/packages/cli/dist/scan.js:12:3',
      expected: '/repo/packages/cli/dist/scan.js:12',
    },
    {
      name: 'an async frame',
      frame: '    at async ModuleJob.run (/repo/a.js:7:9)',
      expected: '/repo/a.js:7',
    },
    {
      name: 'a node: internal frame, left recognisable as internal',
      frame: '    at ModuleLoader.load (node:internal/modules/esm/loader:540:12)',
      expected: 'node:internal/modules/esm/loader:540',
    },
    {
      name: 'a file:// URL frame, normalised to a filesystem path',
      frame: '    at file:///repo/packages/cli/dist/scan.js:3:1',
      expected: '/repo/packages/cli/dist/scan.js:3',
    },
    {
      name: 'a Windows path, keeping the drive colon and dropping only the column',
      frame: String.raw`    at Object.<anonymous> (C:\repo\packages\cli\scan.js:99:4)`,
      expected: String.raw`C:\repo\packages\cli\scan.js:99`,
    },
  ] as const;

  it.for(cases)('parses $name', ({ frame, expected }) => {
    const parsed = internals.parseFrameLocation(frame);
    expect(parsed === null ? null : toForwardSlash(parsed)).toBe(toForwardSlash(expected));
  });

  it.for([
    { name: 'a stack header line', frame: 'Error' },
    { name: 'a native frame with no location', frame: '    at native' },
    { name: 'an empty line', frame: '' },
  ] as const)('returns null for $name', ({ frame }) => {
    expect(internals.parseFrameLocation(frame)).toBeNull();
  });
});

describe('classifyStack — the loader is bucketed out, never dropped', () => {
  const SELF = '/repo/packages/lab/dist/facets/io/counter.cjs';

  it('attributes to the first frame that is neither node: nor the counter itself', () => {
    const stack = [
      'Error',
      `    at wrapper (${SELF}:88:19)`,
      `    at record (${SELF}:60:5)`,
      '    at ESMLoader.load (node:internal/modules/esm/loader:540:12)',
      '    at readDoc (/repo/packages/resources/dist/read.js:141:22)',
      '    at scan (/repo/packages/cli/dist/scan.js:12:3)',
    ].join('\n');

    const result = internals.classifyStack(stack, SELF);

    expect(result.cls).toBe('user');
    // The three frames ahead of it were ALL skippable, and each for a different
    // reason. If self-skipping were removed the site would be the counter; if
    // node:-skipping were removed it would be the ESM loader. It is neither.
    expect(result.site).toBe('/repo/packages/resources/dist/read.js:141');
  });

  it('classifies a stack of nothing but node: frames as loader, with an empty site', () => {
    const stack = [
      'Error',
      `    at wrapper (${SELF}:88:19)`,
      '    at ModuleLoader.load (node:internal/modules/esm/loader:540:12)',
      '    at node:internal/modules/run_main:91:12',
    ].join('\n');

    expect(internals.classifyStack(stack, SELF)).toEqual({ cls: 'loader', site: '' });
  });

  it('classifies an empty stack as loader rather than guessing a site', () => {
    expect(internals.classifyStack('', SELF)).toEqual({ cls: 'loader', site: '' });
  });
});

describe('wrapFunction — identity dedupe (fs/promises IS fs.promises)', () => {
  it('records ONE call when one function object is wrapped under two names', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);

    // The production shape exactly: `require('fs/promises')` and
    // `require('fs').promises` are the SAME object, so the counter walks it
    // twice under one label.
    internals.wrapFunction(state, shared, 'readFile', FS_PROMISES_READ_FILE);
    internals.wrapFunction(state, shared, 'readFile', FS_PROMISES_READ_FILE);

    shared.readFile('/a.md');

    const rows = internals.toRows(state);
    expect(shared.calls).toEqual(['/a.md']);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(1);
  });

  it('POSITIVE CONTROL: the same fixture records TWO without the tag, so the test above can fail', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);

    internals.wrapFunction(state, shared, 'readFile', FS_PROMISES_READ_FILE);
    // Strip the tag the dedupe relies on — this is precisely the mutation
    // "remove the identity check", applied to the fixture rather than the code.
    Reflect.deleteProperty(shared.readFile as unknown as object, internals.WRAPPED_TAG);
    internals.wrapFunction(state, shared, 'readFile', FS_PROMISES_READ_FILE);

    shared.readFile('/a.md');

    // ONE real call, and the double wrapper records it twice.
    expect(shared.calls).toEqual(['/a.md']);
    expect(internals.toRows(state).reduce((sum, row) => sum + row.count, 0)).toBe(2);
  });

  it('leaves a non-function property alone', () => {
    const owner = { notAFunction: 42 };
    const state = internals.createState('/unused', COUNTER_DIST);

    internals.wrapFunction(state, owner, 'notAFunction', 'fs.nope');

    expect(owner.notAFunction).toBe(42);
    expect(internals.toRows(state)).toEqual([]);
  });

  it('preserves a sub-function like realpathSync.native and gives it its own label', () => {
    // The two implementations differ in path-casing behaviour on macOS and
    // Windows, so a shared bucket would hide a real difference. And a wrapper
    // that dropped `.native` would make the measured process throw.
    const calls: string[] = [];
    const base: AnyFunction & { native?: AnyFunction } = (...args) => {
      calls.push(`base:${String(args[0])}`);
      return '/resolved';
    };
    base.native = (...args) => {
      calls.push(`native:${String(args[0])}`);
      return '/resolved-native';
    };
    const owner = { realpathSync: base as AnyFunction };
    const state = internals.createState('/unused', COUNTER_DIST);

    internals.wrapFunction(state, owner, 'realpathSync', FS_REALPATH_SYNC);

    const wrapped = owner.realpathSync as AnyFunction & { native: AnyFunction };
    wrapped('/a');
    wrapped.native('/a');

    expect(calls).toEqual(['base:/a', 'native:/a']);
    const methods = internals.toRows(state).map((row) => row.method);
    expect(methods).toEqual([FS_REALPATH_SYNC, 'fs.realpathSync.native']);
  });

  it('does not recurse when capturing a stack itself touches the filesystem', () => {
    // The real instance of this is `--enable-source-maps`: formatting a stack
    // reads `.map` files, through the very functions the counter wrapped. A
    // counter without a re-entrancy guard captures a stack to record that read,
    // which formats a stack, which reads a map, forever.
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);
    internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);

    const previous = Error.prepareStackTrace;
    let formatterCalls = 0;
    try {
      Error.prepareStackTrace = (_error, frames): string => {
        formatterCalls += 1;
        shared.readFile('/bundle.js.map');
        return frames
          .map((frame) => `    at ${String(frame.getFileName())}:${frame.getLineNumber() ?? 0}:1`)
          .join('\n');
      };
      shared.readFile('/a.md');
    } finally {
      Error.prepareStackTrace = previous;
    }

    // Two real calls reached the underlying function (the inner one first: the
    // counter records BEFORE delegating, so the capture happens first)…
    expect(shared.calls).toEqual(['/bundle.js.map', '/a.md']);
    // ...and exactly one was recorded. The inner one arrived while the counter
    // was mid-capture; recording it would have re-entered capture without end.
    expect(internals.toRows(state).reduce((sum, row) => sum + row.count, 0)).toBe(1);
    expect(formatterCalls).toBe(1);
  });

  it('preserves own symbol properties, so util.promisify.custom survives wrapping', () => {
    const custom = Symbol.for('nodejs.util.promisify.custom');
    const base: AnyFunction = () => undefined;
    Reflect.set(base as unknown as object, custom, () => 'promisified');
    const owner = { exists: base };
    const state = internals.createState('/unused', COUNTER_DIST);

    internals.wrapFunction(state, owner, 'exists', 'fs.exists');

    expect(typeof Reflect.get(owner.exists as unknown as object, custom)).toBe('function');
  });
});

describe('distinctArgs — the N+1 detector', () => {
  it('separates 5 reads of 3 files from 5 reads of the same file', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);
    internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);

    // One call site (a loop), so all five land in one bucket.
    for (const file of ['/a.md', '/a.md', '/a.md', '/b.md', '/c.md']) {
      shared.readFile(file);
    }

    const rows = internals.toRows(state);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(5);
    expect(rows[0]?.distinctArgs).toBe(3);
    expect(rows[0]?.argsCapped).toBe(false);
  });

  it('never stores the argument values themselves — only how many were distinct', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);
    internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);
    shared.readFile('/Users/somebody/private/secret-path.md');

    // Machine-specific absolute paths would make two reports incomparable.
    // The serialized row is the whole contract with the dump reader.
    expect(JSON.stringify(internals.toRows(state))).not.toContain('secret-path');
  });

  it('does not count a non-string first argument as a distinct arg', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);
    internals.wrapFunction(state, shared, 'readFile', 'fs.read');

    for (const fd of [3, 4, 5]) {
      shared.readFile(fd);
    }

    const rows = internals.toRows(state);
    expect(rows[0]?.count).toBe(3);
    // A count of 3 with 0 distinct args reads as "fd-based, not path-based" —
    // which is true, and is not the same claim as "3 reads of one file".
    expect(rows[0]?.distinctArgs).toBe(0);
  });

  it('caps the distinct set and says so, making distinctArgs a floor', () => {
    const shared = makeFixtureObject();
    const state = internals.createState('/unused', COUNTER_DIST);
    internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);

    const total = internals.ARG_CAP + 5;
    for (let index = 0; index < total; index++) {
      shared.readFile(`/file-${index}.md`);
    }

    const rows = internals.toRows(state);
    expect(rows[0]?.count).toBe(total);
    expect(rows[0]?.distinctArgs).toBe(internals.ARG_CAP);
    expect(rows[0]?.argsCapped).toBe(true);
  });
});

/**
 * Two calls that differ in everything except the first argument.
 *
 * The production shape exactly: every vat spawn of git goes through
 * `which.sync('git')`, so argument 0 is the identical absolute path however
 * different the argv and the cwd are. A fixture that called once could not tell
 * a suppressed distinct set from a tracked one — both would look like "one
 * distinct value" — so it calls twice.
 *
 * @param label - The method label to wrap the fixture under
 * @returns The single row those two calls produced
 */
function twoCallsUnder(label: string): DumpRow {
  const shared = makeFixtureObject();
  const state = internals.createState('/unused', COUNTER_DIST);
  internals.wrapFunction(state, shared, 'readFile', label);

  // 🪤 Both calls must issue from ONE source line. The counter keys a row on
  // `class \0 method \0 file:line`, so two calls WRITTEN on two lines are two
  // SITES and therefore two rows, whatever their arguments. This fixture used to
  // be two statements and passed only because vitest 3's transform mapped them
  // onto a single line; vitest 4 reports the true lines and it split into two
  // rows of one call each. Routing both through one helper is what the assertion
  // always meant — same site, different argv — and it no longer rests on a
  // transform detail that a dependency bump can move.
  const callGit = (argv: string[]): void => { shared.readFile('/usr/bin/git', argv); };
  callGit(['status']);
  callGit(['rev-parse', 'HEAD']);

  const rows = internals.toRows(state);
  const only = rows[0];
  if (only === undefined) throw new Error(`no row recorded for ${label}`);
  expect(rows).toHaveLength(1);
  expect(only.count).toBe(2);
  return only;
}

describe('distinctArgs — methods whose first argument is NOT the work', () => {
  it('records NO distinct-argument reading for a spawn, rather than a misleading 1', () => {
    // MEASURED, on the real report for `vat audit .`:
    //   packages/utils/dist/git-utils.js:60  child_process.spawnSync
    //   count=8  distinctArgs=1  argsCapped=false
    // which renders as an 8.00x redundancy row sitting next to genuine ones. It
    // is structurally guaranteed for ANY spawn site and says nothing at all
    // about whether the spawns were redundant.
    const row = twoCallsUnder(CP_SPAWN_SYNC);

    expect(row.distinctArgs).toBeNull();
    // No set was kept, so there is nothing that could have been capped. A
    // `true` here would restate the same lie in the other field.
    expect(row.argsCapped).toBe(false);
  });

  it('CONTROL: the IDENTICAL fixture reports 1 under a path method, so the null is the method', () => {
    // The two answers are distinguishable with this fixture, which is what
    // makes the assertion above worth anything: same object, same two calls,
    // same first argument — only the label differs.
    expect(twoCallsUnder(FS_READ_FILE).distinctArgs).toBe(1);
  });

  it.for([
    { label: CP_SPAWN_SYNC, why: 'argument 0 is the binary, not the work' },
    { label: 'child_process.execFileSync', why: 'argument 0 is the binary' },
    { label: 'child_process.exec', why: 'the cwd is in the options, not in argument 0' },
    { label: 'child_process.fork', why: 'argument 0 is the module, not the argv' },
    { label: 'fs.copyFile', why: 'argument 0 is the source of a two-path operation' },
    { label: 'fs.copyFileSync', why: 'same, on the sync entry point' },
    { label: 'fs.promises.rename', why: 'same, on the promise entry point' },
    { label: 'fs.symlink', why: 'argument 0 is the target, and many links share one' },
    { label: 'fs.linkSync', why: 'argument 0 is the existing path' },
    { label: 'fs.cp', why: 'argument 0 is the source' },
    { label: 'fs.mkdtempSync', why: 'argument 0 is a PREFIX; every call makes a new directory' },
  ] as const)('keeps no reading for $label — $why', ({ label }) => {
    expect(twoCallsUnder(label).distinctArgs).toBeNull();
  });

  it.for([
    { label: FS_READ_FILE },
    { label: FS_READ_FILE_SYNC },
    { label: 'fs.promises.readdir' },
    { label: FS_REALPATH_SYNC },
  ] as const)('still tracks $label, where argument 0 IS the work', ({ label }) => {
    expect(twoCallsUnder(label).distinctArgs).toBe(1);
  });

  it('names only labels the counter actually wraps — a typo would suppress nothing', () => {
    const wrapped = new Set([
      ...internals.FS_SYNC_METHODS.map((method) => `fs.${method}`),
      ...internals.FS_CALLBACK_METHODS.map((method) => `fs.${method}`),
      ...internals.FS_PROMISE_METHODS.map((method) => `fs.promises.${method}`),
      ...internals.CHILD_PROCESS_METHODS.map((method) => `child_process.${method}`),
    ]);

    expect([...internals.UNTRACKED_ARG_LABELS].filter((label) => !wrapped.has(label))).toEqual([]);
    // Control: the set is not empty, so the filter above is not vacuous.
    expect(internals.UNTRACKED_ARG_LABELS.size).toBeGreaterThan(
      internals.CHILD_PROCESS_METHODS.length,
    );
  });

  it('suppresses EVERY child_process method, not a hand-picked few', () => {
    const missing = internals.CHILD_PROCESS_METHODS.filter(
      (method) => !internals.UNTRACKED_ARG_LABELS.has(`child_process.${method}`),
    );
    expect(missing).toEqual([]);
  });
});

/** A counter state that requested a window, with the window function installed on a scratch object. */
function windowedFixture(): {
  state: ReturnType<typeof internals.createState>;
  shared: ReturnType<typeof makeFixtureObject>;
  host: Record<symbol, unknown>;
  open: () => () => void;
} {
  const state = internals.createState('/unused', COUNTER_DIST, true);
  const shared = makeFixtureObject();
  internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);
  const host: Record<symbol, unknown> = {};
  internals.installWindow(state, host);
  return { state, shared, host, open: host[internals.WINDOW_KEY] as () => () => void };
}


describe('the window — only calls made between open and close are bucketed', () => {
  it('counts a call inside the window and not one outside it', () => {
    const { state, shared, open } = windowedFixture();
    shared.readFile('/before.md');
    const close = open();
    shared.readFile('/inside.md');
    close();
    shared.readFile('/after.md');

    expect(shared.calls).toEqual(['/before.md', '/inside.md', '/after.md']);
    const rows = internals.toRows(state);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(1);
    expect(internals.toDump(state).windows).toBe(1);
  });

  it('CONTROL: the same calls on a state with no window request are all counted', () => {
    const state = internals.createState('/unused', COUNTER_DIST);
    const shared = makeFixtureObject();
    internals.wrapFunction(state, shared, 'readFile', FS_READ_FILE);
    shared.readFile('/before.md');
    shared.readFile('/inside.md');
    shared.readFile('/after.md');

    expect(internals.toRows(state).reduce((sum, row) => sum + row.count, 0)).toBe(3);
    expect('windows' in internals.toDump(state)).toBe(false);
  });

  it('reports zero windows for a run that requested one and never opened it', () => {
    const { state, shared } = windowedFixture();
    shared.readFile('/outside.md');

    expect(internals.toRows(state)).toEqual([]);
    expect(internals.toDump(state).windows).toBe(0);
  });

  it('keeps counting until the outermost of nested windows closes, and counts each open', () => {
    const { state, shared, open } = windowedFixture();
    const outer = open();
    const inner = open();
    inner();
    shared.readFile('/still-inside.md');
    outer();
    shared.readFile('/outside.md');

    expect(internals.toRows(state).reduce((sum, row) => sum + row.count, 0)).toBe(1);
    expect(internals.toDump(state).windows).toBe(2);
  });

  it('treats a second call of one close as nothing', () => {
    const { state, shared, open } = windowedFixture();
    const first = open();
    const second = open();
    first();
    first();
    shared.readFile('/held-open-by-the-second.md');
    second();

    expect(internals.toRows(state).reduce((sum, row) => sum + row.count, 0)).toBe(1);
  });

  it('installs nothing on a state that did not request a window', () => {
    const state = internals.createState('/unused', COUNTER_DIST);
    const host: Record<symbol, unknown> = {};
    internals.installWindow(state, host);
    expect(host[internals.WINDOW_KEY]).toBeUndefined();
  });

  it('names the env var and the global key the lab and the shipped seam agree on', () => {
    expect(internals.WINDOW_ENV).toBe('VAT_LAB_IO_WINDOW');
    expect(internals.WINDOW_KEY).toBe(Symbol.for('vat.lab.io.window'));
  });
});

describe('nextDumpPath', () => {
  it('takes the first free index so a recycled pid cannot clobber an earlier dump', () => {
    const taken = new Set(['io-77-0-0.json', 'io-77-0-1.json']);
    const chosen = internals.nextDumpPath('/logs', 77, 0, (file) =>
      taken.has(toForwardSlash(file).split('/').pop() ?? ''),
    );

    expect(toForwardSlash(chosen)).toBe('/logs/io-77-0-2.json');
  });

  it('gives two threads of one process different names, though each finds nothing there', () => {
    const names = [0, 1].map((thread) => toForwardSlash(internals.nextDumpPath('/logs', 5, thread, () => false)));

    expect(names).toEqual(['/logs/io-5-0-0.json', '/logs/io-5-1-0.json']);
  });

  it('refuses rather than overwrite a dump when every index is taken', () => {
    expect(() => internals.nextDumpPath('/logs', 5, 0, () => true)).toThrow(/no free name/);
  });
});

describe('the method lists cover both halves of the API', () => {
  it('patches the promise API, not only the sync one', () => {
    // Measured: sync-only attribution on `vat resources scan docs/` reported 40
    // calls where the truth was 436. vat's document reading is `fs/promises`.
    expect(internals.FS_PROMISE_METHODS).toContain('readFile');
    expect(internals.FS_PROMISE_METHODS).toContain('readdir');
    expect(internals.FS_SYNC_METHODS).toContain('readFileSync');
    expect(internals.FS_CALLBACK_METHODS).toContain('readFile');
    expect(internals.CHILD_PROCESS_METHODS).toContain('spawnSync');
  });

  it('names no method twice within a list', () => {
    for (const list of [
      internals.FS_SYNC_METHODS,
      internals.FS_CALLBACK_METHODS,
      internals.FS_PROMISE_METHODS,
      internals.CHILD_PROCESS_METHODS,
    ]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });
});
