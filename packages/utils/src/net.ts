/**
 * @vibe-agent-toolkit/utils/net
 *
 * The one way VAT makes an HTTP request. Its own entry because it is the only one that reaches
 * `proxy-agent`, which is loaded, as `node:http`, `node:https` and `node:tls` are, by the first request
 * and not by importing this. What an API key looks
 * like, and an answer without it, are here for whoever sends one.
 */

export { fetch, type NetReadRequest, type NetRequest, type NetResponse } from './io/net/primitives.js';
export { isKeyText, withoutKey } from './api-key.js';
export { NetError, type NetErrorCode, NO_REQUEST_MADE, retryAfterMs } from './io/net/policy.js';
