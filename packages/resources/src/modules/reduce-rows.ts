/** Packs the rows SQL gives for a reduce, on the run's own thread: held to what it declares, and parted by root. */

import type { ReadColumn, RowSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { VatError } from '@vibe-agent-toolkit/utils';

import type { ReduceCaps } from '../parse-limits.js';

import { changedBySqlite, FORMS, hasForm, saidNull } from './rows.js';
import { reduceFailed, type ReduceFailure } from './run-reduce.js';
import type { PackedRows } from './sorted-rows.js';

type GivenRow = Readonly<Record<string, unknown>>;
/** The rows of each root of the run, those with none included, or what is wrong with the first that a reduce may not be given. */
type PackedByRoot = { readonly ok: true; readonly byRoot: Map<string, PackedRows> } | { readonly ok: false; readonly failure: ReduceFailure };
type InputCaps = Pick<ReduceCaps, 'inputRows' | 'inputTextBytes'>;

class BadRows extends VatError {
  constructor(problem: string) {
    super('REDUCE_ROWS_MISFIT', problem);
  }
}

/** What the run's own thread uses for each different text beside its bytes: at most 84 of heap were measured, 8 as its number, and 8 in the list of them. */
const KEEPING_BYTES = 100;

/** The different texts of all the roots of a run: its own thread holds them together, and no limit stops that one. */
class TextRoom {
  readonly #most: number;
  #bytes = 0;

  constructor(most: number) {
    this.#most = most;
  }

  /** @throws When `text` does not fit beside those before it */
  take(text: string): void {
    this.#bytes += Buffer.byteLength(text) + KEEPING_BYTES;
    if (this.#bytes > this.#most) throw new BadRows(`The different texts in its rows fill more than the ${String(this.#most)} bytes that all roots of a run share, each text counted with ${String(KEEPING_BYTES)} more for keeping it: select fewer or shorter columns, or leave rows out in the SQL`);
  }
}

const LEAVE_OUT = 'leave such rows out in the SQL';

/** @throws When its column may not hold `value` */
function checkValue(spec: ReadColumn, value: unknown, place: string): void {
  const orNull = spec.nullable === true;
  if (value === null && orNull) return;
  if (spec.type === 'boolean') {
    if (value === 0 || value === 1) return;
    throw new BadRows(`\`${place}\` must be 0 or 1${orNull ? ', or null' : ''}${saidNull(value)}`);
  }
  if (!hasForm(spec.type, value)) throw new BadRows(`\`${place}\` must be ${FORMS[spec.type]}${orNull ? ', or null' : ''}${saidNull(value)}`);
  if (typeof value !== 'string') return;
  if (spec.type === 'text' && spec.oneOf !== undefined && !spec.oneOf.includes(value)) throw new BadRows(`\`${place}\` is not one of the texts its column lists`);
  const changed = changedBySqlite(value);
  if (changed !== undefined) throw new BadRows(`\`${place}\` holds ${changed}, which no reduce is given: ${LEAVE_OUT}`);
}

/** As the job carries it: null as `NaN`, and -0 as 0, which is all that SQLite has. */
const numberOf = (value: unknown): number => (value === null ? Number.NaN : Number(value) + 0);

/** The rows of one root, as they are read. */
class RootRows {
  readonly #declared: RowSpecs;
  readonly #rowsMost: number;
  readonly #room: TextRoom;
  readonly #places = new Map<string, number>();
  readonly #numbers: ReadonlyMap<string, readonly number[][]>;
  #rows = 0;

  constructor(declared: RowSpecs, rowsMost: number, room: TextRoom) {
    this.#declared = declared;
    this.#rowsMost = rowsMost;
    this.#room = room;
    this.#numbers = new Map(Object.entries(declared).map(([list, columns]) => [list, Object.keys(columns).map(() => [])]));
  }

  add(list: string, values: readonly unknown[]): void {
    this.#rows += 1;
    if (this.#rows > this.#rowsMost) throw new BadRows(`Its SQL gives more than the ${String(this.#rowsMost)} rows a reduce may be given for one root: select fewer`);
    for (const [at, numbers] of (this.#numbers.get(list) ?? []).entries()) {
      const value = values[at];
      numbers.push(typeof value === 'string' ? this.#placeOf(value) : numberOf(value));
    }
  }

  packed(): PackedRows {
    const lists = Object.entries(this.#declared).map(([name, columns]) => {
      const numbers = this.#numbers.get(name) ?? [];
      return { name, length: numbers[0]?.length ?? 0, columns: Object.entries(columns).map(([column, { type }], at) => ({ name: column, type, numbers: sharedOf(numbers[at] ?? []) })) };
    });
    return { texts: [...this.#places.keys()], lists };
  }

  #placeOf(text: string): number {
    const held = this.#places.get(text);
    if (held !== undefined) return held;
    this.#room.take(text);
    const place = this.#places.size;
    this.#places.set(text, place);
    return place;
  }
}

function sharedOf(numbers: readonly number[]): SharedArrayBuffer {
  const shared = new SharedArrayBuffer(numbers.length * Float64Array.BYTES_PER_ELEMENT);
  new Float64Array(shared).set(numbers);
  return shared;
}

/** Finds the rows of the root that `row` names. A run of one root need not name it. */
function rootOf(row: GivenRow, byRoot: ReadonlyMap<string, RootRows>, place: string): RootRows {
  const [only] = byRoot.values();
  if (!Object.hasOwn(row, 'root')) {
    if (byRoot.size === 1 && only !== undefined) return only;
    throw new BadRows(`\`${place}\` has no \`root\`, and this run has ${String(byRoot.size)} roots: select \`root\` in the SQL`);
  }
  if (row['root'] === null) throw new BadRows(`\`${place}.root\` must be the root of a file, and is null`);
  const rows = byRoot.get(row['root'] as string);
  if (rows === undefined) throw new BadRows(`\`${place}.root\` is no root of this run`);
  return rows;
}

function valuesOf(columns: readonly (readonly [string, ReadColumn])[], row: GivenRow, place: string): unknown[] {
  const values = columns.map(([column, spec]) => {
    const value = Object.hasOwn(row, column) ? row[column] : undefined;
    if (value === undefined) throw new BadRows(`\`${place}\` has no column \`${column}\``);
    checkValue(spec, value, `${place}.${column}`);
    return value;
  });
  const given = Object.keys(row).filter((column) => column !== 'root');
  // Each declared one is there.
  if (given.length > columns.length) {
    const more = given.find((column) => !columns.some(([declared]) => declared === column));
    throw new BadRows(`\`${place}\` has a column its reduce does not declare: \`${String(more)}\``);
  }
  return values;
}

/**
 * Reads each row once, so `rowsOf` may give an open statement's.
 *
 * @param declared - The `input.rows` of the reduce
 * @param roots - Every root of the run
 * @param rowsOf - The rows of one of its lists, whichever root they are of; each says so in `root`
 */
export function packRows(declared: RowSpecs, roots: readonly string[], rowsOf: (list: string) => Iterable<GivenRow>, { inputRows, inputTextBytes }: InputCaps): PackedByRoot {
  const room = new TextRoom(inputTextBytes);
  const byRoot = new Map(roots.map((root) => [root, new RootRows(declared, inputRows, room)]));
  try {
    for (const [list, specs] of Object.entries(declared)) {
      const columns = Object.entries(specs);
      let index = 0;
      for (const row of rowsOf(list)) {
        const place = `${list}[${String(index)}]`;
        rootOf(row, byRoot, place).add(list, valuesOf(columns, row, place));
        index += 1;
      }
    }
  } catch (error) {
    if (error instanceof BadRows) return { ok: false, failure: reduceFailed('INPUT_UNREADABLE', error.message) };
    throw error;
  }
  return { ok: true, byRoot: new Map([...byRoot].map(([root, rows]) => [root, rows.packed()])) };
}
