/**
 * The closed I/O set: which Node built-ins, npm packages, globals and `process` members do I/O, and
 * {@link IO_FILES}, the only shipping files that may use them.
 *
 * Hand-written, one column per name. `ioSetFindings` (`io-set-findings.ts`) holds it closed: a published package's
 * dependency, or a module that scanned code loads, that is in no column fails until someone
 * classifies it, and so does a name in two columns or a package row nothing uses. `scan-file.cjs` reads
 * the same table, so a name moves from pure to I/O in one place.
 *
 * Some modules mix both sides. A per-member row lists ONE side and puts every other member on the
 * other: `node:module`, `node:v8`, `node:worker_threads` and `process` list what is pure, so a member
 * nobody has classified counts as I/O; `node:os` and `typescript` list what is I/O.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `io-set.d.cts`.
 */

'use strict';

const { isBuiltin } = require('node:module');

const { packageNameOf } = require('../typescript-ast.cjs');

/**
 * Every script the published packages ship as written, bins without an extension aside: what the lint
 * rule, the scan and `package-sources.ts` read. A private package and `utils`' test support are taken
 * out by each reader.
 */
const SHIPPING_SCRIPTS = [
  'packages/*/src/**/*.{ts,cts,mts,js,cjs,mjs}',
  'packages/utils/eslint/**/*.{ts,cts,mts,js,cjs,mjs}',
  'packages/resource-compiler/language-service.js',
];

/** What reaches the network directly. A use of one is told to go through `fetch` of `utils/net`. */
const NETWORK = {
  builtins: ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'],
  packages: ['proxy-agent', 'undici'],
  globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
};

/**
 * TypeScript's I/O members: `sys`, what builds a host or a program on it, and the config-file readers.
 * `parseJson...ConfigFileContent` is not here: it reads only through the host it is given, and a `sys`
 * given is a use. The type of the vendored copy omits the same names (`typescript-io.test.ts`).
 */
const TYPESCRIPT_IO = [
  'sys', 'setSys', 'server', 'createCompilerHost', 'createIncrementalCompilerHost', 'createProgram',
  'createIncrementalProgram', 'createWatchProgram', 'createWatchCompilerHost', 'createSolutionBuilder',
  'createSolutionBuilderHost', 'createSolutionBuilderWithWatch', 'createSolutionBuilderWithWatchHost',
  'findConfigFile', 'readConfigFile', 'readJsonConfigFile', 'getParsedCommandLineOfConfigFile',
];

const IO_SET = {
  builtins: {
    io: [
      ...NETWORK.builtins, 'fs', 'fs/promises', 'child_process', 'sqlite',
    ],
    pure: [
      'path', 'url', 'crypto', 'util', 'async_hooks', 'buffer', 'assert/strict', 'zlib', 'timers/promises', 'perf_hooks',
      'vm', 'stream', 'events', 'string_decoder',
    ],
    perMember: {
      os: { io: ['tmpdir', 'homedir', 'userInfo'] },
      // `SourceMap` reads the map it is handed; `findSourceMap` stays unclassified.
      module: { pure: ['isBuiltin', 'builtinModules', 'SourceMap'] },
      // Values the thread was given, and the port to its parent.
      worker_threads: { pure: ['isMainThread', 'parentPort', 'resourceLimits', 'threadId', 'workerData'] },
      // Heap statistics and engine flags touch no file; the heap-snapshot writers do.
      v8: { pure: ['getHeapStatistics', 'setFlagsFromString'] },
      // The global `process` and `node:process` are the same object, so they share this row.
      process: {
        pure: [
          'exit', 'exitCode', 'stdout', 'stderr', 'argv', 'platform', 'arch', 'pid', 'ppid', 'getuid', 'execPath',
          'execArgv', 'version', 'versions', 'on', 'off', 'once', 'emitWarning', 'nextTick', 'hrtime', 'uptime', 'cpuUsage',
          'memoryUsage', 'constrainedMemory',
        ],
      },
    },
  },
  packages: {
    io: [
      '@vibe-validate/git', 'which', 'tar', 'adm-zip', 'glob', 'proxy-agent',
      'onnxruntime-web', '@lancedb/lancedb', 'eslint',
    ],
    pure: [
      '@types/mdast', 'picomatch', 'zod', 'commander', 'semver', 'yaml', 'github-slugger', 'ajv', 'ajv-formats',
      'handlebars', 'ignore', 'ini', 'jsonc-parser', 'marked', 'mdast-util-to-string', 'micromark', 'parse5',
      'remark-frontmatter', 'remark-gfm', 'remark-parse', 'unified', 'unist-util-visit', 'gpt-tokenizer', 'apache-arrow',
    ],
    perMember: {
      typescript: { io: TYPESCRIPT_IO },
    },
  },
  // `Bun` is the whole of that runtime's own API, files and processes among it.
  globals: [...NETWORK.globals, 'localStorage', 'BroadcastChannel', 'Bun'],
};

/** The `load` use that reaching `utils`' test support is: raw I/O that no run may make. */
const TEST_SUPPORT_LOAD = "utils' test support";

const WHOLE_FS = 'builtin node:fs#*';
const PRIMITIVE = 'defines this I/O: the io module counts and bounds every call made here';

/**
 * The only shipping files that may use the I/O set, each by its path, with every use it makes and why.
 * A use is `<kind> <member>` as `scan-file.cjs` spells it. The rule `io/only-in-io-files` and the
 * boundary test hold it both ways: a use no row names is refused, and so is a name its file does not
 * use. A file belongs here only when it defines the I/O, or runs where the io module cannot be used.
 */
const IO_FILES = [
  { file: 'packages/utils/src/io/env.ts', reason: 'the one reader and writer of the environment', uses: ['process env'] },
  { file: 'packages/utils/src/io/archive/primitives.ts', reason: PRIMITIVE, uses: ['package adm-zip', 'package tar'] },
  { file: 'packages/utils/src/io/expand/primitives.ts', reason: PRIMITIVE, uses: ['package glob'] },
  {
    file: 'packages/utils/src/io/fs/primitives.ts',
    reason: PRIMITIVE,
    uses: [WHOLE_FS, 'builtin node:os#homedir', 'builtin node:os#tmpdir', 'builtin node:os#userInfo', 'process chdir', 'process cwd'],
  },
  { file: 'packages/utils/src/io/git/primitives.ts', reason: PRIMITIVE, uses: ['package @vibe-validate/git', 'process cwd'] },
  {
    file: 'packages/utils/src/io/net/primitives.ts',
    reason: PRIMITIVE,
    uses: ['builtin node:http#*', 'builtin node:https#*', 'builtin node:tls#*', 'package proxy-agent'],
  },
  {
    file: 'packages/utils/src/io/place/primitives.ts',
    reason: PRIMITIVE,
    uses: [WHOLE_FS, 'builtin node:os#homedir', 'builtin node:os#tmpdir'],
  },
  {
    file: 'packages/utils/src/io/process/primitives.ts',
    reason: PRIMITIVE,
    uses: [
      'builtin node:child_process#*', WHOLE_FS, 'builtin node:worker_threads#Worker', 'package which',
      'process kill', 'process stdin', 'value process',
    ],
  },
  { file: 'packages/utils/src/io/resolve/primitives.ts', reason: PRIMITIVE, uses: ['builtin node:module#createRequire', 'load import()'] },
  { file: 'packages/utils/src/io/sqlite/primitives.ts', reason: PRIMITIVE, uses: ['builtin node:sqlite#*'] },
  {
    file: 'packages/rag-lancedb/src/lancedb-primitives.ts',
    reason: 'the native addon opens its own files; no other file may load it',
    uses: ['package @lancedb/lancedb'],
  },
  {
    file: 'packages/rag/src/onnx-primitives.ts',
    reason: 'the library loads its own WebAssembly file; no other file may load it',
    uses: ['package onnxruntime-web'],
  },
  {
    file: 'packages/utils/eslint/index.cjs',
    reason: 'published, and loaded by eslint.config.js before anything is built, so it lists and loads its rules before the io module can',
    uses: [WHOLE_FS, 'load require()'],
  },
];

/** `specifier` (never a relative one) against the real I/O set. */
function classifyModule(specifier) {
  // The prefix decides before the runtime does: Bun's `isBuiltin` does not know `node:sqlite`.
  const table = specifier.startsWith('node:') || isBuiltin(specifier) ? 'builtins' : 'packages';
  const name = table === 'builtins' ? specifier.replace(/^node:/, '') : packageNameOf(specifier);
  const columns = IO_SET[table];
  // `undici` has no row, because nothing here depends on it; loading it is a use all the same.
  if (columns.io.includes(name) || NETWORK[table].includes(name)) return { table, name, rule: 'io' };
  if (columns.pure.includes(name)) return { table, name, rule: 'pure' };
  return { table, name, rule: Object.hasOwn(columns.perMember, name) ? columns.perMember[name] : undefined };
}

/** Whether `member` does I/O under `rule`. */
function memberDoesIo(rule, member) {
  return 'io' in rule ? rule.io.includes(member) : !rule.pure.includes(member);
}

module.exports = { classifyModule, IO_FILES, IO_SET, memberDoesIo, NETWORK, SHIPPING_SCRIPTS, TEST_SUPPORT_LOAD, TYPESCRIPT_IO };
