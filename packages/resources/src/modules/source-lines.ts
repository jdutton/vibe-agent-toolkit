/** Finds the author's line for a place in compiled code, from the `mappings` of a source map. */

import { SourceMap } from 'node:module';

/**
 * @param mappings - A source map's `mappings`, for one source
 * @param line - A line of the compiled code, from 1
 * @param column - A column of it, from 1
 * @returns The line it came from, from 1, or null where nothing the author wrote comes before it on its line
 */
export function sourceLineOf(mappings: string, line: number, column: number): number | null {
  const map = new SourceMap({ version: 3, file: '', sources: [''], sourcesContent: [], names: [], sourceRoot: '', mappings });
  const entry = map.findEntry(line - 1, column - 1);
  // It gives the last entry before the place, which may be of a line above, or of no source and so with no line.
  return 'originalLine' in entry && typeof entry.originalLine === 'number' && entry.generatedLine === line - 1 ? entry.originalLine + 1 : null;
}
