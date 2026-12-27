/**
 * The bodies past a default cap parse in work that grows with their length, so the clock never
 * stops one before the cap it is written to pass. Held as a count, not a time: the elements the
 * tokenizer's `splice` calls shift along its event list.
 */

import { describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import { markdownTokenizeEvents } from '../../src/parse-tokenize-probe.js';
import { IMPORTS_PAST_THE_ROW_CAP, LINES_PAST_THE_HELD_BOUND } from '../helpers/past-default-caps.js';

/**
 * The elements every `splice` of one tokenize shifts: those after the cut, when it changes the
 * length. Counted by a plain stand-in, not a spy, which would keep every one of its calls.
 */
function elementsShifted(content: string): number {
  const own = Object.getOwnPropertyDescriptor(Array.prototype, 'splice') as PropertyDescriptor & { value: typeof Array.prototype.splice };
  let shifted = 0;
  function counting(this: unknown[], ...args: [number, number, ...unknown[]]): unknown[] {
    const [start, deleted] = args;
    if (args.length > 1 && deleted !== args.length - 2) shifted += Math.max(0, this.length - start - deleted);
    return Reflect.apply(own.value, this, args) as unknown[];
  }
  Object.defineProperty(Array.prototype, 'splice', { ...own, value: counting });
  try {
    markdownTokenizeEvents(content);
  } finally {
    Object.defineProperty(Array.prototype, 'splice', own);
  }
  return shifted;
}

describe('a body past a default cap', () => {
  it.each([
    ['imports past the row cap', IMPORTS_PAST_THE_ROW_CAP],
    ['lines past the held bound', LINES_PAST_THE_HELD_BOUND],
  ])('%s: tokenizes with fewer shifts than it has lines', (_label, content) => {
    expect(elementsShifted(content)).toBeLessThan(DEFAULT_PARSE_LIMITS.outputRows);
  });

  // The count sees the cost it guards against.
  it('counts far more shifts than lines when they are all one paragraph', () => {
    const lines = 1000;
    expect(elementsShifted('You should x.\n'.repeat(lines))).toBeGreaterThan(lines * 100);
  });
});
