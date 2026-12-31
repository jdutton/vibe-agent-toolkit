/** Says which limit a map or a module passed, in words about it, not about a parse. */

import type { ParseLimitName } from '../parse-limits.js';

/** The limit passed, its value in force and, when it is known, what was measured against it. */
export interface PastLimit {
  readonly limit: ParseLimitName;
  readonly value: number;
  readonly found?: number | undefined;
}

const most = (unit: string): ((value: number, found?: number) => string) =>
  (value, found) => (found === undefined ? `returned more than ${String(value)} ${unit}` : `returned ${String(found)} ${unit}, and may return at most ${String(value)}`);

const WORDS: Readonly<Record<ParseLimitName, (value: number, found?: number) => string>> = {
  timeMs: (value) => `ran longer than ${String(value / 1000)} s`,
  loadMs: (value) => `had no thread ready to run it within ${String(value / 1000)} s`,
  heapMb: (value) => `used more than ${String(value)} MiB of memory`,
  stackMb: (value) => `ran out of its ${String(value)} MiB of stack`,
  outputRows: most('rows'),
  outputBytes: most('bytes of rows'),
  outputDepth: most('levels of nesting'),
  inputBytes: (value) => `is larger than the ${String(value)} bytes VAT reads`,
};

/** @returns What to say after the name of whatever passed it, e.g. `ran longer than 30 s` */
export function pastLimitWords(past: PastLimit): string {
  const cause = past.limit === 'stackMb' ? ': it called itself too deep, or passed too many arguments at once' : '';
  return `${WORDS[past.limit](past.value, past.found)}${cause}`;
}

/** @returns As {@link pastLimitOfMap}, on a parser doing what a map asked of it */
export function pastStackOfAsked(asked: 'name' | 'fence', value: number): string {
  const stack = `ran out of the map's ${String(value)} MiB of stack`;
  const what = asked === 'name' ? `TypeScript ${stack} answering a question about a name: the file` : `Reading a fence ${stack}: its text`;
  return `${what} is nested too deep, so exclude ${asked === 'name' ? 'it' : 'the file'}, or the map asked from deep in calls of its own`;
}

/** The limits that parsing a file and mapping it are held to together: the job that passes one does not say in which. */
const SHARED_WITH_READING: ReadonlySet<ParseLimitName> = new Set(['timeMs', 'heapMb', 'stackMb']);

/** @returns A sentence, without its full stop, on what stopped a job that parses a file, then maps it */
export function pastLimitOfParsingJob(past: PastLimit): string {
  return SHARED_WITH_READING.has(past.limit) ? `Reading the file or mapping it ${WORDS[past.limit](past.value, past.found)}` : pastLimitOfMap(past);
}

/** @returns As {@link pastLimitOfParsingJob}, on what a map alone did, or on a file too large for any */
export function pastLimitOfMap(past: PastLimit): string {
  const remedy = past.limit === 'outputRows' ? ': return fewer, or give one of its tables (a search has one for each pattern) a map of its own' : '';
  return `The ${past.limit === 'inputBytes' ? 'file' : 'map'} ${pastLimitWords(past)}${remedy}`;
}
