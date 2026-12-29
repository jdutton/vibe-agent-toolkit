/** Says which limit a map or a module passed, in words about it: a map parses nothing. */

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
  stackMb: (value) => `ran out of its ${String(value)} MiB of stack: it called itself too deep, or passed too many arguments at once`,
  outputRows: most('rows'),
  outputBytes: most('bytes of rows'),
  outputDepth: most('levels of nesting'),
  inputBytes: (value) => `is larger than the ${String(value)} bytes VAT reads`,
};

/** @returns What to say after the name of whatever passed it, e.g. `ran longer than 30 s` */
export function pastLimitWords({ limit, value, found }: PastLimit): string {
  return WORDS[limit](value, found);
}
