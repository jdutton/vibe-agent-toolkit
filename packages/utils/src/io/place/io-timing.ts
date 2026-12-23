/**
 * How long each counted io call takes: the timing half of the io primitives, off unless a process
 * entry point (or the thread that started this one) turned it on. INTERNAL to the io module, its
 * exit dump and the worker reply: lint refuses an import of this file to every other shipping module,
 * so no VAT answer is built on an elapsed value. The one that leaves utils is a worker reply's, on
 * `utils/worker-io`, which lint lets only the parse pool and its worker import and whose type shows
 * no number (`WorkerIo`). Lint reads a specifier as written: one computed at run time, and a cast
 * past that type, are left to review.
 *
 * What a row's time means depends on its mode:
 * - `sync`: the call blocked its thread. Self time: what a timed call made inside it took is
 *   charged to that one alone, so a thread's sync rows add up.
 * - `async`: the caller waited while the thread did other work. Rows overlap one another, so their
 *   sum can exceed the wall; `inFlight` is the time with at least one call open. Both include the
 *   wait for a busy thread to run the completion, so they are upper bounds on what the disk took.
 *
 * While off, a call costs one boolean test and never a clock read. The place classification a
 * primitive makes is never inside the time.
 */

import { IO_COUNTER_NAMES, type IoCounter } from '../../work-counters.js';

import type { IoPlace } from './classify.js';

/** Where a call is counted: a place, or `unclassified` with no root open. */
export type CountedPlace = IoPlace | 'unclassified';

/** Where a timed call acted: where it is counted, or `none` for one that touches no place (a thread start). */
export type TimedPlace = CountedPlace | 'none';

/** The counters that count calls: every io counter but the places, the intents, the byte counts and what describes a request. */
export type IoOperation = Exclude<IoCounter, `io.place.${string}` | `io.${string}Bytes` | 'io.net.bytes' | 'io.net.redirects' | `io.net.requests.${string}`>;

/** An async child process from its start to its exit. The start itself is a sync `io.process.spawns`. */
export const CHILD_RUNNING = 'child running';

/** One object asked of the long-lived `git cat-file` child, whose own lifetime says nothing. */
export const GIT_OBJECT_REQUEST = 'git object request';

/** What is waited for and is no counted operation of its own. */
type IoWait = typeof CHILD_RUNNING | typeof GIT_OBJECT_REQUEST;

/** One call of an open database: SQLite's computing and its disk together. Its open is a counted `io.sqlite.opens`. */
export const SQLITE_STATEMENT = 'sqlite statement';

/** What blocks its thread: a counted operation, or a statement, which no counter counts. */
type BlockingOp = IoOperation | typeof SQLITE_STATEMENT;

type TimedOp = BlockingOp | IoWait;

/** The calls of one op at one place in one mode. No path and no file text. */
export interface IoTimeRow {
  readonly op: TimedOp;
  readonly place: TimedPlace;
  readonly mode: 'sync' | 'async';
  readonly calls: number;
  readonly ms: number;
}

/** The time with at least one async call open: of one op, or of any (`all`). These overlap too. */
export interface IoInFlight {
  readonly op: TimedOp | 'all';
  /** Up to the reading, for calls still open. */
  readonly ms: number;
  /** Calls open at the reading; they are in no row. */
  readonly open: number;
}

/** What one thread timed. */
export interface IoTime {
  readonly rows: readonly IoTimeRow[];
  readonly inFlight: readonly IoInFlight[];
}

const NOT_OPERATIONS = /^io\.(?:place\.|net\.requests\.|net\.redirects$)|bytes$/iu;

const isOperation = (name: IoCounter): name is IoOperation => !NOT_OPERATIONS.test(name);

const OPS: readonly TimedOp[] = [...IO_COUNTER_NAMES.filter((name) => isOperation(name)), CHILD_RUNNING, GIT_OBJECT_REQUEST, SQLITE_STATEMENT];
const PLACE_INDEX: Readonly<Record<TimedPlace, number>> = { git: 0, root: 1, package: 2, vatInstall: 3, vatState: 4, host: 5, network: 6, unclassified: 7, none: 8 };
const PLACES = Object.keys(PLACE_INDEX) as TimedPlace[];
const MODES = ['sync', 'async'] as const;
type Mode = (typeof MODES)[number];

const OP_INDEX: ReadonlyMap<string, number> = new Map(OPS.map((op, index) => [op, index]));

/** Each row's two numbers: calls and summed ms. */
const FIELDS = 2;

/** Every (op, place, mode) in dump order: the key of the slot at the same index. */
const KEYS = OPS.flatMap((op) => PLACES.flatMap((place) => MODES.map((mode) => ({ op, place, mode }))));

/** One total per (op, place, mode), flat so recording allocates nothing. */
class Totals {
  readonly #values = new Float64Array(KEYS.length * FIELDS);

  add(op: TimedOp, place: TimedPlace, mode: Mode, calls: number, ms: number): void {
    const key = ((OP_INDEX.get(op) ?? 0) * PLACES.length + PLACE_INDEX[place]) * MODES.length + (mode === 'sync' ? 0 : 1);
    const at = key * FIELDS;
    this.#values[at] = (this.#values[at] ?? 0) + calls;
    this.#values[at + 1] = (this.#values[at + 1] ?? 0) + ms;
  }

  addAll(rows: readonly IoTimeRow[]): void {
    for (const { op, place, mode, calls, ms } of rows) this.add(op, place, mode, calls, ms);
  }

  rows(): IoTimeRow[] {
    return KEYS.map((key, index) => {
      const [calls = 0, ms = 0] = this.#values.subarray(index * FIELDS, (index + 1) * FIELDS);
      return { ...key, calls, ms };
    }).filter(({ calls }) => calls > 0);
  }

  clear(): void {
    this.#values.fill(0);
  }
}

/** The time with at least one call open. */
class InFlight {
  open = 0;
  #since = 0;
  #ms = 0;

  opened(now: number): void {
    if (this.open === 0) this.#since = now;
    this.open += 1;
  }

  closed(now: number): void {
    this.open -= 1;
    if (this.open === 0) this.#ms += now - this.#since;
  }

  msAt(now: number): number {
    return this.open === 0 ? this.#ms : this.#ms + now - this.#since;
  }
}

/**
 * Whether `value` is one row another thread's {@link IoTimer.take} made. As strict as the lab's reader of
 * the dump these rows end in, which would refuse the whole dump for one that is not.
 */
function isRow(value: unknown): value is IoTimeRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Readonly<Record<string, unknown>>;
  return (
    typeof row['op'] === 'string' &&
    OP_INDEX.has(row['op']) &&
    typeof row['place'] === 'string' &&
    Object.hasOwn(PLACE_INDEX, row['place']) &&
    (MODES as readonly unknown[]).includes(row['mode']) &&
    [row['calls'], row['ms']].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) &&
    Number.isSafeInteger(row['calls'])
  );
}

/**
 * What a worker's {@link IoTimer.take} answered, checked whole.
 *
 * @param time - What the worker sent
 * @returns The same value
 * @throws TypeError when it is neither `null` nor rows
 */
export function checkedIoTime(time: unknown): readonly IoTimeRow[] | null {
  if (time === null) return null;
  if (!Array.isArray(time) || !time.every((each) => isRow(each))) throw new TypeError("a worker's io time must be null or its rows");
  return time;
}

/** How many empty calls {@link IoTimer.clockPairMs} averages. */
const CLOCK_PAIRS = 1000;

/** One thread's io times. */
export class IoTimer {
  readonly #clock: () => number;
  readonly #own = new Totals();
  readonly #workers = new Totals();
  readonly #inFlight = new Map<TimedOp | 'all', InFlight>();
  #on = false;
  /** What the timed calls made inside the open sync call have taken so far. */
  #inner = 0;
  #clockPairs = 0;

  constructor(clock: () => number) {
    this.#clock = clock;
  }

  get on(): boolean {
    return this.#on;
  }

  /** How many times the clock was read around something: every call, every step of one, and every wait. */
  get clockPairs(): number {
    return this.#clockPairs;
  }

  start(): void {
    this.#on = true;
  }

  /** Off, and everything recorded forgotten. */
  reset(): void {
    this.#on = false;
    this.#inner = 0;
    this.#clockPairs = 0;
    this.#own.clear();
    this.#workers.clear();
    this.#inFlight.clear();
  }

  /** Time `call`, which blocks this thread; it is handed its place. */
  sync<T>(op: BlockingOp, place: TimedPlace, call: (place: TimedPlace) => T): T {
    if (!this.#on) return call(place);
    return this.#self(() => call(place), (ms) => {
      this.#own.add(op, place, 'sync', 1, ms);
    });
  }

  /**
   * Time `call`, whose place is known only once it ended: `placeAfter` is asked with the clock
   * stopped, always and once, because asking it is also what counts the call.
   */
  syncPlacedAfter<T>(op: IoOperation, placeAfter: () => TimedPlace, call: () => T): T {
    if (this.#on) {
      return this.#self(call, (ms) => {
        this.#own.add(op, placeAfter(), 'sync', 1, ms);
      });
    }
    try {
      return call();
    } finally {
      placeAfter();
    }
  }

  /** One call made in several blocking steps, whose caller runs between them: only the steps are timed. */
  steps(op: BlockingOp, place: TimedPlace): <T>(call: () => T) => T {
    if (!this.#on) return (call) => call();
    let calls = 1;
    return (call) =>
      this.#self(call, (ms) => {
        this.#own.add(op, place, 'sync', calls, ms);
        calls = 0;
      });
  }

  /** Time `call`, which this thread waits for. */
  async<T>(op: TimedOp, place: TimedPlace, call: () => Promise<T>): Promise<T> {
    return this.#on ? this.#awaited(this.wait(op, place), call) : call();
  }

  /** Open one wait, and answer what ends it: call that once. */
  wait(op: TimedOp, place: TimedPlace): () => void {
    if (!this.#on) return () => undefined;
    this.#clockPairs += 1;
    const started = this.#clock();
    const flights = [this.#flightOf('all'), this.#flightOf(op)];
    for (const flight of flights) flight.opened(started);
    return () => {
      const now = this.#clock();
      for (const flight of flights) flight.closed(now);
      this.#own.add(op, place, 'async', 1, now - started);
    };
  }

  /** This thread's own times so far. */
  read(): IoTime {
    const now = this.#clock();
    const inFlight = (['all', ...OPS] as const).flatMap((op) => {
      const flight = this.#inFlight.get(op);
      return flight === undefined ? [] : [{ op, ms: flight.msAt(now), open: flight.open }];
    });
    return { rows: this.#own.rows(), inFlight };
  }

  /** What {@link settle} added: time its workers' threads spent, never this thread's. */
  readWorkers(): readonly IoTimeRow[] {
    return this.#workers.rows();
  }

  /** Drain this thread's rows, for the reply that hands them to its parent; `null` while off. */
  take(): readonly IoTimeRow[] | null {
    if (!this.#on) return null;
    const rows = this.#own.rows();
    this.#own.clear();
    return rows;
  }

  /** Put back what {@link take} took for a reply that was never sent. */
  giveBack(rows: readonly IoTimeRow[] | null): void {
    this.#own.addAll(rows ?? []);
  }

  /** Add what a worker's {@link take} answered ({@link checkedIoTime}), under workers. */
  settle(time: readonly IoTimeRow[] | null): void {
    this.#workers.addAll(time ?? []);
  }

  /** What one pair of clock reads costs now, in ms: the reads alone, no closure and no bookkeeping. */
  clockPairMs(): number {
    const started = this.#clock();
    for (let pair = 0; pair < CLOCK_PAIRS; pair += 1) {
      this.#clock();
      this.#clock();
    }
    return (this.#clock() - started) / CLOCK_PAIRS;
  }

  /** Run `call` and hand `after` its self time, however it ends. */
  #self<T>(call: () => T, after: (ms: number) => void): T {
    const outer = this.#inner;
    this.#inner = 0;
    this.#clockPairs += 1;
    const started = this.#clock();
    try {
      return call();
    } finally {
      const elapsed = this.#clock() - started;
      const own = elapsed - this.#inner;
      this.#inner = outer + elapsed;
      after(own);
    }
  }

  async #awaited<T>(end: () => void, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } finally {
      end();
    }
  }

  #flightOf(op: TimedOp | 'all'): InFlight {
    const held = this.#inFlight.get(op) ?? new InFlight();
    this.#inFlight.set(op, held);
    return held;
  }
}

/** This thread's io times, on its monotonic clock: what every io primitive records in. */
export const ioTimer = new IoTimer(() => performance.now());
