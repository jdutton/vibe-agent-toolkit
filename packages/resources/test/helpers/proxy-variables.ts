/** The proxy settings of the machine a test runs on, kept out of tests whose servers are local. */

import { afterEach, beforeEach, vi } from 'vitest';

/** Every variable a proxy setting is read from, each in both the cases it is looked up in. */
const PROXY_VARIABLES: ReadonlySet<string> = new Set(
  ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()]),
);

type ProxySettings = Readonly<Record<string, string>>;

/**
 * Take the machine's own proxy settings away, and set `named` instead. All are cleared before any is
 * set: Windows ignores the case of a name, so clearing `http_proxy` there also clears `HTTP_PROXY`.
 */
export function stubProxySettings(named: ProxySettings = {}): void {
  for (const name of PROXY_VARIABLES) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(named)) vi.stubEnv(name, value);
}

/** The environment for a child process whose only proxy settings are `named`. */
export function childProxyEnvironment(named: ProxySettings): NodeJS.ProcessEnv {
  const others = Object.entries(process.env).filter(([name]) => !PROXY_VARIABLES.has(name.toUpperCase()));
  return { ...Object.fromEntries(others), ...named };
}

/** Run each test of the file, or of the `describe`, with no proxy settings; it may stub its own. */
export function useNoProxySettings(): void {
  beforeEach(() => {
    stubProxySettings();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
