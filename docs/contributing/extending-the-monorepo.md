# Extending the monorepo: packages, utilities, schemas, CLI commands

The creation checklists that used to sit in the root `CLAUDE.md`. The root keeps the one guard that
must fire at creation time (the import-direction entry); everything else is here.

## Adding a package

1. Create `packages/<name>/` with `package.json` (copy a sibling: the standard script set is
   asserted by `validate-structure`, so a hand-typed variant fails the gate), `tsconfig.json`
   extending `../../tsconfig.base.json` with `"composite": true`, `src/`, `test/`, and a `README.md`
   with usage examples.
2. Use `workspace:*` for every internal dependency.
3. Say what it may import: add its entry to the `allowed` list of the `package-import-direction` check in
   `vibe-agent-toolkit.config.yaml`. `vat resources check` fails on a package with no entry, and on an
   entry no shipping import uses. Nothing else is registered by hand: `private` in `package.json` decides whether it publishes, and the
   publish order is derived from workspace dependencies (`publishedPackagesInDependencyOrder()` in
   `packages/dev-tools/src/workspace-graph.ts`). Generated files: tsconfig references
   (`bun run --cwd packages/dev-tools generate:tsconfig-refs`, see the next step) and the lint wiring
   (`bun run generate:lint-config`: `tsconfig.eslint.json` and any `turbo.json` lint and typecheck
   inputs; the `lint` script is `VAT_LINT_TASK=1 eslint . --max-warnings=0` and the `typecheck`
   script is `node ../../typecheck-task.js tsconfig.eslint.json`). `validate-structure` checks the
   generated files and the `lint` script; `vat resources check` (`typecheck-scripts`) checks the
   `typecheck` script.
4. Do **not** hand-edit `tsconfig.json` `references` (root or per-package): they are generated from
   workspace dependencies by `bun run generate:tsconfig-refs`, and `validate-structure` checks the
   committed file against the generator.
5. `bun install` to link workspace dependencies.
6. Pick the license field per the table in [`publishing.md`](../publishing.md#licensing-conventions).
7. A public package needs one publish by hand before CI can release it:
   [`publishing.md`](../publishing.md#a-new-package).

Package-boundary rules: `utils` depends on no internal package and may carry external npm
dependencies (Zod, etc.); which package may import which is the `allowed` list of step 3; `cli` orchestrates
the rest and owns no domain logic ([`packages/cli/CLAUDE.md`](../../packages/cli/CLAUDE.md)).
What each package is for: [`architecture/README.md`](../architecture/README.md).

## Adding a utility to `utils`

1. Identify the real need from another package — never add speculatively, and avoid string/array/
   object helpers without a concrete caller.
2. Add it under `packages/utils/src/`, with tests.
3. Export it from the barrel only if a package outside `utils` imports it; the barrel surface is
   pinned by `packages/utils/test/barrel-exports.test.ts`, so an addition is a deliberate diff.
4. Document it in `packages/utils/README.md`.

Path helpers follow the forward-slash convention in
[`packages/utils/CLAUDE.md`](../../packages/utils/CLAUDE.md).

## Adding a schema

Each package owns its schemas: define them with Zod under `src/schemas/` (`resources`,
`agent-skills`, `schema`) and export the TypeScript type as `z.infer<typeof XSchema>`. Strictness is
explicit on every object schema — `z.strictObject` by default, `z.looseObject` only where the schema parses
a document owned by someone else, with a comment naming that owner
(`.claude/rules/schema-strictness.md` fires when you touch one).

JSON Schema files are **generated and committed**, and a drift test pins each committed file to what
the generator emits:

| Package | Generator | Emits to |
|---|---|---|
| `schema` | `packages/schema/scripts/generate-json-schemas.ts` (`bun run generate:schemas`) | `packages/schema/schemas/*.json` |
| `agent-skills` | `packages/agent-skills/scripts/generate-json-schemas.ts` | `packages/agent-skills/schemas/*.json` |
| `resources` | `packages/dev-tools/src/generate-resources-json-schemas.ts` | `packages/resources/schemas/*.json` |

Each package's `build` script runs its generator, so a rebuilt package regenerates its schemas;
commit the regenerated `.json` beside the `.ts` change. There is no `*.schema.json` under any
`src/schemas/` directory.

## Adding a CLI command

1. Commander.js, in `packages/cli/src/commands/`; register the group in `bin.ts`.
2. Keep the command focused and composable; orchestrate other packages, never duplicate their
   logic — the walk, the merge, the validation live in the library package.
3. Help text follows `.claude/rules/cli-help-text.md` (fires when you edit a command file).
4. Every command publishes through the one writer (`utils/document-writer.ts`): register the verb
   in `PUBLISHED_SHAPES` (`src/report-schemas.ts`), end with `endWithReport` / `endWithRefusal`, and
   the exit code (`0` ok / `1` findings / `2` could not do its job) derives from the document —
   see "The report contract" in [`docs/architecture/cli.md`](../architecture/cli.md).
5. Update [`command-lane-table.md`](command-lane-table.md) if the command reads the filesystem to
   build a population — the table is the bounded list of walkers.
6. Handle errors with a user-facing message that names the config mechanism that fixes it.

## Adding a development tool

1. TypeScript only, in `packages/dev-tools/src/<name>.ts` — never a shell script; the same lint,
   typecheck, duplication and unit-test bar as shipped code.
2. Entry point: a `main(argv)` returning an `ExitCode` value, guarded by
   `if (isEntrypoint(import.meta.url)) process.exit(main(process.argv.slice(2)))` from
   `./common.js`. A bare `import.meta.main` guard is a silent no-op on the Node floor
   (enforced by: `local/no-fragile-entrypoint-guard`).
3. A `scripts` line in the root `package.json` is the index — `bun run <name>` is how it is run.
   If it produces a derived artifact, give it a `--check` and run that check in
   `validate-structure` (the `derived-artifact-rules.ts` pattern); a generator without a gate-time
   check is a list that will be wrong within a month.
4. Extract the pure logic so `packages/dev-tools/test/<name>.test.ts` can cover it; keep the I/O
   thin.
5. `packages/dev-tools/README.md` lists every script from the directory (a generated block) — run
   `bun run generate:claude-md`.
