### Breaking

- **`@vibe-agent-toolkit/utils`: `installWorkCounterDump` is now `installExitDumps`** (library
  only). It also installs the io timing dump.

### Added

- **`VAT_IO_TIMING=<directory>` writes how long VAT's file, process and git operations took**, one
  file per process, for `vat-lab perf breakdown`. Unset, nothing is timed. `IO_TIMING_ENV` on
  `@vibe-agent-toolkit/utils/io` is its name.
- **`@vibe-agent-toolkit/utils/testing`: `EMPTY_WORKER_IO` and `workerIoText`**, the io a hand-written
  parse worker replies with, and `__timeIoForTest` and `__workerIoTimedForTest`, which say what a real
  one timed.
