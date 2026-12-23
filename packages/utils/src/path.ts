/**
 * @vibe-agent-toolkit/utils/path
 *
 * Pure path-string helpers. This entry point reaches **no** Node builtin
 * except `node:path`, so it is the cheapest possible import for the
 * cross-platform helpers most consumers actually want.
 *
 * If you need `normalizedTmpdir`, `mkdirSyncReal`, or `normalizePath`, those
 * touch the filesystem — import them from `@vibe-agent-toolkit/utils/io`.
 */

export {
  PathEscapesRootError,
  safePath,
  toForwardSlash,
  toForwardSlashAnyPlatform,
  toNfc,
  isAbsolutePath,
  isAbsoluteAnyPlatform,
  hasParentTraversalSegment,
  isSingleFsSegment,
  relativeEscapesRoot,
  toAbsolutePath,
  getRelativePath,
  issueLocation,
  nodeModulesAbove,
} from './path-core.js';
