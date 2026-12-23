/**
 * The closed I/O set: which Node built-ins, npm packages, globals and `process` members do I/O.
 *
 * Hand-written, one column per name. {@link ioSetFindings} holds it closed: a published package's
 * dependency, or a module that scanned code loads, that is in no column fails until someone
 * classifies it, and so does a name in two columns or a package row nothing uses. `scan.ts` reads
 * the same table, so a name moves from pure to I/O in one place.
 *
 * Some modules mix both sides. A per-member row lists ONE side and puts every other member on the
 * other: `node:module`, `node:v8`, `node:worker_threads` and `process` list what is pure, so a member
 * nobody has classified counts as I/O; `node:os` and `typescript` list what is I/O.
 */

import { isBuiltin } from 'node:module';

import { packageNameOf, type WorkspacePackage } from '../workspace-graph.js';

import { NETWORK } from './network-set.cjs';

/** A module judged member by member: the members on the named side, every other member on the other. */
export type MemberRule = { readonly io: readonly string[] } | { readonly pure: readonly string[] };

/** One table of module names, each in exactly one column. */
export interface ModuleColumns {
  /** Every member does I/O. */
  readonly io: readonly string[];
  /** No member does I/O. */
  readonly pure: readonly string[];
  /** Judged member by member. */
  readonly perMember: Readonly<Record<string, MemberRule>>;
}

/** The I/O set. */
export interface IoSet {
  /** Node built-ins, spelled without `node:`. */
  readonly builtins: ModuleColumns;
  /** npm packages, by package name. */
  readonly packages: ModuleColumns;
  /** Globals that do I/O. Nothing closes this list: a global that is not in it reads as pure, so a new one goes here by hand. */
  readonly globals: readonly string[];
}

/**
 * TypeScript's I/O members: `sys`, what builds a host or a program on it, and the config-file readers.
 * `parseJson...ConfigFileContent` is not here: it reads only through the host it is given, and a `sys`
 * given is a use. The type of the vendored copy omits the same names (`typescript-io.test.ts`).
 */
export const TYPESCRIPT_IO = [
  'sys', 'setSys', 'server', 'createCompilerHost', 'createIncrementalCompilerHost', 'createProgram',
  'createIncrementalProgram', 'createWatchProgram', 'createWatchCompilerHost', 'createSolutionBuilder',
  'createSolutionBuilderHost', 'createSolutionBuilderWithWatch', 'createSolutionBuilderWithWatchHost',
  'findConfigFile', 'readConfigFile', 'readJsonConfigFile', 'getParsedCommandLineOfConfigFile',
] as const;

export const IO_SET: IoSet = {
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
      module: { pure: ['isBuiltin', 'builtinModules'] },
      // Values the thread was given and the port to its parent; `Worker` starts one, and a channel leaves it.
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
      '@vibe-validate/git', 'which', 'tar', 'adm-zip', 'glob', 'proxy-agent', 'openai',
      'onnxruntime-web', '@lancedb/lancedb', 'eslint',
    ],
    pure: [
      'picomatch', 'zod', 'zod-to-json-schema', 'commander', 'semver', 'yaml', 'github-slugger', 'ajv', 'ajv-formats',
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
export const TEST_SUPPORT_LOAD = "utils' test support";

/** What the I/O set says about one module: its table, its name there, and its column. */
export interface ClassifiedModule {
  readonly table: 'builtins' | 'packages';
  /** The built-in without `node:`, or the package name without a subpath. */
  readonly name: string;
  /** Every member, no member, one rule per member; `undefined` when no column holds the name. */
  readonly rule: 'io' | 'pure' | MemberRule | undefined;
}

/** `specifier` (never a relative one) against the real I/O set. */
export function classifyModule(specifier: string): ClassifiedModule {
  // The prefix decides before the runtime does: Bun's `isBuiltin` does not know `node:sqlite`.
  const table = specifier.startsWith('node:') || isBuiltin(specifier) ? 'builtins' : 'packages';
  const name = table === 'builtins' ? specifier.replace(/^node:/, '') : packageNameOf(specifier);
  const columns = IO_SET[table];
  if (columns.io.includes(name)) return { table, name, rule: 'io' };
  if (columns.pure.includes(name)) return { table, name, rule: 'pure' };
  return { table, name, rule: Object.hasOwn(columns.perMember, name) ? columns.perMember[name] : undefined };
}

/** Whether `member` does I/O under `rule`. */
export function memberDoesIo(rule: MemberRule, member: string): boolean {
  return 'io' in rule ? rule.io.includes(member) : !rule.pure.includes(member);
}

/** What {@link ioSetFindings} closes the set over. */
export interface IoSetInputs {
  readonly ioSet: IoSet;
  /** Every workspace package; only the published ones' dependencies are held. */
  readonly packages: readonly Pick<WorkspacePackage, 'name' | 'isPrivate' | 'manifest'>[];
  /** Every bare specifier scanned code loads, with a file that loads it (`scanSources`). */
  readonly specifiers: ReadonlyMap<string, string>;
}

/** The manifest fields whose packages a published package can load at run time. */
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Every name in `columns`, once per column that holds it. */
function rowsOf(columns: ModuleColumns): string[] {
  return [...columns.io, ...columns.pure, ...Object.keys(columns.perMember)];
}

/** One message per name that has more than one row. */
function repeated(table: string, rows: readonly string[]): string[] {
  const twice = new Set(rows.filter((name, index) => rows.indexOf(name) !== index));
  return [...twice].map((name) => `io-set.ts: '${name}' has more than one row in \`${table}\`; keep the one that is true`);
}

/** Each runtime dependency of the published packages, with the packages that declare it. */
function declaredDependencies(packages: IoSetInputs['packages']): Map<string, string[]> {
  const declared = new Map<string, string[]>();
  for (const { name, manifest } of packages.filter((each) => !each.isPrivate)) {
    for (const field of RUNTIME_FIELDS) {
      for (const dependency of Object.keys((manifest[field] ?? {}) as Record<string, unknown>)) {
        declared.set(dependency, [...(declared.get(dependency) ?? []), name]);
      }
    }
  }
  return declared;
}

/**
 * Where the I/O set is not closed, or states a package nothing uses. A workspace package is never
 * a row: its own source is scanned.
 *
 * @returns One finding per name, each saying where it was met and what to do; empty when closed
 */
export function ioSetFindings({ ioSet, packages, specifiers }: IoSetInputs): string[] {
  const workspace = new Set(packages.map((each) => each.name));
  const builtinRows = rowsOf(ioSet.builtins);
  const packageRows = rowsOf(ioSet.packages);
  const findings = [...repeated('builtins', builtinRows), ...repeated('packages', packageRows)];

  const declared = declaredDependencies(packages);
  if (declared.size === 0) findings.push('io-set: no published package declares a dependency, so nothing was checked; pass the workspace packages');
  if (specifiers.size === 0) findings.push('io-set: the scanned sources load no module, so nothing was checked; pass the scan of the real sources');

  const used = new Set<string>();
  for (const [name, by] of declared) {
    used.add(name);
    if (!workspace.has(name) && !packageRows.includes(name)) {
      findings.push(`${by.join(', ')}: the dependency '${name}' is in no column of io-set.ts; read what it does and add it to \`packages\``);
    }
  }
  for (const [specifier, file] of specifiers) {
    const { table, name } = classifyModule(specifier);
    if (table === 'packages') used.add(name);
    if (!workspace.has(name) && !(table === 'builtins' ? builtinRows : packageRows).includes(name)) {
      findings.push(`${file}: loads '${specifier}', which is in no column of io-set.ts; read what it does and add '${name}' to \`${table}\``);
    }
  }
  for (const name of packageRows.filter((row) => !used.has(row))) {
    findings.push(`io-set.ts: no published package depends on '${name}' and no scanned file loads it; delete its row`);
  }
  return findings;
}
