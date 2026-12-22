import { vi } from 'vitest';

/**
 * Make `process.cwd()` throw as Node does when the current directory was deleted, until the suite's
 * `vi.restoreAllMocks()`.
 *
 * @returns The error it throws
 */
export function goneCurrentDirectory(): Error {
  const error = Object.assign(new Error('ENOENT: process.cwd failed with error no such file or directory, uv_cwd'), {
    code: 'ENOENT',
    syscall: 'uv_cwd',
  });
  vi.spyOn(process, 'cwd').mockImplementation(() => {
    throw error;
  });
  return error;
}

/** What `run` throws, itself, so a test can hold it to one error object; `undefined` when it returns. */
export function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error: unknown) {
    return error;
  }
  return undefined;
}
