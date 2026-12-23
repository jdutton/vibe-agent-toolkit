/** The proxy settings of the machine a test runs on, kept out of tests whose servers are local. */

import { afterEach, beforeEach, vi } from 'vitest';

/** Every variable a proxy setting is read from. */
export const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [
  name,
  name.toLowerCase(),
  `npm_config_${name.toLowerCase()}`,
]);

/** Run each test of the file, or of the `describe`, with no proxy settings; it may stub its own. */
export function useNoProxySettings(): void {
  beforeEach(() => {
    for (const name of PROXY_VARIABLES) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
