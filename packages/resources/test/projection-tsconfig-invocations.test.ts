/**
 * `tsconfig_invocations` tokenisation (`projection/tsconfig-invocations.ts`): which script segments
 * run a compiler, which projects they name, and what becomes a condition or an outside-root mark.
 */

import { describe, expect, it } from 'vitest';

import { formatContentKey } from '../src/content-key.js';
import { compilersFromConfig, invocationsOf, type InvocationInput } from '../src/projection/tsconfig-invocations.js';
import { ProjectConfigSchema } from '../src/schemas/project-config.js';
import type { DataNodeRow } from '../src/schemas/projection-data.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../src/schemas/projection-tsconfig.js';

const ROOT = 'root-1';
const BLOB = formatContentKey({ parserKind: 'none', keyKind: 'sha256', hex: 'a'.repeat(64) });

/** A package.json's nodes: an object with a name and scripts; `scripts` is a list so a name may repeat. */
function nodesOf(scripts: ReadonlyArray<readonly [string, string]>, name: string | null = 'pkg'): DataNodeRow[] {
  const rows: DataNodeRow[] = [];
  const base = { blob: BLOB, variant: 'json', doc: 0, tag: null, aliasOf: null, column: 1, lexeme: null } as const;
  let ordinal = 0;
  const add = (row: Partial<DataNodeRow> & Pick<DataNodeRow, 'pointer' | 'key' | 'type' | 'parent' | 'depth'>): number => {
    const at = ordinal++;
    rows.push({ ...base, ordinal: at, idx: null, value: null, childCount: 0, shadowed: false, line: 1, ...row } as DataNodeRow);
    return at;
  };
  add({ pointer: '', key: null, type: 'object', parent: null, depth: 1 });
  if (name !== null) add({ pointer: '/name', key: 'name', type: 'string', parent: 0, depth: 2, value: name });
  const scriptsAt = add({ pointer: '/scripts', key: 'scripts', type: 'object', parent: 0, depth: 2 });
  const last = new Map(scripts.map(([key], index) => [key, index]));
  for (const [index, [key, value]] of scripts.entries()) {
    add({
      pointer: `/scripts/${key}`, key, type: 'string', parent: scriptsAt, depth: 3, value,
      shadowed: last.get(key) !== index, line: 10 + index,
    });
  }
  return rows;
}

function run(scripts: ReadonlyArray<readonly [string, string]>, extra: Partial<InvocationInput> = {}): ReturnType<typeof invocationsOf> {
  return invocationsOf({
    root: ROOT,
    path: 'packages/a/package.json',
    nodes: nodesOf(scripts),
    compilers: DEFAULT_TSCONFIG_COMPILERS,
    isGitContent: () => true,
    ...extra,
  });
}

describe('invocationsOf', () => {
  it('reads the default project of a bare compiler segment', () => {
    const { invocations, conditions, outsideRoot } = run([['build', 'tsc']]);
    expect(conditions).toEqual([]);
    expect(outsideRoot).toEqual([]);
    expect(invocations).toEqual([{
      root: ROOT, path: 'packages/a/package.json', script: 'build', segment: 0, ordinal: 0,
      package: 'pkg', packageDir: 'packages/a', compiler: 'tsc',
      project: 'packages/a/tsconfig.json', config: 'packages/a/tsconfig.json', buildMode: false, line: 10,
    }]);
  });

  it('splits on &&, || and ; and numbers the compiling segments by their position', () => {
    const { invocations } = run([['x', 'tsc -p a.json && echo hi || tsc -p b.json ; tsc -p c.json']]);
    expect(invocations.map((row) => [row.segment, row.project])).toEqual([
      [0, 'packages/a/a.json'], [2, 'packages/a/b.json'], [3, 'packages/a/c.json'],
    ]);
  });

  it.each([
    ['a background &', 'tsc -p a.json & tsc -p b.json'],
    ['a pipe', 'tsc -p a.json | tsc -p b.json'],
    ['a pipe of both streams', 'tsc -p a.json |& tsc -p b.json'],
    ['a newline', 'tsc -p a.json\ntsc -p b.json'],
    ['a CRLF', 'tsc -p a.json\r\ntsc -p b.json'],
    ['no space around it', 'tsc -p a.json|tsc -p b.json'],
    ['a trailing & and a blank line', 'tsc -p a.json &\n\ntsc -p b.json'],
    ['a comment, whatever it quotes', 'tsc -p a.json # don\'t\ntsc -p b.json'],
  ])('splits on %s', (_name, script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect(conditions).toEqual([]);
    expect(invocations.map((row) => [row.segment, row.config])).toEqual([[0, 'packages/a/a.json'], [1, 'packages/a/b.json']]);
  });

  it.each([
    'tsc -p a.json 2>&1', 'tsc -p a.json 2>&1 | tee log', 'tsc -p a.json >&2', 'tsc -p a.json &> log', 'tsc -p a.json &>>log',
    'tsc -p a.json>log', 'tsc -p a.json|cat', 'tsc >log -p a.json', 'tsc -p a.json < /dev/null', '(tsc -p a.json)', 'tsc -p "a.json"',
    'tsc -p \\\n a.json',
  ])('reads one project of %j: a redirection is neither a separator nor an argument', (script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect(conditions).toEqual([]);
    expect(invocations.map((row) => [row.segment, row.project])).toEqual([[0, 'packages/a/a.json']]);
  });

  it.each([
    'eslint "a && b" && tsc -p "my dir/a.json"', 'eslint \'a | b; c\' && tsc -p \'my dir/a.json\'', String.raw`eslint a\&b && tsc -p my\ dir/a.json`,
  ])('never splits inside quotes or after an escape: %j', (script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect(conditions).toEqual([]);
    expect(invocations.map((row) => [row.segment, row.project])).toEqual([[1, 'packages/a/my dir/a.json']]);
  });

  it('keeps a Windows path\'s backslashes', () => {
    expect(run([['x', String.raw`tsc -p src\tsconfig.json`]]).invocations.map((row) => row.project)).toEqual(['packages/a/src/tsconfig.json']);
  });

  it.each([
    ['a quoted command', 'concurrently "tsc -p a.json" "eslint ."'],
    ['a quoted command through a path', 'sh -c \'cd x && node_modules/.bin/tsc\''],
    ['a command substitution', 'echo $(tsc -p a.json)'],
    ['a quoted command substitution', 'echo "$(tsc -p a.json)"'],
    ['a backtick', 'echo `tsc`'],
    ['a process substitution', 'diff <(tsc -p a.json) b'],
    ['a here-document', 'cat <<EOF\ntsc -p a.json\nEOF'],
    ['a quote that never closes', 'echo "x && tsc -p a.json'],
  ])('reports a compiler inside %s as TSCONFIG_INVOKED_UNKNOWN, never silently', (_name, script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect(invocations).toEqual([]);
    expect(conditions).toEqual([expect.objectContaining({ code: 'TSCONFIG_INVOKED_UNKNOWN', path: 'packages/a/package.json' })]);
    expect(conditions[0]?.message).toContain('script "x"');
  });

  /** Real script shapes, `T` standing for a compile: each names a compiler that does compile a project. */
  const SHAPES = [
    'T', '(T)', 'npx T', 'npx --no-install T', 'pnpm exec T', 'npm exec -- T', 'yarn T', 'bunx T', 'cross-env CI=1 T', 'CI=1 T', 'time T',
    'T && node server.js', 'node server.js; T', 'T&eslint .', 'T|tee log', 'T\nnode server.js', 'if true; then T; fi',
    'concurrently "T" "node dist/server.js"', 'concurrently "T" "nodemon dist/index.js"', 'concurrently "T" "eslint src --ext .ts"',
    'concurrently "T" "vitest run --config vitest.config.ts"', "concurrently 'T' 'node a.js'", 'concurrently T "node a.js"', 'concurrently T server.js',
    'concurrently "node a.js" "T"', 'concurrently "node a.js" T', 'concurrently "vite" "T" --names=a,b', 'concurrently T vite --names=a,b', 'concurrently T "x" --help',
    String.raw`concurrently \"T\" \"node a.js\"`, 'concurrently "\'T\'" "node a.js"',
    'npx concurrently "T" "node a.js"', 'pnpm exec concurrently T "node a.js"', 'cross-env CI=1 concurrently "T" "node a.js"',
    'npm-run-all -p "T" "node a.js"', 'run-p T "eslint . --init"', 'run-s "T" vite --version',
    'sh -c "T"', "sh -c 'T'", 'sh -c "T&&eslint"', 'sh -c "T;eslint"', 'sh -c "eslint .|T"', 'cross-env CI=1 sh -c "cd x && T"', 'sh <<< "T"', 'eval "T"',
    'tsc-native T', '${BIN:-T}', 'sh -c "${BIN:-T}"', '${BIN-T}', "bash -c $'T'", 'bash -c $"T"', '$BIN/T',
    'concurrently -n tsc "T" "vite"', 'npm-run-all -p tsc "T"', 'nodemon --exec "T"', 'nodemon --exec=T', 'nodemon -x T --ext=ts', 'echo $(T)', String.raw`node_modules\.bin\T`,
  ];

  it.each(SHAPES.flatMap((shape) => ['tsc', 'tsc -p a.json', 'tsc -b'].map((compile) => shape.replace('T', compile))))(
    'gives a row or a condition for %j', (script) => {
      const { invocations, conditions } = run([['x', script]]);
      expect(invocations.length + conditions.length).toBeGreaterThan(0);
    },
  );

  it.each([
    'npx tsc --version', 'npx -p typescript@5 tsc --version', 'pnpm exec tsc src/a.ts', 'cross-env CI=1 tsc --init', 'TMPDIR=/tmp/x tsc --version', 'node node_modules/typescript/bin/tsc -v',
  ])('says nothing of %j: the arguments are the compiler\'s own and compile no project', (script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect([...invocations, ...conditions]).toEqual([]);
  });

  it('reads an argument with a blank beside a file name as a command it does not know, whatever the compiler', () => {
    const { invocations, conditions } = run([['x', 'tsc-watch --onSuccess "node dist/a.js"']], { compilers: ['tsc-watch'] });
    expect(invocations).toEqual([]);
    expect(conditions.map((row) => row.kind)).toEqual(['unsettled-project']);
  });

  it.each([
    ['cd x && tsc', 'unsettled-project'], ['concurrently "tsc" "node a.js"', 'unsettled-project'],
    ['concurrently "tsc -p a"', 'unread-command'], ['echo "$(tsc -p a)"', 'unread-command'], ['echo "tsc', 'unread-command'],
    ['echo "run tsc"', 'printed-text'], ['echo running tsc', 'printed-text'], ['echo $( tsc -p a )', 'unread-command'], ['echo "tsc" || true', 'printed-text'],
    ['echo "tsc -p x" | sh', 'unread-command'], ['echo tsc | sh', 'unread-command'], ['echo "tsc -p x" |& sh', 'unread-command'],
    ['${TSC:-tsc} -p x', 'unread-command'], ["printf 'tsc;'", 'printed-text'],
  ])('the condition of %j has kind %s', (script, kind) => {
    expect(run([['x', script]]).conditions.map((row) => row.kind)).toEqual([kind]);
  });

  it.each([
    'concurrently -n tsc "tsc -p packages/a" "vite"', 'concurrently --names tsc "tsc -b packages/a packages/b"', 'npm-run-all -p tsc "tsc -p packages/a"',
    'concurrently -n tsc "npm run build" "vite"', 'concurrently --names tsc npm:build npm:serve', 'npm-run-all -p tsc lint', 'sh -c tsc -p a.json',
    'concurrently --names tsc -b "tsc -p packages/a"', 'run-p tsc -p "tsc -p packages/a"', 'concurrently tsc tsc-native',
  ])('gives no row for %j: which command compiles is not known', (script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect(invocations).toEqual([]);
    expect(conditions.map((row) => row.kind)).toContain('unsettled-project');
  });

  it.each(['npm run build:tsc', 'yarn tsc:watch', 'echo $TSC', 'concurrently "npm:build:tsc"', 'run-tsc -p x'])('names no compiler: %j', (script) => {
    const { invocations, conditions } = run([['x', script]]);
    expect([...invocations, ...conditions]).toEqual([]);
  });

  it('reads a quoted argument of millions of characters', () => {
    expect(run([['x', `echo "${'a'.repeat(8_400_000)}" && tsc -p a.json`]]).invocations).toHaveLength(1);
  });

  it('does not take a shift inside an arithmetic expansion for a here-document', () => {
    const { invocations, conditions } = run([['x', 'echo $((1<<2)) && tsc -p a.json']]);
    expect(conditions).toEqual([]);
    expect(invocations.map((row) => row.project)).toEqual(['packages/a/a.json']);
  });

  it('numbers many conditions in order', () => {
    const { conditions } = run([['x', 'concurrently ' + '"a tsc" '.repeat(50)]]);
    expect(conditions.map((row) => row.seq)).toEqual(Array.from({ length: 50 }, (_, index) => index));
  });

  it('still reads the segments before the point it cannot read past', () => {
    const { invocations, conditions } = run([['x', 'tsc -p a.json && echo "tsc -p b.json']]);
    expect(invocations.map((row) => row.project)).toEqual(['packages/a/a.json']);
    expect(conditions.map((row) => row.code)).toEqual(['TSCONFIG_INVOKED_UNKNOWN']);
  });

  it('says nothing of text it cannot read that names no compiler', () => {
    const { invocations, conditions } = run([['x', 'echo "$(date) tscx" && cat <<EOF\nhi\nEOF'], ['y', 'echo "open']]);
    expect([...invocations, ...conditions]).toEqual([]);
  });

  it('resolves -p . and --project dir to the directory\'s tsconfig.json', () => {
    const { invocations } = run([['a', 'tsc -p .'], ['b', 'tsc --project src']], { isGitContent: (path) => path.endsWith('tsconfig.json') });
    expect(invocations.map((row) => row.config)).toEqual(['packages/a/tsconfig.json', 'packages/a/src/tsconfig.json']);
    expect(invocations.map((row) => row.project)).toEqual(['packages/a', 'packages/a/src']);
  });

  it('takes every build-mode positional as a project, ordinal by position', () => {
    const { invocations } = run([['b', 'tsc -b src test/tsconfig.test.json --verbose']]);
    expect(invocations.map((row) => [row.ordinal, row.config, row.buildMode])).toEqual([
      [0, 'packages/a/src/tsconfig.json', true], [1, 'packages/a/test/tsconfig.test.json', true],
    ]);
  });

  it('reads a build-mode segment with no positional as the default project', () => {
    const { invocations } = run([['b', 'tsc --build']]);
    expect(invocations.map((row) => [row.config, row.buildMode])).toEqual([['packages/a/tsconfig.json', true]]);
  });

  it('finds a compiler reached through a path or a launcher', () => {
    const { invocations } = run([['a', 'node_modules/.bin/tsc -p x.json'], ['b', 'npx tsc-native']]);
    expect(invocations.map((row) => row.compiler)).toEqual(['tsc', 'tsc-native']);
  });

  it('reads a repeated script name by its last occurrence', () => {
    const { invocations } = run([['build', 'tsc -p old.json'], ['build', 'tsc -p new.json']]);
    expect(invocations.map((row) => [row.project, row.line])).toEqual([['packages/a/new.json', 11]]);
  });

  it('ignores a segment that runs no compiler, and a compiler named only as an argument value', () => {
    const { invocations } = run([['lint', 'eslint . && vitest run'], ['t', 'echo tscx']]);
    expect(invocations).toEqual([]);
  });

  it('reports a named file absent from git content as TSCONFIG_INVOKED_MISSING with a null config', () => {
    const { invocations, conditions } = run([['b', 'tsc -p tsconfig.build.json']], {
      isGitContent: (path) => path !== 'packages/a/tsconfig.build.json',
    });
    expect(invocations.map((row) => row.config)).toEqual([null]);
    expect(conditions).toEqual([expect.objectContaining({
      root: ROOT, path: 'packages/a/package.json', code: 'TSCONFIG_INVOKED_MISSING', seq: 0, kind: null, reached: null,
    })]);
    expect(conditions[0]?.message).toContain('packages/a/tsconfig.build.json');
  });

  it('numbers the missing conditions of one package.json in order', () => {
    const { conditions } = run([['a', 'tsc -p x.json'], ['b', 'tsc -p y.json']], { isGitContent: () => false });
    expect(conditions.map((row) => row.seq)).toEqual([0, 1]);
  });

  it('marks a project that leaves the root, with a null config and no missing condition', () => {
    const { invocations, conditions, outsideRoot } = run([['a', 'tsc -p ../../../x']]);
    expect(invocations.map((row) => [row.project, row.config])).toEqual([['../x', null]]);
    expect(conditions).toEqual([]);
    expect(outsideRoot).toEqual(invocations);
  });

  it('does not mark a project that climbs and returns inside the root', () => {
    const { invocations, outsideRoot } = run([['a', 'tsc -p ../b']], { isGitContent: (path) => path.endsWith('.json') });
    expect(invocations[0]?.config).toBe('packages/b/tsconfig.json');
    expect(outsideRoot).toEqual([]);
  });

  it('uses the configured compiler set instead of the default', () => {
    const custom = run([['a', 'tsgo -p x.json && tsc']], { compilers: ['tsgo'] });
    expect(custom.invocations.map((row) => row.compiler)).toEqual(['tsgo']);
  });

  it('puts the root package at the root', () => {
    const { invocations } = invocationsOf({
      root: ROOT, path: 'package.json', nodes: nodesOf([['b', 'tsc']], null),
      compilers: DEFAULT_TSCONFIG_COMPILERS, isGitContent: () => true,
    });
    expect(invocations[0]).toMatchObject({ packageDir: '.', project: 'tsconfig.json', config: 'tsconfig.json', package: null });
  });
});

/** The projects of `command`, run with only `files` as git content. */
function projectsOf(command: string, files: readonly string[], packagePath = 'packages/a/package.json'): ReturnType<typeof invocationsOf> {
  return run([['s', command]], { path: packagePath, isGitContent: (path) => files.includes(path) });
}

describe('invocationsOf follows tsc\'s command line', () => {
  it('a bare tsc walks up to the nearest tsconfig.json, as findConfigFile does', () => {
    const { invocations, conditions } = projectsOf('tsc --noEmit', ['tsconfig.json']);
    expect(invocations.map((row) => [row.project, row.config])).toEqual([['tsconfig.json', 'tsconfig.json']]);
    expect(conditions).toEqual([]);
  });

  it('a bare tsc prefers the package\'s own tsconfig.json to an ancestor\'s', () => {
    const { invocations } = projectsOf('tsc', ['tsconfig.json', 'packages/a/tsconfig.json']);
    expect(invocations.map((row) => row.config)).toEqual(['packages/a/tsconfig.json']);
  });

  it('a bare tsc that finds none inside the root says it cannot know, not that a file is missing', () => {
    const { invocations, conditions } = projectsOf('tsc --noEmit', []);
    expect(invocations).toEqual([]);
    expect(conditions.map((row) => [row.code, row.seq])).toEqual([['TSCONFIG_INVOKED_UNKNOWN', 0]]);
  });

  it.each([
    ['source files, no config', 'tsc src/cli.ts --outDir dist'],
    ['source files beside -p (TS5042)', 'tsc -p tsconfig.json src/a.ts'],
    ['--project=x, which tsc rejects (TS5023)', 'tsc --project=lib'],
    ['--version', 'tsc --version'],
    ['-v', 'tsc -v'],
    ['--init', 'tsc --init'],
    ['--help', 'tsc --help'],
    ['--showConfig', 'tsc --showConfig'],
    ['-b --clean', 'tsc -b --clean'],
    ['-b not first', 'tsc --noEmit -b'],
    ['-p in build mode', 'tsc -b -p x.json'],
  ])('%s: no row and no condition', (_name, command) => {
    const { invocations, conditions, outsideRoot } = projectsOf(command, ['tsconfig.json', 'packages/a/tsconfig.json', 'packages/a/x.json']);
    expect([invocations, conditions, outsideRoot]).toEqual([[], [], []]);
  });

  it('a source file value of a value-taking option is not a source file', () => {
    const { invocations } = projectsOf('tsc --outFile dist/bundle.js --target es2022', ['packages/a/tsconfig.json']);
    expect(invocations.map((row) => row.config)).toEqual(['packages/a/tsconfig.json']);
  });

  it('a pipe or a redirection ends the compiler\'s arguments', () => {
    const { invocations } = projectsOf('tsc -p x.json 2>&1 | tee out.log', ['packages/a/x.json']);
    expect(invocations.map((row) => row.config)).toEqual(['packages/a/x.json']);
  });

  it('option names are case-insensitive, their values are not', () => {
    const { invocations } = projectsOf('tsc -P Tsconfig.App.json --Project tsconfig.Lib.json', ['packages/a/tsconfig.Lib.json']);
    expect(invocations.map((row) => row.config)).toEqual(['packages/a/tsconfig.Lib.json']);
  });

  it('-b counts only as the first argument and --build is case-insensitive', () => {
    expect(projectsOf('tsc --Build src', ['packages/a/src/tsconfig.json']).invocations.map((row) => row.buildMode)).toEqual([true]);
  });

  it('-p names a file when the path is git content (any extension), a directory otherwise', () => {
    const files = ['packages/a/tsconfig.app.jsonc', 'packages/a/lib/tsconfig.json'];
    expect(projectsOf('tsc -p tsconfig.app.jsonc', files).invocations.map((row) => row.config)).toEqual(['packages/a/tsconfig.app.jsonc']);
    expect(projectsOf('tsc -p lib', files).invocations.map((row) => row.config)).toEqual(['packages/a/lib/tsconfig.json']);
  });

  it.each([
    ['a cd earlier in the script', 'cd packages/b && tsc -p tsconfig.json'],
    ['a subshell cd', '(cd packages/b; tsc -p tsconfig.json)'],
    ['pnpm -C', 'pnpm -C packages/b exec tsc -p tsconfig.json'],
    ['pnpm --filter', 'pnpm --filter b exec tsc'],
    ['npm --prefix', 'npm --prefix packages/b exec -- tsc -p tsconfig.json'],
    ['a shell glob', 'tsc -b packages/*'],
    ['a variable', 'tsc -p $PROJECT'],
    ['a response file', 'tsc @args.txt'],
  ])('%s: TSCONFIG_INVOKED_UNKNOWN, no row and no missing condition', (_name, command) => {
    const { invocations, conditions, outsideRoot } = projectsOf(command, ['packages/a/tsconfig.json']);
    expect(invocations).toEqual([]);
    expect(outsideRoot).toEqual([]);
    expect(conditions.map((row) => row.code)).toEqual(['TSCONFIG_INVOKED_UNKNOWN']);
  });

  it('numbers each code\'s conditions of a package.json separately', () => {
    const { conditions } = run([['a', 'tsc -p x.json'], ['b', 'cd q && tsc'], ['c', 'tsc -p y.json']], { isGitContent: () => false });
    expect(conditions.map((row) => [row.code, row.seq])).toEqual([['TSCONFIG_INVOKED_MISSING', 0], ['TSCONFIG_INVOKED_UNKNOWN', 0], ['TSCONFIG_INVOKED_MISSING', 1]]);
  });
});

describe('resources.typescript.compilers', () => {
  it('is accepted as a string array and defaults to nothing in the parsed config', () => {
    expect(ProjectConfigSchema.parse({ resources: { typescript: { compilers: ['tsgo'] } } }).resources?.typescript?.compilers).toEqual(['tsgo']);
    expect(ProjectConfigSchema.parse({ resources: {} }).resources?.typescript).toBeUndefined();
  });

  it('reaches callers through compilersFromConfig, which falls back to the default', () => {
    expect(compilersFromConfig(undefined)).toEqual(DEFAULT_TSCONFIG_COMPILERS);
    expect(compilersFromConfig(ProjectConfigSchema.parse({ resources: {} }))).toEqual(DEFAULT_TSCONFIG_COMPILERS);
    expect(compilersFromConfig(ProjectConfigSchema.parse({ resources: { typescript: { compilers: ['tsgo'] } } }))).toEqual(['tsgo']);
  });

  it('refuses a misspelled key', () => {
    expect(() => ProjectConfigSchema.parse({ resources: { typescript: { compiler: [] } } })).toThrow();
  });
});
