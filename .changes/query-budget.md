### Added

- **`vat resources query --budget <seconds>` bounds a statement that might run away.** The statement
  runs in a child process under `vat resources check`'s supervisor, killed after that many seconds
  without progress; a run killed, or dead of anything else, before it finished is refused as
  `RUN_INCOMPLETE` (exit 2), never published as a partial answer. The bound is opt-in: without
  `--budget`, or with `--budget 0`, `query` runs in one process exactly as before. A value
  `vat resources check` refuses (blank, negative, not a number, a zero not written `0`) is refused
  here too. For both verbs on POSIX, time the run spends stopped (Ctrl-Z or any stop signal,
  then `fg` or any SIGCONT) does not count against the bound: a check of the bound that falls
  after a SIGCONT leaves out the time since the last check that counted. A check made late that
  finds no progress and no SIGCONT does not count, so on a busy machine a kill can come up to two
  checks after the budget is found spent. A SIGCONT sent to a run that was
  not stopped leaves out that same time, once; a stop shorter than about two poll intervals may be
  partly counted. Ctrl-Z keeps its default action. On Windows the
  bound is plain elapsed time.

### Fixed

- **`vat resources check` (and `vat resources query --budget`) piped into a reader that closes
  early (`| head -1`) failed as `INTERNAL_ERROR`, exit 2, with `EPIPE` on stderr.** It now ends
  silently on its document's exit code, as an unsupervised run does. No action needed.

### Breaking

- None for `query`. `check` and `vat validate`'s checks phase: a synchronous spawn failure is now
  `spawn-failed` (`RUN_INCOMPLETE`, exit 2), no longer whatever refusal the escaped throw became.
