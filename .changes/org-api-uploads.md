### Breaking

- **`vat claude org skills delete` fails on a 404 that follows a connection which was never made**: nothing had
  been deleted, and it reported success. If the skill is already gone, there is nothing to do.
- **`ApiTransportError` (`@vibe-agent-toolkit/claude-marketplace`) has `contentSent`, `status`, `repeatable` and
  `outcome`; `bytesSent` and `deadlineExceeded` are removed** (library only). Read `contentSent` (`null` when nothing
  was sent), or `outcome` (`not-sent`, `refused`, `unknown` or `accepted`) to know what a failed write may have done.
- **`ApiRequestError` takes `outcome` as its fourth argument** (library only).
- **`OrgApiClient` no longer takes `httpRequest`** (library only). In a test, use a local server, such as
  `impersonateHost` from `@vibe-agent-toolkit/utils/testing`.

### Changed

- **`vat claude org` uses the proxy your environment names** (`HTTPS_PROXY`, `ALL_PROXY`), where it connected
  directly. The proxy sees only the host. To connect directly, list `api.anthropic.com` in `NO_PROXY`.
- **A failed upload or delete says what is known**: nothing was sent, it may have been applied, or the API accepted
  it and its answer was lost. A server error (5xx) now counts as "may have been applied". The exit code stays 2.
- **`vat claude org skills install --from-npm`: each entry of `errors` has `unconfirmed`**, true when that skill may
  have been published all the same. Check before you upload it again.
- **`vat claude org skills delete --all`: a version whose answer was lost is in the new `unconfirmedVersions`**, not
  in `failedVersions`, and `unconfirmed` is true when the skill itself may be gone.
- **`vat claude org` stops reading an answer over 16 MiB, or one that takes more than five minutes.**
- **`vat claude org` requests carry VAT's user agent**, and each uses its own connection.

### Added

- **`fetch` (`@vibe-agent-toolkit/utils/net`) sends `POST` and `DELETE`**, once each: neither is repeated, and a
  redirect is the answer. `NetError` has `contentSent` and `status`. The type `NetReadRequest` is a `HEAD` or `GET`.
- **`@vibe-agent-toolkit/utils/testing`: `impersonateHost`**, a local server a client takes for a named host, and
  `selfSignedCert` takes a host name to certify too.

### Security

- **`vat claude org` no longer prints your API key when a server repeats it in an error message.**
- **`vat claude org skills install` and `versions add` refuse a file that was replaced by a link or a pipe after it
  was checked**, and take the skill's name from the same bytes they upload.

### Fixed

- **`vat claude org` refuses an empty id, `.` or `..`** (`USAGE_INVALID`), which addressed something else than you
  named: `skills versions delete <id> ..` asked to delete the skill itself.
