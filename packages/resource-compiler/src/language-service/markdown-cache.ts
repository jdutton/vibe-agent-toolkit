/**
 * Cache for parsed markdown resources with mtime-based invalidation
 * Prevents re-parsing markdown files on every IDE operation
 */

import { followedStatSync } from '@vibe-agent-toolkit/utils/io';

import { toMarkdownResource } from '../compiler/markdown-parser.js';
import { readMarkdownText } from '../compiler/markdown-text.js';
import type { MarkdownResource } from '../compiler/types.js';

/** A parsed markdown file with the text it was parsed from. */
export interface SourcedMarkdown extends MarkdownResource {
  /** The whole file, frontmatter included. */
  source: string;
}

interface CacheEntry {
  /** Parsed markdown resource */
  resource: SourcedMarkdown;
  /** File modification time (milliseconds since epoch) */
  mtime: number;
}

/** Parsed markdown resources by absolute file path. */
const cache = new Map<string, CacheEntry>();

/**
 * A markdown file, parsed: read again only when its modification time is another one.
 *
 * @param filePath - Absolute path to markdown file
 * @param within - The tree it is read in: the importing file's directory
 * @throws When the file is not there, or cannot be read
 */
export function getMarkdownResource(filePath: string, within: string): SourcedMarkdown {
  const mtime = followedStatSync(filePath, within)?.mtimeMs;
  const cached = cache.get(filePath);
  if (cached !== undefined && cached.mtime === mtime) return cached.resource;

  const source = readMarkdownText(filePath);
  const resource = { ...toMarkdownResource(source), source };
  if (mtime !== undefined) cache.set(filePath, { resource, mtime });
  return resource;
}

/**
 * Clear the entire cache
 * Useful for testing or manual cache invalidation
 */
export function clearCache(): void {
  cache.clear();
}

/**
 * Remove a specific file from the cache
 * Useful when a file is deleted or moved
 *
 * @param filePath - Absolute path to markdown file
 */
export function invalidateFile(filePath: string): void {
  cache.delete(filePath);
}

/**
 * Get cache statistics for debugging
 *
 * @returns Object with cache size and list of cached files
 */
export function getCacheStats(): { size: number; files: string[] } {
  return {
    size: cache.size,
    files: [...cache.keys()],
  };
}
