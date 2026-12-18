### Added

- **A frontmatter schema can `$ref` other schema files.** VAT loads every file the schema's `$ref`s
  name, and every file those name, then checks the names every file is known by and compiles the
  set once, so the result never depends on key order. A `$ref` to another file is found from the folder of the file
  that wrote it: as a path relative to that folder, then, if no file is there, as an npm package
  path from that folder. An `$id` names a schema but never locates a file, so a package file finds
  its own relative `$ref`s beside itself, and a package whose files carry `https` `$id`s and `$ref`
  each other relatively works offline. An absolute `$ref` resolves only to a schema some file of the
  closure declares under that name, and VAT never fetches. Refused, naming the files: an `$id` that
  would make other JSON Schema tools look for a `$ref` in another folder than the file's own (a
  nested `$id` such as `"sub/s.json"`), and two schemas known by one name (two files, or a file and a
  nested `$id` in another). `$dynamicRef` and `$dynamicAnchor` work, as do `$anchor`s and JSON
  Pointers into any keyword. Every `$ref` a loaded file holds is followed, one in an unreferenced
  `$defs` entry included, so one that names no file is refused. This works for a collection
  `frontmatterSchema`, `vat resources validate --frontmatter-schema`, `vat doctor` and `vat build`'s
  frontmatter link rewriting, and the frontmatter link check follows URI fields defined in
  `$ref`-ed files, including those a `$dynamicRef` reaches and a recursive `$ref` at any data depth.
  A `$ref` that does not load or does not compile is `FRONTMATTER_SCHEMA_ERROR`, naming the ref as
  written and its file relative to the project; any other path in the message is shown relative to
  the project, or as `.../<file name>` outside it. A closure that does not compile names the file
  holding the fault. See `docs/guides/collection-validation.md`.
- **New `@vibe-agent-toolkit/resources` exports:** `loadSchema`, `compileSchema`,
  `collectionCompileOptions`, `isSchemaLoadError`, and the types `CompiledSchema`,
  `SchemaCompileOptions`, `SchemaClosure`, `SchemaFile`, `SchemaLoadError` and `SchemaLoadFailure`
  (`SchemaLoadError` is a type only: test for one with `isSchemaLoadError`). A `SchemaFile`'s `path`
  is absolute: key anything stored across machines on the project-relative path.
- **`validation.strictSchema: true` on a collection sets Ajv's `strictSchema` option**, so an unknown
  `format` or keyword is `FRONTMATTER_SCHEMA_ERROR` instead of being ignored. Ajv's other strict
  checks stay off. Default `false`.

### Security

- **A schema `$ref` or bare specifier that names, resolves to, or links to a network or device path
  (`//host/...`, `\\host\...`, `\\.\...`) is refused without being opened**, on every platform. A
  symlink's own text is read under the host's rules: a link to a share is refused on Windows, while on
  macOS and Linux `//host/share` is a local path. A
  bare specifier behind a `node_modules` junction to a share is still resolved by Node before the
  refusal; see `docs/contributing/known-defects.md`.

### Fixed

- **The config schema said a collection's `mode` defaults to `strict`; it defaults to
  `permissive`, as it always has.** The description and docs are corrected; no action needed.
- **Permissive mode keeps a schema-valued `additionalProperties`.** It used to replace it with
  `true`, dropping the constraint on extra fields; it now keeps it and opens the object schemas
  inside it, and opens those inside a schema-valued `unevaluatedProperties` too, which it used to
  leave alone. It opens object schemas where it always did: the root, `properties`, `allOf`,
  `anyOf`, `oneOf` and `items`, in every file of the closure.
- **A document with no frontmatter is checked against the compiled schema**, so a root that is a
  `$ref` or an `allOf` whose target requires fields reports `FRONTMATTER_MISSING`.
- **`--frontmatter-schema` could not read a schema file that starts with a UTF-8 BOM, and a
  collection `frontmatterSchema` could not be YAML.** Both now load, as do boolean schema files.
- **`vat resources validate --frontmatter-schema` refuses a schema that loads but does not compile**
  (a ref to a fragment its file lacks, one `$id` in two files, a malformed keyword, a file declaring
  another draft than the root's) with `INPUT_UNREADABLE` before crawling, instead of
  `INTERNAL_ERROR`. A file declaring another `$schema` than the root is refused naming both drafts.
- **An unknown `format` warning is printed once per schema load, not twice.**
- **`FRONTMATTER_MISSING` says what the validator said** (`must have required property 'title'`)
  instead of listing every `required` name, which misreported a choice (`anyOf` of two `required`s)
  as a demand for both.
- **`vat doctor` now compiles each collection schema**, so a schema that parses but does not compile
  (or fails `strictSchema`) is reported as invalid; `vat build` reports such a schema as
  `FRONTMATTER_SCHEMA_ERROR` instead of crashing on a malformed fragment.

### Breaking

- **One loader replaces the frontmatter-schema entry points.** `loadSchema(specifier, baseDir,
  options)` loads and compiles a schema file and its `$ref` closure; `compileSchema(schema, options)`
  compiles a schema held in memory; both return a `CompiledSchema` (`closure`, `options`, `validate`).
  `options` is `{ mode, strictSchema }`, both required, and `collectionCompileOptions(validation)`
  gives a collection's. `compileFrontmatterSchema` and `CompiledFrontmatterSchema` are removed.
- **`ValidateOptions.frontmatterSchema` takes a `CompiledSchema`, and `ValidateOptions.validationMode`
  is removed** (the mode is part of the compiled schema). `validateFrontmatterLinks` and
  `rewriteFrontmatterUriReferencesFromSchema` take its `closure`.
- **`validateFrontmatter` and the compile functions throw a `SchemaLoadError` (with `reason`, `ref`,
  `referrer`, `withinSchema`; test with `isSchemaLoadError`) instead of a raw Ajv error** when a
  schema does not compile.
- **`validateFrontmatterMultiSchema`, `getAllSchemaErrors` and `hasSchemaErrors` are removed.**
