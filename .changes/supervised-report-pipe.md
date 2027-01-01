### Fixed

- **`vat resources check`, `vat resources query --budget` and the checks phase of `vat validate` could fail with "not this command's document" when something else wrote to the checking process's stdout.** The report now travels apart; the other text goes to stderr, never stdout.
