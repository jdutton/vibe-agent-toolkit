/**
 * A relative or absolute path as written; a package path as Node looks for the package, the file asked
 * for by its own name. TypeScript's resolution is not used: it knows no markdown, so all it can answer
 * for `pkg/core.md` is the declaration beside it, `core.md.d.ts`.
 */

import { dirname, isAbsolute } from 'node:path';

import { isVatError, nodeModulesAbove, safePath, toForwardSlash, toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';
import { ASSET_REFERENCE_UNRESOLVED_CODE, entryPresentIn, followedKindSync, resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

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
 * @throws When the system refuses a look, a link leads to the network, or a package's own manifest is broken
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
  return resolvePackagePath(modulePath, dirname(containingFile));
}

/** {@link resolveMarkdownPath} for a relative path. */
function resolveRelativePath(modulePath: string, containingFile: string): string | null {
  const containingDir = dirname(containingFile);
  const absolutePath = safePath.resolve(containingDir, modulePath);

  return markdownPathPresent(absolutePath, containingFile) ? absolutePath : null;
}

/**
 * {@link resolveMarkdownPath} for a package's path: the file in the nearest package that has it there,
 * and only then the one a package's `exports` maps the path to.
 */
function resolvePackagePath(modulePath: string, containingDir: string): string | null {
  const holder = nodeModulesAbove(containingDir).find((directory) => entryPresentIn(directory, modulePath, 'packageResolution'));
  return holder === undefined ? resolveExportedPath(modulePath, containingDir) : safePath.join(holder, modulePath);
}

function resolveExportedPath(modulePath: string, containingDir: string): string | null {
  try {
    const resolved = toForwardSlash(resolveAssetReference(modulePath, containingDir));
    // What no package has, it takes for a path beside the importer; an import never means that.
    return resolved === safePath.resolve(containingDir, modulePath) ? null : resolved;
  } catch (error) {
    if (isVatError(error, ASSET_REFERENCE_UNRESOLVED_CODE)) return null;
    throw error;
  }
}
