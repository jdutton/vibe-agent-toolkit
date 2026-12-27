### Breaking

- **An index built with an earlier version is refused: run `vat rag clear`, then `vat rag index`.**
  Missing metadata is now stored as null; the stand-in values earlier versions stored cannot be told from real ones.
  An index is also refused, with the same remedy, once a metadata field in your schema changes type.
- **`IndexResult.warnings` holds objects, not strings:** read `message`; `code` and `resourceId` say what it is about.

### Added

- **`vat rag index` warns when a document is indexed without a metadata field**, because the value is not of the
  field's type or a required one is absent (`RAG_METADATA_NOT_STORED`). Fix the value it names; the exit code is unaffected.

### Fixed

- **`rag-lancedb`: an optional enum or boolean a document did not set came back as `''` or `false`**,
  and a real `''`, `-1` or `[]` came back as missing. Lists of numbers, bigints and numeric enums also keep their type.
- **`rag-lancedb`: a date written in Markdown (`due: 2025-01-01`) came back as missing**, and dates and bigints
  inside lists, objects, unions or wrapped types (`.refine()`, `.brand()`) came back as text.
- **`rag-lancedb`: metadata filters no longer select documents without the field**, and filters on dates, objects,
  unions and fields with a default now work. Filter by `null` to select documents without the field; a value
  of the wrong type (`'false'` for a boolean) now matches nothing.
