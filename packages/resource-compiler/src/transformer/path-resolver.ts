/**
 * Path resolution utilities for markdown imports
 * Resolves relative and node_modules paths using TypeScript's module resolution
 */

import { dirname, isAbsolute } from 'node:path';

import { safePath, toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';
import { followedKindSync } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';

/** Whether `candidate` resolves, its link chain read beneath the importing file's directory (a refusal throws). */
export function markdownPathPresent(candidate: string, containingFile: string): boolean {
  return followedKindSync(candidate, dirname(containingFile)) !== 'absent';
}

/**
 * Resolve a markdown import path to an absolute file path
 *
 * @param modulePath - The import path (e.g., "./core.md", "@pkg/prompts/core.md")
 * @param containingFile - The absolute path of the file doing the import
 * @param compilerOptions - TypeScript compiler options for module resolution
 * @returns Absolute path to the markdown file, or null if not found
 *
 * @example
 * ```typescript
 * // Relative import
 * resolveMarkdownPath('./core.md', '/path/to/file.ts', options)
 * // → '/path/to/core.md'
 *
 * // Node modules import
 * resolveMarkdownPath('@pkg/prompts/core.md', '/path/to/file.ts', options)
 * // → '/path/to/node_modules/@pkg/prompts/core.md'
 * ```
 */
export function resolveMarkdownPath(
  modulePath: string,
  containingFile: string,
  compilerOptions: ts.CompilerOptions,
): string | null {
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
  return resolveNodeModulesPath(modulePath, containingFile, compilerOptions);
}

/**
 * Resolve a relative markdown import path
 *
 * @param modulePath - Relative path (e.g., "./core.md", "../shared/core.md")
 * @param containingFile - Absolute path of the importing file
 * @returns Absolute path to the markdown file, or null if not found
 */
function resolveRelativePath(modulePath: string, containingFile: string): string | null {
  const containingDir = dirname(containingFile);
  const absolutePath = safePath.resolve(containingDir, modulePath);

  return markdownPathPresent(absolutePath, containingFile) ? absolutePath : null;
}

/**
 * Resolve a node_modules markdown import path
 *
 * @param modulePath - Package path (e.g., "@pkg/prompts/core.md")
 * @param containingFile - Absolute path of the importing file
 * @param compilerOptions - TypeScript compiler options
 * @returns Absolute path to the markdown file, or null if not found
 */
function resolveNodeModulesPath(
  modulePath: string,
  containingFile: string,
  compilerOptions: ts.CompilerOptions,
): string | null {
  // Try TypeScript's module resolution
  const result = ts.resolveModuleName(
    modulePath,
    containingFile,
    compilerOptions,
    ts.sys,
  );

  if (result.resolvedModule) {
    return result.resolvedModule.resolvedFileName;
  }

  // Fallback: manually search node_modules
  return searchNodeModules(modulePath, containingFile);
}

/**
 * Manually search node_modules for a markdown file
 *
 * @param modulePath - Package path
 * @param containingFile - Absolute path of the importing file
 * @returns Absolute path to the markdown file, or null if not found
 */
function searchNodeModules(modulePath: string, containingFile: string): string | null {
  let currentDir = dirname(containingFile);

  // Walk up the directory tree looking for node_modules
  while (true) {
    const nodeModulesPath = safePath.join(currentDir, 'node_modules', modulePath);

    if (markdownPathPresent(nodeModulesPath, containingFile)) {
      return nodeModulesPath;
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      // Reached root directory
      break;
    }

    currentDir = parentDir;
  }

  return null;
}

/**
 * Create default compiler options for module resolution
 *
 * @returns Default TypeScript compiler options
 */
export function createDefaultCompilerOptions(): ts.CompilerOptions {
  return {
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.NodeNext,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
  };
}
