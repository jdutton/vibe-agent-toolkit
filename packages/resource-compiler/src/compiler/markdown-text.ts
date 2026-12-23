/**
 * The one read of a markdown file the compiler makes.
 */

import { openForReadingSync } from '@vibe-agent-toolkit/utils/io';

/**
 * The file's text. A byte-order mark is no part of it: before a `---` it would hide the frontmatter.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread: it could be waited on for ever
 */
export function readMarkdownText(path: string): string {
  const reader = openForReadingSync(path);
  try {
    return new TextDecoder('utf-8').decode(reader.readAll());
  } finally {
    reader.close();
  }
}
