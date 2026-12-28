import { defineConfig } from 'vitest/config';

import { INTEGRATION_TEST_GLOBS } from './packages/dev-tools/src/test-tier-budget-allowlist.js';
import { createIntegrationTestConfig, rootSerialTier } from './vitest.shared.js';

export default defineConfig({
  test: {
    ...createIntegrationTestConfig(),
    // Monorepo-wide include (not package-relative) — this file backs the uncached,
    // full-repo `test:integration` path used only via vitest.setup.js consumers
    // outside the turbo-cached scripts (e.g. ad hoc full-repo runs).
    // This config is the per-file duration ratchet's judge: see `rootSerialReporters`.
    ...rootSerialTier(INTEGRATION_TEST_GLOBS, ['default']),
  },
});
