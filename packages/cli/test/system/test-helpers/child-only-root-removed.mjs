/**
 * Test-only preload (`NODE_OPTIONS=--import "<file: URL>"`): a supervised CHILD finds the root it was
 * handed (`TEST_CHILD_ROOT`) gone: it is removed as the child starts, before any of its own code runs.
 * Retried as `cleanupTestTempDir` retries: Windows can hold a folder for a moment.
 *
 * Acts only in the process whose argv carries `--supervised-by` (the supervised child). VAT's source
 * gains no knob for this.
 */
import { rmSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.argv.includes('--supervised-by')) {
  rmSync(process.env.TEST_CHILD_ROOT, { recursive: true, maxRetries: 5, retryDelay: 100 });
}
