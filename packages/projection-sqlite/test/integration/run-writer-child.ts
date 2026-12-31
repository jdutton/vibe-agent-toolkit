/**
 * Run a store-writer child to completion, for the concurrency files that spawn one.
 */

import { type ChildProcess, spawn } from 'node:child_process';

import { expect } from 'vitest';

/** How a writer child ended. */
export interface WriterChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

/**
 * Run the writer script with `args` after the shared directory, to completion.
 *
 * @param writer - The writer script's path
 * @param directory - The store directory the writers share
 * @param args - The script's arguments after `<directory>`
 * @param running - The caller's live children, which its teardown kills; this adds the child and removes it on exit
 * @returns Its exit code, the signal that ended it, and anything it wrote to stderr
 */
export function runWriterChild(writer: string, directory: string, args: readonly string[], running: Set<ChildProcess>): Promise<WriterChildResult> {
  return new Promise((resolve, reject) => {
    // Node 22 warns that node:sqlite is experimental: silenced, so stderr holds only what the writer said.
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', writer, directory, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    running.add(child);
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      running.delete(child);
      resolve({ code, signal, stderr });
    });
  });
}

/**
 * Require that a writer child killed itself, rather than finishing or failing.
 *
 * POSIX reports the signal. Windows has none: SIGKILL is TerminateProcess, so the child ends with
 * exit code 1 and signal null. An uncaught throw also exits 1 but writes stderr, so it must be empty.
 *
 * @param result - How the child ended
 */
export function expectKilled(result: WriterChildResult): void {
  if (process.platform === 'win32') {
    expect(result.code, `the writer was not killed: ${result.stderr}`).toBe(1);
    expect(result.stderr).toBe('');
  } else {
    expect(result.signal, `the writer was not killed: ${result.stderr}`).toBe('SIGKILL');
  }
}
