### Breaking

- **VAT now needs Zod 4 (`^4.6.6`).** If you pass your own Zod schema to VAT (RAG metadata) or
  extend, parse with or infer from a schema VAT exports, move to `zod` 4 first; a Zod 3 metadata
  schema is refused. The CLI needs nothing: configs, frontmatter, commands, finding codes and exit
  codes are unchanged. Where VAT quotes Zod, the wording is Zod 4's: `Required` is now
  `Invalid input: expected string, received undefined`.
- **Library: `ZodTypeNames` and `getZodTypeName()` give Zod 4's names** (`'string'`, not
  `'ZodString'`). `EFFECTS`, `BRANDED`, `PIPELINE`, `DISCRIMINATED_UNION` and `NATIVENUM` are gone:
  a refinement or a brand reads as the schema it is on, a transform as `PIPE`, a native enum as `ENUM`.
- **Library: `toJsonSchema()` takes `name`, `target`, `repeated` and `includeToolkitMetadata` only,**
  not the options of `zod-to-json-schema`, which VAT no longer uses.
- **Library: `ZodScalar` is gone from `@vibe-agent-toolkit/resources`,** and exported schemas with a
  refinement have no `.innerType()`: use the schema itself.
- **Published JSON Schemas say the same in Zod 4's form:** a choice by one field is `oneOf`, not
  `anyOf`, and shared parts of the CLI's schemas are named under `definitions`. They accept and
  refuse the same documents; re-run any code generator you feed them to.
- **Library: a RAG query's `limit` refuses `Infinity`.** Leave `limit` out for the default.
- **Library: `createCustomRAGChunkSchema()` runs a refinement on your metadata schema against the whole
  chunk.** The LanceDB provider refuses a metadata schema with a refinement on the whole object, which it
  never applied: put the rule on a field.
- **`__proto__` is refused as a name you choose:** the key of a map such as `resources.collections`, `env`,
  `enabledPlugins` or the marketplaces of an install registry, and any key in an extent rule's `payload`. It was
  dropped without a word. Anywhere else in VAT's config, a plugin manifest (its inline `hooks`, `mcpServers` and
  `lspServers` included), Claude's settings or an install registry, nothing changes.

### Added

- **Library: `@vibe-agent-toolkit/schema` exports the schemas VAT uses for values people write:**
  `keyedRecord`, `wholeNumber`, `numberOrInfinity`, `textUpTo` and `isoTimestamp`. They accept what VAT
  accepted before, where Zod 4's own are narrower or say less. `FindingZodSchema` is exported too.

### Changed

- **A URL VAT reads through a schema comes back without surrounding spaces.** It was accepted with them
  before, and still is.
- **The store of facts rebuilds once.** The first run after the upgrade is a cold one.

### Security

- **`zod` 3.25.76 is gone from VAT's dependencies:** GHSA-mrhx-c7xc-m3w5, memory exhaustion on a
  very large invalid array, is fixed only in 4.6.6. Reinstall to pick it up.
