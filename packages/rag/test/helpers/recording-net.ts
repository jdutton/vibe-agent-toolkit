import type * as Net from '@vibe-agent-toolkit/utils/net';

/** One call of `fetch`, as the code under test made it. */
export interface MadeRequest {
  readonly purpose: string;
  readonly url: string;
  readonly request: Net.NetRequest;
}

/**
 * The network module with a `fetch` that records each call, then makes the request `sent` turns it into:
 * to a test's own server, or with a shorter limit.
 *
 * @param actual - The module itself
 * @param made - Every call is added to it
 * @param sent - What to ask instead; what it throws is the call's failure
 */
export function recordingNet(actual: typeof Net, made: MadeRequest[], sent: (url: string, request: Net.NetRequest) => { url: string; request: Net.NetRequest }): typeof Net {
  return {
    ...actual,
    fetch: async (purpose, url, request) => {
      made.push({ purpose, url, request });
      const asked = sent(url, request);
      return await actual.fetch(purpose, asked.url, asked.request);
    },
  };
}
