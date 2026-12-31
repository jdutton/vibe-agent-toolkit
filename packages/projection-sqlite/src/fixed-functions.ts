/**
 * What a reduce's statements may call: the functions whose answer their arguments decide, whatever the clock, the
 * machine or the connection. `fixed-functions.test.ts` holds the list to every function SQLite has. And the one thing
 * they may not read, though it calls nothing: where SQLite keeps a row ({@link assertReadsNoRowPlace}).
 */

import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

import { PROJECTION_ROWS_UNREADABLE_CODE, PROJECTION_STATEMENT_REFUSED_CODE, quoteIdentifier, sqlTokens } from '@vibe-agent-toolkit/resources';
import { VatError } from '@vibe-agent-toolkit/utils';
import { openMemoryDatabase } from '@vibe-agent-toolkit/utils/sqlite';

import { functionWhile, registerScalarFunctions } from './scalar-functions.js';

const SCALARS = '-> ->> abs char coalesce concat concat_ws format glob hex if ifnull iif instr length like likelihood likely lower ltrim max min nullif'
  + ' octet_length printf quote replace round rtrim sign substr substring subtype trim typeof unhex unicode unistr unistr_quote unlikely upper zeroblob';
const JSON_CALLS = 'json json_array json_array_insert json_array_length json_error_position json_extract json_insert json_object json_patch json_pretty json_quote'
  + ' json_remove json_replace json_set json_type json_valid jsonb jsonb_array jsonb_array_insert jsonb_extract jsonb_insert jsonb_object jsonb_patch'
  + ' jsonb_remove jsonb_replace jsonb_set';
const OVER_ROWS = 'avg count cume_dist dense_rank first_value group_concat json_group_array json_group_object jsonb_group_array jsonb_group_object lag last_value'
  + ' lead median nth_value ntile percent_rank percentile percentile_cont percentile_disc rank row_number string_agg sum total';
/** VAT's own (`scalar-functions.ts`). */
const VATS = 'regexp sha256';

/** SQLite's names for the functions a reduce may call as they are. */
export const FIXED_FUNCTIONS: ReadonlySet<string> = new Set([SCALARS, JSON_CALLS, OVER_ROWS, VATS].flatMap((names) => names.split(' ')));

/** Those that give one answer for a stored date and another for `now`: a reduce calls VAT's own in their place. */
export const DATE_FUNCTIONS: readonly string[] = ['date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime', 'timediff'];

const fixedName = (name: string): string => `vat_${name}`;
const FIXED_DATES: ReadonlySet<string> = new Set(DATE_FUNCTIONS.map(fixedName));
/** Fails, whatever it is given: see {@link refusingNuls}. */
const NUL_FOUND = 'vat_nul';
/** What it fails with, which {@link nulRefusal} puts into words. */
export const NUL_FOUND_CODE = 'PROJECTION_NUL_FOUND';

/** Whether a reduce may call the function SQLite's program names so. */
export const isFixed = (name: string): boolean => FIXED_FUNCTIONS.has(name) || FIXED_DATES.has(name);

type Tokens = ReturnType<typeof sqlTokens>;
const NOT_FIXED = "what the clock or the machine's time zone decides (`now`, no time at all, `localtime`, `utc`)";

/** The text that `tokens` are, in brackets or not, in lower case; undefined when they are anything more. */
function onlyText(tokens: Tokens): string | undefined {
  let [first, last] = [0, tokens.length - 1];
  while (tokens[first]?.value === '(' && tokens[last]?.value === ')') [first, last] = [first + 1, last - 1];
  const only = tokens[first];
  return first === last && only?.kind === 'string' ? only.value.toLowerCase() : undefined;
}

/** Where the bracket opened at `open` closes, how many arguments are in it (`*` is none), and each that is one text and nothing more, by its place. */
function bracketed(tokens: Tokens, open: number): { readonly close: number; readonly count: number; readonly texts: ReadonlyMap<number, string> } {
  const texts = new Map<number, string>();
  let [depth, count, first] = [0, 0, open + 1];
  for (let at = open; at < tokens.length; at += 1) {
    const { value, kind } = tokens[at] as Tokens[number];
    const mark = kind === 'punctuation' ? value : '';
    depth += Number(mark === '(');
    if ([')', ','].includes(mark) && depth === 1 && at > first) {
      const argument = tokens.slice(first, at);
      const text = onlyText(argument);
      if (text !== undefined) texts.set(count, text);
      if (argument.length > 1 || argument[0]?.value !== '*') count += 1;
      first = at + 1;
    }
    depth -= Number(mark === ')');
    if (depth === 0) return { close: at, count, texts };
  }
  return { close: tokens.length, count, texts };
}

/** Whether what follows a name and its bracket makes it a table that a WITH defines: `AS (`, `AS MATERIALIZED (` and the like. */
function definesTable(tokens: Tokens, close: number): boolean {
  const words = tokens.slice(close + 1, close + 5).map(({ value }) => value.toLowerCase());
  return words[0] === 'as' && words.filter((word) => word !== 'not' && word !== 'materialized')[1] === '(';
}

/** The place among `tokens` of each name with a bracket after it, in lower case. */
const calledIn = (tokens: Tokens): (readonly [at: number, name: string])[] => [...tokens.entries()].flatMap(([at, { kind, value }]) =>
  ((kind === 'word' || kind === 'quotedIdentifier') && tokens[at + 1]?.value === '(' ? [[at, value.toLowerCase()] as const] : []));

/**
 * Refuses a statement whose own text calls a function VAT registers for a reduce, as SQLite does before one is.
 *
 * @throws VatError `PROJECTION_STATEMENT_REFUSED`
 */
export function assertCallsNoneOfVats(sql: string): void {
  const tokens = sqlTokens(sql);
  const called = calledIn(tokens).find(([at, name]) => (FIXED_DATES.has(name) || name === NUL_FOUND) && !definesTable(tokens, bracketed(tokens, at + 1).close));
  if (called !== undefined) throw new VatError(PROJECTION_STATEMENT_REFUSED_CODE, `no such function: ${called[1]}`);
}

/** Whether one of the texts that stand alone in a call of the date function `name` asks for the clock or the time zone. */
function asksTheClock(name: string, format: number, texts: ReadonlyMap<number, string>): boolean {
  // `subsec` is a modifier after a time, and `now` in the place of one.
  const isTime = (place: number): boolean => place === format || name === 'timediff';
  return [...texts].some(([place, text]) => place >= format && (['now', 'localtime', 'utc'].includes(text) || (isTime(place) && ['subsec', 'subsecond'].includes(text))));
}

/** The statement with each call of a date function made one of VAT's own. */
export function withFixedDates(sql: string): string {
  const tokens = sqlTokens(sql);
  let [fixed, from] = ['', 0];
  for (const [at, name] of calledIn(tokens)) {
    const { start, end } = tokens[at] as Tokens[number];
    const { close, count, texts } = bracketed(tokens, at + 1);
    if (!DATE_FUNCTIONS.includes(name) || definesTable(tokens, close)) continue;
    // The first argument of strftime() is the format, and what it says is no time.
    const format = name === 'strftime' ? 1 : 0;
    if (count === format || asksTheClock(name, format, texts)) {
      throw new VatError(PROJECTION_STATEMENT_REFUSED_CODE, `This statement calls ${name}() for ${NOT_FIXED}, and a reduce's may call only functions whose answer the rows alone decide.`);
    }
    fixed += sql.slice(from, start) + fixedName(name);
    from = end;
  }
  return fixed + sql.slice(from);
}

/** SQLite's names for where it keeps a row. */
const ROW_PLACES: ReadonlySet<string> = new Set(['_rowid_', 'rowid', 'oid']);
/** SQLite gives an unknown column no code of its own, so its words are read: the name is the last of them, after a table or not, quoted or not. */
const NO_PLACE = /^no such column: .*\b(_rowid_|rowid|oid)\b[^.]*$/iu;

/**
 * Refuses a statement that reads where SQLite keeps a row. The order the rows were inserted in decides that: by content
 * key, which is another with the store off, and among the rows of every other file.
 *
 * The statement is compiled over empty copies of its relations that are `WITHOUT ROWID`: a declared column is found there as
 * ever, and the row's place is not. A known limit: a name with no place goes on to an alias, or to a column of a relation
 * around the subquery, and is not refused.
 *
 * @param database - The connection that holds the relations
 * @param sql - A statement that compiles on it
 * @param relations - Those of its relations that the statement names
 * @throws VatError `PROJECTION_STATEMENT_REFUSED`
 * @throws What SQLite throws, when it finds another fault without the place
 */
export function assertReadsNoRowPlace(database: DatabaseSync, sql: string, relations: readonly string[]): void {
  if (!sqlTokens(sql).some(({ value }) => ROW_PLACES.has(value.toLowerCase()))) return;
  const created = database.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?");
  const placeless = openMemoryDatabase();
  try {
    registerScalarFunctions(placeless);
    for (const relation of relations) placeless.exec(`${String(created.get(relation)?.['sql'])} WITHOUT ROWID`);
    placeless.prepare(sql);
  } catch (error) {
    const name = NO_PLACE.exec((error as Error).message)?.[1];
    if (name === undefined) throw error;
    throw new VatError(PROJECTION_STATEMENT_REFUSED_CODE, `This statement reads \`${name}\`, the place where SQLite keeps the row in this run, which moves with other files and with the store on or off.`
      + " A reduce's may read only what the row holds: name its own columns, or number the rows with `row_number() OVER (ORDER BY ...)`.", { cause: error });
  } finally {
    placeless.close();
  }
}

/** Whether this runtime gives a text only up to its first NUL, as Node 22 does, so that nobody who reads one can tell. */
let isCutAtNul: boolean | undefined;
function cutsAtNul(): boolean {
  const own = openMemoryDatabase();
  try {
    return own.prepare("SELECT 'a' || char(0) || 'b' AS x").get()?.['x'] === 'a';
  } finally {
    own.close();
  }
}

const givenAs = (body: string, given: readonly string[]): string => `WITH vat_given(${given.join(', ')}) AS (\n${body}\n)`;
const holdsNul = (value: string): string => `typeof(${value}) = 'text' AND instr(${value}, char(0))`;

/** The statement, failing over a text that this runtime would cut. */
export function refusingNuls(body: string, columns: readonly string[]): string {
  isCutAtNul ??= cutsAtNul();
  if (!isCutAtNul) return body;
  const given = columns.map((_, at) => `c${String(at)}`);
  const judged = given.map((value, at) => `CASE WHEN ${holdsNul(value)} THEN ${NUL_FOUND}() ELSE ${value} END AS ${quoteIdentifier(columns[at] ?? '')}`);
  return `${givenAs(body, given)} SELECT ${judged.join(', ')} FROM vat_given`;
}

/** What a statement that {@link refusingNuls} stopped is refused with: found by asking again, for SQLite need not have come to the rows in the order it gives them. */
export function nulRefusal(database: DatabaseSync, body: string, columns: readonly string[]): VatError {
  const given = columns.map((_, at) => `c${String(at)}`);
  const found = given.map((value, at) => `WHEN ${holdsNul(value)} THEN ${String(at)}`);
  let row = 0;
  for (const { x } of database.prepare(`${givenAs(body, given)} SELECT CASE ${found.join(' ')} END AS x FROM vat_given`).iterate()) {
    if (x !== null) return new VatError(PROJECTION_ROWS_UNREADABLE_CODE, `\`[${String(row)}].${String(columns[Number(x)])}\` holds a NUL, which no reduce is given: leave such rows out in the SQL`);
    row += 1;
  }
  throw new Error('A statement held a text with a NUL and holds none when asked again');
}

/**
 * VAT's date functions and {@link NUL_FOUND}, for as long as a reduce's statements run. SQLite itself says which calls the clock or the time
 * zone decides, for it refuses those in a generated column: each call is made by a table that has one, in a database of
 * its own.
 */
export class FixedDates {
  readonly #calls = new Map<string, StatementSync>();
  #own: DatabaseSync | undefined;
  #readers = 0;

  constructor(database: DatabaseSync) {
    const isOpen = (): boolean => this.#readers > 0;
    for (const name of DATE_FUNCTIONS) {
      functionWhile(isOpen, database, fixedName(name), { deterministic: true, useBigIntArguments: true }, (...given) => this.#answer(name, given));
    }
    functionWhile(isOpen, database, NUL_FOUND, {}, () => {
      throw new VatError(NUL_FOUND_CODE, 'A text holds a NUL');
    });
  }

  /** Lets statements call them until {@link close} has been called as often. */
  open(): void {
    this.#readers += 1;
  }

  close(): void {
    this.#readers -= 1;
    if (this.#readers > 0) return;
    this.#calls.clear();
    this.#own?.close();
    this.#own = undefined;
  }

  #answer(name: string, given: readonly SQLInputValue[]): SQLInputValue {
    try {
      return this.#callOf(name, given.length).get(...given)?.['x'] as SQLInputValue;
    } catch (error) {
      throw new VatError(PROJECTION_ROWS_UNREADABLE_CODE, `${name}() was asked for ${NOT_FIXED}, or not as SQLite takes it`, { cause: error });
    }
  }

  #callOf(name: string, count: number): StatementSync {
    const key = `${name}_${String(count)}`;
    const held = this.#calls.get(key);
    if (held !== undefined) return held;
    this.#own ??= openMemoryDatabase();
    const columns = Array.from({ length: count }, (_, at) => `a${String(at)}`);
    const answer = `x AS (${name}(${columns.join(', ')})) STORED`;
    this.#own.exec(`CREATE TABLE ${key} (${['k INTEGER PRIMARY KEY', ...columns, answer].join(', ')})`);
    const call = this.#own.prepare(`INSERT OR REPLACE INTO ${key} (${['k', ...columns].join(', ')}) VALUES (${['1', ...columns.map(() => '?')].join(', ')}) RETURNING x`);
    // A whole number leaves as one: a JavaScript number is a real to SQLite, which divides it as one.
    call.setReadBigInts(true);
    this.#calls.set(key, call);
    return call;
  }
}
