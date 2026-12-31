/**
 * The one read of a markdown file the compiler makes, and the parse of what it read.
 */

import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { openForReadingSync } from '@vibe-agent-toolkit/utils/io';

import { toMarkdownResource } from './markdown-parser.js';
import type { MarkdownResource } from './types.js';

/**
 * The file's text. A byte-order mark is no part of it: before a `---` it would hide the frontmatter.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread: it could be waited on for ever
 */
function readMarkdownText(path: string): string {
  const reader = openForReadingSync(path);
  try {
    return new TextDecoder('utf-8').decode(reader.readAll());
  } finally {
    reader.close();
  }
}

/**
 * The file parsed, with the text it was parsed from.
 *
 * @throws as {@link readMarkdownText} does; and what the frontmatter's parser says, which quotes no file on the credentials list
 */
export function readMarkdownResource(path: string): { readonly resource: MarkdownResource; readonly source: string } {
  const source = readMarkdownText(path);
  try {
    return { resource: toMarkdownResource(source), source };
  } catch (error) {
    throw quotableParserError(error, path);
  }
}
