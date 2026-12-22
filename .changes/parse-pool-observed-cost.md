### Changed

- **A cold run chooses how many parse threads to start from what its own parses cost, and can add
  more as it goes on.** Rows, findings and their order are the same at any number of threads. No
  action needed; `VAT_PARSE_POOL_SIZE` still names the number outright.
