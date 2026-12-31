### Fixed

- **Over a git repository, a run's memory no longer grows with the text of its files.** `vat validate`,
  `vat resources query` and the other commands that use the projection store kept every file's text until
  they ended. On a repository of 34,000 files, the peak of a first run fell from about 3.0 to 2.4 GB.
  Builds, `vat rag index`, `vat audit`, `vat skill test run` and runs with the store off still keep it.
