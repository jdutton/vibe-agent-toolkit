### Breaking

- **Library (`@vibe-agent-toolkit/resources`): `CrawlOptions.dataClaims` and `PopulationMembers.claims`
  are required, and `DataRouting` gains a required `claims`.** `PopulationMembers` moves to its own
  module; its name on the package barrel is unchanged. A crawl that claims nothing passes
  `NO_POPULATION_CLAIMS`; it and the `PopulationClaims` type are exported from the package barrel.
- **Library (`@vibe-agent-toolkit/resources`): `notAdmittedInScope` takes the named collection's
  membership** (`ResourceRegistry.collectionMembership(name)`), not its `CollectionConfig`, so a
  `--collection` run scopes a file it could not read by the registry's one membership decider.
- **Library (`@vibe-agent-toolkit/resources`): `dataRouteDecision` and `DataRequestUnroutedReason`
  gain a `no-parser` member** (a claimed file whose extension, such as `.jsonl`, has no parser yet):
  a switch over either needs a case for it.

### Added

- **`validation.dataSchema` on a collection** checks each JSON, JSONC and YAML file the collection
  claims against a JSON Schema. A claimed `.jsonl`, `.ndjson`, `.npmrc`, `.yarnrc.yml` or credentials
  file is never checked: it is reported `DATA_SCHEMA_UNVALIDATED`. It reports three
  codes: `DATA_SCHEMA_ERROR` (the document fails the schema, or the schema or a `$ref` in its closure
  does not load; `field` is an RFC 6901 JSON Pointer), `DATA_SCHEMA_UNVALIDATED` (a claimed file has
  no value to check, and is never a pass: a claimed symbolic link, a claimed file the run could not
  read, a YAML mapping that repeats a key as YAML compares keys, and two keys VAT cannot tell apart
  (`"1"` and `1`) are among its reasons) and `DATA_SCHEMA_INERT` (a warning: the collection's globs
  claim no data file).
- **The `DATA_YAML_DUPLICATE_KEY` data condition** marks a YAML key equal to an earlier key of its
  mapping as YAML compares keys (a scalar by tag and canonical value, a collection by tag and content,
  an alias as the node it names: `~`, `null` and an empty key are one key, `1` and `0x1` one, `[a]`
  and `[ a ]` one, `1` and `1.0` two, `! x` and `x` one; two cycles that unfold alike are one key; the
  keys of a mapping inside a collection key are unique too), decided on the
  parsed document beside `DATA_DUPLICATE_KEY`'s text comparison. Its message names no key.
  `vat resources query` sees it in `data__conditions`; a claimed file holding one is
  `DATA_SCHEMA_UNVALIDATED` at that key.
- **`vat doctor` checks the `dataSchema` closure** the way it checks `frontmatterSchema`, including
  the files its `$ref`s reach, and names a schema both fields reference once.
- **The CLI path argument (`vat resources validate <path>`) validates claimed files under that path
  only and reports no `DATA_SCHEMA_INERT`;** the project root as the path is a whole-project run and
  reports it. `--collection <name>` validates that collection's claims only.
- **Library (`@vibe-agent-toolkit/resources`): `dataClaimsFor`** exports the one data-claim decider,
  `ValidateOptions.dataSchemaCollection` scopes data-schema validation, and nothing else, to one
  collection, and `ResourceRegistry.collectionMembership(name)` answers whether that collection holds
  any path, admitted or not.

### Changed

- **A data file stopped by a heap or stack cap is told to make the file smaller or simpler** (or
  route it away), never only to run again: the cap is the machine's, so a rerun here reaches it again.
- **A collection with `dataSchema` claims the data files its globs match inside the project.**
  `vat resources scan` and `vat resources validate` discover them without a `resources.include`
  entry, and `vat resources query` and `vat resources check` route them into `data__routes` and
  `data__*`. Such a collection holds a data file exactly when it claims it, so `--collection` and the
  collection counts agree with what it validates.
  For the claim, an `include` or `exclude` entry is a path inside the project root (`config/*.json`
  claims the root's `config/`, never `packages/x/config/`), except a glob with no `/` (`*.json`),
  which matches a file name at any depth; an entry with no glob character names a directory (every
  data file under it, any data extension) or a file, a leading `./` names the root as the entry
  without it does, and a gitignored file in a git working tree is never claimed.
- **Library (`@vibe-agent-toolkit/resources`): `CollectionStat.hasSchema` is true for a collection
  declaring `dataSchema`** as well as one declaring `frontmatterSchema`.
- **`DATA_CREDENTIAL_FILE_NOT_ROUTED` names a collection `dataSchema` claim** as well as a
  `resources.extractors.data` glob as what matched the file.

### Fixed

- **A JSON Schema declaring `$async` is refused when it loads,** naming the file and the location:
  Ajv's validator for it answers a Promise, which data and frontmatter validation would have read as
  a pass.
- **A collection `frontmatterSchema` (and `--frontmatter-schema`) no longer reports
  `FRONTMATTER_MISSING` on a file with no document parser** (`.json`, `.yaml`).
