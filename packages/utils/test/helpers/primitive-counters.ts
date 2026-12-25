/**
 * What every io primitive counts: one entry per export of every `io/<area>/primitives.ts`, named as
 * it is exported (a function's own function members, `realpathSync.native`, as `name.member`).
 *
 * `io-primitives-count.integration.test.ts` holds this table equal to each file's exports both
 * ways, then calls every entry once against a hostile tree and asserts the io delta exactly: each
 * op counter by the amount the entry names per call (a byte counter by the bytes its driver moves),
 * and each operation's place by its operations (nothing, for an entry that counts nothing). The
 * io family is accounted for here: a counter no entry can move is a defect
 * ({@link IO_COUNTERS_REACHED}).
 *
 * Every field of every entry kind is required: an entry states what it moves, or why it moves
 * nothing, or what it stands for. There is no default reading.
 */

import { constants } from 'node:fs';

import type { IoPlace } from '../../src/io/place/classify.js';
import type { SpawnPlace } from '../../src/io/process/primitives.js';
import type { IoCounter } from '../../src/work-counters.js';

/** The counters that count an operation or its bytes, as opposed to the place it touched or its intent. */
type IoOpCounter = Exclude<IoCounter, `io.place.${string}`>;

/**
 * Where an operation's place is counted: a fixed counter (git by construction, a root's own
 * realpath, VAT's state roots), `'none'` for one that touches no place, or `'classified'`, the place counter the classifier answers for
 * the path acted on (one of {@link CLASSIFIED_PLACE_COUNTERS}).
 */
export type PrimitivePlace = `io.place.${IoPlace | 'unclassified'}` | 'classified' | 'none';

/** Why an export counts nothing. */
export type CountsNothingBecause =
  /** It parses or builds bytes it is handed: an I/O-set library making no syscall. */
  | 'inMemory'
  /** It signals a process, waits for its supervisor's end or filters its warnings: control, not I/O. */
  | 'processControl'
  /** It reads or sets this process's own state (home, temp name, current directory), as the environment is read. */
  | 'processState'
  /** A constant, or a function of its arguments alone. */
  | 'pure';

/** A byte counter's amount: the bytes the call moves, which its driver states. */
export const PAYLOAD = 'payload';

/** The io op counters that count bytes, not operations: a place counts operations only. */
export const BYTE_COUNTERS: ReadonlySet<IoOpCounter> = new Set<IoOpCounter>(['io.fs.readBytes', 'io.fs.writtenBytes', 'io.net.bytes']);

/** What one call moves, by op counter: a count of operations, or {@link PAYLOAD} for a byte counter. */
export type OpAmounts = Readonly<Partial<Record<IoOpCounter, number | typeof PAYLOAD>>>;

/**
 * One operation: every op counter it moves per call (the bytes too, for a read or write), its
 * place, and how many times per call that place is counted (once per classification it makes).
 */
export interface OperationCounting {
  readonly kind: 'operation';
  readonly counts: OpAmounts;
  readonly place: PrimitivePlace;
  readonly placings: number;
}

/** What one primitive export counts per call. */
export type PrimitiveCounting =
  | OperationCounting
  /**
   * Several operations in one call, each counted at its own place: a hardened spawn by name looks
   * the executable up on PATH (classified) before it starts it (at its spawn place).
   */
  | { readonly kind: 'operations'; readonly each: readonly [OperationCounting, OperationCounting, ...OperationCounting[]] }
  /** One operation with no purpose variant: no caller outside `utils` can reach it. */
  | { readonly kind: 'ordinaryOnly'; readonly each: readonly [OperationCounting] }
  /** An operation whose place is its first argument ({@link SpawnPlace}): each place's counter. */
  | {
      readonly kind: 'operationAt';
      readonly counts: OpAmounts;
      readonly places: Readonly<Record<SpawnPlace, PrimitivePlace>>;
      readonly placings: number;
    }
  /** Counts nothing, and why. */
  | { readonly kind: 'countsNothing'; readonly because: CountsNothingBecause }
  /**
   * The same file's `operation` exports again, each taking a required purpose first: its keys
   * equal theirs, and each counts as its ordinary call does.
   */
  | { readonly kind: 'purposeVariants' }
  /** A place half the primitives call (`performSync`, `performLookup` on a found path): the op counter it is handed and the classified place. */
  | { readonly kind: 'placeHalf' };

/** The places the classifier answers for a path: never `git` or `network`, which are set by construction. */
export const CLASSIFIED_PLACE_COUNTERS = [
  'io.place.root',
  'io.place.package',
  'io.place.vatInstall',
  'io.place.vatState',
  'io.place.host',
  'io.place.unclassified',
] as const satisfies readonly `io.place.${Exclude<IoPlace, 'git' | 'network'> | 'unclassified'}`[];

/** The intent counters a classified operation outside the root may move (the place half's notes). */
export const IO_INTENT_COUNTERS = ['io.place.unintended', 'io.place.purposeMismatch'] as const satisfies readonly IoCounter[];

const VAT_STATE = 'io.place.vatState';
const GIT = 'io.place.git';
const NETWORK = 'io.place.network';
const REQUESTS = 'io.net.requests';
const CLASSIFIED = 'classified';
const OPERATION = 'operation';

/** One operation moving `counts` per call at `place`, counted there `placings` times. */
function operation(place: PrimitivePlace, counts: OpAmounts, placings: number): OperationCounting {
  return { kind: OPERATION, counts, place, placings };
}

/** One classified operation moving `counts` per call, classified `placings` times. */
function classified(counts: OpAmounts, placings: number): OperationCounting {
  return operation(CLASSIFIED, counts, placings);
}

/** One classified operation moving `op` once per call. */
function once(op: IoOpCounter): OperationCounting {
  return classified({ [op]: 1 }, 1);
}

/** One export that counts nothing, `because`. */
function nothing(because: CountsNothingBecause): PrimitiveCounting & { readonly kind: 'countsNothing' } {
  return { kind: 'countsNothing', because };
}

const SPAWNS = 'io.process.spawns';
const REALPATHS = 'io.fs.realpath';
const STAT = once('io.fs.stat');
const LSTAT = once('io.fs.lstat');
const READDIR = once('io.fs.readdir');
const REALPATH = once(REALPATHS);
const READLINK = once('io.fs.readlink');
const READ = classified({ 'io.fs.reads': 1, 'io.fs.readBytes': PAYLOAD }, 1);
const WRITE = classified({ 'io.fs.writes': 1, 'io.fs.writtenBytes': PAYLOAD }, 1);
const MKDIR = once('io.fs.mkdir');
const REMOVE = once('io.fs.remove');
const SYMLINK = once('io.fs.symlink');
/** An open for reading counts its open and its one `fstat`. */
const OPEN_FOR_READING = classified({ 'io.fs.open': 1, 'io.fs.stat': 1 }, 2);
/** The same, never through a link: a host with no `O_NOFOLLOW` (Windows) looks at the name before the open and after it. */
const OPEN_NO_FOLLOW = (constants.O_NOFOLLOW as number | undefined) === undefined ? classified({ 'io.fs.open': 1, 'io.fs.stat': 1, 'io.fs.lstat': 2 }, 4) : OPEN_FOR_READING;
const OPEN = once('io.fs.open');
const SPAWN_CLASSIFIED = once(SPAWNS);
/** One operation that touches no place, moving `op` once per call. */
const nowhere = (op: IoOpCounter): OperationCounting => operation('none', { [op]: 1 }, 0);
const SPAWN_AT_GIT = operation(GIT, { [SPAWNS]: 1 }, 1);
const RESOLVE = once('io.resolve.calls');
const STATE_ROOT_REALPATH = operation(VAT_STATE, { [REALPATHS]: 1 }, 1);
const IN_MEMORY = nothing('inMemory');
const PROCESS_STATE = nothing('processState');
const PURE = nothing('pure');
const PROCESS_CONTROL = nothing('processControl');

/** Each io area's primitives file (`io/<area>/primitives.ts`), export by export. */
export const PRIMITIVE_COUNTERS = {
  archive: {
    tarParser: IN_MEMORY,
    zipFromBuffer: IN_MEMORY,
    emptyZip: IN_MEMORY,
    // The library's own listing and reads, counted once each at its edge, in the folder's one place.
    zipOfLocalFolder: classified({ 'io.fs.readdir': 1, 'io.fs.reads': 1 }, 1),
  },
  expand: {
    // Its driver expands `**/*` in a directory of one file: a look at the directory, then its listing.
    expandFilePattern: classified({ 'io.fs.lstat': 1, 'io.fs.readdir': 1 }, 2),
  },
  fs: {
    lstatSync: LSTAT,
    statSync: STAT,
    lstat: LSTAT,
    stat: STAT,
    readdirSync: READDIR,
    readdir: READDIR,
    opendirNamesSync: READDIR,
    realpathSync: REALPATH,
    'realpathSync.native': REALPATH,
    realpath: REALPATH,
    'realpath.native': REALPATH,
    readlinkSync: READLINK,
    readlink: READLINK,
    existsSync: once('io.fs.access'),
    accessSync: once('io.fs.access'),
    readFileSync: READ,
    readFile: READ,
    readFileForText: READ,
    writeFileSync: WRITE,
    writeFile: WRITE,
    mkdirSync: MKDIR,
    mkdir: MKDIR,
    mkdtemp: MKDIR,
    rmSync: REMOVE,
    rm: REMOVE,
    rmdir: REMOVE,
    unlink: REMOVE,
    unlinkSync: REMOVE,
    rename: once('io.fs.rename'),
    symlinkSync: SYMLINK,
    symlink: SYMLINK,
    chmod: once('io.fs.chmod'),
    // The open alone; the counted file's own operations count as they are made.
    openFile: { kind: 'ordinaryOnly', each: [OPEN] },
    openForReading: OPEN_FOR_READING,
    openForReadingSync: OPEN_FOR_READING,
    openOnceSync: OPEN,
    openForReadingNoFollow: OPEN_NO_FOLLOW,
    openForReadingNoFollowSync: OPEN_NO_FOLLOW,
    outside: { kind: 'purposeVariants' },
    homeDirectory: PROCESS_STATE,
    currentDirectory: PROCESS_STATE,
    changeDirectory: PROCESS_STATE,
    tempDirectoryName: PROCESS_STATE,
    operatorUserName: PROCESS_STATE,
  },
  git: {
    executeGitCommand: SPAWN_AT_GIT,
    getGitTreeSnapshot: SPAWN_AT_GIT,
    // `git` by name: its PATH lookup, then the spawn at place git.
    spawnGitObjectReader: { kind: 'operations', each: [RESOLVE, SPAWN_AT_GIT] },
    startGitCommand: SPAWN_AT_GIT,
    GIT_MODE_GITLINK: PURE,
    GIT_MODE_SYMLINK: PURE,
    stripGitEnv: PURE,
  },
  library: {
    libraryCall: once('io.library.calls'),
  },
  net: {
    // Its driver is redirected once, on this machine, and reads the last answer's body.
    fetch: operation(NETWORK, { [REQUESTS]: 2, 'io.net.requests.loopback': 2, 'io.net.redirects': 1, 'io.net.bytes': PAYLOAD }, 2),
  },
  place: {
    performSync: { kind: 'placeHalf' },
    performAsync: { kind: 'placeHalf' },
    performSteps: { kind: 'placeHalf' },
    performLater: { kind: 'placeHalf' },
    performAtGit: SPAWN_AT_GIT,
    performNowhere: nowhere('io.process.outputs'),
    performAtNetwork: operation(NETWORK, { [REQUESTS]: 1, 'io.net.requests.remote': 1 }, 1),
    // A lookup that found a path; its miss (host, or unclassified) is pinned in each lookup's own test.
    performLookup: { kind: 'placeHalf' },
    // Only moves where the call it wraps is classified; it counts nothing of its own.
    classifiedAtWalked: PURE,
    // A root's own realpath, for an answer, the first time the process asks it: the root itself is inside.
    resolvedRootSpellingsOf: operation('io.place.root', { [REALPATHS]: 1 }, 1),
    // VAT's state roots' realpaths, kept once they resolve, per temp-directory value and per decided
    // cache root: in a temp directory never seen, the temp root's one.
    tempRootSpellings: STATE_ROOT_REALPATH,
    resolvedTempRootSpellings: STATE_ROOT_REALPATH,
    cacheRootIfDecided: STATE_ROOT_REALPATH,
    // The temp root's one, and the default cache root under it: absent there, so its native
    // realpath refuses and the walk answers (two). The failure is kept for counting.
    vatStateSpellings: operation(VAT_STATE, { [REALPATHS]: 3 }, 3),
    configuredVatCacheRoot: PROCESS_STATE,
    modelCacheDirectory: PROCESS_STATE,
    defaultCacheRootUnder: PURE,
  },
  process: {
    spawn: SPAWN_CLASSIFIED,
    spawnSync: SPAWN_CLASSIFIED,
    collectAtGit: SPAWN_AT_GIT,
    spawnAt: { kind: 'operationAt', counts: { [SPAWNS]: 1 }, places: { git: GIT, classify: CLASSIFIED }, placings: 1 },
    whichSync: RESOLVE,
    // Its write end, then its read end; the reads count as they are made.
    openChildOutput: { kind: 'operations', each: [OPEN, OPEN] },
    kill: PROCESS_CONTROL,
    startWorker: nowhere('io.process.threads'),
    writeOutput: nowhere('io.process.outputs'),
    whenStandardInputEnds: PROCESS_CONTROL,
    installSqliteWarningFilter: PROCESS_CONTROL,
  },
  resolve: {
    resolvePackage: RESOLVE,
    importModule: once('io.import.dynamic'),
  },
  sqlite: {
    openDatabase: once('io.sqlite.opens'),
    openMemoryDatabase: nowhere('io.sqlite.opens'),
  },
} as const satisfies Readonly<Record<string, Readonly<Record<string, PrimitiveCounting>>>>;

/** The places one entry can move. */
export function placesOf(counting: PrimitiveCounting): readonly PrimitivePlace[] {
  if (counting.kind === OPERATION) return [counting.place];
  if (counting.kind === 'operations' || counting.kind === 'ordinaryOnly') return counting.each.map((part) => part.place);
  if (counting.kind === 'operationAt') return Object.values(counting.places);
  if (counting.kind === 'placeHalf') return [CLASSIFIED];
  return [];
}

/** The op counters one entry moves. */
export function movesOf(counting: PrimitiveCounting): readonly IoOpCounter[] {
  if (counting.kind === OPERATION || counting.kind === 'operationAt') return Object.keys(counting.counts) as IoOpCounter[];
  if (counting.kind === 'operations' || counting.kind === 'ordinaryOnly') return counting.each.flatMap((part) => Object.keys(part.counts) as IoOpCounter[]);
  return [];
}

/** The counters one place moves: a classified place may be any classifier answer, and an intent note. */
function countersOfPlace(place: PrimitivePlace): readonly IoCounter[] {
  if (place === 'none') return [];
  return place === CLASSIFIED ? [...CLASSIFIED_PLACE_COUNTERS, ...IO_INTENT_COUNTERS] : [place];
}

/** Every io counter some entry of {@link PRIMITIVE_COUNTERS} can move. */
function reachedBy(table: Readonly<Record<string, Readonly<Record<string, PrimitiveCounting>>>>): ReadonlySet<IoCounter> {
  const reached = new Set<IoCounter>();
  for (const area of Object.values(table)) {
    for (const counting of Object.values(area)) {
      for (const op of movesOf(counting)) reached.add(op);
      for (const place of placesOf(counting)) for (const counter of countersOfPlace(place)) reached.add(counter);
    }
  }
  return reached;
}

/** Every io counter a primitive can move, as {@link PRIMITIVE_COUNTERS} states it: every io counter there is. */
export const IO_COUNTERS_REACHED: ReadonlySet<IoCounter> = reachedBy(PRIMITIVE_COUNTERS);
