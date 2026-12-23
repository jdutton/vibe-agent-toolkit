/**
 * The one read of a markdown file the compiler makes.
 */

import { readFileSync } from '@vibe-agent-toolkit/utils/io';

/** The file's text. A byte-order mark is no part of it: before a `---` it would hide the frontmatter. */
export function readMarkdownText(path: string): string {
  return new TextDecoder('utf-8').decode(readFileSync(path));
}
