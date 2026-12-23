/**
 * The limits on the requests links make, each stated once: a link check and `fetchAuthenticated`
 * must not give up on the same document at different times.
 */

/** The time allowed to connect, a proxy's tunnel and TLS included. */
export const CONNECT_TIMEOUT_MS = 10_000;

/** The time a server gets to answer each request of a validation run or of `fetchAuthenticated`. */
export const RESPONSE_TIMEOUT_MS = 15_000;

/** How often a 429 is asked again. */
export const RETRIES = 2;

/** Redirects followed with a provider's login; one more is a failure. */
export const MAX_AUTHENTICATED_REDIRECTS = 5;
