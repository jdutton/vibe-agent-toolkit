### Added

- **`resources.typescript.configs` lists tsconfig files no script compiles** (a build config run
  another way); each entry, relative to the config file and written with `/`, is read as a `tsc -p`
  argument. An absolute path, a package name or a backslash is `CONFIG_INVALID`.
- **Refusal codes `TSCONFIG_DECLARED_OUTSIDE_ROOT` and `TSCONFIG_DECLARED_MISSING`** for an entry
  under no analysis root, or one that is not git content (absent, gitignored, under `node_modules`).
- Work counter `resolve.tsconfig.declared`; `NON_BARE_SPECIFIER_RE` and
  `NON_ABSOLUTE_ANY_PLATFORM_RE` from `@vibe-agent-toolkit/utils/io`.

### Breaking

- `runDataStage`'s `tsconfig` input takes a required `declaredConfigs` (the CLI passes
  `declaredTsconfigsOf` from `@vibe-agent-toolkit/resources`); pass `() => []` to declare none.
