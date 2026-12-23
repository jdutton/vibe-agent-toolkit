/**
 * GENERATED FILE - DO NOT EDIT BY HAND.
 *
 * Every file that states each `IoPurpose`. Regenerate with `bun run io-boundary --purposes`; a new
 * row is a new call that leaves the root on purpose, so review the call.
 */

import type { PurposeCallers } from './purposes.js';

export const PURPOSE_CALLERS: PurposeCallers = {
  vatAsset: [
    'packages/resources/src/cache-namespace.ts',
    'packages/resources/src/link-auth/expand-macro.ts',
  ],
  vatState: [
    'packages/cli/src/commands/resources/check-supervisor.ts',
    'packages/projection-sqlite/src/store.ts',
    'packages/resources/src/external-link-cache.ts',
    'packages/resources/src/parse-cache.ts',
    'packages/utils/src/io/fs/cache-root.ts',
    'packages/utils/src/io/fs/symlink.ts',
    'packages/utils/src/io/fs/timing-dump.ts',
    'packages/utils/src/io/fs/tree-change/files.ts',
    'packages/utils/src/io/git/git-snapshot.ts',
  ],
  claudeSettings: [],
  gitMetadata: [
    'packages/utils/src/io/git/git-changed-files.ts',
    'packages/utils/src/io/git/git-root.ts',
  ],
  packageResolution: [
    'packages/utils/src/io/resolve/asset-reference.ts',
    'packages/utils/src/io/resolve/primitives.ts',
  ],
  operatorPath: [
    'packages/resources/src/ard/manifest.ts',
    'packages/utils/src/io/process/primitives.ts',
  ],
  projectRootSearch: [
    'packages/utils/src/io/fs/project-utils.ts',
  ],
  webCheck: [
    'packages/resources/src/external-link-validator.ts',
  ],
  webContent: [
    'packages/resources/src/link-auth-content-fetch.ts',
  ],
  serviceApi: [],
  modelDownload: [],
};
