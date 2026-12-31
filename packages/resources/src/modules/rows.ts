/** Checks what a map or a reduce returned against the tables it declares, on a parse thread; the run's own thread takes its rules for what a reduce is given. */

import type { ColumnSpec, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { VatError } from '@vibe-agent-toolkit/utils';

import type { OutputLimitName, ParseLimits } from '../parse-limits.js';

type RowValue = string | number | boolean | null;
export type MapRow = Readonly<Record<string, RowValue>>;
export type MapRows = Readonly<Record<string, readonly MapRow[]>>;

/** A cap of the file's own text's making, or `stackMb`, which is the thread's; `value` is the cap in force. */
export interface OverLimit {
  readonly outcome: 'over-limit';
  readonly limit: OutputLimitName | 'stackMb';
  readonly value: number;
  readonly found?: number;
}

export type HeldRows =
  /** `bytes`: the rows' size as JSON. */
  | { readonly outcome: 'rows'; readonly rows: MapRows; readonly bytes: number }
  /** What the declaration does not allow. `problem` names the place and the rule, never a value or an undeclared name. */
  | { readonly outcome: 'misfit'; readonly problem: string }
  | OverLimit;
/** More of the file's own text, in bytes, than a map may store. */
interface OverFreeText { readonly outcome: 'free-text'; readonly found: number; readonly cap: number }
export type RowsAnswer = HeldRows | OverFreeText;

/** The bytes of free text every file may give, beside half of its own. */
export const FREE_TEXT_BYTES = 256;

class Misfit extends VatError {
  constructor(problem: string) {
    super('MAP_ROWS_MISFIT', problem);
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the message about a value its column may not hold ends with: a null is no value, and is said to be one. */
export const saidNull = (value: unknown): string => (value === null ? ', and is null' : '');

const NUL = 'a NUL';
/** What `text` holds that SQLite does not keep as it is, if anything. */
export function changedBySqlite(text: string): string | undefined {
  if (text.includes('\0')) return NUL;
  return text.isWellFormed() ? undefined : 'half of a surrogate pair';
}

function textProblem(spec: Extract<ColumnSpec, { type: 'text' }>, value: string): string | undefined {
  if ('oneOf' in spec) return spec.oneOf.includes(value) ? undefined : 'is not one of the texts its column lists';
  if (value.length > spec.max) return `has more than ${String(spec.max)} UTF-16 units`;
  const changed = changedBySqlite(value);
  if (changed === undefined) return undefined;
  return `holds ${changed}, which SQLite would ${changed === NUL ? 'cut the text at' : 'replace'}`;
}

export const FORMS = { integer: 'a safe integer', real: 'a finite number', boolean: 'true or false', text: 'text' } as const;

export function hasForm(type: ColumnSpec['type'], value: unknown): value is RowValue {
  switch (type) {
    case 'integer': return Number.isSafeInteger(value);
    case 'real': return Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'text': return typeof value === 'string';
  }
}

function valueOf(spec: ColumnSpec, value: unknown, place: string): RowValue {
  if (value === null && spec.nullable === true) return null;
  if (!hasForm(spec.type, value)) throw new Misfit(`The returned \`${place}\` must be ${FORMS[spec.type]}${spec.nullable === true ? ', or null' : ''}${saidNull(value)}`);
  const problem = spec.type === 'text' ? textProblem(spec, value as string) : undefined;
  if (problem !== undefined) throw new Misfit(`The returned \`${place}\` ${problem}`);
  // SQLite has no -0.
  return value === 0 ? 0 : value;
}

function rowOf(columns: readonly (readonly [string, ColumnSpec])[], row: unknown, place: string): MapRow {
  if (!isObject(row)) throw new Misfit(`The returned \`${place}\` is no object`);
  const checked = Object.fromEntries(columns.map(([column, spec]) => [column, valueOf(spec, row[column], `${place}.${column}`)]));
  if (Object.keys(row).some((column) => !Object.hasOwn(checked, column))) throw new Misfit(`The returned \`${place}\` has a column its table does not declare`);
  return checked;
}

/** The lists a map returned, one for each declared table. */
function listsOf(tables: TableSpecs, returned: unknown): (readonly [table: string, rows: readonly unknown[]])[] {
  if (!isObject(returned)) throw new Misfit('It returned no object of tables');
  const lists = Object.keys(tables).map((table) => {
    const rows = returned[table];
    if (!Array.isArray(rows)) throw new Misfit(`It returned no list for its table \`${table}\``);
    return [table, rows as unknown[]] as const;
  });
  if (Object.keys(returned).some((table) => !Object.hasOwn(tables, table))) throw new Misfit('It returned a table it does not declare');
  return lists;
}

/** The bytes of a table's free text, each distinct text once. */
function freeTextBytes(columns: TableSpecs[string], rows: readonly MapRow[]): number {
  const free = Object.entries(columns).filter(([, spec]) => spec.type === 'text' && !('oneOf' in spec)).map(([column]) => column);
  const texts = new Set(rows.flatMap((row) => free.map((column) => row[column])));
  let bytes = 0;
  for (const text of texts) if (typeof text === 'string') bytes += Buffer.byteLength(text);
  return bytes;
}

/** Half the file's bytes, line breaks and the spaces at each line's ends left out, and {@link FREE_TEXT_BYTES}. */
function freeTextCap(text: string): number {
  let bytes = 0;
  for (const line of text.split(/[\r\n]/)) bytes += Buffer.byteLength(line.trim());
  return Math.floor(bytes / 2) + FREE_TEXT_BYTES;
}

function overFreeText(tables: TableSpecs, rows: MapRows, text: string): OverFreeText | undefined {
  const free = Object.entries(tables).reduce((bytes, [table, columns]) => bytes + freeTextBytes(columns, rows[table] ?? []), 0);
  const cap = free > FREE_TEXT_BYTES ? freeTextCap(text) : FREE_TEXT_BYTES;
  return free > cap ? { outcome: 'free-text', found: free, cap } : undefined;
}

function sized(rows: MapRows, limits: Pick<ParseLimits, 'outputBytes'>): HeldRows {
  const bytes = Buffer.byteLength(JSON.stringify(rows));
  return bytes > limits.outputBytes ? { outcome: 'over-limit', limit: 'outputBytes', value: limits.outputBytes, found: bytes } : { outcome: 'rows', rows, bytes };
}

/** What a module returned, held to the tables it declares. */
function fitted(tables: TableSpecs, returned: unknown): { readonly outcome: 'fits'; readonly rows: MapRows } | Extract<HeldRows, { outcome: 'misfit' }> {
  try {
    const lists = listsOf(tables, returned);
    const rows = Object.fromEntries(lists.map(([table, given]) => {
      const columns = Object.entries(tables[table] ?? {});
      return [table, given.map((row, index) => rowOf(columns, row, `${table}[${String(index)}]`))];
    }));
    return { outcome: 'fits', rows };
  } catch (error) {
    if (error instanceof Misfit) return { outcome: 'misfit', problem: error.message };
    throw error;
  }
}

/**
 * @param tables - What the module declares, already checked
 * @param returned - What its `map` returned, as the context copied it: see `InsideMapped`
 * @param text - The file's text, which bounds how much of it the rows may repeat
 */
export function checkRows(tables: TableSpecs, returned: unknown, text: string, limits: Pick<ParseLimits, 'outputBytes'>): RowsAnswer {
  const fit = fitted(tables, returned);
  return fit.outcome === 'misfit' ? fit : overFreeText(tables, fit.rows, text) ?? sized(fit.rows, limits);
}

/** As {@link checkRows}, for a reduce, whose rows repeat no one file. */
export function checkReducedRows(tables: TableSpecs, returned: unknown, limits: Pick<ParseLimits, 'outputBytes'>): HeldRows {
  const fit = fitted(tables, returned);
  return fit.outcome === 'misfit' ? fit : sized(fit.rows, limits);
}
