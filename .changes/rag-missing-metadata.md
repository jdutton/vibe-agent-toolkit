### Breaking

- **An index built with an earlier version is refused: run `vat rag clear`, then `vat rag index`.**
  Missing metadata is now stored as null; the stand-in values earlier versions stored cannot be told from real ones.

### Fixed

- **`rag-lancedb`: an optional enum or boolean a document did not set came back as `''` or `false`**,
  and a real `''`, `-1` or `[]` came back as missing. Lists of numbers, bigints and numeric enums also keep their type.
- **`rag-lancedb`: metadata filters no longer select documents without the field**, and filters on
  dates, objects, unions and fields with a default now work. Filter by `null` to select documents without the field.
