/**
 * Content-hash identity for an input outside git content (a gitignored file, a `node_modules`
 * file). Node-only, so it lives on `./io`, never on the pure `./recorded-calls` subpath.
 */

import { isPathAbsentError } from '../../errors/errno-table.js';

import { fileContentHash } from './file-hash.js';

/**
 * The identity of a file's bytes, for a recorded call whose answer must move exactly when the
 * bytes move: the sha256 hex of its content. Never its mtime or size (a same-length edit with the
 * mtime put back keeps both) and never its existence alone.
 *
 * @param absolutePath - The file
 * @returns The content digest, or null when the path names nothing; any other read error throws
 */
export function contentAnswer(absolutePath: string): string | null {
  try {
    return fileContentHash(absolutePath);
  } catch (error) {
    if (isPathAbsentError(error)) return null;
    throw error;
  }
}
