/**
 * A markdown document whose skill-text record is one match past the bound the
 * caches hold (`SKILL_TEXT_HELD_LIMITS.matches`), and nothing else near any
 * parse cap: frontmatter (the imperative family scans the body after it), one
 * heading, one link and one second-person opener per body paragraph.
 */

import { LINES_PAST_THE_HELD_BOUND } from '../helpers/past-default-caps.js';

/** The document: its record has `PAST_BOUND_MATCHES` matches. */
export const PAST_BOUND_TEXT = `---\nname: big\n---\n# Big\n\nSee [a](./a.md).\n\n${LINES_PAST_THE_HELD_BOUND}`;
