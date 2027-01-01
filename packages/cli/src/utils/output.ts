/**
 * Output utilities for structured data
 * YAML output on stdout, logs on stderr
 */

import { isBrokenPipeError } from '@vibe-agent-toolkit/utils';
import { STANDARD_ERROR, STANDARD_OUTPUT, writeOutput } from '@vibe-agent-toolkit/utils/process';
import * as yaml from '@vibe-agent-toolkit/utils/yaml';

/**
 * Write `content` to stdout SYNCHRONOUSLY, every byte handed over before it returns.
 *
 * `process.stdout.write` is asynchronous whenever stdout is a PIPE, and every
 * command in this CLI calls `process.exit()` the moment it has written its
 * summary, which does not drain a pending write: everything past the first pipe
 * buffer was silently discarded, with exit code 0. An interactive TTY looked
 * perfect; it only bites the piped consumer this CLI's own docs recommend
 * (`vat command | jq .status`).
 */
export function writeStdoutSync(content: string): void {
  writeOutput(STANDARD_OUTPUT, Buffer.from(content, 'utf8'));
}

/**
 * Run a synchronous write, and let it go when its reader is gone (`... | head -1`): nobody is left to
 * say it to, and the run ends on its own code. Any other failure is thrown.
 *
 * @param write - The write
 * @throws What `write` throws, unless it is a broken pipe
 */
export function unlessReaderGone(write: () => void): void {
  try {
    write();
  } catch (error) {
    if (!isBrokenPipeError(error)) throw error;
  }
}

/**
 * Pass what a supervised child wrote on to this process's stderr. Synchronously: a stream says that
 * its reader is gone in an event of its own, which would end this process before it published.
 *
 * @param bytes - What the child wrote
 * @throws What the write throws, unless the reader is gone
 */
export function passToStderr(bytes: Uint8Array): void {
  unlessReaderGone(() => { writeOutput(STANDARD_ERROR, bytes); });
}

/**
 * The one YAML rendering of a published document — on stdout and in a file
 * artifact alike, so the same data never serializes two ways.
 *
 * @param data - Data to serialize
 * @returns The YAML text, without a document marker
 */
export function renderYamlDocument(data: unknown): string {
  return yaml.stringify(data, { indent: 2, lineWidth: 120, aliasDuplicateObjects: false });
}

/**
 * Write a test-format finding to stderr.
 *
 * Format: `file:line:column: severity: message` — the GCC/ESLint-compact
 * convention, which every editor and CI log scraper already parses.
 *
 * The severity is not decoration. Only `error` findings fail the run, so a
 * reader who cannot see the severity cannot tell which lines of a long report
 * they have to act on. Omitting it made an info-severity note byte-identical in
 * shape to a build-breaking error.
 */
export function writeTestFormatError(
  file: string,
  line: number,
  column: number,
  severity: string,
  message: string
): void {
  process.stderr.write(`${file}:${line}:${column}: ${severity}: ${message}\n`);
}
