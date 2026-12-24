### Changed

- **`vat validate` takes less time after an edit in a large repository, and a run that sends no network request no longer loads TLS.**
  If you set `NODE_EXTRA_CA_CERTS` and pass `--cwd`, use an absolute path: a relative one is now looked for
  in the `--cwd` directory, and external links then fail with a TLS error.
