### Breaking

- **`@vibe-agent-toolkit/utils`: `installWorkCounterDump` is now `installExitDumps`** (library
  only). It also installs the io timing dump.

### Added

- **`VAT_IO_TIMING=<directory>` writes how long VAT's file, process and git operations took**, one
  file per process, for `vat-lab perf breakdown`. Unset, nothing is timed.
