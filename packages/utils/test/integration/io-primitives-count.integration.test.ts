/**
 * PRIMITIVE_COUNTERS is every io primitive's count, held true: the table equals the exports of every
 * `io/<area>/primitives.ts` (and their function members) both ways, and every entry, called once
 * against a hostile tree, moves exactly the io delta it names: each op counter by its per-call
 * amount (a byte counter by its driver's bytes) and each operation's place by its operations, at
 * the place the driver acts on. The io family is accounted for: every io counter is reached by the
 * table. Every counted call is also a timed one, at the
 * same place, whether it answers or throws. Integration tier: real files, real children.
 */

import { cpSync, readdirSync, writeFileSync } from 'node:fs';
import nodeOs from 'node:os';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { compareCodeUnits } from '../../src/compare-code-units.js';
import * as archivePrimitives from '../../src/io/archive/primitives.js';
import * as expandPrimitives from '../../src/io/expand/primitives.js';
import { mkdirSyncReal } from '../../src/io/fs/path-io.js';
import * as fsPrimitives from '../../src/io/fs/primitives.js';
import * as gitPrimitives from '../../src/io/git/primitives.js';
import * as libraryPrimitives from '../../src/io/library/primitives.js';
import * as netPrimitives from '../../src/io/net/primitives.js';
import { CHILD_RUNNING, ioTimer, SQLITE_STATEMENT } from '../../src/io/place/io-timing.js';
import * as placePrimitives from '../../src/io/place/primitives.js';
import { withPlaceRoot } from '../../src/io/place/root-store.js';
import * as processPrimitives from '../../src/io/process/primitives.js';
import * as resolvePrimitives from '../../src/io/resolve/primitives.js';
import * as sqlitePrimitives from '../../src/io/sqlite/primitives.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { type HostileTree, hostileTreePerTest } from '../../src/testing/hostile-tree.js';
import { IO_COUNTER_NAMES, type IoCounter, readWorkCounters, resetWorkCounterState } from '../../src/work-counters.js';
import { closed, QUIT } from '../helpers/children.js';
import { type IoDelta, ioDeltaSinceReset } from '../helpers/io-delta.js';
import { LocalServers, READ, stubProxyEnv } from '../helpers/net-servers.js';
import {
  BYTE_COUNTERS,
  CLASSIFIED_PLACE_COUNTERS,
  IO_COUNTERS_REACHED,
  IO_INTENT_COUNTERS,
  type OperationCounting,
  PAYLOAD,
  PRIMITIVE_COUNTERS,
  type PrimitiveCounting,
} from '../helpers/primitive-counters.js';

const servers = new LocalServers();

const SRC_IO = safePath.resolve(import.meta.dirname, '../../src/io');

type Table = typeof PRIMITIVE_COUNTERS;
type Area = keyof Table;

/** Each area's module, as imported: the runtime half of the export check. */
const MODULES: Readonly<Record<Area, Readonly<Record<string, unknown>>>> = {
  archive: archivePrimitives,
  expand: expandPrimitives,
  fs: fsPrimitives,
  git: gitPrimitives,
  library: libraryPrimitives,
  net: netPrimitives,
  place: placePrimitives,
  process: processPrimitives,
  resolve: resolvePrimitives,
  sqlite: sqlitePrimitives,
};

// ---- exports --------------------------------------------------------------------------------

/** `name` and each of its own function members (`realpathSync.native`), as the table names them. */
function withFunctionMembers(name: string, value: unknown): string[] {
  if (typeof value !== 'function') return [name];
  const members = Object.entries(value).filter(([, member]) => typeof member === 'function');
  return [name, ...members.map(([member]) => `${name}.${member}`)];
}

/** Every area directory under src/io holding a primitives.ts: `<area>/primitives.ts`, one level down. */
function primitiveAreas(): string[] {
  return readdirSync(SRC_IO, { recursive: true, encoding: 'utf8' })
    .map((entry) => toForwardSlash(entry))
    .filter((entry) => /^[^/]+\/primitives\.ts$/u.test(entry))
    .map((entry) => entry.slice(0, entry.indexOf('/')))
    .toSorted(compareCodeUnits);
}

// ---- driving --------------------------------------------------------------------------------

/** One call of an entry against a fresh tree, counted from a reset inside the tree's root. */
type Driver = (t: HostileTree) => Promise<unknown>;

/** Every counter and every time at zero, and the timer on. */
function resetIo(): void {
  resetWorkCounterState();
  ioTimer.reset();
  ioTimer.start();
}

/**
 * Run `work` in a place-root bracket over `t.root`. The root's spellings and VAT's state roots'
 * memos are made before the reset: their realpaths are the place entries' own, driven by them, and
 * the first classification outside a root in this process would otherwise add them to any entry.
 */
async function inRoot(t: HostileTree, work: () => unknown): Promise<unknown> {
  const made = placePrimitives.resolvedRootSpellingsOf(t.root);
  placePrimitives.vatStateSpellings();
  resetIo();
  return await withPlaceRoot(made, async () => await work());
}

/** A driver that does only `work`, counted. */
const op =
  (work: (t: HostileTree) => unknown): Driver =>
  (t) =>
    inRoot(t, () => work(t));

/**
 * `work`'s answer, or the error it threw: an operation counts whether it succeeds or throws, and
 * the count is the subject. The error is the answer, not dropped.
 */
async function settled(work: () => unknown): Promise<unknown> {
  try {
    return await work();
  } catch (error: unknown) {
    return error;
  }
}

/** The fs operations a purpose variant mirrors, as callable without a purpose. */
type FsSurface = Pick<typeof fsPrimitives, keyof typeof fsPrimitives.outside>;

/** `outside` with `purpose` bound: the same calls as the ordinary surface. */
function boundTo(purpose: Parameters<typeof fsPrimitives.outside.statSync>[0]): FsSurface {
  const bind = (fn: unknown): unknown => {
    const call = fn as (...args: unknown[]) => unknown;
    const bound = (...args: unknown[]): unknown => call(purpose, ...args);
    const members = Object.entries(call).filter(([, member]) => typeof member === 'function');
    return Object.assign(bound, Object.fromEntries(members.map(([name, member]) => [name, bind(member)])));
  };
  return Object.fromEntries(Object.entries(fsPrimitives.outside).map(([name, fn]) => [name, bind(fn)])) as FsSurface;
}

const fileIn = (t: HostileTree): string => safePath.join(t.member, 'file.txt');
const fresh = (t: HostileTree, name: string): string => safePath.join(t.root, name);

/** Each fs operation, called through `fs` (the ordinary exports, or a purpose variant bound). */
const FS_OPERATIONS: Readonly<Record<keyof FsSurface | 'realpathSync.native' | 'realpath.native', (fs: FsSurface, t: HostileTree) => unknown>> = {
  lstatSync: (fs, t) => fs.lstatSync(t.member),
  statSync: (fs, t) => fs.statSync(t.member),
  lstat: (fs, t) => fs.lstat(t.member),
  stat: (fs, t) => fs.stat(t.member),
  readdirSync: (fs, t) => fs.readdirSync(t.member),
  readdir: (fs, t) => fs.readdir(t.member),
  opendirNamesSync: (fs, t) => [...fs.opendirNamesSync(t.member)],
  realpathSync: (fs, t) => fs.realpathSync(t.member),
  'realpathSync.native': (fs, t) => fs.realpathSync.native(t.member),
  realpath: (fs, t) => fs.realpath(t.member),
  'realpath.native': (fs, t) => fs.realpath.native(t.member),
  // A host that cannot link has no link-in: a readlink of a directory refuses, and still counts.
  readlinkSync: (fs, t) => settled(() => fs.readlinkSync(t.linkIn ?? t.member)),
  readlink: (fs, t) => settled(() => fs.readlink(t.linkIn ?? t.member)),
  existsSync: (fs, t) => fs.existsSync(t.member),
  accessSync: (fs, t) => fs.accessSync(t.member, ['read', 'enter']),
  readFileSync: (fs, t) => fs.readFileSync(fileIn(t)),
  readFile: (fs, t) => fs.readFile(fileIn(t)),
  readFileForText: (fs, t) => fs.readFileForText(fileIn(t)),
  writeFileSync: (fs, t) => fs.writeFileSync(fresh(t, 'written.txt'), WRITTEN),
  writeFile: (fs, t) => fs.writeFile(fresh(t, 'written.txt'), WRITTEN),
  mkdirSync: (fs, t) => fs.mkdirSync(fresh(t, 'made')),
  mkdir: (fs, t) => fs.mkdir(fresh(t, 'made')),
  mkdtemp: (fs, t) => fs.mkdtemp(fresh(t, 'made-')),
  rmSync: (fs, t) => fs.rmSync(fileIn(t)),
  rm: (fs, t) => fs.rm(fileIn(t)),
  rmdir: (fs, t) => fs.rmdir(safePath.join(t.root, 'nested', 'deep')),
  unlink: (fs, t) => fs.unlink(fileIn(t)),
  unlinkSync: (fs, t) => fs.unlinkSync(fileIn(t)),
  rename: (fs, t) => fs.rename(fileIn(t), fresh(t, 'renamed.txt')),
  // A junction where Windows wants one; a directory link elsewhere.
  symlinkSync: (fs, t) => fs.symlinkSync(t.member, fresh(t, 'new-link'), 'junction'),
  symlink: (fs, t) => fs.symlink(t.member, fresh(t, 'new-link'), 'junction'),
  chmod: (fs, t) => fs.chmod(fileIn(t), 0o644),
  openForReading: async (fs, t) => {
    const reader = await fs.openForReading(fileIn(t));
    await reader.close();
  },
  openForReadingSync: (fs, t) => fs.openForReadingSync(fileIn(t)).close(),
  openOnceSync: (fs, t) => fs.openOnceSync(fileIn(t)),
  openForReadingNoFollow: async (fs, t) => {
    const reader = await fs.openForReadingNoFollow(fileIn(t));
    await reader.close();
  },
  openForReadingNoFollowSync: (fs, t) => fs.openForReadingNoFollowSync(fileIn(t)).close(),
};

const ORDINARY: FsSurface = fsPrimitives;

/** A `.mjs` module in the tree, written before the counted call. */
function moduleIn(t: HostileTree): string {
  const path = safePath.join(t.member, 'module.mjs');
  writeFileSync(path, 'export const answer = 42;\n');
  return path;
}

/** Each entry's call. `spawnAt` has one per place it takes. */
const DRIVERS: { readonly [A in Area]: { readonly [K in keyof Table[A]]: Table[A][K] extends { kind: 'operationAt' } ? Readonly<Record<processPrimitives.SpawnPlace, Driver>> : Driver } } = {
  archive: {
    tarParser: op(() => archivePrimitives.tarParser({}).end()),
    zipFromBuffer: op(() => archivePrimitives.zipFromBuffer(archivePrimitives.emptyZip().toBuffer()).getEntries()),
    emptyZip: op(() => archivePrimitives.emptyZip().addFile('a.txt', Buffer.from('a'))),
    zipOfLocalFolder: op((t) => archivePrimitives.zipOfLocalFolder(t.member)),
  },
  expand: {
    expandFilePattern: op((t) => expandPrimitives.expandFilePattern('**/*', { directory: t.member, dotFiles: true, throughLink: false, unreadable: 'refuse' })),
  },
  fs: {
    ...(Object.fromEntries(Object.entries(FS_OPERATIONS).map(([name, call]) => [name, op((t) => call(ORDINARY, t))])) as Record<keyof typeof FS_OPERATIONS, Driver>),
    openFile: op(async (t) => {
      const file = await fsPrimitives.openFile(fresh(t, 'opened.txt'), 'w');
      await file.close();
    }),
    // Driven per operation below: each purpose variant against its ordinary call's counters.
    outside: op(() => fsPrimitives.outside),
    homeDirectory: op(() => fsPrimitives.homeDirectory()),
    currentDirectory: op(() => fsPrimitives.currentDirectory()),
    // To where it already is: every test in this file runs there.
    changeDirectory: op(() => fsPrimitives.changeDirectory(process.cwd())),
    tempDirectoryName: op(() => fsPrimitives.tempDirectoryName()),
    operatorUserName: op(() => fsPrimitives.operatorUserName()),
  },
  git: {
    executeGitCommand: op((t) => gitPrimitives.executeGitCommand(['--version'], { cwd: t.root })),
    // Not a repository: the snapshot declines or throws; its spawn is counted first either way.
    getGitTreeSnapshot: op((t) => settled(() => gitPrimitives.getGitTreeSnapshot({ cwd: t.root }))),
    spawnGitObjectReader: op(async (t) => {
      const child = gitPrimitives.spawnGitObjectReader(['cat-file', '--batch'], { cwd: t.root, env: {} });
      child.stdin?.end();
      await closed(child);
    }),
    startGitCommand: op(async (t) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      gitPrimitives.startGitCommand(['--version'], { cwd: t.root, env: {}, ...COLLECT_LIMITS }, () => resolve());
      await promise;
    }),
    GIT_MODE_GITLINK: op(() => gitPrimitives.GIT_MODE_GITLINK),
    GIT_MODE_SYMLINK: op(() => gitPrimitives.GIT_MODE_SYMLINK),
    stripGitEnv: op(() => gitPrimitives.stripGitEnv({ GIT_DIR: '/x', PATH: '/bin' })),
  },
  library: {
    libraryCall: op((t) => libraryPrimitives.libraryCall('onnxruntime-web', 'vatState', t.member, () => Promise.resolve())),
  },
  net: {
    fetch: async (t) => {
      stubProxyEnv();
      const { origin } = await servers.http((request, response) => {
        if (request.url === '/start') response.writeHead(302, { location: '/end' }).end();
        else response.end(FETCHED);
      });
      return await inRoot(t, () => netPrimitives.fetch('webContent', `${origin}/start`, READ));
    },
  },
  place: {
    performSync: op((t) => placePrimitives.performSync('probe', 'io.fs.access', t.member, null, () => undefined)),
    performAsync: op((t) => placePrimitives.performAsync('probe', 'io.fs.access', t.member, null, () => Promise.resolve())),
    performSteps: op((t) => placePrimitives.performSteps('probe', 'io.fs.access', t.member, null)(() => undefined)),
    performLater: op((t) => placePrimitives.performLater('probe', t.member, null).sync('io.fs.access', () => undefined)),
    performAtGit: op(() => placePrimitives.performAtGit('io.process.spawns', () => undefined)),
    performNowhere: op(() => placePrimitives.performNowhere('io.process.outputs', () => undefined)),
    performAtNetwork: op(() => placePrimitives.performAtNetwork('probe', 'webCheck', 'remote', () => Promise.resolve())),
    performLookup: op((t) => placePrimitives.performLookup('probe', 'io.fs.access', 'packageResolution', () => t.member)),
    classifiedAtWalked: op((t) => placePrimitives.classifiedAtWalked(t.member, t.outside, () => undefined)),
    // A root no answer has resolved in this process.
    resolvedRootSpellingsOf: op((t) => placePrimitives.resolvedRootSpellingsOf(t.member)),
    // A temp-directory value never seen before, so its memo is made again.
    tempRootSpellings: inFreshTemp(() => placePrimitives.tempRootSpellings()),
    resolvedTempRootSpellings: inFreshTemp(() => placePrimitives.resolvedTempRootSpellings()),
    cacheRootIfDecided: inFreshTemp(() => placePrimitives.cacheRootIfDecided()),
    vatStateSpellings: inFreshTemp(() => placePrimitives.vatStateSpellings()),
    configuredVatCacheRoot: op(() => placePrimitives.configuredVatCacheRoot()),
    modelCacheDirectory: op(() => placePrimitives.modelCacheDirectory()),
    defaultCacheRootUnder: op((t) => placePrimitives.defaultCacheRootUnder(t.root)),
  },
  process: {
    spawn: op(async (t) => await closed(processPrimitives.spawn(process.execPath, QUIT, { cwd: t.member, stdio: 'ignore' }))),
    spawnSync: op((t) => processPrimitives.spawnSync(process.execPath, QUIT, { cwd: t.member, stdio: 'ignore' })),
    collectAtGit: op(async (t) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      processPrimitives.collectAtGit(process.execPath, ['--version'], { cwd: t.root, ...COLLECT_LIMITS }, () => resolve());
      await promise;
    }),
    spawnAt: {
      git: op(async (t) => await closed(processPrimitives.spawnAt('git', process.execPath, QUIT, { cwd: t.member, stdio: 'ignore' }))),
      classify: op(async (t) => await closed(processPrimitives.spawnAt('classify', process.execPath, QUIT, { cwd: t.member, stdio: 'ignore' }))),
    },
    whichSync: op(() => processPrimitives.whichSync('git')),
    openChildOutput: op((t) => {
      const output = processPrimitives.openChildOutput('vatState', fresh(t, 'child.log'));
      output.closeWriteEnd();
      output.closeReadEnd();
    }),
    // Signal 0 to this process: a probe that sends nothing.
    kill: op(() => processPrimitives.kill(process.pid, 0)),
    startWorker: op(async (t) => {
      const entry = fresh(t, 'thread.mjs');
      writeFileSync(entry, '');
      await new Promise((resolve) => processPrimitives.startWorker(entry, {}).on('exit', resolve));
    }),
    // No bytes: this process's own standard output is the runner's.
    writeOutput: op(() => processPrimitives.writeOutput(new Uint8Array())),
    whenStandardInputEnds: op(() => {
      const heard = ['end', 'close', 'error'].map((event) => [event, process.stdin.listeners(event)] as const);
      processPrimitives.whenStandardInputEnds(() => undefined);
      // Taken off again: this process's standard input is the runner's.
      for (const [event, before] of heard) {
        for (const listener of process.stdin.listeners(event).filter((each) => !before.includes(each))) process.stdin.off(event, listener as () => void);
      }
      process.stdin.pause();
    }),
    installSqliteWarningFilter: op(() => processPrimitives.installSqliteWarningFilter()()),
  },
  resolve: {
    resolvePackage: op(() => resolvePrimitives.resolvePackage(import.meta.url, 'which')),
    importModule: async (t) => {
      const path = moduleIn(t);
      return await inRoot(t, () => resolvePrimitives.importModule(path));
    },
  },
  sqlite: {
    openDatabase: op((t) => {
      const database = sqlitePrimitives.openDatabase('vatState', fresh(t, 'opened.db'));
      database.exec('CREATE TABLE made (id INTEGER)');
      database.close();
    }),
    openMemoryDatabase: op(() => sqlitePrimitives.openMemoryDatabase().close()),
  },
};

/**
 * A copy of what the fs drivers act on, rooted at `at` (outside the root): the member and its
 * file, the nested directory, and no link-in. Made before the counted call.
 */
function treeAt(t: HostileTree, at: string): HostileTree {
  const member = safePath.join(at, 'member');
  cpSync(t.member, member, { recursive: true });
  mkdirSyncReal(safePath.join(at, 'nested', 'deep'), { recursive: true });
  return { ...t, root: at, member, linkIn: null };
}

/** A driver run with `os.tmpdir()` answering a directory never seen, and the cache root left to it. */
function inFreshTemp(work: () => unknown): Driver {
  return (t) =>
    inRoot(t, () => {
      vi.stubEnv('VAT_CACHE_DIR', '');
      vi.spyOn(nodeOs, 'tmpdir').mockReturnValue(t.outside);
      return work();
    });
}

/** The text of `file.txt` in the hostile tree's member: what a read of it moves. */
const MEMBER_TEXT = 'member\n';
/** What the fs write drivers write. */
const WRITTEN = 'abc';
/** Limits no collected child here reaches. */
const COLLECT_LIMITS = { timeout: 30_000, maxBuffer: 1024 * 1024 };

/** What the network driver's server answers. */
const FETCHED = 'fetched';

/** The bytes each byte-moving driver moves: the {@link PAYLOAD} its entry names. */
const PAYLOAD_BYTES: Readonly<Record<string, number>> = {
  'fs readFileSync': Buffer.byteLength(MEMBER_TEXT),
  'fs readFile': Buffer.byteLength(MEMBER_TEXT),
  'fs readFileForText': Buffer.byteLength(MEMBER_TEXT),
  'fs writeFileSync': Buffer.byteLength(WRITTEN),
  'fs writeFile': Buffer.byteLength(WRITTEN),
  'net fetch': Buffer.byteLength(FETCHED),
};

/**
 * Where a driver's classified operation lands when it is not the root: every other driver acts
 * on a path inside the root. By label (`area name`, or `area name(at)`), then by the operation's
 * own op counter where one driver's operations land apart.
 */
const DRIVEN_PLACE: Readonly<Record<string, string>> = {
  // `git` found on PATH, and the package `which` found from this file: outside the root.
  'git spawnGitObjectReader io.resolve.calls': 'io.place.host',
  'process whichSync': 'io.place.host',
  'resolve resolvePackage': 'io.place.package',
};

/** The place a driver's classified operation counting `op` landed at. */
function drivenPlace(label: string, op: string): string {
  return DRIVEN_PLACE[`${label} ${op}`] ?? DRIVEN_PLACE[label] ?? 'io.place.root';
}

/**
 * The io delta `each` operation, called once by the driver `label`, moves: each op counter by its
 * per-call amount (a byte counter by the driver's bytes), and each operation's place by its
 * operations (not its bytes): its fixed place, or where the driver acts for a classified one.
 */
function deltaOf(label: string, each: readonly Placed[]): IoDelta {
  const delta: Record<string, number> = {};
  const add = (counter: string, n: number): void => {
    delta[counter] = (delta[counter] ?? 0) + n;
  };
  for (const { counts, place, placings } of each) {
    const ops = Object.keys(counts);
    for (const [op, amount] of Object.entries(counts)) add(op, amount === PAYLOAD ? payloadOf(label, op) : amount);
    if (place !== 'none') add(place === 'classified' ? drivenPlace(label, ops.find((op) => !BYTE_COUNTERS.has(op as never)) ?? '') : place, placings);
  }
  return delta;
}

/** What one operation counts, wherever it is stated. */
type Placed = Pick<OperationCounting, 'counts' | 'place' | 'placings'>;

/** The bytes the driver `label` states for the byte counter `op`. */
function payloadOf(label: string, op: string): number {
  const bytes = PAYLOAD_BYTES[label];
  if (bytes === undefined) throw new Error(`${label}: no bytes stated for ${op}`);
  return bytes;
}

/** One `operation` entry's own `each`: itself. */
const asEach = (counting: OperationCounting): readonly OperationCounting[] => [counting];

/** The place half's one operation: the op its driver hands it (`io.fs.access`), once, classified. */
const PLACE_HALF: readonly Placed[] = [{ counts: { 'io.fs.access': 1 }, place: 'classified', placings: 1 }];

/** The operations one driven-as-one row makes per call (none for any other kind). */
function eachOf(counting: PrimitiveCounting): readonly Placed[] {
  if (counting.kind === 'placeHalf') return PLACE_HALF;
  if (counting.kind === 'operations' || counting.kind === 'ordinaryOnly') return counting.each;
  if (counting.kind === 'operation') return asEach(counting);
  return [];
}

// ---- what moved -----------------------------------------------------------------------------

/** The one counter a label moves with no call of its own timed: the library's reads, timed in its listing. */
const TIMED_ELSEWHERE: Readonly<Record<string, IoCounter>> = { 'archive zipOfLocalFolder': 'io.fs.reads' };

/** What describes a request already counted: its host's class, and that it followed a redirect. */
const OF_A_REQUEST = ['io.net.requests.loopback', 'io.net.requests.remote', 'io.net.redirects'] as const satisfies readonly IoCounter[];

/** The calls `delta` counts, by operation and by place: no bytes, no intents and nothing that describes a request. */
function callsOf(delta: IoDelta, except: IoCounter | undefined): IoDelta {
  const apart = new Set<string>([...BYTE_COUNTERS, ...IO_INTENT_COUNTERS, ...OF_A_REQUEST, ...(except === undefined ? [] : [except])]);
  return Object.fromEntries(Object.entries(delta).filter(([counter]) => !apart.has(counter)));
}

/** The calls timed since the reset, by the counter each op and place has. A child's run is no call, as its start is; a statement is timed and counted by none. */
function timedCalls(): Record<string, number> {
  const timed: Record<string, number> = {};
  for (const { op: name, place, calls } of ioTimer.read().rows) {
    if (name === CHILD_RUNNING || name === SQLITE_STATEMENT) continue;
    for (const counter of place === 'none' ? [name] : [name, `io.place.${place}`]) timed[counter] = (timed[counter] ?? 0) + calls;
  }
  return timed;
}

/** Assert that every call counted since the reset was timed, once and where it was counted, and has ended. */
function expectTimedAsCounted(label: string): void {
  expect(timedCalls(), `${label}: timed`).toEqual(callsOf(ioDeltaSinceReset(), TIMED_ELSEWHERE[label]));
  expect(ioTimer.read().inFlight.filter(({ open }) => open > 0), `${label}: still in flight`).toEqual([]);
}

/**
 * Assert the io delta since the reset is exactly `expected`, and timed as it is counted. Every
 * driver acts inside the root or within its purpose's places, so no intent counter is in it unless
 * a test states one.
 */
function expectCounted(label: string, expected: IoDelta): void {
  expect(ioDeltaSinceReset(), label).toEqual(expected);
  expectTimedAsCounted(label);
}

/** The kinds the drive tests below select, one test per kind group: every row is one of them. */
const DRIVEN_AS_ONE: ReadonlySet<PrimitiveCounting['kind']> = new Set(['operation', 'operations', 'ordinaryOnly', 'placeHalf']);
const DRIVEN_PER_PLACE: ReadonlySet<PrimitiveCounting['kind']> = new Set(['operationAt']);
const DRIVEN_AS_NOTHING: ReadonlySet<PrimitiveCounting['kind']> = new Set(['countsNothing']);
const DRIVEN_AS_VARIANTS: ReadonlySet<PrimitiveCounting['kind']> = new Set(['purposeVariants']);

/** Every [area, export, counting] row of the table. */
function rows(): [Area, string, PrimitiveCounting][] {
  return (Object.entries(PRIMITIVE_COUNTERS) as [Area, Readonly<Record<string, PrimitiveCounting>>][]).flatMap(([area, entries]) =>
    Object.entries(entries).map(([name, counting]): [Area, string, PrimitiveCounting] => [area, name, counting]),
  );
}

/** The `operation` exports of an area: what its purpose variants mirror. */
function operationsOf(area: Area): string[] {
  return Object.entries(PRIMITIVE_COUNTERS[area] as Readonly<Record<string, PrimitiveCounting>>)
    .filter(([, counting]) => counting.kind === 'operation')
    .map(([name]) => name)
    .toSorted(compareCodeUnits);
}

/** An object's keys and its function values' function members, as the table names them. */
function surfaceOf(object: object): string[] {
  return Object.entries(object)
    .flatMap(([name, value]) => withFunctionMembers(name, value))
    .toSorted(compareCodeUnits);
}

/**
 * The entries whose driver changes the tree (writes, removes, links, renames) or needs a temp
 * directory never seen (the state roots' kept spellings): each gets a tree of its own. Every other
 * driver only reads, and shares one tree planted once.
 */
const NEEDS_OWN_TREE: ReadonlySet<string> = new Set([
  ...['writeFileSync', 'writeFile', 'mkdirSync', 'mkdir', 'mkdtemp', 'rmSync', 'rm', 'rmdir', 'unlink', 'unlinkSync', 'rename', 'symlinkSync', 'symlink', 'chmod', 'openFile'].map((name) => `fs ${name}`),
  'process openChildOutput',
  'process startWorker',
  'sqlite openDatabase',
  ...['tempRootSpellings', 'resolvedTempRootSpellings', 'cacheRootIfDecided', 'vatStateSpellings'].map((name) => `place ${name}`),
]);

describe('PRIMITIVE_COUNTERS', () => {
  const shared = hostileTreePerTest('io-primitives-count-shared-');
  const own = hostileTreePerTest('io-primitives-count-');
  /** A tree for this test alone, for a driver that changes it. */
  const ownTree = (): HostileTree => {
    own.plant();
    return own.tree();
  };
  /** The tree `area name`'s driver runs against. */
  const treeFor = (area: string, name: string): HostileTree => (NEEDS_OWN_TREE.has(`${area} ${name}`) ? ownTree() : shared.tree());

  beforeAll(() => {
    shared.plant();
  });
  afterAll(() => {
    shared.clear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetWorkCounterState();
    ioTimer.reset();
    own.clear();
    await servers.closeAll();
  });

  describe('names every export of every io/<area>/primitives.ts, both ways', () => {
    it('has one area per primitives file', () => {
      expect(Object.keys(PRIMITIVE_COUNTERS).toSorted(compareCodeUnits)).toEqual(primitiveAreas());
    });

    it.each(Object.keys(MODULES) as Area[])('%s: the table equals the module\'s value exports and their members', (area) => {
      // A module namespace's keys are exactly its value exports (a type export has none).
      expect(Object.keys(PRIMITIVE_COUNTERS[area]).toSorted(compareCodeUnits)).toEqual(surfaceOf(MODULES[area]));
    });

    it('every row is one of the kinds the drive tests select, and states what it moves', () => {
      const selected = new Set([...DRIVEN_AS_ONE, ...DRIVEN_PER_PLACE, ...DRIVEN_AS_NOTHING, ...DRIVEN_AS_VARIANTS]);
      for (const [area, name, counting] of rows()) {
        expect(selected.has(counting.kind), `${area} ${name}: ${counting.kind}`).toBe(true);
        for (const part of eachOf(counting)) expect(Object.keys(part.counts).length, `${area} ${name}: moves something`).toBeGreaterThan(0);
      }
    });

    it('drives every entry and only those', () => {
      for (const area of Object.keys(PRIMITIVE_COUNTERS) as Area[]) {
        expect(Object.keys(DRIVERS[area]).toSorted(compareCodeUnits), area).toEqual(Object.keys(PRIMITIVE_COUNTERS[area]).toSorted(compareCodeUnits));
      }
      expect(Object.keys(FS_OPERATIONS).toSorted(compareCodeUnits)).toEqual(operationsOf('fs'));
    });
  });

  describe('each entry moves what it names, against a hostile tree', () => {
    it.each(rows().filter(([, , c]) => DRIVEN_AS_ONE.has(c.kind)))('%s %s', async (area, name, counting) => {
      const driver = (DRIVERS[area] as Readonly<Record<string, Driver>>)[name];
      if (driver === undefined) throw new Error(`no driver for ${area} ${name}`);
      await driver(treeFor(area, name));
      const label = `${area} ${name}`;
      expectCounted(label, deltaOf(label, eachOf(counting)));
    });

    it.each(rows().flatMap(([area, name, c]) => (DRIVEN_PER_PLACE.has(c.kind) && c.kind === 'operationAt' ? Object.entries(c.places).map(([at, place]) => [area, name, at, c.counts, place, c.placings] as const) : [])))(
      '%s %s(%s)',
      async (area, name, at, counts, place, placings) => {
        const drivers = (DRIVERS[area] as unknown as Readonly<Record<string, Readonly<Record<string, Driver>>>>)[name];
        const driver = drivers?.[at];
        if (driver === undefined) throw new Error(`no driver for ${area} ${name}(${at})`);
        await driver(treeFor(area, name));
        const label = `${area} ${name}(${at})`;
        expectCounted(label, deltaOf(label, [{ counts, place, placings }]));
      },
    );

    it.each(rows().filter(([, , c]) => DRIVEN_AS_NOTHING.has(c.kind)))('%s %s counts nothing', async (area, name) => {
      const driver = (DRIVERS[area] as Readonly<Record<string, Driver>>)[name];
      if (driver === undefined) throw new Error(`no driver for ${area} ${name}`);
      await driver(treeFor(area, name));
      expectCounted(`${area} ${name}`, {});
    });

    it.each(Object.entries(FS_OPERATIONS))('fs %s is timed as it is counted when the OS refuses it', async (name, call) => {
      const t = shared.tree();
      const missing = safePath.join(t.root, 'missing');
      const answer = await inRoot(t, () => settled(() => call(ORDINARY, { ...t, root: missing, member: missing, linkIn: null })));
      if (name !== 'existsSync') expect(answer, `${name} was refused`).toBeInstanceOf(Error);
      expect(Object.keys(timedCalls()).length, `${name} was timed`).toBeGreaterThan(0);
      expectTimedAsCounted(`refused ${name}`);
    });

    it('a listing read name by name is not charged what its consumer does between names', async () => {
      const t = ownTree();
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const names = await inRoot(t, () => {
        const listed: string[] = [];
        for (const name of fsPrimitives.opendirNamesSync(t.member)) {
          now += 1000;
          listed.push(name);
        }
        return listed;
      });
      expect(names).toEqual(['file.txt']);
      expect(ioTimer.read().rows).toEqual([{ op: 'io.fs.readdir', place: 'root', mode: 'sync', calls: 1, ms: 0 }]);
    });

    it('a rename counts at its destination, never its source', async () => {
      const t = ownTree();
      const from = safePath.join(t.outside, 'moved-in.txt');
      writeFileSync(from, MEMBER_TEXT);
      await inRoot(t, () => fsPrimitives.rename(from, fresh(t, 'moved-in.txt')));
      expectCounted('rename from outside into the root', { 'io.fs.rename': 1, 'io.place.root': 1 });
    });

    it('a symlink counts at the link it makes, never its target', async ({ skip }) => {
      const t = ownTree();
      if (t.linkIn === null) skip('this host cannot make links');
      // eslint-disable-next-line local/no-bare-symlink-in-tests -- the subject is the counted primitive itself; a host that cannot link skips above
      await inRoot(t, () => fsPrimitives.symlink(t.victim, fresh(t, 'link-to-outside'), 'junction'));
      expectCounted('a link in the root to a target outside it', { 'io.fs.symlink': 1, 'io.place.root': 1 });
    });
  });

  describe('purpose variants', () => {
    it.each(rows().filter(([, , c]) => c.kind === 'purposeVariants'))('%s %s has exactly the area operations', (area, name) => {
      expect(surfaceOf(MODULES[area][name] as object)).toEqual(operationsOf(area));
    });

    it.each(Object.keys(FS_OPERATIONS))('outside.%s counts as its ordinary call', async (name) => {
      const counting = PRIMITIVE_COUNTERS.fs[name as keyof typeof FS_OPERATIONS];
      const call = FS_OPERATIONS[name as keyof typeof FS_OPERATIONS];
      const t = treeFor('fs', name);
      await inRoot(t, () => call(boundTo('projectRootSearch'), t));
      expectCounted(`outside.${name}`, deltaOf(`fs ${name}`, asEach(counting)));
    });

    it.each(Object.keys(FS_OPERATIONS))('outside.%s at VAT state under another purpose counts a purpose mismatch per operation', async (name) => {
      const counting = PRIMITIVE_COUNTERS.fs[name as keyof typeof FS_OPERATIONS];
      const call = FS_OPERATIONS[name as keyof typeof FS_OPERATIONS];
      const t = ownTree();
      const state = treeAt(t, safePath.join(t.outside, 'state-tree'));
      await inRoot(t, () => call(boundTo('claudeSettings'), state));
      const { 'io.place.root': placings = 0, ...ops } = deltaOf(`fs ${name}`, asEach(counting));
      expect(placings, `fs ${name}: an ordinary call in the root is placed there`).toBeGreaterThan(0);
      expectCounted(`outside.${name} at VAT state`, { ...ops, 'io.place.vatState': placings, 'io.place.purposeMismatch': placings });
    });
  });

  describe('the io family is accounted for', () => {
    it('every io counter is reached by the table', () => {
      expect([...IO_COUNTERS_REACHED].toSorted(compareCodeUnits)).toEqual([...IO_COUNTER_NAMES].toSorted(compareCodeUnits));
    });

    /** Where one stat lands, by the path it acts on. */
    const PLACE_OF: Readonly<Record<(typeof CLASSIFIED_PLACE_COUNTERS)[number], (t: HostileTree) => Promise<unknown>>> = {
      'io.place.root': op((t) => fsPrimitives.existsSync(t.member)),
      'io.place.package': op((t) => fsPrimitives.existsSync(safePath.join(t.root, 'node_modules', 'x'))),
      'io.place.vatInstall': op((t) => fsPrimitives.existsSync(safePath.join(t.root, 'node_modules', '@vibe-agent-toolkit', 'x'))),
      'io.place.vatState': op((t) => fsPrimitives.outside.existsSync('vatState', t.outside)),
      'io.place.host': op(() => fsPrimitives.outside.existsSync('claudeSettings', fsPrimitives.homeDirectory())),
      'io.place.unclassified': async (t) => {
        resetIo();
        return fsPrimitives.existsSync(t.member);
      },
    };

    it.each(CLASSIFIED_PLACE_COUNTERS)('a classified operation reaches %s', async (place) => {
      await PLACE_OF[place](shared.tree());
      expectCounted(place, { 'io.fs.access': 1, [place]: 1 });
    });

    it.each(IO_INTENT_COUNTERS)('a classified operation reaches %s', async (intent) => {
      const home = fsPrimitives.homeDirectory();
      await inRoot(shared.tree(), () => (intent === 'io.place.unintended' ? fsPrimitives.existsSync(home) : fsPrimitives.outside.existsSync('vatState', home)));
      expect(readWorkCounters()[intent]).toBe(1);
    });
  });

  describe("the counted handles' own operations", () => {
    it('a reader counts one read per chunk and the read that finds the end', async () => {
      const t = shared.tree();
      await inRoot(t, async () => {
        const reader = await fsPrimitives.openForReading(fileIn(t));
        for await (const chunk of reader.chunks()) expect(chunk.byteLength).toBe(7);
        await reader.close();
      });
      expectTimedAsCounted('a counted handle');
      const counters = readWorkCounters();
      expect([counters['io.fs.reads'], counters['io.fs.readBytes']]).toEqual([2, 7]);
    });

    it("a reader's readAll reads its size, then the read that finds the end", async () => {
      const t = shared.tree();
      await inRoot(t, async () => {
        const reader = await fsPrimitives.openForReading(fileIn(t));
        expect((await reader.readAll()).toString()).toBe(MEMBER_TEXT);
        await reader.close();
      });
      expectTimedAsCounted('a counted handle');
      const counters = readWorkCounters();
      expect([counters['io.fs.reads'], counters['io.fs.readBytes']]).toEqual([2, Buffer.byteLength(MEMBER_TEXT)]);
    });

    it("a child's output counts each read it copies with, at the output's place", async () => {
      const t = ownTree();
      const path = fresh(t, 'child.log');
      await inRoot(t, () => {
        const output = processPrimitives.openChildOutput('vatState', path);
        writeFileSync(path, MEMBER_TEXT);
        output.copyFrom(0, () => undefined);
        output.closeWriteEnd();
        output.closeReadEnd();
      });
      // The read that finds the bytes, and the one that finds the end.
      expectCounted("a child's output", { 'io.fs.open': 2, 'io.fs.reads': 2, 'io.fs.readBytes': Buffer.byteLength(MEMBER_TEXT), 'io.place.root': 4 });
    });

    it("an open file counts each of its writes, stats and chmods at the open file's place", async () => {
      const t = ownTree();
      await inRoot(t, async () => {
        const file = await fsPrimitives.openFile(fresh(t, 'rw.txt'), 'w+');
        await file.write('abcd');
        await file.stat();
        await file.chmod(0o644);
        await file.close();
      });
      expectTimedAsCounted('a counted handle');
      const counters = readWorkCounters();
      expect({
        open: counters['io.fs.open'],
        writes: counters['io.fs.writes'],
        writtenBytes: counters['io.fs.writtenBytes'],
        stat: counters['io.fs.stat'],
        chmod: counters['io.fs.chmod'],
        root: counters['io.place.root'],
      }).toEqual({ open: 1, writes: 1, writtenBytes: 4, stat: 1, chmod: 1, root: 4 });
    });
  });
});
