import { defineConfig } from 'vitest/config';

import { SYSTEM_TEST_GLOBS } from './packages/dev-tools/src/test-tier-budget-allowlist.js';
import { createSystemTestConfig, rootSerialReporters, windowsExcludedCliSystemTests } from './vitest.shared.js';

export default defineConfig({
  test: {
    ...createSystemTestConfig({
      // One list with packages/cli/vitest.system.config.ts — see vitest.shared.ts.
      exclude: windowsExcludedCliSystemTests('packages/cli/'),
    }),
    // Monorepo-wide include (not package-relative) — this file backs `test:watch`,
    // `validate-links`, and other uncached full-repo commands; see vitest-test-caching-design.
    include: SYSTEM_TEST_GLOBS.map((glob) => `packages/*/${glob}`),
    // One file at a time, by construction: this config is the per-file duration
    // ratchet's judge, and a duration is only a measurement when nothing else is
    // running — see `rootSerialReporters` in vitest.shared.ts.
    fileParallelism: false,
    reporters: rootSerialReporters([['default', { summary: false }]]),
  },
});
