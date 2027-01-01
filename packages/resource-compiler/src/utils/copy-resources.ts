/**
 * Copy Resources Utility
 * Cross-platform utility for copying generated resources to dist directory
 */

import { dirname } from 'node:path';

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { linkResolutionFault, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, followedKindSync, copyTree, realpathNativeSync } from '@vibe-agent-toolkit/utils/io';

export interface CopyResourcesOptions {
  /** Source directory containing generated resources, e.g. 'generated' or 'generated/resources'. */
  sourceDir: string;

  /** Target directory in dist, e.g. 'dist/generated'. The copy goes IN: what the source does not hold is left alone. */
  targetDir: string;

  /** Enable verbose logging */
  verbose?: boolean;

  /**
   * Paths relative to sourceDir to leave out of the copy, along with everything
   * under them. Example: ['resources/skills/evals'] to keep eval fixtures — test
   * input, not distributed skill content — out of the published package. A link
   * that leads to one of them is left out too, whatever its name. `./a` and `a/` are `a`; letter case is as written.
   */
  exclude?: string[];
}

/** `relativePath` is forward-slash, relative to the source root (the copy's own filter argument). */
function isExcludedPath(relativePath: string, exclude: readonly string[]): boolean {
  const normalized = toForwardSlash(relativePath);
  return normalized !== '' && exclude.some((entry) => normalized === entry || normalized.startsWith(`${entry}/`));
}

/** The path relative to `root`, a real folder, of what is at `relative` in it, with every link followed. */
function leadsTo(root: string, relative: string): string {
  try {
    return safePath.relative(root, realpathNativeSync(safePath.join(root, relative), root));
  } catch (error) {
    // A link to nothing, or one the system will not follow: the copy meets it next and says so. Anything else is thrown.
    linkResolutionFault(error);
    return relative;
  }
}

/** What the copy takes: nothing `exclude` names, by its own path or by where a link leads. */
function keptBy(exclude: readonly string[], sourceDir: string): (relative: string) => boolean {
  const root = realpathNativeSync(sourceDir, sourceDir);
  const named = exclude.map((entry) => safePath.relative(sourceDir, safePath.resolve(sourceDir, entry)));
  return (relative) => !isExcludedPath(relative, named) && !isExcludedPath(leadsTo(root, relative), named);
}

/**
 * Copy generated resources to dist directory (cross-platform).
 *
 * The copy goes INTO `targetDir` and never removes anything: a file the source holds is
 * written over, anything else already there stays. VAT does not delete what it cannot prove
 * it made, and the target is the adopter's. A link in the source is copied as what it points
 * at, inside the source only, so git is not asked about it: the source is what the caller
 * ships, and is itself most often ignored. A named pipe or device is refused, never waited on.
 *
 * @example
 * ```typescript
 * import { copyResources } from '@vibe-agent-toolkit/resource-compiler/utils';
 *
 * await copyResources({
 *   sourceDir: 'generated',
 *   targetDir: 'dist/generated',
 * });
 * ```
 */
export async function copyResources(options: CopyResourcesOptions): Promise<void> {
  const { sourceDir, targetDir, verbose = false, exclude = [] } = options;

  if (verbose) {
    console.log(`Copying resources: ${sourceDir} → ${targetDir}`);
  }

  if (followedKindSync(sourceDir, sourceDir) === 'absent') {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }

  const targetParent = dirname(targetDir);
  if (followedKindSync(targetParent, targetParent) === 'absent') {
    mkdirSyncReal(targetParent, { recursive: true });
  }

  try {
    await copyTree(safePath.resolve(sourceDir), safePath.resolve(targetDir), '', {
      side: 'source',
      links: 'follow-contained',
      // The adopter's build output, written again on every build: what a previous build left is replaced.
      onto: 'merge',
      ...(exclude.length === 0 ? {} : { filter: keptBy(exclude, safePath.resolve(sourceDir)) }),
    });

    if (verbose) {
      console.log(`✓ Copied resources to ${targetDir}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The classified fault (its side, class and errno) stays reachable as the cause.
    throw new Error(`Failed to copy resources: ${message}`, { cause: error });
  }
}

/**
 * Create a post-build script that copies resources
 *
 * @example
 * ```typescript
 * // scripts/post-build.ts
 * import { createPostBuildScript } from '@vibe-agent-toolkit/resource-compiler/utils';
 *
 * await createPostBuildScript({
 *   generatedDir: 'generated',
 *   distDir: 'dist',
 * });
 * ```
 */
export async function createPostBuildScript(options: {
  generatedDir: string;
  distDir: string;
  verbose?: boolean;
  exclude?: string[];
}): Promise<void> {
  const { generatedDir, distDir, verbose = false, exclude } = options;

  try {
    await copyResources({
      sourceDir: generatedDir,
      targetDir: safePath.join(distDir, generatedDir),
      verbose,
      ...(exclude === undefined ? {} : { exclude }),
    });
  } catch (error) {
    console.error(`Error in post-build script:`, error);
    process.exit(ExitCode.ERROR);
  }
}
