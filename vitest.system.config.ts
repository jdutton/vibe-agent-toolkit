import { defineConfig } from 'vitest/config';

import { SYSTEM_TEST_GLOBS } from './packages/dev-tools/src/test-tier-budget-allowlist.js';
import { createSystemTestConfig, rootSerialTier, windowsExcludedCliSystemTests } from './vitest.shared.js';

export default defineConfig({
  test: {
    ...createSystemTestConfig({
      // One list with packages/cli/vitest.system.config.ts — see vitest.shared.ts.
      exclude: windowsExcludedCliSystemTests('packages/cli/'),
    }),
    // Monorepo-wide include (not package-relative) — this file backs `test:watch`,
    // `validate-links`, and other uncached full-repo commands; see vitest-test-caching-design.
    // This config is the per-file duration ratchet's judge: see `rootSerialReporters`.
    ...rootSerialTier(SYSTEM_TEST_GLOBS, [['default', { summary: false }]]),
  },
});
