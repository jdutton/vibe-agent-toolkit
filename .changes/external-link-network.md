### Breaking

- **`resources.linkAuth.cache` is removed; delete it from your config.** Fetched content is no longer
  cached, so `ttlMinutes` had nothing left to set. A config that still has it loads with a warning, as
  does any other unknown key directly under `linkAuth`, which was accepted in silence.
- **`ProjectConfigSchema.parse` and the published `project-config.json` refuse an unknown key directly
  under `linkAuth`**, the removed `cache` included. To drop the key with a warning instead, use
  `parseConfigFile` or `parseConfigAllowingUnknownKeys` (`@vibe-agent-toolkit/resources`).
- **`ContentCache` (`@vibe-agent-toolkit/resources`) is removed, and so is `cache` on the `LinkAuthConfig`
  type** (library only), with no replacement: keep the bytes `fetchAuthenticated` returns if you need
  them again.
- **`fetchAuthenticated` takes only `deps` and `signal`, and its result has no `cached`** (library only).
  In a test, use a local server: there is no `fetchImpl` to replace, and a module mock does not reach an
  installed package, so the test would send the real token. `bytes` is `null` when the body was not
  read: it was sent encoded, such as gzip, with a status outside 2xx.
- **`fetchAuthenticated` throws `NetError` (`@vibe-agent-toolkit/utils/net`) for every network failure,
  and now has limits** (library only). Switch on `code`, not on `TypeError` or `AbortError`: your own
  `signal` gives `NET_ABORTED`. New failures are more than 5 redirects (`NET_REDIRECT`), a body over 100
  MiB (`NET_TOO_LARGE`), an encoded body with a 2xx (`NET_ENCODED`), a provider that sets a `Host`,
  `Expect` or `Trailer` header (`NET_FAILED`), and a slow server (`NET_TIMEOUT`): 10 seconds to connect,
  15 for the headers of each request, 30 with no data or 300 in all for the body.
- **`vat resources validate --check-external-urls` reports a server that never answers as
  `EXTERNAL_URL_TIMEOUT`**, not `EXTERNAL_URL_ERROR`. Check any `severity` or `allow` you set for either.
- **A server's request for a Digest login is no longer answered.** A link with a login in its URL that
  needs Digest is now `EXTERNAL_URL_DEAD`: list it under `resources.validation.allow`. A server that asks
  for Basic still gets the login.
- **A `linkAuth` provider that sets a `Host`, `Expect` or `Trailer` header is refused:** its links are
  `EXTERNAL_URL_ERROR`. Remove the header.

### Changed

- **Links with a `linkAuth` provider now use the proxy your environment names** (`HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY`), as other links already did. For a plain `http:` link that proxy can read
  the provider's headers, token included: list the host in `NO_PROXY` to reach it directly.
- **`fetchAuthenticated` uses that proxy too** (library only), and the same `NO_PROXY` advice applies. It
  sends VAT's user agent unless the provider's headers set one, and returns a 429 at once when its
  `Retry-After` is more than 60 seconds.
- **Links with a `linkAuth` provider get 15 seconds for each request**, not 15 seconds for all
  redirects and waits together, and more than 5 redirects is an `EXTERNAL_URL_ERROR`. They now send
  VAT's user agent instead of Node's, unless the provider's headers set one.
- **A `Retry-After` of more than 60 seconds is not waited for:** the link is reported as a 429, which is
  not cached. A shorter one is honoured, given as seconds or as a date.
- **External-link messages have new wording**, such as `HTTP 404` for `Link status: dead`, or
  `TLS failed (CERT_HAS_EXPIRED)`. Match on the code, not the text.
- **A PAC file's script is given only the scheme, host and port of an `https:` link**, never its path or
  query. A rule that matches on an https path no longer applies: match on the host.
- **`ignorePatterns`, `timeout` and `retryOn429`, which the external URL guide described, never had an
  effect.** To silence a link, use `resources.validation.allow`; the time limits and retries are fixed.
- **`@vibe-agent-toolkit/utils` now depends on `proxy-agent`**, so every package that uses it installs it.

### Added

- **`@vibe-agent-toolkit/utils/net`: `fetch` and `NetError`**, an HTTP request with stated limits, proxy
  support and errors that never hold a URL, header or login.
- **`@vibe-agent-toolkit/utils/testing`: `selfSignedCert`**, a key and certificate for a local
  `https` test server, made in memory.

### Fixed

- **A `linkAuth` link could get the answer to another login.** Links that providers rewrite to one URL
  shared an answer whatever headers they sent, and a stored one outlived a change of token.
- **A dead `/docs` could pass on the stored answer for `/docs/`, and the reverse.** Each now has its own.
  Links that differ only in the `#fragment` are requested once.
- **External links are requested as you wrote them.** `%2F`, `%23`, `%3F` and `%26` were decoded first,
  and a URL holding `)` or a space was cut short, so working links were reported dead.
- **One bad link no longer ends the whole external-link check:** a malformed URL (`/100%`,
  `http://[bad`), or a redirect to an `ftp:` or unreadable address. Each now gets its own answer.
- **A link is judged by its status, not its body.** A damaged gzip body made a working link an error, and
  a connection cut mid-body hung the check.
- **A proxy that refuses an `https:` link is `EXTERNAL_URL_ERROR` and is not cached**; it was a dead link
  for 24 hours. Known gap: for a plain `http:` link, a proxy's own 403 or 502 is still reported as
  the server's answer, though neither is kept for the next run. Link to `https:`, or list the host in
  `NO_PROXY`.
- **A bad proxy setting no longer prints the proxy URL, password included, in the finding.** If your
  reports were shared, change that password.
- **Link results are no longer lost from the cache when many links finish at once, or when two runs check
  links at the same time**, so later runs repeat fewer requests.
