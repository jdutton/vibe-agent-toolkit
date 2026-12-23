### Breaking

- **`resources.linkAuth.cache` is removed; delete it from your config.** Fetched content is no longer
  cached, so `ttlMinutes` had nothing left to set. A config that still has it loads with a warning, as
  does any other unknown key directly under `linkAuth`, which was accepted in silence.
- **`ProjectConfigSchema.parse` and the published `project-config.json` refuse an unknown key directly
  under `linkAuth`**, the removed `cache` included. To drop the key with a warning instead, use
  `parseConfigFile` or `parseConfigAllowingUnknownKeys` (`@vibe-agent-toolkit/resources`).
- **`ContentCache` (`@vibe-agent-toolkit/resources`) is removed** (library only), with no replacement:
  keep the bytes `fetchAuthenticated` returns if you need them again.
- **`fetchAuthenticated` takes only `deps` and `signal`** (library only). `cache`, `forceRefresh`,
  `fetchImpl` and `transportOptions` are removed, and so is `cached` on the result: every call makes a
  request. In a test, use a local server or mock `@vibe-agent-toolkit/utils/net`.
- **`fetchAuthenticated` throws `NetError` (`@vibe-agent-toolkit/utils/net`) for every network failure**
  (library only). Switch on `code`, not on `TypeError`, `AbortError` or `TimeoutError`: your own
  `signal` now gives `NET_ABORTED`.
- **`fetchAuthenticated` throws where it used to return** (library only): more than 5 redirects
  (`NET_REDIRECT`; it returned the last 3xx), a body over 100 MiB (`NET_TOO_LARGE`), and a successful
  answer whose body is sent encoded, such as gzip, although it was asked for plain (`NET_ENCODED`).
- **`fetchAuthenticated` gives up on a slow server** (library only): after 10 seconds to connect or 15
  seconds for the headers, on each request, and after 30 seconds with no data or 300 seconds in all for
  the body. It throws `NET_TIMEOUT`, or `NET_PROXY` when it was a proxy that could not be connected to.
- **`fetchAuthenticated` uses the proxy your environment names** (library only): `HTTP_PROXY`,
  `HTTPS_PROXY` or `ALL_PROXY`. To reach a host directly, list it in `NO_PROXY`.
- **`fetchAuthenticated`'s `bytes` can be `null`** (library only): the body was encoded and the status
  was not 2xx, so it was not read. Check for `null` before you use it.
- **`vat resources validate --check-external-urls` reports a server that never answers as
  `EXTERNAL_URL_TIMEOUT`**, not `EXTERNAL_URL_ERROR`. Check any `severity` or `allow` you set for either.
- **A login in a link's URL is sent only to a server that asks for Basic.** A Digest-only link is now
  reported `EXTERNAL_URL_DEAD`; allow it under `validation.allow`.

### Changed

- **Links with a `linkAuth` provider now use the proxy your environment names** (`HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`), as other links already did. To reach a host directly, list it
  in `NO_PROXY`.
- **Links with a `linkAuth` provider get 15 seconds for each request**, not 15 seconds for all
  redirects and waits together, and more than 5 redirects is an `EXTERNAL_URL_ERROR`. They now send
  VAT's user agent instead of Node's, unless the provider's headers set one.
- **A `Retry-After` of more than 60 seconds is not waited for:** the link is reported as a 429, which is
  not cached. A shorter one is honoured, given as seconds or as a date, and the shortest wait is 250
  milliseconds.
- **External-link messages have new wording**, such as `TLS failed (CERT_HAS_EXPIRED)`. Match on the
  code, not the text.
- **`@vibe-agent-toolkit/utils` now depends on `proxy-agent`**, so every package that uses it installs it.
- **More answers are asked again on the next run instead of being kept for 24 hours:** 401, 408 and every
  5xx except 501. A 403 for a plain `http:` link behind an HTTP proxy is not kept either.
- **Links that differ only in the `#fragment` are requested once**, and each still gets its own finding.
- **A PAC file's script is given only the scheme, host and port of an `https:` link**, never its path or
  query. A rule that matches on an https path no longer applies: match on the host. Plain `http:` links
  are still given whole.
- **A stored answer dated in the future counts as expired.**
- **A `linkAuth` provider that sets a `Host` header is refused:** its links are `EXTERNAL_URL_ERROR`.
- **A `--no-cache` run that ends in a timeout or a 429 keeps the link's old answer.** Run it again.
- **After upgrading, a link the old checker wrongly called dead can keep that answer for up to a day.**
  Run once with `--no-cache`.
- **`/docs` and `/docs/` no longer share a stored answer**, since a server can treat them differently. For
  up to a day after upgrading, a dead `/docs` can still pass on the stored answer for `/docs/`: run once
  with `--no-cache`.
- **A dead link's message says its status**, such as `HTTP 404`, not `Link status: dead`.

### Added

- **`@vibe-agent-toolkit/utils/net`: `fetch` and `NetError`**, an HTTP request with stated limits, proxy
  support and errors that never hold a URL, header or login.
- **`@vibe-agent-toolkit/utils/testing`: `selfSignedCert`**, a key and certificate for a local
  `https` test server, made in memory.

### Fixed

- **A `linkAuth` link could get the answer to another login.** Links that providers rewrite to one URL
  shared an answer whatever headers they sent, and a stored one outlived a change of token. They now share
  it only when the headers are the same too, so the first run after upgrading asks for each again.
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
- **The remedies shown for `EXTERNAL_URL_*` findings no longer name a timeout setting that does not
  exist**, and say what to do for each status.
