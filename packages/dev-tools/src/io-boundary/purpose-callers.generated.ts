/**
 * GENERATED FILE - DO NOT EDIT BY HAND.
 *
 * Every file that states each `IoPurpose`. Regenerate with `bun run io-boundary --purposes`; a new
 * row is a new call that leaves the root on purpose, so review the call.
 */

import type { PurposeCallers } from './purposes.js';

export const PURPOSE_CALLERS: PurposeCallers = {
  vatAsset: [
    'packages/agent-skills/src/skill-test/vendor-manifest.ts',
    'packages/cli/src/bin/vat.ts',
    'packages/cli/src/commands/doctor.ts',
    'packages/cli/src/utils/help-loader.ts',
    'packages/cli/src/utils/validate-help-files.ts',
    'packages/cli/src/version.ts',
    'packages/resources/src/cache-namespace.ts',
    'packages/resources/src/link-auth/expand-macro.ts',
    'packages/resources/src/vendored-typescript.ts',
  ],
  vatState: [
    'packages/agent-skills/src/skill-source/fetch-cache.ts',
    'packages/agent-skills/src/skill-source/git-clone.ts',
    'packages/agent-skills/src/skill-source/stage.ts',
    'packages/cli/src/commands/cache/cache-measure.ts',
    'packages/cli/src/commands/claude/plugin/helpers.ts',
    'packages/cli/src/commands/claude/plugin/install.ts',
    'packages/cli/src/commands/resources/check-progress.ts',
    'packages/cli/src/commands/resources/check-supervisor.ts',
    'packages/cli/src/utils/projection-store.ts',
    'packages/cli/src/utils/staging-dir.ts',
    'packages/projection-sqlite/src/store-faults.ts',
    'packages/projection-sqlite/src/store-file.ts',
    'packages/projection-sqlite/src/store.ts',
    'packages/rag/src/embedding-providers/model-files.ts',
    'packages/resources/src/external-link-cache.ts',
    'packages/resources/src/parse-cache.ts',
    'packages/utils/src/io/fs/cache-root.ts',
    'packages/utils/src/io/fs/symlink.ts',
    'packages/utils/src/io/fs/timing-dump.ts',
    'packages/utils/src/io/fs/tree-change/files.ts',
    'packages/utils/src/io/git/git-snapshot.ts',
  ],
  claudeSettings: [
    'packages/agent-skills/src/validators/registry-validator.ts',
    'packages/claude-marketplace/src/input-reads.ts',
    'packages/claude-marketplace/src/install/dev-skill-links.ts',
    'packages/claude-marketplace/src/install/plugin-list.ts',
    'packages/claude-marketplace/src/install/plugin-registry.ts',
    'packages/claude-marketplace/src/install/registry-edit.ts',
    'packages/claude-marketplace/src/inventory/extract-install.ts',
  ],
  gitMetadata: [
    'packages/utils/src/io/git/git-changed-files.ts',
    'packages/utils/src/io/git/git-root.ts',
  ],
  packageResolution: [
    'packages/claude-marketplace/src/install/npm-placement.ts',
    'packages/rag/src/onnx-primitives.ts',
    'packages/resource-compiler/src/transformer/path-resolver.ts',
    'packages/utils/src/io/resolve/asset-reference.ts',
    'packages/utils/src/io/resolve/primitives.ts',
  ],
  operatorPath: [
    'packages/claude-marketplace/src/input-reads.ts',
    'packages/cli/src/utils/project-root-policy.ts',
    'packages/cli/src/utils/rag-database.ts',
    'packages/rag-lancedb/src/chunk-table-failure.ts',
    'packages/rag-lancedb/src/database-directory.ts',
    'packages/rag-lancedb/src/directory-size.ts',
    'packages/rag-lancedb/src/lancedb-primitives.ts',
    'packages/rag/src/embedding-providers/model-files.ts',
    'packages/resources/src/ard/manifest.ts',
    'packages/utils/src/io/process/primitives.ts',
  ],
  projectRootSearch: [
    'packages/claude-marketplace/src/marketplace-defaults.ts',
    'packages/utils/src/io/fs/project-utils.ts',
  ],
  webCheck: [
    'packages/resources/src/external-link-validator.ts',
  ],
  webContent: [
    'packages/agent-skills/src/skill-source/sources/url-source.ts',
    'packages/resources/src/link-auth-content-fetch.ts',
  ],
  serviceApi: [
    'packages/claude-marketplace/src/org/org-api-client.ts',
  ],
  embeddings: [
    'packages/rag/src/embedding-providers/openai-request.ts',
  ],
  modelDownload: [
    'packages/rag/src/embedding-providers/onnx-utils.ts',
  ],
};
