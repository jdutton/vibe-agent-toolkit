/**
 * One link check, reduced to what it did: its answer, its failure, the waits before its retries and
 * whether it stored the answer. Shared by the suite and by the child process it starts for a check
 * that can end the process it runs in.
 */

import { ExternalLinkValidator, type LinkValidationResult } from '../../src/external-link-validator.js';

/** What to check, as plain data: it crosses to the child process as JSON. */
export interface ProbeRequest {
  readonly url: string;
  readonly cacheDir: string;
  readonly timeoutMs: number;
}

export type ProbeOutcome =
  | { readonly outcome: 'answered'; readonly result: LinkValidationResult; readonly cached: boolean; readonly waitsMs: number[] }
  | { readonly outcome: 'rejected' | 'crashed'; readonly message: string; readonly waitsMs: number[] }
  | { readonly outcome: 'never settled'; readonly waitsMs: number[] };

/** How long a check gives a connection to open, on markdown-link-check and now. */
const CONNECT_LIMIT_MS = 10_000;

/**
 * Until `restore`, record every wait before a retry and end it at once, so a check that would sleep
 * for minutes shows how long it asked for instead. A check starts three kinds of timer, and the two
 * that are not such a wait are known by their length: the limits on connecting and on answering.
 */
export function recordRetryWaits({ timeoutMs }: Pick<ProbeRequest, 'timeoutMs'>): { readonly waitsMs: number[]; readonly restore: () => void } {
  const waitsMs: number[] = [];
  const original = globalThis.setTimeout;
  const recording = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    if (delay === CONNECT_LIMIT_MS || delay === timeoutMs) return original(callback, delay, ...args);
    waitsMs.push(delay ?? 0);
    return original(callback, 0, ...args);
  };
  globalThis.setTimeout = Object.assign(recording, original);
  return {
    waitsMs,
    restore: () => {
      globalThis.setTimeout = original;
    },
  };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Check one link with a fresh validator over an empty cache. */
export async function probeLink(request: ProbeRequest, waitsMs: number[]): Promise<ProbeOutcome> {
  const validator = new ExternalLinkValidator(request.cacheDir, { timeout: request.timeoutMs });
  try {
    const result = await validator.validateLink(request.url);
    const { total } = await validator.getCacheStats();
    return { outcome: 'answered', result, cached: total > 0, waitsMs };
  } catch (error) {
    return { outcome: 'rejected', message: messageOf(error), waitsMs };
  }
}
