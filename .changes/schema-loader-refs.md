### Breaking

- **One loader replaces the frontmatter-schema entry points (library API).** Use
  `loadSchema(specifier, baseDir, options)` for a file and `compileSchema(schema, options)` for a
  schema in memory; both return a `CompiledSchema`. `compileFrontmatterSchema` and
  `CompiledFrontmatterSchema` are removed.
- **`ValidateOptions.frontmatterSchema` takes a `CompiledSchema`, and `ValidateOptions.validationMode`
  is removed (library API).** `validateFrontmatterLinks` and `rewriteFrontmatterUriReferencesFromSchema`
  take its `closure`.
- **A schema that does not compile throws a `SchemaLoadError` instead of a raw Ajv error (library
  API).** Test for one with `isSchemaLoadError`.
- **`validateFrontmatterMultiSchema`, `getAllSchemaErrors` and `hasSchemaErrors` are removed (library
  API).**

### Added

- **A frontmatter schema can `$ref` other schema files**, in a collection `frontmatterSchema`,
  `--frontmatter-schema`, `vat doctor` and `vat build`. A `$ref` is found from the folder of the file
  holding it (a relative path, then an npm package path); an `$id` never locates a file, and VAT never
  fetches. Refused as `FRONTMATTER_SCHEMA_ERROR`, naming the files: a `$ref` that names no file (even
  in an unused `$defs` entry), an `$id` that points a `$ref` into another folder, and two schemas known
  by one name. See `docs/guides/collection-validation.md`.
- **New `@vibe-agent-toolkit/resources` exports:** `loadSchema`, `compileSchema`,
  `collectionCompileOptions`, `isSchemaLoadError`, and the types `CompiledSchema`,
  `SchemaCompileOptions`, `SchemaClosure`, `SchemaFile`, `SchemaLoadError` (a type only) and
  `SchemaLoadFailure`. A `SchemaFile`'s `path` is absolute: key stored data on the project-relative path.
- **`validation.strictSchema: true` on a collection makes an unknown `format` or keyword a
  `FRONTMATTER_SCHEMA_ERROR`.** It sets Ajv's `strictSchema` option only. Default `false`.

### Security

- **A schema `$ref` or bare specifier that names, resolves to or links to a network or device path
  (`//host/...`, `\\host\...`, `\\.\...`) is refused unopened**, on every platform. A bare specifier
  behind a `node_modules` junction to a share is still resolved by Node first; see
  `docs/contributing/known-defects.md`.

### Fixed

- **A collection's `mode` defaults to `permissive`, as it always has; the config schema said
  `strict`.** No action needed.
- **Permissive mode keeps a schema-valued `additionalProperties`** instead of replacing it with
  `true`, so its constraint on extra fields applies. Object schemas inside it, and inside a
  schema-valued `unevaluatedProperties`, are opened like any other.
- **A document with no frontmatter is checked against the compiled schema**, so a root `$ref` or
  `allOf` whose target requires fields reports `FRONTMATTER_MISSING`.
- **`--frontmatter-schema` reads a schema that starts with a UTF-8 BOM, and a collection
  `frontmatterSchema` can be YAML** or a boolean schema.
- **`vat resources validate --frontmatter-schema` reports a schema that loads but does not compile
  as `INPUT_UNREADABLE`**, not `INTERNAL_ERROR`.
- **An unknown `format` warning is printed once per schema load, not twice.**
- **`FRONTMATTER_MISSING` reports what the validator said** instead of listing every `required` name,
  which misreported an `anyOf` of two `required`s as needing both.
- **`vat doctor` compiles each collection schema**, so one that does not compile (or fails
  `strictSchema`) is reported; `vat build` reports it as `FRONTMATTER_SCHEMA_ERROR` instead of
  crashing.
