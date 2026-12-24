/**
 * `IO_FILES` held to the scan of every shipping file. The rule `io/only-in-io-files` judges the file ESLint
 * is on; this judges what no single file shows (a row for a file that is gone, two rows for one file) and
 * what ESLint is not asked or can be told to ignore: the bins, and a file with a comment that turns the
 * rule off.
 *
 * Nothing here compares the list with what it held before, so a row added to it passes: review judges
 * its reason.
 */

import type { IoFile } from './io-set.cjs';
import { ioFileFindings } from './only-in-io-files.cjs';
import type { Use } from './scan-file.cjs';

/** What {@link ioFilesFindings} compares. */
export interface IoFilesInputs {
  /** Every file scanned, repo-relative. */
  readonly scanned: Iterable<string>;
  /** Every use in them (`scanSources`). */
  readonly uses: readonly Use[];
  readonly ioFiles: readonly IoFile[];
}

/** What is wrong with the row itself, whatever its file does. */
function rowFindings({ file, uses, reason }: IoFile, index: number, ioFiles: readonly IoFile[], scanned: ReadonlySet<string>): string[] {
  const findings: string[] = [];
  if (!scanned.has(file)) findings.push(`IO_FILES: '${file}' is not a file the scan reads; name the file it became, or delete the row`);
  if (ioFiles.findIndex((row) => row.file === file) !== index) findings.push(`IO_FILES: '${file}' has more than one row; keep one`);
  if (uses.length === 0) findings.push(`IO_FILES: the row of '${file}' names no use; delete it`);
  if (reason.trim() === '') findings.push(`IO_FILES: the row of '${file}' gives no reason; say why it cannot use the io module`);
  return findings;
}

/**
 * Where `IO_FILES` and the uses disagree.
 *
 * @returns One finding per disagreement, each naming the file, the use and the fix; empty when they agree
 */
export function ioFilesFindings(inputs: IoFilesInputs): string[] {
  const { uses, ioFiles } = inputs;
  if (uses.length === 0) return ['io-boundary: the scan found no use, so nothing was checked; pass the scan of the real sources'];
  const scanned = new Set(inputs.scanned);
  const byFile = Map.groupBy(uses, ({ file }) => file);
  return [
    ...ioFiles.flatMap((row, index) => rowFindings(row, index, ioFiles, scanned)),
    ...[...scanned].flatMap((file) => ioFileFindings(file, byFile.get(file) ?? [], ioFiles)
      .map(({ line, message }) => `${file}:${String(line)}: ${message}`)),
  ];
}
