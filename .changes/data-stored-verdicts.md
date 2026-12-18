### Added

- `vat validate` with the projection store on serves each claimed data file's `dataSchema` verdict from the store, recomputing only after an edit to that file or to its schema (any file the schema's `$ref`s reach, or where they reach).
- Work counters `dataSchema.verdicts.served`, `dataSchema.verdicts.computed`, `dataSchema.verdicts.written`, `dataSchema.verdicts.unstorable` and `schema.files.read`.

### Breaking

- `CompiledSchema` (from `compileSchema`, `loadSchema`, `tryLoadSchema`) carries a required `schemaSetDigest`, and each of its `SchemaFile`s a required `bytesDigest`.
- `ReduceSubjectId.reduce` and `StoredReduceSpec.reduce` take the exported `StoredReduceName` (the reduce names plus `dataSchemaVerdict`).
- `ReduceWrite` carries a required `replace`; a `FactStore.writeReduces` implementation must forget the held answer under a key a `replace` write names and file the new one in its place.
