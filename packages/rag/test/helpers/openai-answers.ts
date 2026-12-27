/** What the suites of the embedding request share: vectors as the service sends them, and the waits it made. */

import { expect, vi } from 'vitest';

import type { OpenAIEmbeddingProvider } from '../../src/embedding-providers/openai-embedding-provider.js';

/** Each wait asked of {@link recordingTimers}, in milliseconds. */
export const recordedWaits: number[] = [];

/** `node:timers/promises` that records a wait and returns at once. */
export function recordingTimers(): { setTimeout: (ms: number) => Promise<void>; default: unknown } {
  const setTimeout = async (ms: number): Promise<void> => {
    recordedWaits.push(ms);
    await Promise.resolve();
  };
  return { setTimeout, default: { setTimeout } };
}

/** 32-bit floats as the service sends them. */
export const encoded = (...numbers: number[]): string => {
  const bytes = Buffer.alloc(numbers.length * 4);
  for (const [at, number] of numbers.entries()) bytes.writeFloatLE(number, at * 4);
  return bytes.toString('base64');
};

/** No service in the environment, whatever the machine's own says; `vi.unstubAllEnvs` undoes it. */
export function clearOpenAIEnvironment(): void {
  for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID']) vi.stubEnv(name, '');
}

/** The error of an embed that must fail. */
export async function embedFailure(provider: OpenAIEmbeddingProvider): Promise<Error & { code?: string }> {
  return await provider.embed('hello').then(
    () => expect.fail('the embed did not fail'),
    (error: unknown) => error as Error,
  );
}
