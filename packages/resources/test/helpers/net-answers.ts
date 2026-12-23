/** What a test's stand-in for the network's `fetch` answers. */

import type { NetErrorCode, NetResponse } from '@vibe-agent-toolkit/utils/net';
import { vi } from 'vitest';

/**
 * `utils/net` for `vi.mock`: its one network call replaced by a stub that answers nothing until told
 * to, and everything else real, its error type among it.
 */
export async function netWithStubbedFetch(importOriginal: () => Promise<unknown>): Promise<Record<string, unknown>> {
  return { ...((await importOriginal()) as Record<string, unknown>), fetch: vi.fn() };
}

/** An answer from the server itself, whose body was not asked for. Header names are in lower case, as `fetch` gives them. */
export function netAnswer(status: number, headers: Readonly<Record<string, string>> = {}): NetResponse {
  return { status, headers, forwarded: false, body: null };
}

/** Every failure `fetch` can throw: a record, so a new one does not compile until it is listed. */
export const NET_ERROR_CODES = Object.keys({
  NET_ABORTED: true,
  NET_BAD_URL: true,
  NET_ENCODED: true,
  NET_FAILED: true,
  NET_PROXY: true,
  NET_REDIRECT: true,
  NET_TIMEOUT: true,
  NET_TLS: true,
  NET_TOO_LARGE: true,
} satisfies Record<NetErrorCode, true>) as NetErrorCode[];
