### Changed

- **`vat claude org` uses the proxy your environment names** (`HTTPS_PROXY`, `ALL_PROXY`), where it connected
  directly. The proxy sees only the host. To connect directly, list `api.anthropic.com` in `NO_PROXY`.
- **`vat claude org` tries a read or a delete up to three times** when it is rate limited (429), answered 502, 503 or
  504, or cut off. An upload is sent once.
- **A failed upload or delete says what is known**: nothing was sent, it may have been applied, or the API accepted
  it and its answer was lost. After a server error (5xx, 503 included) it may have been applied: look before you
  repeat an upload.
- **`vat claude org skills install --from-npm`: each entry of `errors` has `unconfirmed`**, true when that skill may
  have been published all the same. Check before you upload it again.
- **`vat claude org skills delete --all` goes on after a version that fails**, where it stopped. It lists
  `deletedVersions`, `failedVersions` (still there) and `unconfirmedVersions` (the answer was lost); `unconfirmed` is
  true when the skill itself may be gone.
- **`vat claude org` stops reading an answer over 16 MiB, or one that takes more than five minutes.**
- **`vat claude org` requests carry VAT's user agent**, and each uses its own connection.

### Added

- **`@vibe-agent-toolkit/claude-marketplace`: failed calls of `OrgApiClient` reject with `ApiRequestError` or
  `ApiTransportError`** (library only). `outcome` (`not-sent`, `refused`, `unknown` or `accepted`) says what a failed
  write may have done, over all its attempts, and `attemptMayHaveActed` reads it. `apiIdSegment` puts an id in a path.
- **`fetch` (`@vibe-agent-toolkit/utils/net`) sends `POST` and `DELETE`**, once each: neither is repeated, and a
  redirect is the answer. `NetError` has `contentSent` and `status`, both required where you make one
  (`NO_REQUEST_MADE`). The type `NetReadRequest` is a `HEAD` or `GET`; `retryAfterMs` reads a `Retry-After`.
- **`@vibe-agent-toolkit/utils/testing`: `impersonateHost`**, a local server a client takes for a named host, and
  `selfSignedCert` takes a host name to certify too.

### Security

- **`vat claude org` no longer prints your API key when a server repeats it in its answer**, nor terminal control
  characters a server puts in an error message.
- **`vat claude org skills install` refuses a file that is replaced by a link or a pipe while it runs**, and takes the
  skill's name from the same bytes it uploads.

### Fixed

- **`vat claude org` refuses an empty id, `.` or `..`** (`USAGE_INVALID`), for users, workspaces, skills and versions.
  They addressed something else than you named: `skills versions delete <id> ..` asked to delete the skill itself.
- **`vat claude org` accepts an API key with spaces or a line break around it**, and says so when a key is malformed
  (`USAGE_INVALID`).
