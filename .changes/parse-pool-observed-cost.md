### Changed

- **A cold run chooses how many parse threads to start from what its own parses cost, and can add
  more as it goes on.** The bound is unchanged: at most four, one fewer than the cores, and no more
  than memory allows. Rows, findings and their order are the same at any number of threads, except
  that a document needing close to the 30 second parse limit can be refused when more threads share
  the processor. No action needed; `VAT_PARSE_POOL_SIZE` still names the number outright.
