### Fixed

- **A request through a proxy could fail with `ECONNRESET` before anything was sent**, at random, on Node 22.24.0,
  24.24.0, 26.15.0 and later. It affected every VAT request that uses an HTTP, HTTPS or SOCKS proxy or a PAC file, such
  as `vat claude org` and external link checks. Fixed; no action needed.
- **A connection the other side closed is reported with Node's reason**, such as
  `ECONNRESET api.anthropic.com:443 (socket hang up)`.
