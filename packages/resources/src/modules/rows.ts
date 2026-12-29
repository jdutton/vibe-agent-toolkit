/** Checks what a map returned against the tables it declares, on a parse thread. */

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

export type RowsAnswer =
  /** `bytes`: the rows' size as JSON. */
  | { readonly outcome: 'rows'; readonly rows: MapRows; readonly bytes: number }
  /** What the declaration does not allow. `problem` names the place and the rule, never a value or an undeclared name. */
  | { readonly outcome: 'misfit'; readonly problem: string }
  | OverLimit
  /** More of the file's own text, in bytes, than a map may store. */
  | { readonly outcome: 'free-text'; readonly found: number; readonly cap: number };

/** The bytes of free text every file may give, beside half of its own. */
const FREE_TEXT_BYTES = 256;

class Misfit extends VatError {
  constructor(problem: string) {
    super('MAP_ROWS_MISFIT', problem);
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

function textProblem(spec: Extract<ColumnSpec, { type: 'text' }>, value: string): string | undefined {
  if ('oneOf' in spec) return spec.oneOf.includes(value) ? undefined : 'is not one of the texts its column lists';
  if (value.length > spec.max) return `has more than ${String(spec.max)} UTF-16 units`;
  if (value.includes('\0')) return 'holds a NUL, which SQLite would cut the text at';
  return value.isWellFormed() ? undefined : 'holds half of a surrogate pair, which SQLite would replace';
}

const FORMS = { integer: 'a safe integer', real: 'a finite number', boolean: 'true or false', text: 'text' } as const;

function hasForm(type: ColumnSpec['type'], value: unknown): value is RowValue {
  switch (type) {
    case 'integer': return Number.isSafeInteger(value);
    case 'real': return Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'text': return typeof value === 'string';
  }
}

function valueOf(spec: ColumnSpec, value: unknown, place: string): RowValue {
  if (value === null && spec.nullable === true) return null;
  if (!hasForm(spec.type, value)) throw new Misfit(`\`${place}\` must be ${FORMS[spec.type]}${spec.nullable === true ? ', or null' : ''}`);
  const problem = spec.type === 'text' ? textProblem(spec, value as string) : undefined;
  if (problem !== undefined) throw new Misfit(`\`${place}\` ${problem}`);
  // SQLite has no -0.
  return value === 0 ? 0 : value;
}

function rowOf(columns: readonly (readonly [string, ColumnSpec])[], row: unknown, place: string): MapRow {
  if (!isObject(row)) throw new Misfit(`\`${place}\` is no object`);
  const checked = Object.fromEntries(columns.map(([column, spec]) => [column, valueOf(spec, row[column], `${place}.${column}`)]));
  if (Object.keys(row).some((column) => !Object.hasOwn(checked, column))) throw new Misfit(`\`${place}\` has a column its table does not declare`);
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

function capped(tables: TableSpecs, rows: MapRows, text: string, limits: Pick<ParseLimits, 'outputBytes'>): RowsAnswer {
  const free = Object.entries(tables).reduce((bytes, [table, columns]) => bytes + freeTextBytes(columns, rows[table] ?? []), 0);
  const cap = free > FREE_TEXT_BYTES ? freeTextCap(text) : FREE_TEXT_BYTES;
  if (free > cap) return { outcome: 'free-text', found: free, cap };
  const bytes = Buffer.byteLength(JSON.stringify(rows));
  return bytes > limits.outputBytes ? { outcome: 'over-limit', limit: 'outputBytes', value: limits.outputBytes, found: bytes } : { outcome: 'rows', rows, bytes };
}

/**
 * @param tables - What the module declares, already checked
 * @param returned - What its `map` returned, as the context copied it: see `InsideMapped`
 * @param text - The file's text, which bounds how much of it the rows may repeat
 */
export function checkRows(tables: TableSpecs, returned: unknown, text: string, limits: Pick<ParseLimits, 'outputBytes'>): RowsAnswer {
  try {
    const lists = listsOf(tables, returned);
    const rows = Object.fromEntries(lists.map(([table, given]) => {
      const columns = Object.entries(tables[table] ?? {});
      return [table, given.map((row, index) => rowOf(columns, row, `${table}[${String(index)}]`))];
    }));
    return capped(tables, rows, text, limits);
  } catch (error) {
    if (error instanceof Misfit) return { outcome: 'misfit', problem: error.message };
    throw error;
  }
}
