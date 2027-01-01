/**
 * This process's stdout, stderr and exit, spied for each test of the file that asks, so a writer
 * that publishes and then ends the process can be read instead.
 */

import { afterEach, beforeEach, type MockInstance, vi } from 'vitest';

/** The spies of the test that is running. */
interface ProcessSpies {
  stdout: MockInstance<typeof process.stdout.write>;
  stderr: MockInstance<typeof process.stderr.write>;
  exit: MockInstance<typeof process.exit>;
}

/**
 * Spy before each test of this file, and restore every mock after it.
 *
 * @returns The running test's spies; a write is taken and an exit returns
 */
export function useProcessSpies(): ProcessSpies {
  const spies = {} as ProcessSpies;
  beforeEach(() => {
    spies.stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    spies.stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    spies.exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  return spies;
}

/** @returns Everything written through `spy`, as one string; read before the spies restore */
export function writtenTo(spy: MockInstance<typeof process.stdout.write>): string {
  return spy.mock.calls.map((call) => String(call[0])).join('');
}
