/**
 * Run a store-writer child to completion, for the concurrency files that spawn one.
 */

import { type ChildProcess, spawn } from 'node:child_process';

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
    const child = spawn(process.execPath, [writer, directory, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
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
