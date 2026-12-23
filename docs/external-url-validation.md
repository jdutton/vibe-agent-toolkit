# External URL Validation

`vat resources validate --check-external-urls` requests every `http(s)://` link in your resources
and reports the ones that do not work. It is off by default, because it needs the network and can
be slow.

## Usage

```bash
# Check external links as well as local ones
vat resources validate docs/ --check-external-urls

# Ask every link again instead of using stored answers
vat resources validate docs/ --check-external-urls --no-cache
```

It checks links in the text of your resources, and URLs in frontmatter fields whose schema declares a
[URI format](guides/collection-validation.md#frontmatter-link-validation). A URL that appears many
times is requested once and reported at every place it appears, and so are links that differ only in
the `#fragment`. A `//host/path` link is checked over
https.

A finding looks like this in the report:

```yaml
- code: EXTERNAL_URL_ERROR
  severity: warning
  link: http://127.0.0.1:1/other
  line: 5
  message: "External URL failed: connect ECONNREFUSED 127.0.0.1:1"
  location: docs/a.md
```

## Findings

| Code | Meaning |
|------|---------|
| [`EXTERNAL_URL_DEAD`](validation-codes.md#external_url_dead) | A server answered, and its status does not count as a working link. |
| [`EXTERNAL_URL_TIMEOUT`](validation-codes.md#external_url_timeout) | No connection or no answer in the time allowed. |
| [`EXTERNAL_URL_ERROR`](validation-codes.md#external_url_error) | No usable answer for another reason: DNS, a refused connection, TLS, a proxy, a bad redirect, or a URL that cannot be parsed. |

All three are warnings by default, so they do not change the exit code: a failed request can be the
fault of the network you run on. Links to a host that `resources.linkAuth` claims are requested with
that provider's login and can also report the
[`LINK_AUTH_*` codes](validation-codes.md#authenticated-external-link-codes).

## Configuration

There is no setting that turns the check on: pass the flag. Use `resources.validation` to change
what a finding does:

```yaml
resources:
  validation:
    severity:
      EXTERNAL_URL_DEAD: error        # fail the run on a dead link, or on a rate limit (429)
      EXTERNAL_URL_TIMEOUT: ignore    # never report a slow host
    allow:
      EXTERNAL_URL_ERROR:
        - paths: ["http://intranet.example/**"]   # matched against the link or the file
          reason: "only reachable on the office network"
```

An allowed or ignored link is still requested. It is only left out of the findings.

A run without `--check-external-urls` makes no such finding, so there the `allow` entry above is
reported as [`ALLOW_UNUSED`](validation-codes.md#allow_unused), a warning. Set
`severity.ALLOW_UNUSED` to `ignore` if that is in your way, which hides every other unused entry too.

⚠️ The collection settings `validation.checkUrlLinks` and `validation.externalUrls` (`enabled`,
`timeout`, `retryOn429`, `ignorePatterns`) are accepted, but nothing reads them. The limits below are
fixed.

## How a link is checked

1. VAT sends `HEAD`. A 200 means the link works.
2. After anything else it sends `GET`, and that answer decides, because many servers refuse `HEAD`.
   The body is not read.

| Topic | What happens |
|-------|--------------|
| Working | 200, 206, 301, 302, 307 and 308. Every other status is dead, including 201, 204, 300, 303 and 304. A redirect to a sign-in page that answers 200 counts as working, so a private page can pass without being seen. |
| Redirects | Up to 8 are followed. One more is an `EXTERNAL_URL_ERROR`, and so is a redirect to something that is not an http or https URL. A 3xx with no `Location` is judged by its status, and so is one whose `Location` is the full URL just requested: a 302 to itself counts as working. When a relative `Location` leads back to the same URL, it is followed until the limit, so it is an error. |
| Time limits | 10 seconds to connect, then 15 seconds for the headers. Both apply to each request, so to each redirect. A server that never answers costs two waits, one for `HEAD` and one for `GET`: about 30 seconds. |
| 429 | The `GET` is sent again up to twice, after the time `Retry-After` gives (seconds or a date), or after 60 seconds when it gives none. The shortest wait is 250 milliseconds, even for `Retry-After: 0` or a date that has passed. If it asks for more than 60 seconds, the 429 is the answer. |
| The URL | Requested as it is written, without its `#fragment`. |
| A login in the URL | Sent only after the server answers 401 asking for Basic, and only to that scheme, host and port. Digest is not supported. |
| TLS | Node's own checks. VAT has no setting that turns checks off; `NODE_TLS_REJECT_UNAUTHORIZED` still applies. For a private certificate authority, set `NODE_EXTRA_CA_CERTS`. |
| User agent | VAT's own, which names VAT and links to its repository. A `linkAuth` provider's headers can replace it. |
| Number at once | No limit: all links not in the cache are requested together. |

Links with a `linkAuth` provider differ in five ways:

- Only `GET` is sent, whatever the provider's `check.method` says.
- The provider's `check.aliveStatus` says which statuses count as working, not the list above.
- At most 5 redirects are followed.
- A 429 with no `Retry-After` is the answer.
- The provider's headers are dropped when a redirect leaves the first URL's scheme, host or port.

A provider cannot set the `Host` header: its links are not requested, and each is an
`EXTERNAL_URL_ERROR`.

## Proxies

Every request uses the proxy your environment names: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
`NO_PROXY`. HTTP, HTTPS, SOCKS and PAC proxies work.

For an `https:` link, a proxy that fails or refuses is an `EXTERNAL_URL_ERROR` whose message starts
with `proxy failed`. It says nothing about the link and is not cached.

⚠️ **Known gap: a plain `http:` link behind a proxy.** The proxy answers in the server's place, so a
403 or 502 of the proxy's own looks like the server's. The link is reported as `EXTERNAL_URL_DEAD`, but
neither answer is cached. Only a 407, or a proxy that cannot be reached, is recognised as the proxy's.
Link to `https:`, or list the host in `NO_PROXY`. The same goes for a proxy that a PAC file names. A login
written in the PAC file's own answer is not sent for a plain `http:` link, so a proxy that needs one
answers 407, which is reported as `proxy failed`.

A PAC file's script is given only the scheme, host and port of an `https:` link, so a rule in it that
matches on an https path or query never applies. A plain `http:` link is given whole, without its
`#fragment` or login.

⚠️ With `DEBUG=*`, or a `DEBUG` that names them, the proxy libraries print the proxy setting, password
included, and the full URL of every plain `http:` link. Do not share that output, and do not set it in CI.

## Cache

Answers are kept for 24 hours, working and dead alike, in
`<tmpdir>/.vat-link-cache/external-links.json`. All projects on the machine share the file. Answers
for `linkAuth` links are in `auth-<user>/external-links.json` beside it. The cache is never under
`VAT_CACHE_DIR`, so a saved CI cache does not carry old answers.

These are never kept, so the next run asks again:

- no answer: a timeout, or a DNS, connection, TLS, proxy or redirect failure
- a 401, 408 or 429
- any 5xx except 501
- a 403 that says you are rate limited: one with `Retry-After`, or with a header such as
  `x-ratelimit-remaining` at 0
- a 403 for a plain `http:` link that went through an HTTP proxy, which may be the proxy's own

All but the first are still reported by their status. Every other answer is kept, such as a 404, a 410,
a 501 or any other 403.

An entry holds a status and a time, under a hash of the request: the URL and, for a `linkAuth` link, the
headers its provider sends. Neither is stored itself. Two URLs that differ only in the fragment share an
entry. `/docs` and `/docs/` do not. Two `linkAuth` links share one only when their headers are the same
too, so a new token asks again. Runs at the same time share the
file: if two write it at once, each puts its own results back the next time it stores one. An entry
dated in the future, as after a clock change, counts as expired.

To ask again sooner:

- `--no-cache` ignores stored answers for the run and stores the new ones for later runs. Other stored
  answers stay, and so does the old answer of a link whose new one is never kept. It turns off
  **every** VAT disk cache, so the run also parses every file again.
- `vat cache clear` deletes all of VAT's caches, this one included.

## Troubleshooting

**Every link fails.** The machine cannot reach the network, or needs a proxy. Try
`curl -I https://example.com`, and set `HTTPS_PROXY` if your network needs it.

**A link works in the browser but is reported dead.** Some sites refuse automated requests. Add the
link under `validation.allow`.

**A fixed link is still reported.** The dead answer is cached for up to 24 hours. Run once with
`--no-cache`. If that run ends in a timeout or a 429 for the link, the old answer stays: run it again.

**A link's answer is wrong after an upgrade.** An answer an older version stored is used for up to a day,
and older versions kept one answer for `/docs` and `/docs/`. So a working link can still be reported, and
a dead `/docs` can pass on the answer for `/docs/`. Run once with `--no-cache`.

**The run takes minutes.** A 429 with no `Retry-After` waits 60 seconds before each of two retries. A
server that never answers takes about 30 seconds.

## Related documentation

- [Validation codes](validation-codes.md#external-url-codes)
- [Resources package](../packages/resources/README.md)
- [linkAuth engine](contributing/vat-linkauth-contributing.md), for work on VAT itself
