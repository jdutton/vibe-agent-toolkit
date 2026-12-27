### Breaking

- **`normalizePath(target, { within })` replaces `normalizePath(...paths)`** (`@vibe-agent-toolkit/utils/io`,
  library-only). A relative `target` resolves against cwd; `within` is the tree being crawled (pass `target`
  itself for the operator's own path). No old spelling compiles.
  - **From 0.2.0-rc.12**, which shipped `normalizePath(target, within: string)`:
    `normalizePath(t, w)` → `normalizePath(t, { within: w })`.
  - **From 0.1.x**, `normalizePath(...paths)`, migrate each call by its arity:
    - `normalizePath(rel, base)` — the old two-path form resolved its FIRST argument against its SECOND →
      `normalizePath(safePath.resolve(base, rel), { within: base })`.
    - `normalizePath(a, b)` with an ABSOLUTE first argument — the old form resolved `a` against `b`, which
      an absolute `a` ignores, and returned the real path of `a` → `normalizePath(a, { within: a })`.
      Check each such call: 0.1.42's own documented example, `normalizePath(__dirname, '../../dist/bin.js')`,
      returned `__dirname`, not the `bin.js` it meant, so this faithful port keeps a call that never worked.
      If the call meant the joined path, write `normalizePath(safePath.resolve(a, b), { within: a })`.
    - `normalizePath(a, b, c, …)` — three or more resolved left to right → `normalizePath(safePath.resolve(a, b, c, …), { within: a })`,
      or plain `@vibe-agent-toolkit/utils` `safePath.resolve(a, b, c, …)` where the caller never needed the real path.
    - `normalizePath(rel)` with a relative path → `path.normalize(rel)`. The old one-path form returned a
      relative path and touched no filesystem; `normalizePath` now always returns an absolute,
      filesystem-resolved one.
    - `normalizePath(abs)` with an absolute path → `normalizePath(abs, { within: abs })`.
- **`walkLinkGraph`'s options take a required `ownOutputDir`** (`@vibe-agent-toolkit/agent-skills`,
  library-only, new in this release): the directory the run wrote the skill to when the walk re-reads its
  own output — a target under it is never reported as a gitignored leak — or `undefined` for a walk of
  source. Add `ownOutputDir: undefined` to an existing call over source.
- **`new FsLookupCache(within)` and `crawlDirectorySync({ outputs, … })` take required arguments**
  (on `@vibe-agent-toolkit/utils/io`, `FsLookupCache`; on `@vibe-agent-toolkit/utils/crawl`, `crawlDirectorySync`; library-only): the cache names the tree its paths are crawled in, and
  `crawlDirectorySync` requires `outputs` exactly as `crawlDirectory` does (`[]` for a read-only caller).
- **`FsLookupCache.readdir()` answers a `DirectoryListing`, not `string[] | null`**
  (`@vibe-agent-toolkit/utils/io`, library-only): `{ outcome: 'listed', names }`,
  `{ outcome: 'absent' }` or `{ outcome: 'unreadable', code }`. Replace a `=== null` check, which
  never matches now, with a check of `outcome`, and read the names from `names`.
- **`mkdirSyncReal(dirPath, options)` takes only an options object** (`@vibe-agent-toolkit/utils/io`,
  library-only): `mkdirSyncReal(dir, 0o700)` becomes `mkdirSyncReal(dir, { mode: 0o700 })`.
- **The `@vibe-agent-toolkit/utils` `.` barrel no longer re-exports process, git, crawl, skill-test, YAML-edit
  or link-auth code** (library-only). Change the import path; the names are unchanged:
  - `./process`: `isToolAvailable`, `getToolVersion`, `safeExecSync`, `safeExecResult`, `safeExecFromString`,
    `SafeExecOptions`, `SafeExecResult`, `CommandExecutionError`, `spawnHardened`, `shouldUseShell`,
    `hasShellSyntax`, `isPathLike`, `resolveShellCommandToken`, `windowsShellQuote`, `buildWindowsShellLine`,
    `makeStdioBlocking`, `describeStdioBlocking`, `StdioBlockingResult`.
  - `./git`: `GitTracker`, `GitTrackerInitOptions`, `gitFindRoot`, `gitLsFiles`, `isGitIgnored`,
    `loadGitignoreRules`, `isGitUrl`, `parseGitUrl`, `ParsedGitUrl`, `nonInteractiveGitOverrides`,
    `NonInteractiveGitOverrides`.
  - `./crawl`: `crawlDirectory`, `crawlDirectorySync`, `CrawlOptions`, `NEVER_CRAWL_GLOBS`, `BUILD_OUTPUT_GLOBS`.
  - `./process` (the skill-test helpers too): `spawnHeadlessClaude`, `SpawnHeadlessOptions`, `SpawnResult`,
    `ClaudeSpawnArgs`, `assembleClaudeArgs`, `killAllActiveClaudeChildren`, `resolveAuth`, `ResolveAuthOptions`,
    `ResolvedAuth`, `AuthMode`, `AuthMechanism`, `AuthPreflightError`, `probeAuthStatus`, `AuthStatusProbe`,
    `AuthStatusResult`, `applyDeclaredEnv`, `DeclaredEnvInput`, `DeclaredEnvResult`, `buildForwardedEnv`,
    `ForwardEnvOptions`, `formatForwardedEnvLine`, `protectedEnvNames`, `parseStreamJsonTranscript`,
    `ParsedTranscript`, `detectInvocationFromTranscript`.
  - `./yaml`: `updateYamlIn`, `verifyConfinedYamlEdit`, `YamlPath`, `YamlScalarValue`.
  - **Moved to `@vibe-agent-toolkit/resources`**: `resolveAuthenticatedUrl`, `ResolveOutcome`, `LinkAuthConfig`,
    `Provider`, `ProviderAuth`, `ProviderCheck`, `ProviderMatch`, `RewriteRule`, `TokenSource`, `expandMacro`,
    `UnknownMacroError`, `defaultRunCommand`.
- **`@vibe-agent-toolkit/utils/template` and `renderTemplate` are deleted** (library-only). Use Handlebars directly.
- **`@vibe-agent-toolkit/agent-skills`** (library-only):
  - `findDistributedSkillLocationBySource(config, configDir, skillDir)` is removed: build
    `indexPluginLocalSkills(config, configDir)` once and call `.locationOf(skillMdPath)` — the path of
    the skill's `SKILL.md`, not the skill directory the removed function took.
  - `detectHostedIncompatibleShape(pluginPath, locationRoot)` requires `locationRoot`, the base every finding's
    `location` is relative to.
  - `packagedFileEntries(…, hasConventionalSuite)` and `resolveTestInputDirs(…, hasConventionalSuite)` require
    the run's probe: create one with `conventionalSuiteProbe()` and pass it to every call in the run.
