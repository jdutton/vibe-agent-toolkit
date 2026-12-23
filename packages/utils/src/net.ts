/**
 * @vibe-agent-toolkit/utils/net
 *
 * The one way VAT makes an HTTP request. Its own entry because it is the only one that reaches
 * `proxy-agent`, which is loaded by the first request and not by importing this.
 */

export { fetch, type NetReadRequest, type NetRequest, type NetResponse } from './io/net/primitives.js';
export { NetError, type NetErrorCode, NO_REQUEST_MADE, retryAfterMs } from './io/net/policy.js';
