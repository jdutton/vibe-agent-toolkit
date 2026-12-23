/**
 * A relative or absolute path as written; a package path as Node looks for the package, the file asked
 * for by its own name. TypeScript's resolution is not used: it knows no markdown, so all it can answer
 * for `pkg/core.md` is the declaration beside it, `core.md.d.ts`.
 */

import { dirname, isAbsolute } from 'node:path';

import { nodeModulesAbove, safePath, toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';
import { followedKindSync } from '@vibe-agent-toolkit/utils/io';

/** Whether `candidate` resolves, its link chain read beneath the importing file's directory (a refusal throws). */
function markdownPathPresent(candidate: string, containingFile: string): boolean {
  return followedKindSync(candidate, dirname(containingFile)) !== 'absent';
}

/**
 * Resolve a markdown import path to an absolute file path
 *
 * @param modulePath - The import path (e.g., "./core.md", "@pkg/prompts/core.md")
 * @param containingFile - The absolute path of the file doing the import
 * @returns Absolute path to the markdown file, or null if not found
 *
 * @example
 * ```typescript
 * // Relative import
 * resolveMarkdownPath('./core.md', '/path/to/file.ts')
 * // → '/path/to/core.md'
 *
 * // Node modules import
 * resolveMarkdownPath('@pkg/prompts/core.md', '/path/to/file.ts')
 * // → '/path/to/node_modules/@pkg/prompts/core.md'
 * ```
 */
export function resolveMarkdownPath(modulePath: string, containingFile: string): string | null {
  // Handle relative paths (normalize to forward slashes for cross-platform)
  const normalizedPath = toForwardSlashAnyPlatform(modulePath);
  // eslint-disable-next-line local/no-dotdot-containment -- this classifies an import SPECIFIER as relative (module-resolution grammar: `./` and `../` are the relative forms), not a path as contained; nothing here is a sink.
  if (normalizedPath.startsWith('./') || normalizedPath.startsWith('../')) {
    return resolveRelativePath(modulePath, containingFile);
  }

  // Handle absolute paths (rare, but possible)
  if (isAbsolute(modulePath)) {
    return markdownPathPresent(modulePath, containingFile) ? modulePath : null;
  }

  // Handle node_modules paths
  return resolveNodeModulesPath(modulePath, containingFile);
}

/** {@link resolveMarkdownPath} for a relative path. */
function resolveRelativePath(modulePath: string, containingFile: string): string | null {
  const containingDir = dirname(containingFile);
  const absolutePath = safePath.resolve(containingDir, modulePath);

  return markdownPathPresent(absolutePath, containingFile) ? absolutePath : null;
}

/** {@link resolveMarkdownPath} for a package's path: the file in the nearest package that has it. */
function resolveNodeModulesPath(modulePath: string, containingFile: string): string | null {
  const candidates = nodeModulesAbove(dirname(containingFile)).map((directory) => safePath.join(directory, modulePath));
  return candidates.find((candidate) => markdownPathPresent(candidate, containingFile)) ?? null;
}
