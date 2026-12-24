/**
 * Shared test file helper utilities
 * Used across multiple test files to reduce duplication
 */


import { writeFileSync } from 'node:fs';


import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { type FaultFsSession, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { expect } from 'vitest';

/**
 * Helper to create multiple markdown test files with standard content
 *
 * @param inputDir - Directory to create files in
 * @param fileNames - Array of file names (can include paths like 'docs/guide.md')
 * @param contentTemplate - Optional function to generate content for each file
 */
export function createMultipleMarkdownFiles(
  inputDir: string,
  fileNames: string[],
  contentTemplate?: (fileName: string) => string,
): void {
  for (const file of fileNames) {
    const content = contentTemplate
      ? contentTemplate(file)
      : `# ${file}\n\n## Section\n\nContent for ${file}`;
    const filePath = safePath.join(inputDir, file);
    const dir = safePath.join(filePath, '..');
    mkdirSyncReal(dir, { recursive: true });
    writeFileSync(filePath, content, 'utf-8');
  }
}

/**
 * Helper to verify operation results with expected success/failure counts
 *
 * @param results - Array of operation results with success property
 * @param expectedTotal - Expected total number of results
 * @param expectedSuccessCount - Expected number of successful results
 */
export function verifyOperationResults<T extends { success: boolean }>(
  results: T[],
  expectedTotal: number,
  expectedSuccessCount: number,
): { validResults: T[]; failedResults: T[] } {
  expect(results).toHaveLength(expectedTotal);

  const validResults = results.filter((r) => r.success);
  const failedResults = results.filter((r) => !r.success);

  expect(validResults).toHaveLength(expectedSuccessCount);
  expect(failedResults).toHaveLength(expectedTotal - expectedSuccessCount);

  return { validResults, failedResults };
}

/** Refuse to list `directory`, as a mode would where the user is not root; `restore()` ends it. */
export function refusedListing(within: string, directory: string): FaultFsSession {
  return installFaultFs({ within, faults: [{ op: 'readdir', path: (path) => path === directory, errno: 'EACCES' }] });
}
