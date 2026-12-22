/**
 * GENERATED FILE - DO NOT EDIT BY HAND.
 *
 * Every file that states each `IoPurpose`. Regenerate with `bun run io-boundary --purposes`; a new
 * row is a new call that leaves the root on purpose, so review the call.
 */

import type { PurposeCallers } from './purposes.js';

export const PURPOSE_CALLERS: PurposeCallers = {
  vatAsset: [],
  vatState: [
    'packages/utils/src/io/fs/cache-root.ts',
    'packages/utils/src/io/fs/symlink.ts',
    'packages/utils/src/io/fs/timing-dump.ts',
    'packages/utils/src/io/fs/tree-change/files.ts',
    'packages/utils/src/io/git/git-snapshot.ts',
  ],
  claudeSettings: [],
  gitMetadata: [
    'packages/utils/src/io/git/git-changed-files.ts',
    'packages/utils/src/io/git/git-utils.ts',
  ],
  packageResolution: [
    'packages/utils/src/io/resolve/asset-reference.ts',
    'packages/utils/src/io/resolve/primitives.ts',
  ],
  operatorPath: [
    'packages/utils/src/io/process/primitives.ts',
  ],
  projectRootSearch: [
    'packages/utils/src/io/fs/project-utils.ts',
  ],
  webCheck: [],
  webContent: [],
  serviceApi: [],
  modelDownload: [],
};
