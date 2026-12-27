/**
 * Bodies past a DEFAULT cap by one, for the tests that let the defaults stop or decline them.
 */

import { DEFAULT_PARSE_LIMITS, SKILL_TEXT_HELD_LIMITS } from '../../src/parse-limits.js';

/**
 * `lines` as a markdown body, each its own paragraph. Never one paragraph of them all: micromark
 * merges a paragraph's text with one `splice` a line over the paragraph's whole event list, so the
 * parse costs the square of the lines, and several times that when V8 moves the list to its old
 * space part way. On a slow machine that reaches `timeMs` before any cap.
 */
function body(lines: readonly string[]): string {
  return `${lines.join('\n\n')}\n`;
}

/** One import more than the default `outputRows` lets one read of a memory file produce. */
export const IMPORTS_PAST_THE_ROW_CAP = body(Array.from({ length: DEFAULT_PARSE_LIMITS.outputRows + 1 }, (_, index) => `@a${String(index)}.md`));

/** How many imperative-family matches {@link LINES_PAST_THE_HELD_BOUND} has, one a line. */
export const PAST_BOUND_MATCHES = SKILL_TEXT_HELD_LIMITS.matches + 1;

/** One second-person line more than the matches the caches hold of one record (`SKILL_TEXT_HELD_LIMITS.matches`). */
export const LINES_PAST_THE_HELD_BOUND = body(Array.from({ length: PAST_BOUND_MATCHES }, () => 'You should x.'));
