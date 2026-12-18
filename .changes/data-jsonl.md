### Breaking

- **Library (`@vibe-agent-toolkit/resources`): `DataVariant` gains `jsonl`,** so a switch over it
  needs a case for it, and the `data__*` tables' `variant` column can hold it.
- **A `resources.extractors.data.include` glob that matches `.jsonl` or `.ndjson` files now routes
  them.** Before, such a file was not routed and the glob ignored it; now each one has rows, so a
  project whose broad glob (for example `**/*`) reaches JSON Lines files sees new `data__*` rows, and
  a matched file that does not parse is a new `DATA_FILE_NO_ROWS` error (exit 1). Narrow the glob, or
  route the files away with `resources.extractors.data.exclude`.

### Added

- **JSON Lines (`.jsonl`, `.ndjson`) are read as data.** Each record (a line, ended by LF as
  JSON Lines says, holding anything but spaces and tabs) is one strict JSON document; a CR is JSON
  whitespace, so CRLF files read alike, and blank lines are skipped. In `vat resources query`
  and `vat resources check`, a file routed by a `resources.extractors.data.include` glob or claimed
  by a collection `dataSchema` has one `data__documents` row per record, its `data__nodes` and
  `data__conditions` placed at the record's own line and column, under variant `jsonl`. A collection
  `dataSchema` checks every record, each failure at its record's line, and a message names the
  record as `Document <n> of <m>`. A line that is not exactly one JSON value leaves the whole file
  `defective DATA_PARSE_ERROR` at that line (`DATA_FILE_NO_ROWS`, and `DATA_SCHEMA_UNVALIDATED` for a
  claimed file); the output caps hold the whole file, and the nesting cap each record. Reading
  stops at the record whose rows pass the row cap, so a file of many records never holds more. A
  `.ndjson` file's MIME type is `application/x-ndjson`, as a `.jsonl` file's is.
