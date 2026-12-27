### Breaking

- **An index built with an earlier version is refused: run `vat rag clear`, then `vat rag index`.**
  Missing metadata is now stored as null; the stand-in values earlier versions stored cannot be told from real ones.
  An index is also refused, with the same remedy, once your schema adds a metadata field or changes the type it was created with.

### Added

- **`vat rag index` warns when a document is indexed without a metadata field**, because the schema does not
  accept the value or a required one is absent (`RAG_METADATA_NOT_STORED`). A `z.preprocess()` field must accept the value as written. Fix the value it names; the exit code is unaffected.

### Fixed

- **`rag-lancedb`: an optional enum or boolean a document did not set came back as `''` or `false`**,
  and a real `''`, `-1` or `[]` came back as missing. Lists of numbers, bigints and numeric enums also keep their type.
- **`rag-lancedb`: a date written in Markdown (`due: 2025-01-01`) came back as missing**, and dates and bigints
  inside lists, objects, unions or wrapped types (`.refine()`, `.brand()`) came back as text.
  Only ISO 8601 dates of a real day count, read as UTC when they name no time zone.
- **`rag-lancedb`: metadata filters no longer select documents without the field**, and filters on dates, objects,
  unions and fields with a default now work. Filter by `null` to select documents without the field; a value
  of the wrong type (`'false'` for a boolean) now matches nothing.
