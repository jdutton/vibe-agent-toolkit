### Fixed

- **An `https:` request through a proxy could fail with `ECONNRESET` before anything was sent**, at random, on Node
  22.24.0, 24.24.0, 26.15.0 and later. It affected `vat claude org` and external link checks through an HTTP, HTTPS or
  SOCKS proxy or a PAC file. Fixed; no action needed.
- **A connection the other side closed is reported with Node's reason**, such as
  `ECONNRESET api.anthropic.com:443 (socket hang up)`.
