/**
 * Shared utilities for CLI commands
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';

import type { CompileResult } from '../compiler/types.js';

/**
 * Generic result type for CLI operations
 */
interface OperationResult {
  sourcePath: string;
  success: boolean;
  error?: string;
}

/**
 * Print operation summary (generic)
 *
 * @param results - Operation results
 * @param operationName - Name of the operation (e.g., "Recompiled", "Generated")
 */
export function printOperationSummary(results: OperationResult[], operationName: string): void {
  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.filter((r) => !r.success).length;

  console.log(`  ${operationName}: ${successCount} succeeded, ${failureCount} failed`);

  if (failureCount > 0) {
    const failures = results.filter((r) => !r.success);
    for (const failure of failures) {
      console.error(`  Error: ${failure.sourcePath}: ${failure.error ?? 'Unknown error'}`);
    }
  }
}

/**
 * Print compilation summary
 *
 * @param results - Compilation results
 */
export function printCompilationSummary(results: CompileResult[]): void {
  printOperationSummary(results, 'Recompiled');
}

/**
 * Exit with appropriate code based on results
 *
 * @param results - Operation results
 */
export function exitWithResults(results: OperationResult[]): never {
  const failureCount = results.filter((r) => !r.success).length;
  process.exit(failureCount > 0 ? ExitCode.FINDINGS : ExitCode.OK);
}
