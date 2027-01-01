# Known defects — open, reproduced or traced, not yet fixed

These are the open defects VAT's maintainers know about. Every entry is either reproduced against
the built CLI or traced in code, and says which. **Delete an entry in the commit that fixes it.**
Do not mark it fixed, strike it through or move it to a "done" list: git holds the history. Add an
entry when a review or a session finds a defect that will not be fixed in the change that found it.

An entry that must be fixed before the next stable version carries the bullet
`- **Blocks:** the stable tag` under its heading; `bun run pre-release` refuses a stable version
while any entry carries it (`packages/dev-tools/src/known-defects-gate.ts`).

Each entry gives the mechanism, a minimal reproduction, where it lives, the likely fix, an effort
(**S** under about an hour, one package, the fix is clear; **M** more than that; **L** needs a
design or the root cause is unknown) and whether fixing it changes what a user sees. Severity is
the finder's: **Critical** destroys or exposes data, **Important** gives a wrong answer or a wrong
code where a user acts on it, **Minor** everything else. Line numbers are approximate and drift.
Search for the symbol if a line has moved.

No session logistics, dates, commit ids, issue numbers or names of people, adopters or companies.
Routing for other kinds of statement is in [`content-routing.md`](content-routing.md). A failure
that only *looks* like a defect belongs in [`traps.md`](traps.md).

## CLI arguments and config

### An unloadable governing config gets three different answers, and one comment is false

- **Severity:** Minor · **Effort:** M (choose the one answer) · **User-visible:** yes
- **Mechanism:** with the same broken config, each lane answers differently:
  - `skills validate` refuses with `CONFIG_INVALID`;
  - `audit` puts a `SCAN_PATH_UNREADABLE` warning in the document;
  - `claude marketplace validate` logs to stderr only, and its document says nothing. Its comment
    justifies this by `vat verify` reporting the parse error in its other phases, which does not
    hold when the verb runs on its own.

  The audit fallback justifies itself as "can only show more than the adopter asked for, never
  less". That holds for `ignore`. It is false for a `validation.severity` override that raises a
  code to `error`: the finding is then published at its default severity, and the run can exit 0.
- **Reproduce:** use a project with a malformed config and a severity override that raises a
  warning to error. Run `vat claude marketplace validate`: it exits 0.
- **Where:** [`marketplace/validate.ts:500-515`](../../packages/cli/src/commands/claude/marketplace/validate.ts)
  (`resolveProjectValidationConfig`),
  `auditedValidation` in [`merge.ts`](../../packages/cli/src/commands/audit/merge.ts)
- **Fix:** publish the same `SCAN_PATH_UNREADABLE` finding in the marketplace document, and correct
  both comments.

### A document's collection membership matches the collection's globs against its absolute path

- **Severity:** Important · **Effort:** M · **User-visible:** yes, as a file counted in a collection it lies outside
- **Mechanism:** `compileCollectionMatcher` expands a relative glob such as `src/**/*.md` to
  `**/src/**/*.md`, and `compileCollectionMembership` is asked with the resolved ABSOLUTE path. A
  project checked out under any directory whose name matches a glob's leading segment (a checkout at
  `~/src/project`) puts every matching file in that collection, whatever its place in the project.
  Data files a collection claims through `validation.dataSchema` are decided root-relative by the claim
  decider (`ResourceRegistry.#collectionsOf`); documents, and the `--collection` scoping of a path
  that never became a resource (`inCollectionScope` in `resources/validate.ts`), still match absolute.
- **Reproduce (traced):** a project at `<tmp>/config/project` with a collection `include: ['config/**/*.md']`
  and a file `other/b.md`: `b.md` is in the collection.
- **Where:** [`collection-matcher.ts`](../../packages/resources/src/collection-matcher.ts)
  `compileCollectionMembership`; `ResourceRegistry.#collectionsOf`; `inCollectionScope`.
- **Likely fix:** ask every membership question with the root-relative, forward-slash path, as the
  claim decider does; the frontmatter and MIME lanes that key on membership move with it.

### `--collection` over a collection whose only claimed file is a symlink says "Nothing was examined"

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a second, contradictory error
- **Mechanism:** a claimed symlink is never admitted; the registry keeps it in a private set and
  reports it as `DATA_SCHEMA_UNVALIDATED`. `vat resources validate` counts what it examined from the
  admitted resources plus the not-admitted log, which the symlink set does not feed, so a
  `--collection` run whose only claimed file is a symlink also reports `RESOURCE_CHECK_BROKEN`
  ("Nothing was examined"). The run still fails closed; no claimed file passes.
- **Reproduce (traced):** a collection `linkonly` with `include: ['config']` and a `dataSchema`, whose
  only file is `config/app.json`, a symlink: `vat resources validate --collection linkonly`.
- **Where:** `ResourceRegistry` claimed-link set; the examined count in `resources/validate.ts`.
- **Likely fix:** let the registry expose the claimed paths it reported, and count them as examined.

### Published documents carry absolute paths outside `data.root`

- **Severity:** Minor · **Effort:** L (choose one rule and apply it across verbs) · **User-visible:** yes
- **Mechanism:** the stated convention is that `data.root` is the only absolute path. These break it:
  - `skill review --yaml` puts an absolute path in `data.source`;
  - `inventory` does the same in `data.inventory.path`;
  - `doctor` does the same in `currentDir`, `projectRoot` and `configPath`;
  - every "Path does not exist" refusal puts one in `error.message`;
  - `skill test configure <undeclared>` names the config file by its absolute path in
    `error.message` ("No skill named 'typo' is declared by /…/vibe-agent-toolkit.config.yaml");
  - `skills package -o <occupied>` (dry or real) puts the output's absolute path in
    `error.message` ("output occ: /…/occ already exists");
  - a classified filesystem fault (`FsFaultError`) names the absolute path the OS named
    ("Could not <action> (<errno>): /…"), and every packaging lane publishes a packager's
    source fault with that message as the `SKILL_PACKAGING_FAILED` finding (traced);
  - a skill source the OS will not read is a fault saying "Could not read the skill source at
    <path>" with the path `resolveAssetReference` resolved, so absolute
    (`skill test run --with name=path:<dir>`).
- **Reproduce:** `vat skill review skills/foo --yaml`, then read `data.source`.
- **Where:** the verbs above; `requireDeclaredSkill` in
  [`configure.ts`](../../packages/cli/src/commands/skill/test/configure.ts);
  `recognisePackageOutput` in [`skill-packager.ts`](../../packages/agent-skills/src/skill-packager.ts);
  [`fs-fault.ts`](../../packages/utils/src/errors/fs-fault.ts) (`FsFaultError`'s message);
  [`content-hash.ts`](../../packages/agent-skills/src/skill-source/content-hash.ts).
- **Fix:** relativize to a stated root, or document each exception in the schema docstrings.

### A Commander usage error publishes no document

- **Severity:** Minor · **Effort:** L (contract decision) · **User-visible:** yes
- **Mechanism:** every node gets `exitOverride()` and `allowExcessArguments(false)`, so an unknown
  option, a bad `.choices()` value, a single-value option given twice and an operand a verb never
  declared all end as a
  `CommanderError`. `bin.ts` maps that to exit 2 and exits with nothing on stdout, for every verb.
  This is deliberate. Even so, "every document verb publishes its document on failure too" holds
  only for refusals raised inside a verb. `validate`, `build` and `verify` refuse excess operands
  by hand instead (`marksOperandRefusalByHand`), throwing `USAGE_INVALID` inside the action, so the
  same mistake takes the verb's own refusal path there and commander's document-less ending
  everywhere else.
- **Reproduce:** traced. Any verb with an unknown option, such as `vat resources validate --bogus`,
  should exit 2 with an empty stdout.
- **Where:** [`bin.ts:233-242`](../../packages/cli/src/bin.ts),
  [`command-tree.ts`](../../packages/cli/src/command-tree.ts) (`applyCommandTreePolicy`),
  [`commander-ending.ts`](../../packages/cli/src/utils/commander-ending.ts)
- **Fix:** decide before 0.2.0 stable. Either publish a `USAGE_INVALID` document from the ending
  handler, or state the exception in the report contract.

### The per-collection external-URL settings are accepted and read by nothing

- **Severity:** Important · **Effort:** M (choose: wire them up or remove them) · **User-visible:** yes
- **Mechanism:** the config schema accepts `resources.collections.<id>.validation.checkUrlLinks` and
  `validation.externalUrls` (`enabled`, `timeout`, `retryOn429`, `ignorePatterns`) with no warning, and
  no code reads any of them. Only `--check-external-urls` turns the check on, for every collection, and
  its limits are fixed. A URL that `ignorePatterns` names is still requested and reported.
- **Reproduce:** in a collection, set `checkUrlLinks: false` and `externalUrls: { enabled: false,
  ignorePatterns: ["127"] }`, and link to `http://127.0.0.1:1/x`. `vat resources validate
  --check-external-urls` reports `EXTERNAL_URL_ERROR` for it.
- **Where:** `ExternalUrlValidationSchema` and `CollectionValidationSchema` in
  [`project-config.ts`](../../packages/resources/src/schemas/project-config.ts);
  `ResourceRegistry.validateExternalUrls`, which would read them.
- **Fix:** read them per collection, or remove them so the schema names them as unknown keys. Then
  update [External URL Validation](../external-url-validation.md), which says they do nothing.

### `linkAuth` accepts `check.method` and ignores it

- **Severity:** Minor · **Effort:** S (remove the setting, or send it) · **User-visible:** yes
- **Mechanism:** a `resources.linkAuth` provider must state `check.method`, `GET` or `HEAD`, and
  `resolveAuthenticatedUrl` returns it in the plan, but the link check always sends `GET`. A provider
  that says `HEAD` downloads nothing more, since the body is discarded, but its server sees another
  method than the config names. Traced in code.
- **Where:** `ProviderCheckSchema` in
  [`link-auth.ts`](../../packages/resources/src/schemas/link-auth.ts);
  `ExternalLinkValidator.validateAuthenticatedLink`.
- **Fix:** remove `method` from the schema, the plan and the shipped macros.

### There is no adopter guide for `resources.linkAuth`

- **Severity:** Important · **Effort:** M · **User-visible:** yes
- **Mechanism:** the remedies of several codes tell an adopter to configure `resources.linkAuth`, and no
  document or shipped skill shows how: providers, rewrite rules, token sources, `check`, the `github`
  and `sharepoint` macros, and `VAT_LINKAUTH_ALLOW_COMMAND` are described only for contributors.
- **Where:** [`vat-linkauth-contributing.md`](vat-linkauth-contributing.md) holds what there is; the
  `vat-knowledge-resources` skill does not mention it.
- **Fix:** a guide under `docs/guides/`, linked from the codes' sections and from the skill.

### A plain `http:` request that falls back from a dead proxy in a PAC file asks for the whole URL

- **Severity:** Minor · **Effort:** L (the proxy library writes the request, and nothing public takes it
  back) · **User-visible:** yes
- **Mechanism:** when a PAC file answers `PROXY <down>; DIRECT`, or names another way after the proxy that
  failed, `proxy-agent` has already written the request line for the first. The server is then asked for
  `GET http://host/page` where it expects `GET /page`. Most servers accept that; a strict one answers 404,
  so a working link is `EXTERNAL_URL_DEAD`. An `https:` link is not affected.
- **Where:** the header and `Exchange.#dispatch` of
  [`primitives.ts`](../../packages/utils/src/io/net/primitives.ts).
- **Fix:** a way to choose the route before the request is written, from the library or in place of it.
  Until then, link to `https:` or take the dead proxy out of the PAC file.

### A connection a PAC file sends directly is blamed on the proxy when it times out

- **Severity:** Minor · **Effort:** M (the proxy library must announce each attempt when it starts) ·
  **User-visible:** yes
- **Mechanism:** `proxy-agent` says which of a PAC file's answers it tried only once that one has
  connected or failed. If a `DIRECT` answer is still connecting when the time to connect runs out, the
  link is reported as `proxy failed: no connection within ...` instead of a timeout of the target. The
  reverse happens when `DIRECT` failed and the proxy named after it then hangs. Neither is reported as a
  dead link, and neither is cached.
- **Where:** `Exchange.#reached` of [`primitives.ts`](../../packages/utils/src/io/net/primitives.ts).
- **Fix:** an event from the library when an attempt starts.

### `--format text` does not name the link of an external-URL finding

- **Severity:** Important · **Effort:** S · **User-visible:** yes
- **Mechanism:** the text line is the file, the line, the severity and the message. An external-URL
  message names no URL, because cached messages may not hold one, and the finding's `link` field is
  printed only by YAML and JSON. Two dead links on one line give two identical lines.
- **Reproduce:** link to `http://127.0.0.1:1/x` and run `vat resources validate --check-external-urls
  --format text`.
- **Where:** [`issue-rendering.ts`](../../packages/cli/src/utils/issue-rendering.ts).
- **Fix:** print `link` when a finding has one and its message does not contain it.

### A config warning is headed "Invalid configuration in …"

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** a config whose only problems are unknown keys is accepted with a warning, but the
  warning is rendered by the same formatter as the refusal. Its first line reads "Invalid
  configuration in …" for what its own body calls a warning.
- **Reproduce:** `vat claude plugin build` with a config that carries an unknown root key.
- **Where:** [`config-issues.ts:188-198, 331`](../../packages/resources/src/config-issues.ts)
  (`formatConfigValidationError`, called from `parseConfigAllowingUnknownKeys`)
- **Fix:** give the formatter a subject for the warning case, and pass it from the unknown-keys path.

### One broken link, two finding codes

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** the same line of the same file gets a different code depending on the lane:
  - `skills validate`, and `audit` when the config loaded, report `LINK_MISSING_TARGET`;
  - `skills install`, `skills package`, and `audit` when the config is unloadable, report
    `LINK_INTEGRITY_BROKEN`.

  A `validation.severity` override on one name does not reach the other lanes.
- **Reproduce:** use a skill with one broken link, then compare `vat skills validate` with
  `vat skills package`.
- **Where:** the link validators in [`agent-skills`](../../packages/agent-skills/src/validators/)
- **Fix:** one code for one cause, emitted by one validator that every lane calls.

### `vat skill test run` with an expired `claude` login is `INTERNAL_ERROR`

- **Severity:** Important · **Effort:** M · **User-visible:** yes
- **Mechanism:** preflight's auth check reads `claude auth status --json` and accepts
  `loggedIn: true`, which does not prove the credential is still live. The run then spawns the
  grader, which exits non-zero, and `eval-grader.ts` throws every non-zero grader exit as an
  `InternalHarnessError`. An expired login is therefore published as a defect in VAT, "Grader
  exited non-zero", instead of an auth refusal the user can act on.
- **Reproduce:** observed with an expired subscription login: `vat skill test run <skill>
  --i-understand-this-runs-skill-code` exits 2 `INTERNAL_ERROR`.
- **Where:** [`eval-grader.ts:292-295`](../../packages/agent-skills/src/skill-test/eval-grader.ts),
  [`auth-resolver.ts:46, 85`](../../packages/utils/src/io/process/skill-test/auth-resolver.ts),
  [`preflight.ts`](../../packages/agent-skills/src/skill-test/preflight.ts)
- **Fix:** have preflight prove the credential with a cheap authenticated call, and code a spawn
  that fails on authentication as the preflight's auth refusal rather than a harness defect.

### The `vat` launcher dies with a raw errno when the project root refuses `realpath`

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (exit 2, no document)
- **Mechanism:** the launcher probes the project root for a development build before it starts any
  command, and nothing classifies what the probe throws. Stdout is empty and stderr is a stack.
- **Reproduce:** run any verb from inside a project whose root refuses `realpath`. Reproduced by
  injecting `EACCES` on that call: exit 2, no document.
- **Where:** [`vat.ts`](../../packages/cli/src/bin/vat.ts) (`getDevModeBinary`)
- **Fix:** classify the probe's fault and print the refusal.

### Code-hygiene leftovers

- **Severity:** Minor · **Effort:** S · **User-visible:** no
- **Mechanism:** each item below changes no behaviour:
  - [`plugin/install.ts:22`](../../packages/cli/src/commands/claude/plugin/install.ts) has a long single-line import;
  - the literal `'agent-skill'` is used twice in [`skill-validator.ts:715-716`](../../packages/agent-skills/src/validators/skill-validator.ts);
  - `CLEAN_SENTENCE` is typed as `Partial<Record>` ([`describe-issues.ts:19`](../../packages/agent-skills/src/validators/describe-issues.ts));
  - `graderSeverityToShared` is a one-line wrapper ([`friction-schema.ts:27`](../../packages/agent-skills/src/skill-test/friction-schema.ts));
  - an over-long comment line in [`resources/check.ts`](../../packages/cli/src/commands/resources/check.ts) near line 1522;
  - the lab's `arm-env.ts` and `verdict/compare.ts` import `compareByCodeUnit` from `fingerprint.ts`.
- **Fix:** tidy them when the file is next touched.

## Skill testing

### A killed `vat skill test run` leaves its lock, and every later run of that skill is refused

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** the lock is a file created only if absent (`.vat-skill-test.lock` in the harness root), and
  removed on a normal exit or a terminating signal. A SIGKILL, an out-of-memory kill or a crash leaves it,
  and nothing checks whether its owner is alive: each later run ends `HARNESS_LOCK_BUSY`, whose message
  names the file to delete.
- **Reproduce:** by reading; not run.
- **Where:** `acquireHarnessLock` in
  [`lock.ts`](../../packages/agent-skills/src/skill-test/lock.ts)
- **Fix:** hold it with `holdSqliteLock` from `@vibe-agent-toolkit/utils/sqlite`, which the system lets go
  when the process ends, however it ends.

## Plugin install and uninstall

### A write Claude Code makes as a plugin's registry files are replaced can be lost

- **Severity:** Minor · **Effort:** L · **User-visible:** yes, as a setting or a plugin that is missing
- **Mechanism:** an install or uninstall holds a lock from its plan to its last write, but only against
  another VAT run: Claude Code takes no lock VAT could wait for. The registry edit re-reads each file
  and refuses when it is not what the plan read, so what is left is the instant between that check and
  the rename that replaces the file. The lock file is in the temp directory, named by the user and the
  Claude folder's real path, so these VAT runs do not wait for each other either: runs with different
  temp directories (`TMPDIR`; `TEMP` or `TMP` on Windows), and runs of different users on one Claude
  folder. In a temp directory that users share, another user can hold or take the file, and installs are
  then refused.
- **Reproduce:** by reading; not run.
- **Where:** `pluginStateLockPath` in
  [`plugin-state-lock.ts`](../../packages/claude-marketplace/src/install/plugin-state-lock.ts);
  `requireUnchanged` in
  [`registry-edit.ts`](../../packages/claude-marketplace/src/install/registry-edit.ts)
- **Fix:** none for Claude Code without a lock it takes too; for VAT runs, a directory of the user's own
  that `vat cache clear` does not delete.

### A `--dev` plugin's link into its own `skills/<name>/` resolves through the dev link once installed

- **Severity:** Minor · **Effort:** S · **User-visible:** dev mode only
- **Mechanism:** `vat claude plugin install --dev` copies a plugin's non-skill content and replaces
  each built skill with a link to `dist/skills/<name>`. A link elsewhere in the plugin that points
  into `skills/<name>/…` passes the unit check (it stays inside the plugin at the source), and once
  installed it resolves through the dev link into `dist/skills/<name>` — a different entry than it
  named at the source. The operator's own tree, in dev mode only.
- **Reproduce:** by reading; not run.
- **Where:** `writeDevPlugin` / `linkDevSkills` in
  [`install.ts`](../../packages/cli/src/commands/claude/plugin/install.ts)
- **Fix:** judge a `--dev` plugin's links against the tree as installed (skills replaced by their
  dev links), or refuse a link into `skills/` in a `--dev` plugin.

### `vat claude plugin uninstall <key>` cannot recognise a plugin a pre-marker VAT installed

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** the `.vat-marketplace` marker is the only witness that VAT made a marketplace
  directory, and VAT releases before the marker wrote none. An uninstall of a key the user names has
  nothing else to go on — its `known_marketplaces.json` entry has the same shape Claude Code writes
  for an npm marketplace — so such a plugin is reported `PLUGIN_NOT_INSTALLED_BY_VAT` and left
  alone until `--force` is given. `uninstall --all` (which knows the package) and a re-install of the
  same package both recognise it by the registry entry naming that package, and the re-install
  writes the marker. Traced.
- **Where:** `marketplaceProvenance` in
  [`plugin-uninstall.ts`](../../packages/claude-marketplace/src/install/plugin-uninstall.ts)
- **Fix:** none without a second witness; the remedy is in the finding (`--force`, or re-install).

### Every lister has to remember that a tree-change leftover is not a sibling

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** a staged or parked entry (`.<name>.vat-staged-*`, `….previous`) sits beside its
  destination until the change finishes, and stays when a run is killed (nothing handles SIGINT or
  SIGTERM, and only the fetch cache sweeps its own leftovers). Each code path that lists such a
  directory calls `isTreeChangeResidue` itself; nothing makes a new lister do so. Seven listers do
  today (skills install, skills list, plugin install, plugin build, plugin list, agent installed,
  the inventory extractor). `vat verify`, `vat audit` and `npm pack` of a `dist/` holding a leftover
  were not checked. Traced.
- **Where:** `isTreeChangeResidue` in
  [`staging-names.ts`](../../packages/utils/src/io/fs/tree-change/staging-names.ts) and its callers
- **Fix:** one listing helper in `utils` that owns the filter, with a lint rule against a raw
  `readdir` of a directory a tree change stages in; and a sweep (or a signal handler) for the
  user-facing destinations, so a killed run leaves nothing to filter.

## Packaging and build

### A plugin whose `source` is a symbolic link fails the build when one of its skills links to its own file

- **Severity:** Minor (loud: the build stops) · **Effort:** M · **User-visible:** yes
- **Mechanism:** the project's registry does not follow a linked folder, so the skills of such a plugin are
  not in it. They are copied without their links rewritten and without the files they link to.
- **Reproduce:** `ln -s real plug`, a plugin with `source: plug`, and `real/skills/one/SKILL.md` linking to
  `ref.md` beside it: `vat claude plugin build` reports `PACKAGED_BROKEN_LINK`. With `source: real` it passes.
- **Where:** [`build.ts`](../../packages/cli/src/commands/claude/plugin/build.ts)
- **Fix:** register a plugin's files under its folder's real path. Until then, name the real folder.

### `vat claude marketplace validate` refuses a sound marketplace named through a symbolic link

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (`RESOURCE_CHECK_BROKEN`, exit 1)
- **Mechanism:** the walk compares each file's real path with the marketplace's. A file that is not there
  (`hooks/hooks.json`, `.mcp.json`) has none, so it keeps the path typed and is taken to lie outside.
- **Reproduce:** `ln -s project link`, then `vat claude marketplace validate link/dist/.claude/plugins/marketplaces/<name>`.
- **Where:** `WalkBoundary.resolvesInside` in
  [`validate.ts`](../../packages/cli/src/commands/claude/marketplace/validate.ts). `vat verify` gives the
  phase a path relative to the folder it runs in, which has no link in it.
- **Fix:** resolve the nearest parent that is there.

### The resource compiler compiles a private file that a symbolic link leads to

- **Severity:** Critical (exposes data) · **Effort:** M · **User-visible:** yes, as a refused document
- **Mechanism:** `compile`, `generate-types` and the transformer read each markdown file through its links and ask nothing
  about where they lead. An ignored file's text, or one outside the project, goes into the compiled output.
- **Reproduce:** in a repository that ignores `hidden/` and has a file `hidden/h.md`,
  `ln -s ../../hidden/h.md proj/in/l.md`, then `vat-compile-resources compile proj/in proj/out2`: `proj/out2/l.js` holds
  the text of `h.md`.
- **Where:** [`packages/resource-compiler/src/`](../../packages/resource-compiler/src/)
- **Fix:** ask `whetherShips` (`@vibe-agent-toolkit/utils/git`) of each document and read the file it answers with, as
  [the skill builds do](../architecture/skill-packaging.md#what-a-bundle-may-hold).

### The version in a `package.json` that is a link to a private file goes into the built manifests

- **Severity:** Minor (exposes one field) · **Effort:** S · **User-visible:** yes
- **Mechanism:** the `version` of the project's `package.json` is read through its links and nothing asks where they lead.
- **Reproduce:** make `package.json` a link to a file git ignores, then `vat build`: that file's `version` is in `plugin.json` and
  `marketplace.json`.
- **Where:** [`build.ts`](../../packages/cli/src/commands/claude/plugin/build.ts)
- **Fix:** read it as [the other inputs are](../architecture/skill-packaging.md#what-a-bundle-may-hold), with `namedBy: 'fixed'`.

### `vat audit` and `vat inventory` print the parse error of a private file that a plugin's `SKILL.md` links to

- **Severity:** Major (shows private text, ships nothing) · **Effort:** S · **User-visible:** yes, in the output
- **Mechanism:** a plugin's own `SKILL.md` that the config does not declare is parsed without asking where it leads. Where it
  is a link to an ignored file that does not parse, the parse error quotes that file.
- **Reproduce:** make a plugin's `skills/s/SKILL.md` a link to an ignored file with broken frontmatter, then `vat audit .`.
- **Where:** [`extract-skill.ts`](../../packages/claude-marketplace/src/inventory/extract-skill.ts)
- **Fix:** ask `whetherShips` before the parse, as `parseSkillThatShips` does for a skill the config declares.

### A link with `%00` in it ends the run with `INTERNAL_ERROR`

- **Severity:** Minor (loud: the run stops) · **Effort:** S · **User-visible:** yes
- **Mechanism:** `resolveLocalHref` decodes `%00` to a null byte, and Node refuses a path that holds one.
- **Reproduce:** `[x](x%00.md)` in a document, then `vat resources validate`, `vat skills validate` or `vat audit`.
- **Where:** `decodeHrefSegment` in [`utils.ts`](../../packages/resources/src/utils.ts)
- **Fix:** keep such a segment as written, as one that holds an encoded separator is kept: no file has that name, so the link
  is reported as one whose target is not found.

### `copyResources` copies an excluded file that a symbolic link leads to

- **Severity:** Major (exposes data the caller excluded) · **Effort:** S · **User-visible:** yes
- **Mechanism:** `exclude` is matched against each entry's own path. A link of another name to an excluded file is followed and
  copied. A link that leaves the source folder is refused.
- **Reproduce:** a folder with `private.md` and `ln -s private.md open.md`, copied with `exclude: ['private.md']`: the target's
  `open.md` holds the private text.
- **Where:** [`copy-resources.ts`](../../packages/resource-compiler/src/utils/copy-resources.ts)
- **Fix:** match `exclude` against where a link leads as well.

### `vat claude org skills` uploads a file git ignores

- **Severity:** Major (exposes data) · **Effort:** S · **User-visible:** yes
- **Mechanism:** an upload of a skill folder sends what the folder holds and asks git nothing, so a `.env` beside `SKILL.md`
  goes with it.
- **Where:** [`skills.ts`](../../packages/cli/src/commands/claude/org/skills.ts)
- **Fix:** ask `whetherEachShips` of each file, as [the skill builds do](../architecture/skill-packaging.md#what-a-bundle-may-hold),
  and refuse an ignored one that nothing names. Until then, upload a built skill from `dist/skills`.

### `vat validate` and `vat audit` do not see a link inside a plugin's folder that its build refuses

- **Severity:** Minor (loud: the build stops) · **Effort:** M · **User-visible:** yes, late
- **Mechanism:** `validate` judges the files the config names and each plugin's `source:` folder, and does not list the folder.
  `audit` judges neither: it reports only what its skills name.
- **Where:** [`plugin-inputs.ts`](../../packages/cli/src/commands/claude/plugin/plugin-inputs.ts)
- **Fix:** plan each plugin's copy there, as the build does, and ask `assertMarketplacesMayShip` in `audit`.

### `resource-compiler` imports `typescript` and does not declare it

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a failed install in a strict layout
- **Mechanism:** the transformer under `packages/resource-compiler/src/transformer/` imports
  `typescript`, and `package.json` lists it neither in `dependencies` nor in `peerDependencies`. It
  resolves only because the package manager hoists the host project's copy. A layout that does not
  hoist (strict or isolated installs) fails to load the transformer. The transformer runs inside the
  project's own compiler, so it must use the project's `typescript`, not a bundled one.
- **Where:** [`ast-helpers.ts`](../../packages/resource-compiler/src/transformer/ast-helpers.ts),
  [`package.json`](../../packages/resource-compiler/package.json)
- **Fix:** declare `typescript` as a peer dependency with a range the transformer supports. The
  same change must let `single-typescript.test.ts` admit that range: today it holds every
  workspace manifest's `typescript` entry, `peerDependencies` included, to the root's exact pin.

### The archive-library ban names two packages, and a lint rule sees only literal specifiers

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** `no-restricted-imports` / `no-restricted-syntax` ban `tar` and `adm-zip` (by name
  or subpath; `import`, `import()`, `require`, `createRequire(...)(...)`, string or expression-free
  template literal) outside `packages/utils/src/archive/`. A second extractor can still be written
  with ANOTHER archive library, by spawning the system `tar` / `unzip`, or by loading either banned
  package through a specifier computed at run time or a `createRequire` result bound to a name
  other than `require`. The lane-coverage test would not see such a lane either: it follows calls
  of the archive module's readers.
- **Where:** `ARCHIVE_LIBRARY_BAN` in [`eslint.config.js`](../../eslint.config.js),
  [`archive-library-ban.integration.test.ts`](../../packages/dev-tools/test/integration/archive-library-ban.integration.test.ts)
- **Fix:** an allowlist of the packages that may be a dependency at all (the dependency check), and
  a spawn rule naming the archive binaries.

### A typo'd `skills.include` beside one plugin-local skill is exit 0

- **Severity:** Important (a ruled trade-off) · **Effort:** M · **User-visible:** yes
- **Mechanism:** a `skills` phase that examined nothing is an answer whenever the project ships at
  least one plugin-local skill (`skillsPhaseExamined`), because a project whose skills are ALL
  plugin-local legitimately has an include that matches nothing. The rule cannot tell that project
  from one with a real pool whose include is misspelled and one plugin-local skill beside it: the
  pool is then silently neither validated nor built, at exit 0 — the case the per-phase refusal
  exists for.
- **Reproduce:** a project with `skills/a/SKILL.md`, `plugins/p/skills/b/SKILL.md` and
  `skills.include: ['skilz/**/SKILL.md']`; `vat validate` exits 0.
- **Where:** `skillsPhaseExamined` in
  [`phase-utils.ts`](../../packages/cli/src/commands/phase-utils.ts)
- **Fix:** let a plugin-local project say so (an include that names the plugin skills, or an
  explicit empty pool), and refuse an include that matches nothing otherwise.

### A local install's link check and its copy are two reads of the source

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** `installUnit` walks the directory being installed and judges every link in it;
  the copy then reads the tree again and keeps each link's text. A process that can write the
  source between the two can swap a judged link (or a judged file) for another link. It needs a
  local writer on the operator's own directory, who could change what is installed anyway.
- **Where:** `installUnit` in [`install-plan.ts`](../../packages/cli/src/utils/install-plan.ts),
  the `link` visitor in [`copy-tree.ts`](../../packages/utils/src/io/fs/tree-change/copy-tree.ts)
- **Fix:** judge each link's text in the copy's own visitor, on the `readlink` it is about to write.

### A refused rename is sided by its destination even when the SOURCE directory refused it

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (the refusal code)
- **Mechanism:** `rename` needs write permission on both parent directories, and `EACCES` / `EPERM`
  does not say which one refused. `pathsActedOn` puts a rename's destination first, so
  `fsBoundary` sides the fault by the destination whenever a root covers it — also when the
  unwritable directory is the source's. (For `ENOENT`, `sidingPaths` asks the filesystem which end
  is absent; there is no such probe for `refused`: `access(W_OK)` answers for the real uid, and a
  sticky directory refuses a rename it lets you write to.)
- **What a user sees:** a refusal naming both ends, coded for the destination side
  (`RUN_INCOMPLETE`) where the source side's code (`INPUT_UNREADABLE`) would be right.
- **Reproduce:** by reading; not run.
- **Where:** `sidingPaths` in [`fs-boundary.ts`](../../packages/utils/src/io/fs/fs-boundary.ts)
- **Fix:** on a `refused` rename, retry the two halves the OS can tell apart (a probe create in
  each parent), and side by the one that fails.

### A ZIP entry's Unix mode is read only when the archive says it was made on Unix

- **Severity:** Minor · **Effort:** S · **User-visible:** not today
- **Mechanism:** `unixModeOf` trusts an entry's external attributes for a symlink type only when
  `version made by` names host 3. Info-ZIP also maps a Unix mode for other hosts, so a link entry
  written with another host byte is read as a regular file. Harmless today: VAT extracts it as a
  regular file holding the target text, and no lane forwards the operator's ZIP bytes (the org
  upload sends VAT's own re-zip, every entry `0644`/`0755`).
- **Reproduce:** by reading; not run.
- **Where:** `unixModeOf` in [`zip-reader.ts`](../../packages/utils/src/io/archive/zip-reader.ts)
- **Fix:** read the type bits whatever the host byte, and refuse a link type from any of them.

### Nothing enforces that a site resolving a link asks the one predicate

- **Severity:** Minor · **Effort:** M · **User-visible:** not today
- **Mechanism:** `isUnresolvableLinkError` is the one answer to "does this link resolve?". A write
  lane asks it through `assertUnresolvableLink`, which throws the classified `FS_FAULT` (a fault
  stops the run): `tree-copy`, `link-containment` (the tree-change link walk), `rag-lancedb`'s
  `linkedDatabasePath` and the projection extent's `realRootOf`. A read lane asks it through
  `linkResolutionFault` (a fault is that one target's row or finding): the projection extent,
  `realizations` (`resolveRealPath`, which both pipeline oracles — enumeration aliases and symlink
  divergence — record a row's fault through), identity, `canonicalizeSync` and
  `FsLookupCache.realpath`. The link validator's existence walk (`absenceCauseFor` in `fs-utils.ts`)
  asks `isUnresolvableLinkError` directly, so a listing that failed `ELOOP` is a missing target there
  as it is to the realpath beside it, and one that failed any other errno — Windows' ambiguous
  `EINVAL` / `ENAMETOOLONG` included — is a refusal. Two `realpath` catches answer a different, narrower question on
  purpose and do not: `tree-change/files.ts` `writeTarget` and `path-io.ts` `realpathOrSelf`
  treat only an absent path as "nothing there" — `realpathOrSelf` after the one native fallback
  rule every native realpath site shares (`nativeRealpathNeedsJsWalk`: an unanswerable volume or a
  native "absent" is asked again of the JS walk). Nothing stops the next `realpath` catch from
  answering `fsFaultOf(e) !== undefined` ("any filesystem error leads nowhere") again.
- **Where:** [`errno-table.ts`](../../packages/utils/src/errors/errno-table.ts),
  [`fs-fault.ts`](../../packages/utils/src/errors/fs-fault.ts)
- **Fix:** a lint rule flagging a `catch` around a `realpath*` call that returns a value without
  calling `linkResolutionFault` / `assertUnresolvableLink` / `isUnresolvableLinkError`.

### Parser-kind decisions outside the router

- **Severity:** Minor · **Effort:** M · **User-visible:** yes, as lanes that disagree about one file
- **Mechanism:** the projection router decides which parser reads a path, and a collection's declared
  `mimeType` overrides the extension there. The skill lanes below still decide by a hand-written
  extension test or a literal kind, so they disagree with the router and with each other. The router
  sends `text/plain` to markdown, so it calls `LICENSE`, `README`, `CHANGELOG`, `.txt`, `.MD` and
  `.markdown` files markdown; these sites mostly test `.md` alone, case-sensitively except where
  noted: the packager (`skill-packager.ts:2506`) and the compatibility analyzer lower-case the path
  first, so they take `.MD` but not `.markdown` or `.txt` (OKF discovery also lower-cases, and is
  `.md` by the format spec, so it is not a site here). The link walk behind `vat
  inventory` and `vat build` already asks the router's path-only answer, so it walks through a
  linked `notes.txt` that the packager then copies as bytes, links unrewritten. None of these sites
  honours a declared `mimeType`.
- **Where:**
  - [`skill-packager.ts:2507`](../../packages/agent-skills/src/skill-packager.ts) `copyAndRewriteFile`:
    rewrites links only in `.md`/`.html`/`.htm`.
  - [`post-build-checks.ts`](../../packages/agent-skills/src/post-build-checks.ts) `documents`, `isHtml`,
    `collectReferencedPaths` and `checkMissingReferencedPaths`: the packaged-link, unreferenced-file and packaged-path checks read only
    `.md`/`.html`/`.htm`, lower case.
  - [`skill-validator.ts:413`](../../packages/agent-skills/src/validators/skill-validator.ts)
    `processFileLinks`: `vat skills validate` follows only `.md` links.
  - [`packaging-validator.ts:825`](../../packages/agent-skills/src/validators/packaging-validator.ts)
    (line totals and the non-portable check over `.md` only), `:1218` `getResolvedMarkdownLinks`,
    and `:359` `bundledText` (a literal `'markdown'`).
  - [`skill-text-lane.ts:259`](../../packages/agent-skills/src/skill-text-lane.ts) `storedSkillText`
    and [`referenced-path-missing.ts:214`](../../packages/agent-skills/src/validators/referenced-path-missing.ts)
    `bundledPathCandidates`: a literal `'markdown'` for a file the caller chose by `.md`.
  - [`link-validator.ts:1495`](../../packages/resources/src/link-validator.ts) `isHtmlPath`: `/\.html?$/i`.
  - [`compatibility-analyzer.ts:26`](../../packages/claude-marketplace/src/compatibility-analyzer.ts)
    `MARKDOWN_EXTENSIONS`, tested at `:129` in `scanFile`, then a literal `'markdown'` at `:152`:
    `vat audit --compat` scans a plugin's lower-cased `.md` files as skill text and no other.
  - [`walk-link-graph.ts:835`](../../packages/agent-skills/src/walk-link-graph.ts) `isRoutable`: the
    path-only answer, so it ignores a declared `mimeType`.
- **What changes when they move onto the router:** `vat skills validate` link-checks `LICENSE`,
  `README`, `CHANGELOG`, `.txt`, `.MD` and `.markdown` files; they count in line totals and the
  packaged-path and non-portable checks scan them; `vat audit --compat` scans them for skill
  evidence; the packager re-encodes them (a `readTextContent`
  round-trip) when it rewrites their links; and `vat inventory` follows links inside a file a
  collection types `text/markdown`. Moved one at a time, they disagree in a new way: a packager on
  the config-aware answer rewrites a `.ts` file typed `text/markdown`, and the post-build checks, which
  read packaged output with no config, never check it.
- **Fix:** move every site onto the router in one change, the packager and the post-build checks on
  one answer, and remove each from the reviewed lists in `parser-kind-decisions.test.ts`. The move
  needs an adopter run before it ships: the new findings it produces ship at default severity with
  config opt-out, per the detector policy, never behind a flag.

### No test inflates a DEFLATED ZIP entry past the size it declares

- **Severity:** Minor · **Effort:** S · **User-visible:** not today
- **Mechanism:** what bounds a ZIP's real expanded bytes is `adm-zip` capping each inflation at the
  entry's declared size. The stored case is pinned (`archive-read.test.ts`, an entry holding more
  than it declares); the deflated case, which is the bomb, is not — `zipFixture` deflates what it is
  given and cannot understate a deflated entry's size independently of its data.
- **Where:** [`archive-read.test.ts`](../../packages/utils/test/archive-read.test.ts),
  [`archive-fixtures.ts`](../../packages/utils/src/testing/archive-fixtures.ts)
- **Fix:** let the fixture writer take the stored bytes and the declared size separately, and pin it.

### A link whose text begins `C:` is refused as absolute on POSIX, where it is a plain name

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (an over-refusal)
- **Mechanism:** an untrusted tree's link text is held to BOTH hosts' rules — a leading `/` or
  `\`, a drive prefix (`C:`), a network or `\\?\` path — so that one rule decides for a tree
  installed or cloned anywhere: an install, a cloned skill source (read from the object store
  before checkout) and the tree walk all ask it. On POSIX a file may really be named
  `C:notes.md`, and a relative link to it is refused as drive-relative. Deliberate for now: the
  same commit cloned on Windows would resolve it against a per-drive working directory.
- **Where:** `untrustedTextRefusal` in [`link-chain.ts`](../../packages/utils/src/io/fs/tree-change/link-chain.ts),
  `ABSOLUTE` in [`link-walk.ts`](../../packages/utils/src/io/fs/tree-change/link-walk.ts)
- **Fix:** decide by the flavor the tree will be read under, if a tree read on one host only ever
  becomes a thing VAT can know.

### On Windows a crawled link to a share may still be read through by the kernel

- **Severity:** Major (unmeasured) · **Effort:** M · **User-visible:** only on Windows, for a tree holding a
  link whose text is `\\host\share…`
- **Mechanism:** every `stat`, existence check and `realpath` VAT asks reads the link chain first
  (`link-following.ts`, enforced by `local/no-link-following-fs`, which also refuses a `symlink` made
  with no type and pins each allowlisted file's count of such calls; root discovery's walk-up probes
  are among them), and the crawler's git-listed members
  that are committed links are read by their chain before they are handed on. An `open` or
  `readFile` follows a link too, and the rule does not cover it: a lane that reads a crawled file
  without first stat-ing or resolving it would hand a `\\host\share` link to the kernel. The
  registry reads content before its guarded `stat` (`readContentWithKey`).
- **Where:** `readFile`/`open` call sites under `packages/resources/src` and `packages/agent-skills/src`
  that take a crawled path
- **Fix:** open crawled files only through a guarded primitive, and extend the rule to `open`/`readFile`.

### An archive file that grows between its size check and its read is read past the cap

- **Severity:** Minor · **Effort:** S · **User-visible:** no
- **Mechanism:** `fileBytes` sizes the archive by `fstat` on the handle, then reads the whole file
  through it. A file another process appends to between the two is read at its new length (a local
  race only; the parsed archive is still held to its entry and byte limits).
- **Where:** `fileBytes` in [`archive.ts`](../../packages/utils/src/io/archive/archive.ts); the same
  shape in `boundedFile` in
  [`url-source.ts`](../../packages/agent-skills/src/skill-source/sources/url-source.ts)
- **Fix:** read at most cap + 1 bytes and refuse when the extra byte arrives.

### A `url:` skill source the network fails is `INPUT_UNREADABLE`, where the npm lane says `EXTERNAL_API_FAILED`

- **Severity:** Minor · **Effort:** S (a decision) · **User-visible:** yes (the refusal code)
- **Mechanism:** every failure of a `url:` source — a timeout, HTTP 5xx, a refused connection — is
  `SKILL_SOURCE_FETCH_FAILED`, mapped to `INPUT_UNREADABLE`; a registry failure in an `npm:` lane is
  `EXTERNAL_API_FAILED`. A missing `git` binary on a git `url:` source becomes `GIT_CLONE_FAILED`,
  also `INPUT_UNREADABLE`, where the rest of VAT calls a missing tool `BACKEND_UNAVAILABLE`.
- **Where:** `fetchFailure` in
  [`url-source.ts`](../../packages/agent-skills/src/skill-source/sources/url-source.ts),
  [`library-error-codes.ts`](../../packages/schema/src/library-error-codes.ts)
- **Fix:** split the fetch error by cause (the remote did not answer / the bytes are wrong) and
  map the first to `EXTERNAL_API_FAILED`; probe for `git` before cloning.

### A plugin-local project's empty pool is an answer to `vat build`, and a refusal to `vat skills build`

- **Severity:** Minor · **Effort:** S (a decision) · **User-visible:** yes
- **Mechanism:** a project whose skills are all plugin-local has a `skills.include` that matches
  no pool skill. The orchestrators (`vat build`, `vat validate`, `vat verify`) take that phase's
  zero as an answer (`skillsPhaseExamined`); the verbs run alone (`vat skills build`,
  `vat skills validate`) still refuse it, `RESOURCE_CHECK_BROKEN`, exit 1. So the phase and its
  verb disagree for exactly this project.
- **Where:** `skillsPhaseExamined` in
  [`phase-utils.ts`](../../packages/cli/src/commands/phase-utils.ts); the two verbs' writers
- **Fix:** decide whether the verbs alone take the same answer, and give their writers the same
  declaration if so.

### A phase that examined nothing is system-tested for `vat validate` and `vat build`, not `vat verify`

- **Severity:** Minor · **Effort:** S · **User-visible:** no
- **Mechanism:** exit 1 for one configured phase examining nothing is run end to end for
  `vat validate` and `vat build`; `vat verify` rests on the pure table
  (`phase-selection.test.ts`). In that table the build orchestrator's `shipped-links` row is added
  by hand (the phase is appended after selection), so a new build post-phase added the same way
  would not red the "names every phase" test.
- **Where:** [`phase-selection.test.ts`](../../packages/cli/test/commands/phase-selection.test.ts),
  `shippedLinksPhase` in [`build.ts`](../../packages/cli/src/commands/build.ts)
- **Fix:** one exported list of every build phase the run can append, read by the test; a
  `vat verify` system case beside the `vat validate` one.

### `copyTree` carries a directory's setuid, setgid and sticky bits

- **Severity:** Minor · **Effort:** S · **User-visible:** not today
- **Mechanism:** a copied FILE's mode is masked to its permission bits (`& 0o777`) and an extracted
  archive entry gets `0644`/`0755` only. A copied DIRECTORY keeps `mode & 0o7777`, so a setgid or
  sticky directory in a source tree is one in the destination.
- **Reproduce:** by reading; not run.
- **Where:** the directory `chmod` in
  [`copy-tree.ts`](../../packages/utils/src/io/fs/tree-change/copy-tree.ts)
- **Fix:** mask to `0o777` as the file path does, with the red-first test beside the file one.

### An extracted archive is read whole into memory

- **Severity:** Minor · **Effort:** M · **User-visible:** not today
- **Mechanism:** the archive module judges the whole entry list before it writes anything, and to
  do that it holds the archive's bytes — and a tarball's whole inflated stream — in memory. The
  required `limits` bound it (`ARCHIVE_LIMITS`: 50,000 entries, 256 MiB expanded; a download is
  bounded at 100 MiB), so the cost is a ceiling, not an exposure; a package near the ceiling costs
  that much heap.
- **Where:** [`packages/utils/src/archive/`](../../packages/utils/src/archive/)
- **Fix:** a two-pass reader over the file (headers, then bodies) if a legitimate package ever
  approaches the bound.

### A refereed pool skill's directory is never checked against the other selected pool skills

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (a misleading refusal)
- **Mechanism:** when a plugin-local skill and a pool skill declare one name, the pool copy takes
  the plugin-local skill's authored directory. `resolveCollidingSkills` checks a plugin-local
  skill's directory against the selected pool names only when the skill did NOT collide by name, so
  a refereed skill's directory is never checked. A plugin-local skill named `foo` authored at
  `skills/bar/`, with pool skills `foo` and `bar` both selected, sends both to `skills/bar`; one
  authored UNDER a selected pool skill's directory (`skills/group/x`, pool `group` selected) is sent
  inside it. Separately, the check that does run compares directory names as exact strings, so on
  a volume that folds case `skills/Bar` beside pool `bar` passes it. The copy order is decided with
  `foldedSegment` (the fold the archive module also judges entry names by, and a superset of the
  one `copyTree` refuses twins by), so "are these one directory" has more than one answer in the
  build.
- **What a user sees:** for two skills at one directory, the second copy is refused with a raw `EEXIST` on the build's own output
  (`RUN_INCOMPLETE`), naming whichever skill sorts second, where the cause is the config: two
  skills claim one directory, which the build reports as `CONFIG_INVALID` in the un-refereed case.
  Nothing is written outside the build and the previous marketplace is kept. For a skill sent
  under another's directory with no link in the way, the build exits 0 and ships one skill inside
  the other — the layout the un-refereed check refuses.
- **Reproduce:** by reading; not run.
- **Where:** `resolveCollidingSkills` in
  [`build.ts`](../../packages/cli/src/commands/claude/plugin/build.ts)
- **Fix:** run the directory-clash check for a refereed skill too, against every other selected
  pool skill's destination, comparing by the one fold `copyTree` uses (moved to `utils`, and used
  for the copy order as well).

### Writes and directories in a tree VAT fills that still follow a link, where no link is today

- **Severity:** Minor (not reachable from an input today) · **Effort:** S each · **User-visible:** no
- **Mechanism:** every file VAT makes in a tree that holds a links-preserved copy goes through one
  exclusive, non-following primitive (`writeFileUnder` / `copyRegularFile` / `makeDirectoryUnder`).
  `copyTree` takes a root and a path under it, and makes every directory between the two the same
  way. The writes and directories below, into trees that hold NO kept link today, are still plain and
  following, so each is safe by the shape of the tree and not by the primitive. Traced, not run.
  - The skill-source staging copy (`copyTreeNoSymlinks`) makes its root, and each directory under it, with a recursive `mkdir` and
    writes each file with `writeFile` then `chmod` by path, into a content-keyed directory under
    VAT's 0700 staging root that later runs reuse. The source's links are refused, so the only link
    it could meet is one something else planted in that root.
  - `regenerateVendoredManifest` writes `vendored.manifest.json` into a vendored directory with a
    following `writeFileSync`.
  - The packager writes a link-rewritten markdown or HTML file into the bundle with a following
    `writeFile`, after making that file's parents with a recursive `mkdir` (the files it copies
    verbatim go through the primitive), and
    `vat claude plugin build` makes each plugin's directory in the staged marketplace with a
    recursive `mkdir`.
  - The packager makes the bundle's own root with a recursive `mkdir`, and the eval-workspace staging
    makes the parents of each declared input with a recursive `mkdirSync` (`makeWorkspaceDir`, for
    their `0700` mode) before the primitive copies the input — which then only checks them.
- **What a user sees:** nothing. One `links: 'preserve'` copy added ahead of any of these writes,
  or a reorder of a build's phases, makes the next one a write through a link.
- **Where:** `copyTreeNoSymlinks` in
  [`stage.ts`](../../packages/agent-skills/src/skill-source/stage.ts); `regenerateVendoredManifest`
  in [`vendor-manifest.ts`](../../packages/agent-skills/src/skill-test/vendor-manifest.ts);
  `copyAndRewriteFile` in [`skill-packager.ts`](../../packages/agent-skills/src/skill-packager.ts);
  `buildPlugin` in [`build.ts`](../../packages/cli/src/commands/claude/plugin/build.ts);
  `stageEvalInput` in [`eval-inputs.ts`](../../packages/agent-skills/src/skill-test/eval-inputs.ts)
- **Fix:** `writeFileUnder` (with `existing: 'replace'`) for the three file writes (the staging
  copy's, the vendored manifest, the rewritten markdown) and `makeDirectoryUnder` for the five
  directories (the staging root, the rewritten file's parents, the plugin directory, the bundle
  root, the eval input's parents), each rooted at the tree's own root. The staging copy
  could instead become a `copyTree` with a link-refusing policy. Each changes the calls a fault-matrix
  lane traces, so re-run that lane.

### A library packaging validation dropped a link silently in a repo with no config file

- **Severity:** Minor (cause unknown) · **Effort:** L · **User-visible:** yes
- **Mechanism:** observed, not traced. `validateSkillForPackaging` called as a library in a git
  repository with no `vibe-agent-toolkit.config.yaml` reported `fileCount: 1` for a skill that
  links a second file, and recorded no exclusion for the link. With a config file present, the
  same call walked the link. A link the walk drops without a word is a packaged skill missing a
  file nobody was told about.
- **Reproduce:** a git repo with a `SKILL.md` that links `ref.md`, no config file; call
  `validateSkillForPackaging` and read its file count. Add an empty config file and call it again.
- **Where:** [`packaging-validator.ts`](../../packages/agent-skills/src/validators/packaging-validator.ts)
  and the crawl it delegates to
- **Fix:** root-cause first: find which population or exclusion rule the absent config changes.

### `vat claude plugin build` says on stderr only that something did not ship

- **Severity:** Important · **Effort:** M · **User-visible:** yes (new findings in the report)
- **Mechanism:** four conditions change what a built plugin holds and are written as
  `logger.info('warning: …')`, never as a finding, so the report is `status: ok`, `findings: []`:
  a plugin's file or skill directory git does not track ("NOT copied", "NOT packaged"), a plugin-local skill
  dropped for the pool copy of the same name, the `plugin.json` merge's warnings, and the version
  resolution's. The same file names this shape "the bug" for dead `exclude:` patterns and fixes it
  there (`PLUGIN_EXCLUDE_PATTERN_UNUSED`). Traced.
- **What a user sees:** `vat claude plugin build` exits 0 with `status: ok` and no findings, and the
  built plugin is missing a skill (or carries a different copy of it, a different `plugin.json`
  field or version than the source says). The only trace is a `warning:` line on stderr, which a
  CI log scrolls past and a script reading the report never receives. Parked for this release by
  the controller: registered, not fixed.
- **Where:** `discoverPluginLocalSkills`, `warnOfUntrackedFiles`, the collision loop of `buildOnePlugin`,
  `writeMergedPluginJson` and the `resolveVersion` call in
  [`build.ts`](../../packages/cli/src/commands/claude/plugin/build.ts)
- **Fix:** one registry code per condition (each is overridable project validation, so each needs a
  `CODE_REGISTRY` entry, a `docs/validation-codes.md` section and the skill-doc golden regenerated),
  built through `materializeIssue` and joined to the plugin's `issues` as the exclude finding is.

### `vat claude plugin build` stops the whole build at the first refused skill

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** the first plugin skill refused with `SKILL_PACKAGING_FAILED` ends the run, so
  other plugins' findings are never reported. The help and changelog state this as a known gap.
- **Where:** [`plugin/build.ts:936-1012`](../../packages/cli/src/commands/claude/plugin/build.ts)
  (the "KNOWN GAP" comment and `SkillPackagingStop`)
- **Fix:** contain refusals per skill, as `skills build` does, and publish every finding.

### `vat skills package -f npm` advertises a format it does not produce

- **Severity:** Minor · **Effort:** M (implement or drop the format) · **User-visible:** yes
- **Mechanism:** `createNpmPackage` writes a `package.json` and returns a placeholder path. No
  `.tgz` is ever made, yet `--help` lists `npm`.
- **Reproduce:** `vat skills package … -f directory,npm` exits 0, and no tarball exists.
- **Where:** [`skill-packager.ts:2868-2890`](../../packages/agent-skills/src/skill-packager.ts)
- **Fix:** run `npm pack` on the written directory, or remove `npm` from the formats.

### The compiler's editor plugin reports a wrong markdown import or fragment twice

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** traced in code. `enhanceDiagnostics` appends its own findings to TypeScript's. For a missing document
  without a declaration, TypeScript already says that it cannot find the module; for a fragment that is not in the
  declaration beside the document, that the property does not exist. The plugin then says each again, under code 9999.
- **Where:** [`diagnostics.ts`](../../packages/resource-compiler/src/language-service/diagnostics.ts)
- **Fix:** leave out a finding of the plugin where TypeScript has one that starts at the same place.

## RAG

### `vat rag stats` publishes a fabricated `lastIndexed` and a constant `examined`

- **Severity:** Important · **Effort:** M · **User-visible:** yes (the schema changes)
- **Mechanism:** `getStats` returns `new Date(0)` for a database with no chunk table, and
  `new Date()`, the current time, for a populated one ("Would need to track this separately").
  Neither value answers "when was this last indexed". Also, `examined` is the constant
  `DATABASES_OPENED = 1`, so the verb's `whenZero` can never fire.
- **Reproduce:** run `vat rag stats` twice a minute apart on an unchanged index. `lastIndexed`
  moves.
- **Where:** [`lancedb-rag-provider.ts:484, 505`](../../packages/rag-lancedb/src/lancedb-rag-provider.ts),
  [`stats-command.ts:18, 26`](../../packages/cli/src/commands/rag/stats-command.ts),
  [`admin-schema.ts:30`](../../packages/cli/src/commands/rag/admin-schema.ts)
- **Fix:** record the index time when `rag index` writes, and make `lastIndexed` nullable.

### Overlapping `indexResources()` runs store documents twice, with no error

- **Severity:** Important · **Effort:** M · **User-visible:** yes, to a program that uses the library; no command
  does it. Not a regression: 0.1.42 does the same.
- **Mechanism:** `indexResource` looks for a document's rows, embeds it, then adds its rows. Two runs of one
  `LanceDBRAGProvider` that hold the same new or changed document both look before either adds, so both add. The
  provider lets index runs and reads overlap; only `close()` and `clear()` wait.
- **Reproduce:** on an existing index, start two `indexResources()` calls together over the same new documents.
  Both return `errors: []` and the index holds most of them twice; changed documents, often. Later runs skip
  them, so the copies stay until the document changes or is deleted.
- **On a database with no chunk table yet** the overlap also fails aloud: two runs both create the table, and
  documents are left out with `Table 'rag_chunks' already exists` in `errors`. A `getStats()` meanwhile can throw
  `RAG_DATABASE_UNREADABLE`, "its files are damaged", because LanceDB lists a table it is still writing.
- **Where:** `indexResource` and `reconnectAndOpenTable` in
  [`lancedb-rag-provider.ts`](../../packages/rag-lancedb/src/lancedb-rag-provider.ts)
- **Fix:** let no two index runs overlap, and create the table where no read can see it half made.

### A mid-run `rag index` failure discards the partial counts

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** a throw inside `indexResources` ends the run with `NOTHING_FINISHED`. The
  provider exposes no partial counters, so the report cannot say what was indexed. Exit 2 is
  honest; `data` is empty.
- **Where:** [`rag/index-command.ts:167-181`](../../packages/cli/src/commands/rag/index-command.ts)
- **Fix:** have the provider report progress, and publish it as the refusal's finished work.

## Audit and validators

### `vat audit` counts no unreadable path when the refusal rides on a host result

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** `data.counts.pathsUnreadable` counts only results of type `unknown` whose every
  issue is `SCAN_PATH_UNREADABLE`. Several validators file that code as one issue on a host result
  instead: a plugin, marketplace or registry manifest the OS refused, the agent-instruction
  presence check, the packaged-size check, and the search of a skill for bundled resources nothing links to,
  when the skill is met by an audit of the root, the plugin or the built skill that holds it. The document then publishes a
  `SCAN_PATH_UNREADABLE` finding while `pathsUnreadable` stays 0, and the refused path is counted
  as a scanned file. Traced.
- **Where:** `isUnreadablePathResult` in [`unread.ts`](../../packages/cli/src/commands/audit/unread.ts) and
  `countFilesByStatus` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** decide what the count means, then either count every `SCAN_PATH_UNREADABLE` issue's
  path or state in the schema docstring that only whole-path refusals are counted.

### `vat audit` does not read the other files of a marketplace's plugin that has no `plugin.json`

- **Severity:** Minor · **Effort:** M · **User-visible:** yes, as findings that are missing and a status of `ok`
- **Mechanism:** a plugin with no `plugin.json` of its own is walked as a plain folder, wherever the audit starts. Its skills are
  audited; its broken `.mcp.json` or `hooks.json` is not reported. Reproduced.
- **Reproduce:** the audit is `ok` and examines one file.

  ```bash
  mkdir -p m/.claude-plugin m/plugins/kid
  echo '{"name":"m","owner":{"name":"T"},"plugins":[{"name":"kid","source":"./plugins/kid"}]}' > m/.claude-plugin/marketplace.json
  echo '{bad' > m/plugins/kid/.mcp.json
  vat audit m
  ```
- **Where:** `tellOf` and `validatePluginDirectory` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** report the unread files of a plugin that a marketplace lists and that has no manifest.

### `vat audit` reports a `CLAUDE.md` twice for a plugin that is inside a skill

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a repeated finding
- **Mechanism:** a skill's directory is searched at any depth for agent-instruction files, and so is a plugin's that is in
  no other plugin. The notes of a plugin in a skill's directory are said of both. Reproduced.
- **Reproduce:** `PACKAGED_AGENT_INSTRUCTION_FILE` on `s/kid/CLAUDE.md`, two times.

  ```bash
  mkdir -p w/s/kid/.claude-plugin
  printf -- '---\nname: s\ndescription: Turns a list of numbers into a table when asked.\n---\n\n# S\n' > w/s/SKILL.md
  echo '{"name":"kid","version":"1.0.0"}' > w/s/kid/.claude-plugin/plugin.json
  echo '# Notes' > w/s/kid/CLAUDE.md
  vat audit w
  ```
- **Where:** `validatePluginDirectory` and `SubtreeClaims` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** let a skill's search leave out the plugins in it. The plugin's cannot be the one to stand down: the config of the
  skill may rate the code as `ignore`, and nothing would then be said.

### `vat audit` of a directory says less of a skill linked from outside it than an audit of the plugin

- **Severity:** Minor · **Effort:** M · **User-visible:** yes, as findings that are missing and a status of `ok`
- **Mechanism:** the walk follows no link, so a skill that is a link out of the audited directory is not validated. The
  plugin's inventory still reads it, so a SKILL.md that does not parse is reported; a broken link in it, or a linked
  document that may not be read, is not. Reproduced.
- **Reproduce:** the first audit exits 1 on the broken link; the second is `ok`.

  ```bash
  mkdir -p w/p/.claude-plugin w/p/skills ext/one
  echo '{"name":"p","version":"1.0.0","description":"d","author":{"name":"T"},"license":"MIT"}' > w/p/.claude-plugin/plugin.json
  printf -- '---\nname: one\ndescription: Turns a list of numbers into a table when asked.\n---\n\n# One\n\n[Gone](gone.md)\n' > ext/one/SKILL.md
  ln -s ../../../ext/one w/p/skills/one
  vat audit w/p
  vat audit w
  ```
- **Where:** `validatePluginDirectory` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** validate every skill a plugin's inventory finds that the walk did not meet.

### `vat audit` does not say that it did not enter a linked directory

- **Severity:** Important · **Effort:** M · **User-visible:** yes, as a skill or a plugin that is not examined, and a status of `ok`
- **Mechanism:** the walk enters no directory that is a link, and only a link with the name of a SKILL.md, a manifest or a
  registry gets a `SCAN_PATH_UNREADABLE`. These say nothing, reproduced:
  - `~/.claude/skills/linked`, a link to a skill elsewhere, with `--user`;
  - `skills/one` in a plugin that is a chain of too many links, a loop, or a link to a network path, whether the plugin or
    a directory above it is named (`--compat` mentions the first two);
  - a `hooks.json` or a `.mcp.json` that is a link to nothing, wherever the audit starts;
  - in a git repository, a plugin whose `.claude-plugin` is a link: from above it is no plugin, so its `.mcp.json` is not read.

  A plugin whose `.claude-plugin` may not be read is walked as a plain folder, so the skills it links are not examined
  either; there the refused directory is reported.
- **Reproduce:** the first audit is `ok` and examines one file; the second exits 1.

  ```bash
  mkdir -p claude/skills/ok dev/linked
  printf -- '---\nname: ok\ndescription: Turns a list of numbers into a table when asked.\n---\n\n# ok\n' > claude/skills/ok/SKILL.md
  printf -- '---\nname: linked\ndescription: Turns a list of numbers into a table when asked.\n---\n\n[Gone](gone.md)\n' > dev/linked/SKILL.md
  ln -s ../../dev/linked claude/skills/linked
  CLAUDE_CONFIG_DIR="$PWD/claude" vat audit --user
  vat audit dev/linked
  ```
- **Where:** `enumerateAuditPopulation` in [`scan-population.ts`](../../packages/cli/src/commands/audit/scan-population.ts);
  `collectSkillMdPaths` in [`extract-plugin.ts`](../../packages/claude-marketplace/src/inventory/extract-plugin.ts)
- **Fix:** find subjects in one place for every route, and have it say each linked directory that it does not enter.

### A refused directory that `skills.include` starts in ends `vat audit` of a path

- **Severity:** Important · **Effort:** S · **User-visible:** yes, as exit code 2 and no finding at all
- **Mechanism:** the crawl for a pattern asks for the git root of the directory the pattern starts in. When that directory
  is refused the question throws, before the policy that reports a refused directory and goes on applies.
- **Reproduce:** ends with `INPUT_UNREADABLE ... skills/.git`, and nothing is said of `other/b`; so do `vat audit other` and
  `vat audit . --exclude skills`.

  ```bash
  mkdir -p skills/a other/b
  printf -- '---\nname: b\ndescription: Turns a list of numbers into a table when asked.\n---\n\n[Gone](nope.md)\n' > other/b/SKILL.md
  printf 'skills:\n  include: ["skills/*/SKILL.md"]\n' > vibe-agent-toolkit.config.yaml
  chmod 000 skills
  vat audit .
  ```
- **Where:** `buildVATProjectContext` and `resolveGoverningConfig` in [`audit.ts`](../../packages/cli/src/commands/audit.ts);
  `crawlDirectorySync` in `@vibe-agent-toolkit/utils/crawl`
- **Fix:** have the crawl take a refused start as any other refused directory; both callers then report it.

### `vat audit` from above does not report a marketplace's plugin source that was refused

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a finding that is missing
- **Mechanism:** a named marketplace is asked for its inventory, which records a plugin source it could not walk. A directory
  above it only has the inventories of its plugins built, so a source that was refused is in none. Traced.
- **Where:** `tellOf` and `validatePluginDirectory` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** build the marketplace's inventory from either start.

### `vat audit --compat --settings` does not see hooks written inside `plugin.json`

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a conflict that is missing
- **Mechanism:** the settings check finds a plugin's hooks by their files. Hooks given in the manifest's own `hooks`
  field are in none, so a policy that turns hooks off raises no conflict.
- **Reproduce:** `{"disableAllHooks":true}` in `s.json`, and a plugin `p` whose `plugin.json` holds
  `"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]}`.
  `vat audit p --compat --settings s.json` reports no conflict. The same hooks in `p/hooks/hooks.json` give one.
- **Where:** [`settings-compat-checker.ts`](../../packages/claude-marketplace/src/settings/settings-compat-checker.ts)
- **Fix:** read the manifest in the check, and treat an object in `hooks` as a hooks file.

### In git, a `SKILL.md` that is a link to another skill's is a skill of its own, and the real one's row is dropped

- **Severity:** Important · **Effort:** M (choose the rule: its own subject or not) · **User-visible:** yes, as a skill
  reported by the link's path and missing from `files` by its own, and a lower `examined`
- **Mechanism:** inside a git repository the scan reads a committed file that is a link as it reads any other, so
  `skills/also/SKILL.md`, a link to `../one/SKILL.md`, is a skill subject beside `skills/one/SKILL.md`. Both are audited;
  the merge then keeps one row for the one file on disk, by the path it met last. A skill is one subject by its place only
  for a DIRECTORY that is a link. Reproduced.
- **Reproduce:** `files` lists `.` and `skills/also/SKILL.md`, and `examined` is 2; `skills/one/SKILL.md` is not there.

  ```bash
  mkdir -p p/.claude-plugin p/skills/one p/skills/also
  echo '{"name":"p","version":"1.0.0","description":"d","author":{"name":"T"}}' > p/.claude-plugin/plugin.json
  printf -- '---\nname: one\ndescription: Turns a list of numbers into a table when asked.\n---\n\n# One\n' > p/skills/one/SKILL.md
  ln -s ../one/SKILL.md p/skills/also/SKILL.md
  git -C p init -q
  vat audit p
  ```
- **Where:** the skill subjects of `enumerateAuditPopulation` in
  [`scan-population.ts`](../../packages/cli/src/commands/audit/scan-population.ts); `withoutIdentical` in
  [`merge.ts`](../../packages/cli/src/commands/audit/merge.ts)
- **Fix:** decide whether a `SKILL.md` that is a link is a skill of its own. If not, key skill subjects by the place of the
  file, as `Told` keys a skill a plugin ships; if so, keep both rows in the merge.

### A listing in another letter case than the disk's gets round `--exclude`

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as a plugin audited that `--exclude` names, and an exit of 1
- **Mechanism:** on a disk that ignores letter case, a marketplace that lists `./Kid` for the directory `kid` has the
  plugin audited by the listed path. `--exclude 'kid/**'` is matched against `Kid`, which it does not name, so the plugin
  and its skills are audited and reported as `Kid`. Reproduced on macOS.
- **Reproduce:** the audit exits 1 with `SKILL_MISSING_FRONTMATTER` on `Kid/skills/x/SKILL.md`.

  ```bash
  mkdir -p m/.claude-plugin m/kid/.claude-plugin m/kid/skills/x
  echo '{"name":"m","owner":{"name":"T"},"plugins":[{"name":"kid","source":"./Kid","description":"d"}]}' > m/.claude-plugin/marketplace.json
  echo '{"name":"kid","version":"1.0.0","description":"d","author":{"name":"T"}}' > m/kid/.claude-plugin/plugin.json
  echo '# no frontmatter' > m/kid/skills/x/SKILL.md
  vat audit m --exclude 'kid/**'
  ```
- **Where:** `listThrough` and `tellOf` in [`audit.ts`](../../packages/cli/src/commands/audit.ts)
- **Fix:** match `--exclude` against the path the disk spells too, as the place of the listed path gives it.

### `vat audit` reads one marketplace.json several times, so its findings can describe two versions

- **Severity:** Minor · **Effort:** M · **User-visible:** only when the file is saved during the run
- **Mechanism:** the marketplace validation and the inventory each read and parse the file for themselves. A file
  saved between the two is validated as it was, and its plugins are found as it is.
- **Reproduce:** make a directory with `.claude-plugin/plugin.json` (`{"name":"p","description":"d","version":"1.0.0"}`)
  and `.claude-plugin/marketplace.json`
  (`{"name":"m","owner":{"name":"o"},"plugins":[{"name":"p","source":"./","description":"d"}]}`). Save this
  as `count.mjs`, and run
  `NODE_OPTIONS="--import file:///<path>/count.mjs" node packages/cli/dist/bin.js audit <directory>`:
  the last line gives more than one read.

  ```js
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  let reads = 0;
  for (const [owner, name] of [[fs, 'readFileSync'], [fs, 'openSync'], [fs.promises, 'readFile'], [fs.promises, 'open']]) {
    const real = owner[name];
    owner[name] = function (path, ...rest) {
      if (String(path).endsWith('marketplace.json')) reads += 1;
      return real.call(this, path, ...rest);
    };
  }
  syncBuiltinESMExports();
  process.on('exit', () => process.stderr.write(`reads of marketplace.json: ${reads}\n`));
  ```
- **Where:** `tellOf` and `validatePluginDirectory` in [`audit.ts`](../../packages/cli/src/commands/audit.ts), and
  [`marketplace-validator.ts`](../../packages/agent-skills/src/validators/marketplace-validator.ts)
- **Fix:** read and parse the manifest once per audited directory, and pass it to both.

### A warm `vat validate` checks child re-reads every tracked file while one file's parse is refused

- **Severity:** Minor · **Effort:** M · **User-visible:** no (cost only; the run reports the store miss)
- **Mechanism:** a refused parse is filed in no store (`storeMissFor`), so the checks child of
  `vat validate` misses the store and re-derives its whole population on every warm run: it reads
  and keys every tracked project file and writes the store again, while the parent process serves
  the same tree from the store. Reproduced.
- **Where:** [`merge.ts`](../../packages/resources/src/projection/merge.ts) (`storeMissFor`), the
  checks child spawned by [`validate.ts`](../../packages/cli/src/commands/validate.ts)
- **Fix:** let the child answer a refused key from the refusal the run already holds, as the
  parent does, instead of re-deriving the population.

### The inventory extent admits a SKILL.md that another skill links, where the walker refuses it

- **Severity:** Minor · **Effort:** S · **User-visible:** no while the extent stays a shadow; yes
  if it replaces `collectLinkedFiles`
- **Mechanism:** the link walker refuses a linked SKILL.md as `skill-definition`, but
  `inventoryRefusals` carries no rule for that branch, though the packaging translation
  expresses it (`SKILL_REFUSED_SKILL_DEFINITION`, a `basenames: ['SKILL.md']` rule). So the
  inventory closure admits every SKILL.md a skill links, in both git-tracker states. Reproduced
  by the KNOWN GAP test in `inventory-extent-corpus.integration.test.ts`, which holds the
  difference exactly and reds when the rule lands; delete it then and let the sweep take the
  skill back.
- **Where:** [`inventory-extent.ts`](../../packages/claude-marketplace/src/inventory/inventory-extent.ts)
  (`inventoryRefusals`)
- **Fix:** add the basename rule between the agent-instruction and gitignore rules, under a new
  exported label beside the other `INVENTORY_REFUSED_*` labels (barrel, barrel test, the CLI's
  absence-cause table, the cascade-order unit test).

### `vat inventory` of one SKILL.md parses its whole body

- **Severity:** Minor · **Effort:** M · **User-visible:** no (time only)
- **Mechanism:** `vat inventory <SKILL.md>` calls `extractClaudeSkillInventory` with no
  `sharedPopulation`, so the skill's link walk falls back to `crawlSkillLinkRegistry`, whose
  registry parses the SKILL.md whole, body included, in a parse pool of its own. The frontmatter is
  parsed again, alone, on the caller's dispatcher. On a SKILL.md of megabytes that is a second full
  parse for an answer the block already gives. The plugin and marketplace lanes pass a population
  and do not pay it. Reproduced by `skill-md-input-cap-fallback.integration.test.ts`, which pins the
  two parses and reds when the second goes.
- **Where:** [`inventory.ts`](../../packages/cli/src/commands/inventory.ts) (the single-skill
  branch), [`extract-skill.ts`](../../packages/claude-marketplace/src/inventory/extract-skill.ts)
  (`registryFor`)
- **Fix:** build a one-skill population for the single-skill branch, as the plugin lane does, so
  the walk never builds a registry; then update the pinning test to the block alone.

### `vat inventory` says nothing about a linked document it could not read

- **Severity:** Important · **Effort:** M · **User-visible:** yes (links missing, exit 0)
- **Mechanism:** a linked document the crawl could not read is not admitted to the registry, so the
  link walk lists it as an opaque asset and never follows its links. `walkLinkedFiles` files a row
  for a refused parse and for an unreadable SKILL.md, but none for an unreadable linked document.
  Only stderr mentions the file.
- **Reproduce:** in a plugin whose skill links `ref.md`, which links `deep.md`, `chmod 000 ref.md`
  and run `vat inventory <plugin>`: exit 0, `status: ok`, `parseErrors: []`, and `deep.md` is gone
  from `linked`. Reproduced, with either `VAT_INVENTORY_CRAWL` setting.
- **Where:** [`extract-skill.ts`](../../packages/claude-marketplace/src/inventory/extract-skill.ts)
  (`walkLinkedFiles`)
- **Fix:** file a row for every `getUnreadableResources()` entry among the linked files, and the
  same from the projection lane.

### A URL in a project's own files is quoted with its login or key

- **Severity:** Important · **Effort:** M · **User-visible:** yes (a secret in a report)
- **Mechanism:** a URL given to a command is shown without its login and query (`shownUrl`), and so is
  an MCP server's in audit evidence. A command that prints what a project's file holds prints it as
  written: `vat inventory` copies the `mcpServers` block of a manifest whole.
- **Reproduce:** give a plugin's `plugin.json` the server
  `"api": {"type": "http", "url": "https://user:secret@host.invalid/mcp?key=k3y"}` and run
  `vat inventory <plugin>`: the output holds the whole `url`. Reproduced.
- **Where:** [`extract-plugin.ts`](../../packages/claude-marketplace/src/inventory/extract-plugin.ts)
- **Fix:** hide the URLs where the inventory is written, not where it is read (the compatibility analysis
  needs the host), then look for other commands that quote a project's file.

### `vat inventory` lists no links for a gitignored skill, and does not say why

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** the link crawl lists what git does not ignore, so an ignored SKILL.md is in no
  registry and its links are never walked. The skill itself is still listed.
- **Reproduce:** gitignore a plugin's skill directory and run `vat inventory <plugin>`: exit 0, and
  the skill has `linked: []` and `parseErrors: []`. Reproduced, with either `VAT_INVENTORY_CRAWL`
  setting.
- **Where:** [`extract-skill.ts`](../../packages/claude-marketplace/src/inventory/extract-skill.ts)
  (`walkLinkedFiles`)
- **Fix:** record that the skill was not walked, or walk it from its own file.

## Git and crawl

### With no config file, a folder opened through a link is its own project root

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (`data.root`, and every location)
- **Mechanism:** with no config file the root is the top of the repository, found by the folders of the path
  typed. The folders above a link are not in the repository, so the root is the link itself.
- **Reproduce:** `ln -s repo/in link`, no config: `vat resources validate repo/in` has the root `repo` and names
  `in/docs/a.md`; `vat resources validate link` has the root `link` and names `docs/a.md`.
- **Where:** `findProjectRoot` in [`project-utils.ts`](../../packages/utils/src/io/fs/project-utils.ts)
- **Fix:** find the top as `gitFindRoot` does. Until then, name the folder's own path, or add a config file.

### A `!` glob in the `data` or `ts` routes chooses nearly every file

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, as rows of files nobody chose
- **Mechanism:** the matcher takes a leading `!` for every path but those, and the globs of a list are joined by
  "or". `include: ['src/**', '!src/a.json']` therefore routes every file of the kinds `data` reads, `src/a.json`
  too; in `exclude` it routes nearly every file away. `resources.maps` and `unmapped` refuse such a glob.
- **Where:** [`router.ts`](../../packages/resources/src/projection/router.ts) (`compileGlobs`)
- **Fix:** refuse it in every glob list of `resources.extractors`, as `MapGlobSchema` does.

### A real repository with no `git` on `PATH` fails the whole scan

- **Severity:** Important · **Effort:** M · **User-visible:** yes (exit 2, zero findings)
- **Mechanism:** the crawl's own snapshot runs `git` before any statement is read, so in a real
  repository with no `git` on `PATH` the run fails as `BACKEND_UNAVAILABLE` and no statement is
  answered, `git_content` and `tsconfig_*` or not. Only a tree that is not a git repository degrades
  per statement: there, a statement naming `git_content` or a `tsconfig_*` relation is refused and
  the rest of the run is answered.
- **Scope:** every crawl verb, including `vat resources query` and `check`, store on or off.

### Outside a repository, authored markdown under a tool-output-named directory is not enumerated

- **Severity:** Important · **Effort:** M (admit a tool-output-named path by link-following, not by
  name) · **User-visible:** yes (files silently missing, exit 0)
- **Mechanism:** outside a repository there is no ignore oracle, so the listing walk
  (`RootListing`) and the filesystem enumerator (`FilesystemCrawlSource.enumerate`) prune every
  name in `NEVER_CRAWL_GLOBS`, tool-output names (`coverage/`, `.test-output/`, `.turbo/`)
  included. Inside a repository the git enumerator drops only never-content paths and lets ignore
  rules decide the rest. So `docs/coverage/x.md` is a resource inside a repository and absent
  outside one, and every link in it goes unchecked. Admitting tool-output names outright is not
  the fix: with no ignore rules, a non-repository tree's real coverage reports (`lcov-report`
  HTML) flood the population, `.turbo` cache copies report duplicates, and an unreadable directory
  under `coverage/` refuses the run. The fix is link-following admission: a tool-output-named path
  becomes a member when an authored document links to it.
- **Scope:** every verb outside a repository — `vat resources validate`/`scan`,
  `vat skills validate`/`build`, `vat skill review`, `vat claude plugin build` and `vat audit`,
  alike, so they agree with one another. Inside a repository every one of them enumerates through
  git and sees the file.
- **Reproduced** by `resource-registry-default-exclude.integration.test.ts` (the two filesystem
  cases are `it.fails`; promote them to `it` with the fix).
- **Where:** [`crawl-source.ts`](../../packages/resources/src/projection/crawl-source.ts)
  (`walkNames` and `FilesystemCrawlSource.enumerate`, `exclude: [...NEVER_CRAWL_GLOBS]`).
- **Inside a repository with the filesystem crawl source forced** (`VAT_EXTENT_SOURCE=filesystem`)
  the same pruning applies: a tool-output-named directory is neither listed nor refused, so an
  unreadable `coverage/` is skipped silently where the git crawl refuses it (`FS_FAULT`).

### A warm run serves an extent that misses a file inside a directory git can no longer list

- **Severity:** Important; **Effort:** M (run the listability check on every store hit, and on
  the filesystem crawl source); **User-visible:** yes (a file silently missing, exit 0)
- **Mechanism:** a store hit admits members from the stored extent and never enumerates, so the
  crawl's refusal of a directory git cannot list never runs. A directory that loses read
  permission (keeping execute) after a cold run stored the extent, and an untracked file created
  by name inside it, leave git's snapshot, and so the tree key, unchanged; the warm hit serves the
  extent without the file. A run whose statements name `git_content` or a `tsconfig_*` relation
  is checked (`GitCrawlSource.assertListable`, one counted `git.listings`) and refuses as the cold
  crawl would. Every other store-served run is not (a run whose statements name a map's tables, or only
  `data__*` or `ts__*` relations, is among them: the file reaches no map and no routes table names it), and the check runs only on the git crawl
  source, so a forced filesystem crawl is not checked either.
- **Reproduce:** reproduced for the checked relations by `git-content.system.test.ts` with the
  check removed (POSIX). For any other statement: run `vat resources query 'SELECT path FROM
  resource_realizations'` cold, `chmod 0311 d`, create `d/new.test.ts`, run it again: it reports
  `population: store`, exit 0, without the file (traced).
- **Where:** `gitContentListing` in
  [`git-content.ts`](../../packages/resources/src/projection/git-content.ts) (the only caller of
  `assertListable`).
- **Fix:** call `assertListable` on every run served its extent from the store, priced at one
  ignored-side listing per warm run.

### An index listing (`ls-files -z`) is read as UTF-8 text, so a path that is not UTF-8 is re-spelled

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (a wrong path, no refusal)
- **Mechanism:** what the OBJECT STORE holds is read as bytes (`runGitBytes`, held there by
  `local/no-text-git-object-read`), but every `ls-files -z` caller reads through `runGit`, which
  decodes UTF-8 and replaces each invalid byte with U+FFFD. On a file system that stores name bytes
  verbatim (Linux), a file named `\xff.md` is listed as `�.md`: a lookup misses it, and two such
  names collapse into one. APFS refuses such names. NTFS accepts a name holding an unpaired
  surrogate; what Git for Windows lists for it is NOT verified — read from its source, its
  UTF-16-to-UTF-8 conversion writes U+FFFD (valid UTF-8, a re-spelling no byte read can see), but
  if it writes the surrogate's own three bytes instead, a byte read does catch it.
- **Traced in code**, not reproduced against the built CLI; the Windows case not reproduced at all.
- **Where:** every product and dev-tools reader of the listing — `git grep -n "'ls-files'" -- 'packages/*/src/**'`
  (in `utils`, `cli`, `lab` and `dev-tools`)
- **Fix:** read the listing with `runGitBytes`, decide each path with `decodeUtf8Exactly` and refuse
  (or report) the ones it cannot name; then add `ls-files` to the rule's subcommands. That fixes
  Linux; reproduce the Windows case first — if git writes U+FFFD there, only comparing the listing
  against `readdir` can find the name it re-spelled.

### A git skill source's committed paths are judged for UTF-8 only, not for what the host can hold

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (a different verdict per host)
- **Mechanism:** a git skill source (`url:`, `vat audit <git url>`) refuses a committed path that is
  not UTF-8 on every host, but nothing else about a path. Two paths that differ only by case or by
  Unicode normalization (`SKILL.md` and `skill.md`, an NFC and an NFD `é.md`) are both checked out on
  Linux, while NTFS and APFS keep one of them silently, so the same commit is audited with different
  content per host. A path Windows cannot hold (`con.md`, `a:b`, `x.`) is checked out on Linux and
  refused by Git for Windows at checkout (`Failed to check out the cloned commit`).
- **Traced in code**, not reproduced against the built CLI.
- **Where:** `committedPathText` in
  [`git-clone.ts`](../../packages/agent-skills/src/skill-source/git-clone.ts)
- **Fix:** judge every committed path on every host, as link texts already are: refuse a commit
  whose paths collide once case-folded and NFC-normalized, and a path no Windows host can hold.

### Nothing finds a refusal that shows a name it did not write without escaping it

- **Severity:** Minor · **Effort:** M · **User-visible:** not today on a git source
- **Mechanism:** `shownName` / `visibleText` are the one way a message shows a path, a link's text or
  a child process's words, but each message site has to call them. The sites a repository's names
  reach today do: a git source's refusals, the tree-change link walk, the followed-walk refusals,
  staging, a refused directory listing, and every `FsFaultError` (escaped once in its
  constructor). Every other `VatError`
  message that interpolates a path — a local skill source, a config path, an archive entry —
  prints it as it is, and the next one written can forget. The link walk shows names unquoted
  (set off by the message), so a name whose characters ARE a literal `\u202e` reads like one that
  holds the override; the git source's own refusals quote them and are unambiguous.
- **Traced in code**, not reproduced against the built CLI.
- **Where:** every `new VatError(` / `super(` whose message interpolates a path —
  `git grep -nE "super\(|new VatError\(" -- 'packages/*/src/**'`
- **Fix:** escape once where a message is printed (the CLI's error writer, keeping the newlines a
  message lays out), or a lint rule that reports a refusal template interpolating a value not
  wrapped in `shownName` / `visibleText`.

### A one-file edit repopulates the whole tree

- **Blocks:** the stable tag
- **Severity:** Important · **Effort:** L · **User-visible:** yes (time, not answers)
- **Mechanism:** every resources lane asks the store one question, keyed by the tree hash and the
  git index. Any edit misses that key, and the miss re-populates the whole tree. What remains after
  reuse of stored per-file facts and git-object keys: the extent (membership, realizations, edges)
  is fully derived and each file opened once; only the groups of rows the edit changed are written. A git snapshot member is
  keyed by its object id with no read, so only the edited files are sized, read (from git's object
  store) and parsed; files outside git's view are still read and hashed from disk. Before, a membership-only command (`vat resources scan`,
  `vat resources validate`) keyed nothing, so the pre-commit edit loop is slower than it was.
- **Reproduce:** on a committed tree with the store on, run `vat resources validate`, edit one
  `.md`, run it again: the second run reports `population: derived`; it derives the whole extent,
  and reads and parses only the edited file.
- **Where:** `buildResourcePopulation` in
  [`resource-population.ts`](../../packages/resources/src/projection/resource-population.ts);
  `populate` in [`merge.ts`](../../packages/resources/src/projection/merge.ts)
- **Fix:** derive the extent incrementally. Its own change.

### A directory renamed in case alone keeps its old spelling while its tree is stored

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (the directory's own path and id)
- **Mechanism:** on a volume that folds case, git keeps the spelling it has for the files below a
  directory renamed from `docs` to `Docs`, so its tree hash does not move and a stored tree is
  served. A store-off run lists the directory as the disk spells it now. The next edit is a miss,
  and the derivation reads the disk's spelling, but for an untracked file below the directory: the
  rebuilt tree has it as `docs/new.md`, a store-off run as `Docs/new.md`.
- **Reproduce:** commit `docs/a.md` on macOS or Windows, run `vat resources query 'SELECT path FROM
  resource_realizations'`, rename `docs` to `Docs`, run it again with and without
  `VAT_PROJECTION_STORE=off`.
- **Where:** `gitTreeSnapshot`'s key in
  [`git-tree-key.ts`](../../packages/utils/src/git-tree-key.ts)
- **Fix:** none designed.

### A directory's `mtime` stays in a stored tree after a commit takes it away

- **Severity:** Minor · **Effort:** S · **User-visible:** yes (`resource_realizations.mtime` of a directory)
- **Mechanism:** a directory of untracked files has an `mtime` and one git tracks has none.
  Committing the files moves no tree hash, so the stored tree is served with the `mtime` it had; a
  store-off run answers null.
- **Reproduce:** in a repository with an untracked `out/a.md`, run `vat resources query 'SELECT path,
  mtime FROM resource_realizations'`, commit the file, and run it again with and without
  `VAT_PROJECTION_STORE=off`.
- **Where:** `#untrackedTerritory` in
  [`crawl-source.ts`](../../packages/resources/src/projection/crawl-source.ts)
- **Fix:** none designed. A directory's `mtime` is no fact of a git tree, so null for both is the likely one.

### Changed bytes that still read as valid give a wrong answer, or fail every run

- **Severity:** Important · **Effort:** M · **User-visible:** yes (a wrong answer with exit 0, or exit 2 on
  every run until `vat cache clear`)
- **Mechanism:** SQLite keeps no checksum of its pages. Damage that breaks a page's structure, or that
  VAT cannot decode, is found and the run does without the store. A byte changed inside a stored value
  leaves both sound, and `PRAGMA integrity_check` answers `ok`:
  - a changed string is served as the fact: with one random bit of the store flipped before each run,
    2 of 120 runs answered wrongly, a stored `https://example.com/...` coming back as
    `https://dxample.com/...`;
  - a changed id breaks a join between stored rows, which VAT raises as a defect of its own, so the store
    is neither lost nor marked damaged: with one bit of `roots.id` flipped, `vat resources query`,
    `vat resources check` and `vat validate` exit 2 on every run, "harnessReach received a projection
    with realizations and no root".

  Traced in code, not reproduced: a stored timestamp that no longer reads as one is served as an invalid
  date, and a changed JSON text copied into the run database is reported as an error in the caller's SQL.
- **Reproduce:** run `vat resources query 'SELECT rawRef FROM blob_references'` on a committed tree with
  an external link, change one letter of that link in the store's `projection.db` with a byte editor,
  and run it again, then with `VAT_PROJECTION_STORE=off`. For the second, change the last letter of the id
  in the one row of the `roots` table, on that table's root page.
- **Where:** `decodeStoredRows` in [`values.ts`](../../packages/projection-sqlite/src/values.ts), and the
  copies made through `attachedTo` in [`store.ts`](../../packages/projection-sqlite/src/store.ts)
- **Fix:** a digest per row group (a content key's rows, a row set, an extent group, a stored reduce),
  written with the rows and checked when they are read or copied; one that does not match is damage, and
  takes the path damage takes today. Measure what checking it adds to a warm run first.

### A SIGKILL or a crash of an unsupervised query leaves its private file behind

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (disk space in the temporary directory, not answers)
- **Mechanism:** a run whose store pushed its rows out, or failed, keeps them in a
  `vat-private-store-*` directory under the temporary directory, and deletes it as it ends. A SIGKILL,
  the kernel's out-of-memory killer included, runs none of its code, nor does a crash of the process,
  such as Node running out of heap. A supervised run's directory lies
  in its supervisor's, which removes it; `vat resources query` with no `--budget`, and `--budget 0`,
  have no supervisor. Neither `vat cache clear` nor `vat cache prune` looks there.
- **Reproduce:** SIGKILL the run in `private-store-ended.system.test.ts` in place of the SIGTERM.
- **Where:** `withPrivateStore` in
  [`private-store.ts`](../../packages/cli/src/utils/private-store.ts)
- **Fix:** have `vat cache prune` remove the directories no process holds the store lock of.

### A cache root inside the scanned tree can make a store in use look free

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (a run can lose its store; the answer stands)
- **Mechanism:** with `VAT_CACHE_DIR` inside the scanned tree and not ignored, the crawl opens, reads and
  closes VAT's own `projection.db` and `projection.db.lock`. On POSIX, closing any descriptor on a file
  drops every lock the process holds on that file, whichever descriptor took it. The run still has the
  store open and no longer holds its lock, so another run may replace a damaged store under it, and
  `vat cache prune` may remove it. VAT warns that the cache root is inside the tree.
- **Reproduce:** traced from POSIX `fcntl` lock rules; not reproduced.
- **Where:** `holdLockShared` in [`store-file.ts`](../../packages/projection-sqlite/src/store-file.ts), and
  every crawl that reads what it lists
- **Fix:** leave the cache root out of every crawl.

### A store-off query in a long-lived process can list a directory git emptied

- **Severity:** Minor · **Effort:** S · **User-visible:** no (a `vat` command is one process)
- **Mechanism:** `gitTrackerForProjectRoot` keeps one ignore oracle per repository for the life of the
  process, and it says what git listed when it was built. A later population in the same process,
  over a tree that has moved, judges by it: it can list the parent of a directory git emptied, and
  leave out a file renamed since.
- **Reproduce:** take `resetGitTrackerCache()` out of `asOwnProcess` in
  `cache-differential-edit-chain.system.test.ts`, set `SEED` to 8 and run it.
- **Where:** `gitTrackerCache` in
  [`git-trackers.ts`](../../packages/cli/src/utils/git-trackers.ts)
- **Fix:** hold the oracle in the run (`withRunContext`, `withPopulationRun`), not in the module.

### A directory whose mode shuts it is answered differently with the store off, cold and warm

- **Severity:** Important · **Effort:** M · **User-visible:** yes (exit 0 over a tracked file nothing checked)
- **Mechanism:** a directory's mode is in no git tree, so a `chmod` misses no stored tree, and each
  lane meets the shut directory at a different place. For one holding a tracked file:
  - Not listable (modes 000 and 311): every command refuses `INPUT_UNREADABLE`, exit 2, with the
    store off or cold. Warm, `vat resources check`, `vat resources query` and `vat claude context`
    exit 0, and `vat resources validate` reports `RESOURCE_UNREADABLE` for 000 and exits 0 for 311.
  - Listable but not searchable (mode 444): `vat resources check` reports `RESOURCE_UNREADABLE` with
    the store off or cold and exits 0 warm. `vat resources validate` reports it cold and warm, but
    with the store off it drops the file from its members: `examined` is one short and nothing says
    so. Where that listing drops it is not traced.
- **Reproduce:** commit `docs/shut/a.md`, run a command, `chmod 000 docs/shut` (or 311, or 444), and
  run it again: warm, with an empty `VAT_CACHE_DIR`, and with `VAT_PROJECTION_STORE=off`.
- **Where:** `readCachedProjection` in [`merge.ts`](../../packages/resources/src/projection/merge.ts)
  for the warm answers; `buildResourceListing` in
  [`resource-population.ts`](../../packages/resources/src/projection/resource-population.ts) for the
  dropped file
- **Fix:** keep the name and let its read report it. `offAgrees` in
  `cache-differential-unsearchable-directory.system.test.ts` then becomes true for both verbs. The
  warm answers need the run's directory listing to be asked on a hit; none designed.

### An edit to a declared gitignored file is served stale

- **Severity:** Important · **Effort:** L · **User-visible:** yes
- **Mechanism:** an edit to a declared gitignored file, or to a file a symlink resolves to inside
  ignored territory, is served stale; extent rows carrying such observations can differ between
  writers of one key. Git's tree hash cannot see ignored territory, and the extent rows hold the
  disk observations made at the time of writing.
- **Reproduce:** traced in code. Declare a gitignored file as an input, run
  `vat resources validate`, edit the file, run it again: the run reports `population: store`.
- **Where:** observations in [`realizations.ts`](../../packages/resources/src/projection/realizations.ts)
- **Fix:** none designed. The hazard-register row records it as accepted and deferred.

### An uncommitted edit inside a submodule is served stale

- **Severity:** Important · **Effort:** L · **User-visible:** yes
- **Mechanism:** the superproject's tree hash holds a submodule as one commit id. Uncommitted bytes
  inside the submodule move no hash the key reads.
- **Reproduce:** traced in code. In a repository with a populated submodule, run
  `vat resources validate`, edit a tracked markdown file inside the submodule without committing, run
  it again: the run reports `population: store`.
- **Where:** `gitTreeKey` in [`git-tree-key.ts`](../../packages/utils/src/git-tree-key.ts)
- **Fix:** closed when each submodule is read as its own repository, its own snapshot and tree key folded into the superproject's key. The hazard-register row stays accepted until then.

### A run that reads files from disk holds every one's text until it ends

- **Blocks:** the stable tag
- **Severity:** Important · **Effort:** M · **User-visible:** yes (memory, not answers)
- **Mechanism:** a file read from disk may be rewritten during the run, so `RunContentCache` and
  `ParseDispatcher` hold its text and its parse for the whole run (`isHeldForRun`). A run over a
  repository with the store on reads tracked files from git and holds neither. A run that reads from
  disk still holds all it reads, and it keys every file that is not ignored: `vat skills build`,
  `vat skills package`, `vat claude plugin build`, `vat skill test run`, `vat rag index` and `vat audit`
  (the verbs `RUN_MEMBER_BYTES` in [`run-lanes.ts`](../../packages/cli/src/utils/run-lanes.ts) reads from
  disk), and any verb with the store off or outside a repository. Its peak memory grows with the tree's text. So does what any run holds of a
  tree's untracked files whose keys do not come from git.
- **Also:** a cold run holds the rows of every file until it writes them, on every lane, so its peak
  still grows with the number of references and sections in the tree, far more slowly than its text.
- **Reproduce:** on a large committed tree, run `vat resources validate` with
  `VAT_PROJECTION_STORE=off` and an empty cache and watch peak RSS; it scales with the tree's total
  text size.
- **Where:** `isHeldForRun` in [`content-key.ts`](../../packages/resources/src/content-key.ts); the
  "Memory" paragraph of
  [`content-cache.ts`](../../packages/resources/src/projection/content-cache.ts); `runBlobStage` in
  [`merge.ts`](../../packages/resources/src/projection/merge.ts)
- **Fix:** for the text, a second read from disk that is hashed and refused when the file changed. For
  the rows, file them in batches as they are derived. Neither is designed.

### `vat inventory` and the resources verbs evict each other's stored population

- **Severity:** Important · **Effort:** S · **User-visible:** yes (time, not answers)
- **Mechanism:** `buildInventoryPopulation` registers the filesystem extent at the project root
  under `DEFAULT_CONTENT_DEMAND`, so its store key is the resources lanes' key. Its parameter set
  differs (no `DECLINE_IGNORED`), so the reuse rule refuses the other's stored context; and the
  filesystem extent's context id (`extentContextId('filesystem', rootId)`) ignores parameters, and
  the sqlite store's `writeExtent` replaces by context id. Each run therefore overwrites the
  other's context.
- **Reproduce:** with the store on, on a committed tree, run `vat inventory .`, then
  `vat resources validate`, then `vat inventory .` again: every run reports a derived population.
- **Where:** `extentContextId` call in
  [`filesystem-extent.ts`](../../packages/resources/src/projection/contributors/filesystem-extent.ts);
  `buildInventoryPopulation` in
  [`inventory-population.ts`](../../packages/claude-marketplace/src/inventory/inventory-population.ts)
- **Fix:** PR 1 slice S6 (inventory on the resources population). Either the two lanes ask one
  question, or the context id carries the parameter set so the two contexts coexist.

### A warm `vat validate` decodes the same stored rows in the parent and again in its checks child

- **Severity:** Minor · **Effort:** M (hand the child the parent's decoded rows, or have the parent
  answer the checks) · **User-visible:** yes (time, not answers)
- **Mechanism:** the parent and its supervised checks child are separate processes, each with its
  own run reader (`PopulationRun.stored`, `stored-reads.ts`), so each decodes what it reads from the
  one store file. `store.rows.decoded.repeated` is per process and counts neither copy, which is
  why the system arms assert it zero in each. On one adopter's tree (one sample each), a warm run's
  parent decoded 126,509 rows and its child 190,349, the parent's rows a subset of the child's
  request. The child's `blob_references` are copied inside
  SQLite rather than decoded, so the overlap is the extent and the AST blob tier.
- **Reproduce:** `VAT_WORK_COUNTERS=<dir> vat validate` twice on a committed tree with the store on;
  compare `store.rows.decoded.persistent` in the parent's dump (the one with a `resources` phase)
  with the child's.
- **Where:** the checks child's population in
  [`projection-query.ts`](../../packages/cli/src/utils/projection-query.ts)
  (`withQueriedProjection`); the parent's in the validate orchestrator.
- **Fix:** a tracked cost, not yet designed: the child is a process of its own so its budget can
  stop it, which is the reason the rows are not shared today.

### A warm `claude_context_*` query decodes lexical references that neither relation reads

- **Severity:** Minor · **Effort:** M · **User-visible:** yes (time, not answers)
- **Mechanism:** the lens populates again because its `@`-import extents are not in the resources
  lane's projection. On a warm tree that is a store hit, but through `populate`, which reads the blob
  tier with `ALL_BLOB_REQUEST`, so it decodes every lexical `blob_references` row the query lane had
  left undecoded. The two relations need none of them: imports are walked over
  `harness_blob_imports`, and the references only grade a query's conditions, which neither relation
  publishes. In a CPU profile on a tree of 33,000 files and 373,000 references the decode was about 2 s.
- **Reproduce:** `VAT_WORK_COUNTERS=<dir> vat resources query "SELECT count(*) FROM
  claude_context_loads"` twice with the store on, and compare `store.rows.decoded.persistent` with
  the same query over `harness_blob_imports`.
- **Where:** `buildClaudeContextPopulation`
  ([`claude-context-population.ts`](../../packages/resources/src/projection/claude-context-population.ts)).
- **Fix:** populate the lens through `populateForQuery`, as the query lane does. `QueryProjection` has
  no `blobReferences`, so `whatLoadsAt`, the context walk, the regions, the two relations and the closure
  walk's input all change type, and the condition grading that `vat claude context` publishes must keep
  its references. The rows come from the same store read, so it cannot serve a stale answer.

### A parse worker that writes the cache itself warns, and its `fs.lstat` counts are dropped

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, one stderr line per worker, only with
  `VAT_PARSE_TRANSPORT=cache`
- **Mechanism:** with that transport the worker stores each parse. Its first write marks the cache
  root (`markVatCacheRoot`), whose check that the cache does not contain the working directory walks
  both paths' link chains, and `lstatPlaceKind` counts each `lstat` with `countWork('fs.lstat', 1)`.
  A parse worker forbids that count, because its parent counts its jobs, so the thread prints
  `work counter 'fs.lstat' counted on a thread that forbids work counting` once and drops every one.
  `io.fs.lstat` is right: a worker's io counts travel to the parent with its replies. The parse
  results, the stored entries and the exit code are not affected. The default transport stores from
  the parent and does not warn.
- **Reproduce:** in a git repository with one Markdown file and an empty `VAT_CACHE_DIR`, run
  `vat resources validate .` with `VAT_PARSE_TRANSPORT=cache` and `VAT_PARSE_POOL_MIN_MISSES=1`.
  Reproduced: exit 0 and the warning, and more `io.fs.lstat` than the default transport with the same
  `fs.lstat`.
- **Where:** [`host-chain.ts`](../../packages/utils/src/io/fs/tree-change/host-chain.ts)
  (`lstatPlaceKind`), reached from [`parse-cache.ts`](../../packages/resources/src/parse-cache.ts)
  (`persistFromWorker`)
- **Fix:** mark the cache root on the parent before the pool starts, so no worker walks a chain to
  write; or carry `fs.lstat` in the worker's tally as the io counters are.

### A tracked file deleted but not yet staged is enumerated, then reported unreadable

- **Severity:** Important · **Effort:** S · **User-visible:** yes in `vat audit`, which calls a deleted
  `SKILL.md` `SKILL_MISSING_FRONTMATTER` ("File does not exist") and a deleted registry file
  `UNKNOWN_FORMAT`; traced, not shown, elsewhere. The mechanism is in the crawl every validating verb
  shares, but the one other reproduction is this repository's own system test. Whether
  `vat resources validate` publishes the same finding for an adopter is the first thing a fix must establish.
- **Mechanism:** the crawl's git route takes its population from `git ls-files`, which lists the
  INDEX. A tracked markdown file removed from the working tree and not yet staged is still in the
  index, so it is enumerated; the read then fails `ENOENT` and the registry files a
  `RESOURCE_UNREADABLE` error for a file that is simply gone. A gate run on an uncommitted tree
  that deletes a tracked `.md` therefore fails until the deletion is staged.
- **Reproduce (the test, not a verb):** delete a tracked markdown file without `git rm`, then run
  `packages/resources/test/system/project-validation.system.test.ts`: one `RESOURCE_UNREADABLE`
  per deleted file ("was enumerated but could not be read … (ENOENT)"). Staging the deletion, or
  restoring the file, clears it.
- **Where:** the `git ls-files` branch of `crawlDirectorySync` in
  [`file-crawler.ts`](../../packages/utils/src/io/fs/file-crawler.ts)
- **Fix:** subtract `git ls-files --deleted` from the tracked list (one more git call, no file
  read), with a test that deletes a tracked file unstaged.

### A full disk under the repository is `INTERNAL_ERROR` "not a git repository" in every crawl lane

- **Severity:** Important · **Effort:** L · **User-visible:** yes
- **Mechanism:** the git snapshot fails when git's temp index cannot be written (`ENOSPC`).
  The one snapshot classifier (`gitSnapshotFailureOf`) reads git's own account of the failure,
  so it no longer says "not a git repository" — but it has no cause for an output-side errno: what
  git states lands as `GIT_SNAPSHOT_REFUSED` (the tree's, `INPUT_UNREADABLE`) and anything else as
  `GIT_FAILED`, never `RUN_INCOMPLETE`. On this path the unreadable-file check also opens every
  listed file first. (Not re-measured on a full volume since the classifier landed.)
- **Reproduce:** put the project on a full volume (a 2 MiB disk image works). `skills validate`,
  `resources validate`, `resources scan`, `claude context` and `rag index` then all exit 2
  `INTERNAL_ERROR`.
- **Where:** [`git-no-answer.ts`](../../packages/utils/src/git-no-answer.ts) (`gitSnapshotFailureOf`)
- **Fix:** give the classifier an output-side cause (`ENOSPC`/`EROFS` in git's account) coded
  `RUN_INCOMPLETE`, so every lane that snapshots inherits it.

### A git listing that ran out of time or output is reported as "not a git repository"

- **Severity:** Minor · **Effort:** M (one result type, every caller migrated) · **User-visible:** yes
- **Mechanism:** `gitLsFiles`, `gitLsOthers` and `gitLinksCheckedOutAsFiles` return `null` for
  every git that did not answer, whether the tree is not a repository, the binary is missing, or
  git ran past its timeout or past the output VAT reads. The callers that classify `null` (`gitNoAnswerError`, the crawl
  sources, the rules scope) then call a timeout `GIT_NO_ANSWER` "not a git repository, or git
  could not read it". Throwing `GIT_FAILED` from the listing instead breaks the callers that
  promise to report or fall back on `null`: `gitChangedFiles` ("never throws"),
  `unreadableSnapshotReason` and so the store's "populate without a cache" path, the file
  crawler's fallback to a manual walk, `GitTracker`'s `null`, and audit's distributed tree. On a
  huge repository those degrade today and would abort.
- **Reproduce:** traced in code: a listing whose `runGit` result is `ETIMEDOUT` returns `null`
  ([`git-utils.ts`](../../packages/utils/src/io/git/git-utils.ts) `runListing`).
- **Where:** [`git-utils.ts`](../../packages/utils/src/io/git/git-utils.ts) (`runListing`),
  [`git-index-links.ts`](../../packages/utils/src/io/git/git-index-links.ts) (`gitLinksCheckedOutAsFiles`),
  [`git-no-answer.ts`](../../packages/utils/src/git-no-answer.ts) (`gitNoAnswerFor`)
- **Fix:** one classified result type (`{ ok: true, paths } | { ok: false, cause }`, the cause
  from `gitRunFailureOf`) returned by all three, with every caller migrated to it in the same
  change: each decides from the cause whether to refuse, report or fall back.

### The same tree flips between exit 1 and exit 2 across runs

- **Severity:** Minor · **Effort:** L (root cause unknown) · **User-visible:** yes
- **Mechanism:** a tracked, linked `ref.md` was `chmod 000` after `git add`. Consecutive
  `vat skills build` runs then alternated:
  - some runs gave `INPUT_UNREADABLE` from the git snapshot, exit 2;
  - others gave a `LINK_TARGET_UNREADABLE` finding, exit 1.

  A `git status` between runs changed which one appeared next. The suspected cause is git's stat
  cache sometimes skipping the re-read; this has not been traced. A CI gate sees different exit
  codes for one input.
- **Reproduce:** as above. Run `vat skills build` four times, with one `git status` in between.
- **Fix:** root-cause first; the likely shape is to refresh the index stat data before the
  snapshot.

### Raw git stderr and a false projection-store warning precede a coded refusal

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** before the `INPUT_UNREADABLE` refusal, stderr carries git's own lines
  (`error: unable to index file …`, `fatal: updating files failed`). It also carries the
  projection-store warning "…is not inside a readable git repository … Populating without a
  cache", which is false.
- **Reproduce:** `chmod 000` any file in a git project, then run `vat skills validate`.
- **Where:** [`git-snapshot.ts`](../../packages/utils/src/io/git/git-snapshot.ts) (child stderr
  inheritance), the projection-store open path in `resources`
- **Fix:** capture git's stderr into the refusal, and make the store's warning name the real
  failure.

### Validation reads a filtered member in git's stored form, not the working tree's

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Status:** out of scope by owner ruling. VAT neither refuses nor declines for a non-LFS
  filter; the key's `check-attr filter` pass uses the value only to tell LFS paths apart.
- **Mechanism:** with the projection store on, the cached validation lanes (`vat validate`,
  `vat verify`, `vat resources scan`, `query` and `check`, `vat skill review`, `vat claude context`,
  inventory) read each member's bytes from
  git's object store. A filter that transforms content between the blob and the working tree
  therefore changes what VAT sees:
  - a git-crypt checkout (unlocked): validation reads the ciphertext, so markdown parses as noise,
    its links are not found, and link checks pass with nothing to check;
  - `working-tree-encoding` (for example UTF-16): VAT reads the blob's encoding (UTF-8), not the
    working tree's;
  - `ident`: VAT sees the collapsed `$Id$`.

  Build lanes and `vat rag index` read the working tree, so they are not affected.
- **Reproduce:** in a git-crypt repository, unlock, run `vat validate` with the store on: a
  broken link in an encrypted markdown file is not reported.
- **Where:** [`git-members.ts`](../../packages/utils/src/io/git/git-members.ts) (membership),
  [`git-lfs.ts`](../../packages/utils/src/io/git/git-lfs.ts) (the `check-attr filter` pass)
- **Fix:** if it comes back into scope, exclude a path whose `filter` attribute is set (any value,
  not only `lfs`) from members, so it is read and keyed from disk.

## Windows

### A project on a `subst` or mapped drive, trusted by a `safe.directory` entry, is untested

- **Severity:** Unknown (no test host has one) · **Effort:** S · **User-visible:** on Windows only
- **Mechanism:** git is asked about a folder by its real path, which on such a drive is another drive or a
  share. An entry that names the drive letter may not match it, and git would then refuse the repository.
- **Where:** `gitFolderOf` in [`git-root.ts`](../../packages/utils/src/io/git/git-root.ts)
- **Fix:** run it on Windows with an entry of each spelling.

### A schema bare specifier behind a junction to a share is resolved by Node before VAT refuses it

- **Severity:** Minor (traced, not reproduced: no test host has a share) · **Effort:** M ·
  **User-visible:** only on Windows, for a `node_modules` entry that is a junction to `\\host\share`
- **Mechanism:** a schema reference that is an npm bare specifier is resolved through
  `resolveAssetReference`, which calls `require.resolve`. Node follows a `node_modules` junction to
  wherever it points while it resolves, so it may stat and read the share's `package.json` before
  VAT sees the answer. The schema loader then refuses any resolved path that is a network or device
  path, by its form (`untrustedTextRefusal`), and never reads the schema itself; but the resolver's
  own touches of the share have already happened, and on Windows such a touch can offer the
  operator's credentials to the host.
- **Reproduce:** on Windows, make `node_modules/@x/schemas` a junction to a share holding a package
  with `schema.json`, set a collection's `frontmatterSchema: '@x/schemas/schema.json'` and run
  `vat resources validate`: it refuses the schema, after the share was contacted.
- **Where:** `resolveAsset` in [`schema-loader.ts`](../../packages/resources/src/schema-loader.ts) (the
  refusal); `resolveAssetReference` in `packages/utils` (the resolution); pinned by
  `packages/resources/test/schema-loader-share.test.ts`
- **Fix:** resolve a bare specifier through the guarded link walk (read each `node_modules` link
  before following it), not through `require.resolve`.

### `vat skill test run` cannot start an eval suite for a `url:` skill on Windows

- **Severity:** Minor (traced on macOS, not run on Windows) · **Effort:** M (existing suites move) ·
  **User-visible:** yes, on Windows a refusal in place of the starter `evals.json`
- **Mechanism:** the suite of a skill named by a URL is kept at the subject resolved as a path, so at
  `<repo>/url:https:/host/...`. Windows allows no `:` in a name, so the directory cannot be made. Elsewhere
  it is made, and is an odd place to look for a file the user must fill in.
- **Reproduce:** `vat skill test run url:https://<host>/<skill>.git`, for a repository that ships no
  `evals/evals.json`. On macOS and Linux the run ends with `Reason: bootstrap` and a path under `url:https:`.
- **Where:** `resolveScaffoldEvalsPath` in
  [`run-harness.ts`](../../packages/agent-skills/src/skill-test/run-harness.ts); the skipped case in
  `packages/agent-skills/test/integration/url-subject.integration.test.ts`
- **Workaround:** name a suite with `--evals`.
- **Fix:** keep the suite under one name every system allows, on every system, and say in the changelog
  where an existing one must move.

### `isSingleFsSegment` does not consider Win32 name normalisation

- **Severity:** Minor (unverified; raise it if a reproduction shows traversal) · **Effort:** S ·
  **User-visible:** yes
- **Mechanism:** the guard refuses `.`, `..`, separators, NUL and a drive prefix. Three Windows
  name rules are not covered:
  - Win32 strips trailing dots and spaces from path components, so `".. "` or `"..."` may resolve
    as a parent reference;
  - `a:b` names an NTFS alternate data stream;
  - `CON`, `NUL` and `COM1` are reserved device names.

  Plugin names, marketplace names and versions all pass through this guard before a
  `rm`/`rename`. None of this has been exercised on Windows.
- **Where:** [`path-core.ts:157-167`](../../packages/utils/src/path-core.ts)
- **Fix:** run the hostile-name set on the Windows box first. Then refuse trailing dot/space, `:`
  and reserved device names.

### The JS realpath fallback answers the caller's casing and 8.3 short name, not the on-disk spelling

- **Severity:** Minor · **Effort:** M · **User-visible:** only on a volume that cannot answer a
  final-path query (a RAM disk, some redirectors and virtual drives) or one mounted into a folder
  with no drive letter
- **Mechanism:** every native realpath site (`realpathNativeSync`, `realpathNative`,
  `normalizePath`, the file crawler's identity check) falls back to Node's JS realpath when the
  native call fails with `EISDIR`/`ENOTSUP` or calls the path absent. The JS walk is an
  lstat/readlink walk: it keeps the casing the caller spelled and does not expand an 8.3 short name
  (`PROGRA~1`), nor a `subst` drive or a volume mount point (`lstat` reports a mount point as a
  plain directory). On such a volume two spellings of one directory compare as two paths, and NOT
  always fail-closed: on Windows `path.win32.relative` ignores case, so a mis-cased in-root path
  compares inside (wrong only in a directory marked case-sensitive), and a path spelled through a
  mount point can compare inside or outside depending on how the root was spelled. The crawler's
  cycle guard could walk one directory twice under two spellings, and a containment check could
  refuse an in-root path.
- **Reproduce:** a VHD mounted into a folder on the Windows CI leg
  (`realpath-native-folder-mount.integration.test.ts`: it checks the answer against the path it
  built, and on CI a mount that fails is a failure, not a skip; a developer host that cannot mount
  one skips); otherwise the fallback is pinned by mocking the native call
  (`realpath-native.integration.test.ts`). macOS/Linux have no 8.3 names.
- **Where:** `nativeRealpathNeedsJsWalk` in [`errno-table.ts`](../../packages/utils/src/errors/errno-table.ts)
- **Fix:** after a JS fallback, canonicalise each segment's case from its parent's `readdir`
  listing (the `DirectorySpellingIndex` approach), and expand a `~N` segment the same way.

### On Windows the tree-change suites retry a rename with no real wait, so a transient refusal is a flake

- **Severity:** Minor · **Effort:** S · **User-visible:** no
- **Mechanism:** under win32 `renameFileAtomic` retries a rename refused with contention (`EPERM`,
  `EBUSY`, `EACCES`) up to 6 tries. The five utils suites that fail a rename on purpose replace
  `node:timers/promises` (`tree-change-no-backoff.ts`), so the backoff is recorded and never
  waited — on Windows too. There, the six tries of ANY rename in those files, the un-faulted ones
  included, are then over in microseconds: a real, transient `EPERM` / `EBUSY` from a scanner or
  indexer that the 1.55 s backoff would have absorbed is not, and shows as a flake in whichever
  case made the rename. The CLI fault matrix does not replace the timer and waits the real backoff.
  (The harness's `everyTry`, which those suites and the matrix fail a retried rename with, has run
  green on a Windows host.)
- **Reproduce:** not seen. On Windows, the utils integration files `tree-change-apply`,
  `tree-change-apply-rollback`, `tree-change-apply-edges`, `tree-change-files` and
  `tree-change-win32-retry`.
- **Where:** `tree-change-no-backoff.ts` in the tree-change test kit
- **Fix:** if the flake appears, have the stand-in serve the real wait on a real win32 host (decided
  from the platform read before any test stubs it) and record it elsewhere.

## Test-suite health

### The fault matrix is 490 committed one-statement files and a hand-typed sizing table

- **Severity:** Minor (deferred scope) · **Effort:** M · **User-visible:** no
- **Mechanism:** each matrix file is one `planMatrixShard(<TABLE>['<case>'], <index>)` statement.
  The files exist to keep a file under the 40-injection limit and the per-file duration budget.
  How many files a case gets is 40 integer literals typed by hand in two shard tables, and a
  third test holds the files and the tables to each other both ways. The number of injections a
  case selects is the host's (the filesystem's case behaviour, the Node version), so a table sized
  on one host overflows on another and is found by a CI red. Windows totals have not been measured.
- **What a user sees:** nothing. A contributor adding a traced call to an install or a build may
  have to add files and edit a table on a host they cannot run.
- **Where:** [`cases/install-family.ts`](../../packages/cli/test/fault-matrix/cases/install-family.ts),
  [`cases/build-family.ts`](../../packages/cli/test/fault-matrix/cases/build-family.ts),
  `shardFilesFor` in [`select.ts`](../../packages/cli/test/fault-matrix/select.ts), and the
  `fault-matrix-*` files under `packages/cli/test/integration/`
- **Fix:** compute the shards at run time from the trace — no committed shard files, no sizing
  table, no consistency test, no overflow on a new host. Separately, measure whether a sampled
  matrix on a pull request (one errno per fault class per call) with the exhaustive one nightly
  would still have caught the defects the exhaustive one found, before choosing it.

### `--force` over a marketplace VAT did not make has no fault-matrix lane

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** the plugin-install matrix lanes named `…/force` no longer pass `--force` — they
  install over a marketplace that carries VAT's marker, so the marker path is what the matrix runs
  under every errno class. The `force` ownership override itself (`planPackageInstall` with
  `force: true`: replace a marketplace directory nothing shows VAT installed) is covered by unit
  and integration tests only, so no injected fault is ever placed inside that replace. Read from
  the cases, not run.
- **What a user sees:** nothing from the matrix. The rollback of a `--force` install that fails
  midway over someone else's marketplace clone is unproven under faults.
- **Where:** `pluginInstallCase` in
  [`install-family.ts`](../../packages/cli/test/fault-matrix/cases/install-family.ts)
- **Fix:** add a variant whose prior marketplace is unmarked and whose argv carries `--force`, with
  its own shard table entry; rename the existing `…/force` variants for what they now run.

### The fault matrix cannot see a fault answered as "absent"

- **Severity:** Important · **Effort:** L · **User-visible:** no
- **Mechanism:** three gaps, one consequence — the class "absent concluded from could-not-look" is
  the one the matrix is structurally blind to. (1) `existsSync` is not in the harness's op table
  (`OPS`), so no injection point is ever selected at such a probe; every file on the ratchet still calls it
  (the `no-existssync` ratchet). (2) Invariant I8 judges only a refusal built from a classified
  fault: a verb that catches an injected `EACCES` and refuses with a hand-built "does not exist"
  passes I1, I2 and I4 and skips I8. (3) At exit 0 only the units are held to golden, so a refused
  probe of an OPTIONAL input (absent in the fixture) that the verb reads as "absent" passes.
  Read from the invariants; the size of the red is unknown until (1) is switched on.
- **What a user sees:** nothing from the matrix — that is the defect. A verb with this bug tells
  them "not found" (or builds, installs or audits without the file, exit 0) when the truth is that
  the OS refused the look: a permission, a full disk, a stale mount. They go looking for a file
  that is there. The commit that added the matrix says it runs every destructive verb under every
  errno class; it does not run this class. Parked for this release by the controller.
- **Where:** `OPS` in [`fault-spec.ts`](../../packages/utils/src/testing/fault-spec.ts),
  `refusalOwedByTable` and `exitedZero` in
  [`invariants.ts`](../../packages/cli/test/fault-matrix/invariants.ts)
- **Fix:** trace `existsSync` as an op whose injected fault makes it answer `false` (what the OS
  does), then triage what goes red file by file as the ratchet shrinks; require a classified fault
  under a `refused`- or `exhausted`-class injection; fail an exit-0 run whose `refused` injection no
  finding names. Not a local change: each file on that ratchet is a potential red.

### The fault matrix sees inside a recursive removal only by load order

- **Severity:** Important · **Effort:** M · **User-visible:** no
- **Mechanism:** Node's recursive `fs.rm` / `fs.promises.rm` capture `lstat`, `readdir`, `rmdir` and
  `unlink` from the `fs` module once, the first time anything in the process removes a tree. On
  Node 22 a recursive `rmSync` triggers that capture, and every test's cleanup calls one; on
  Node 24 and later `rmSync` is native and only an `fs.rm` does. When the capture happens outside a
  fault session it holds the unwrapped functions, and from then on no session traces or fails a
  call inside a removal — only the `rm` call as a whole. `removeOnce` removes with recursive
  `fs.rm`, so whether the matrix can fail one child of a tree being removed depends on the Node
  version and on what ran earlier in the test file. Traced with a probe that wraps `fs.readdir`
  after an `rmSync`: 0 wrapped calls on Node 22, 5 on Node 24 and 26.
- **What a user sees:** nothing from the matrix. A remove that half-finishes on a refused child is
  the case whose report (`RUN_INCOMPLETE`, what is left) is unproven on the Node floor.
- **Where:** `installFaultFs` in [`fault-fs.ts`](../../packages/utils/src/testing/fault-fs.ts);
  `removeOnce` in [`files.ts`](../../packages/utils/src/io/fs/tree-change/files.ts)
- **Fix:** either remove with VAT's own walk (the harness header already says a verb that wants
  per-file fault coverage must not use a natively recursive call), or have `installFaultFs` make
  Node's capture happen under its wrappers before any removal runs. Both change which calls every
  matrix file traces, so expect new cases and run the whole matrix on the Node floor and on the
  current Node.

### Tests in the wrong tier

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** the [tier table](../writing-tests.md#test-classification-rules) puts a test that
  drives the built `vat` CLI end to end in System; spawning a helper such as `git` is Integration.
  Some integration files still drive the built CLI. Grepping integration files for `bin.js`,
  `executeCli`, `runCli`, `getBinPath` and `dist/bin` finds candidates, most under
  `packages/cli/test/integration` and `packages/lab/test/integration`; each needs reading, since a
  match can name a binary without running it.
- **Where:** [`packages/cli/test/integration/`](../../packages/cli/test/integration/),
  [`packages/lab/test/integration/`](../../packages/lab/test/integration/)
- **Fix:** move each file that runs the built CLI end to end to `*.system.test.ts` by rename. Never
  raise a budget or add an allowlist entry for one.

### Exit-code matrix scenarios that never run on CI

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** three `ok` scenarios skip on every CI runner, because the runners provision none
  of their prerequisites:
  - `skill test run → ok` needs a `claude` binary;
  - `rag query → ok` needs the cached ONNX model;
  - `doctor → ok` needs the live npm registry, and its probe and the child each ask separately,
    so the two can race.

  The skips are named, but these rows are verified only on a developer's machine.
- **Where:** [`exit-code-matrix.ts:600, 828, 881`](../../packages/cli/test/system/test-helpers/exit-code-matrix.ts)
- **Fix:** make each hermetic:
  - put a fake `claude` and a fake `npm` on the child's `PATH`;
  - add a tiny fixture embedding model;
  - or provision both in CI.

### Nothing enforces that a non-overridable code is refused as an override key

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** codes such as `SETTINGS_*` and `AGENT_*` are
  emitted by verbs that read no validation config. Each was made non-overridable by hand, and
  no test asserts the class. A new code from such a verb would be accepted as a
  `validation.severity` key and silently ignored.
- **Where:** [`validation-codes.ts`](../../packages/schema/src/validation-codes.ts)
- **Fix:** derive overridability from the emitting lane, or assert it per code in the schema tests.

### `skill test run`'s `evals[]` row is never exercised by a tagged example

- **Severity:** Minor · **Effort:** S · **User-visible:** no
- **Mechanism:** the populated `skill test run` example is a dry run, so its `data.evals` is `[]`.
  No tagged example carries an `{ id, passed }` row, so the row's schema is never checked against
  a real document. Producing one needs a real graded run.
- **Where:** [`skill-test.md`](../../packages/cli/docs/skill-test.md) tagged examples,
  [`run-schema.ts:31`](../../packages/cli/src/commands/skill/test/run-schema.ts)
- **Fix:** add a trimmed example from a real run with at least one graded eval.

### The committed verdict deltas are never reconciled against an observation in the gate

- **Severity:** Minor · **Effort:** L · **User-visible:** no
- **Mechanism:** the gate checks that `verdict-deltas.yaml`'s changelog references resolve both
  ways. Whether its entries match what the two builds actually do is shown only by a local
  crucible run over a private subjects file, and that run leaves no artifact.
- **Where:** [`verdict-deltas.yaml`](../../packages/lab/data/verdict-deltas.yaml)
- **Fix:** record which tree the last passing crucible ran on, or commit a public subject the gate
  can run.

### A `resources query` row declared `reshaped` proves only the exit code

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** a declared reshape covers every document difference on the row. A
  `resources query` document has no findings layer, so a candidate returning different *rows*
  passes.
- **Where:** [`verdict-deltas.yaml`](../../packages/lab/data/verdict-deltas.yaml) (`resources-query:sql/…`)
- **Fix:** compare `data.rows` as the verdict for `resources-query` rows, or note the limit beside
  the entry.

### Verdict-delta markers have two blind spots

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** a `<!-- verdict-delta:… -->` marker that sits outside any bullet, and that
  nothing cites, is invisible to the both-ways test. Separately, the markers ship into
  `CHANGELOG.md` at the stable fold. They are HTML comments, so they do not render, but they are
  noise in the file.
- **Where:** [`deltas.ts`](../../packages/lab/src/facets/verdict/deltas.ts),
  [`committed-verdict-deltas.integration.test.ts`](../../packages/lab/test/integration/committed-verdict-deltas.integration.test.ts)
- **Fix:** refuse an orphan marker, and strip markers in the stable fold once the deltas file is
  re-baselined.

### A unit suite's reads of docs outside its package are hand-kept turbo inputs

- **Severity:** Minor · **Effort:** M · **User-visible:** no
- **Mechanism:** a unit test that reads a doc outside its own package (the resources data-claim
  lists suite reads the validation-codes reference, the collection-validation guide, the
  architecture docs, the CLI resources reference and two skills) is re-run on an edit to that doc
  only if the doc is an input of the package's `test:unit` task. The generic `test:unit` entry and
  every per-package override (schema, dev-tools, lab) carry the same list by hand, and nothing
  compares a suite's reads with its inputs: `validate-structure` holds each override to the generic
  entry's inputs, so a doc missing from all of them, or one listed that no suite reads any more,
  stays green. A missing doc lets turbo replay a cached pass after the doc changes; CI's cold run
  still catches it.
- **Reproduce:** add a `read('docs/<another>.md')` assertion to a resources unit test without
  touching `turbo.json`; run `bun run test:unit` twice, editing that doc in between: the second
  run replays the first.
- **Where:** the `test:unit` entries of the root [`turbo.json`](../../turbo.json); the readers are
  found by `git grep` for repo-root doc paths under `packages/*/test/` (unit tier).
- **Fix:** a `validate-structure` check comparing each unit test's repo-root doc reads with its
  package's `test:unit` inputs, both ways. A literal scan is not sound: fixture literals such as
  `'docs/README.md'` name real repo files, so the check needs the reads to go through one helper it
  can find (or a declared list per suite), not a path literal.

## Dependencies

### An adopter installing rag-lancedb resolves sharp 0.33.5

- **Severity:** Minor · **Effort:** S once upstream moves · **User-visible:** in an adopter's own audit
- **Mechanism:** GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c and GHSA-wq5f-xc86-pv6w (libvips) are
  fixed in sharp 0.35.0 to 0.35.5. `@lancedb/lancedb` (0.39.0 through the latest, 0.41.0) pins the
  optional dependency `@huggingface/transformers` 3.0.2, which declares `sharp ^0.33.5`, so an
  adopter's install resolves 0.33.5. VAT's root `overrides` pin sharp 0.35.5 for its own tree only.
  Exposure: VAT never imports `@huggingface/transformers` or sharp; lancedb loads transformers only
  for its own embedding functions, which VAT does not use (it supplies its own embedding provider).
- **Reproduce:** resolve the published packages' declared dependencies with no root `overrides`
  (`npm install --package-lock-only` in a workspace mirroring their manifests) and scan the lockfile
  with osv-scanner and an empty config.
- **Where:** `packages/rag-lancedb/package.json` (`@lancedb/lancedb`)
- **Fix:** move to a `@lancedb/lancedb` whose `@huggingface/transformers` admits sharp ≥ 0.35.5, then
  re-register the sharp override in `OVERRIDE_REGISTER` as safe for adopters.

### A markdown paragraph of many thousand lines parses in the square of its lines

- **Severity:** Minor · **Effort:** S once upstream moves · **User-visible:** yes, on a slow or busy
  machine such a file can be refused at `timeMs` on one run and admitted on the next
- **Mechanism:** `resolveAllText` in micromark (`lib/initialize/text.js`, 4.0.2 and 4.0.3) merges
  adjacent text events with one `events.splice` a line, and each shifts the rest of the paragraph's
  event list. The shift is a fast block move while the list is in V8's young generation. Once a
  collection has moved the list to the old generation, with young events in it, V8 copies it an
  element at a time and records each: about 20 times slower. Which one a parse gets depends on when
  the collections fall, so the same file on the same machine takes one time or about ten times it.
- **Reproduce:** time `parseMarkdownContent` over 16,385 lines of `@a<n>.md`, 25 times in one
  process: some take 0.2 to 0.5 s, the others 1.6 to 3 s. With a blank line between them none is slow.
- **Where:** [`remark-parser.ts`](../../packages/resources/src/remark-parser.ts) `openRemarkSession`
- **Fix:** upstream, collect the merges and apply them in one pass, as 4.0.3 already does for line
  suffixes (`micromark-util-edit-map`); then raise the `micromark` range. A `patchedDependencies`
  entry would fix this repository's own tree only, never an adopter's install.

## Queries and checks

### On Node 22 a check or a query is given a text only up to its first NUL

- **Severity:** Minor · **Effort:** S · **User-visible:** yes, a text shorter than it is, with no error
- **Mechanism:** `node:sqlite` of Node 22 ends a text it returns at the first NUL; Node 24 returns it whole. The rows
  of a reduce's statements are judged in SQL and refused (`refusingNuls`); those of a check or a query are not.
- **Reproduce:** `vat resources query "SELECT 'a' || char(0) || 'b' AS x"` gives `a` on Node 22.
- **Where:** [`sql-gate.ts`](../../packages/projection-sqlite/src/sql-gate.ts) (`runGated`)
- **Fix:** judge the columns of those statements too, or require a Node that returns such a text whole.

## Maps

### A file whose path holds a line break reaches no map

- **Severity:** Minor · **Effort:** M · **User-visible:** yes
- **Mechanism:** the listing of a tree leaves such a path out, and a glob's `**` crosses no line break. The
  credentials rule replaces line breaks before it matches; `include`, `exclude` and `unmapped` do not.
- **Reproduce:** commit a file whose name holds a line break, under a map with `include: ['**']`: the map's
  routes table does not name it, and no finding does.
- **Where:** [`router.ts`](../../packages/resources/src/projection/router.ts) (`compileGlobs`)
- **Fix:** list such paths, and have every path glob match across a line break.

### Tracked files under `.claude/worktrees` reach no map

- **Severity:** Minor · **Effort:** S · **User-visible:** yes
- **Mechanism:** the population leaves `.claude/worktrees` out as other checkouts of the repository, whether
  git tracks a file there or not, and maps are given only what the population holds.
- **Reproduce:** `git add -f .claude/worktrees/a.txt` under a map with `include: ['**']`: the map's routes
  table does not name it, and no finding does.
- **Where:** [`file-crawler.ts`](../../packages/utils/src/io/fs/file-crawler.ts) (the paths no crawl enters)
- **Fix:** leave out only what git does not track there, or report each tracked file left out.

## Docs

### The changelog needs consolidating before 0.2.0 stable

- **Severity:** Important · **Effort:** L · **User-visible:** yes
- **Mechanism:** two problems:
  - `.changes/v020-stable-foundation.md` still announces as `Breaking` many report-contract moves
    between two release candidates, on surfaces the last stable release never had. The rule says
    those fold into `Added`. (Its filesystem-fault, install and build entries were checked against
    the last stable; the report-contract entries were not.)
  - `CHANGELOG.md` `[Unreleased]` still states behaviour that has changed: Node `>= 22.13.0`
    (lines 85-86, 442), `vat rag index` "`status: partial`" (125, 988), "`system-error`" (804),
    and two `Breaking` entries for one RAG filter change.

  Some of the `rc`-only bullets carry `verdict-delta` markers that the lab test requires. Those
  markers must move to the `Added` bullets in the same change.
- **Where:** [`CHANGELOG.md`](../../CHANGELOG.md), [`.changes/`](../../.changes/)
- **Fix:** rewrite `[Unreleased]` against the last stable, fold the fragments, and re-point every
  `changelog:` reference in `verdict-deltas.yaml`.

### Nothing checks the release-notes size before a stable publish

- **Severity:** Important (fails the publish after npm has already published) · **Effort:** M ·
  **User-visible:** no
- **Mechanism:** `publish.yml` passes the extracted changelog section to
  `gh release create --notes-file` after npm publish and both marketplace publishes. The folded
  section is about 157 KB. GitHub's limit on a release body is unmeasured; 125,000 characters is
  the figure recalled. `pre-publish --release-readiness` has no size check. The rule file also
  cites a vendor claim ("states no maximum") that is not cached under `docs/external/`.
- **What a user sees:** if the limit is below the section's size, the stable release is on npm and
  both marketplace branches are published, and the workflow then fails at its last step: no GitHub
  release, no release notes, a red publish run for a version that cannot be re-published. An
  adopter sees a new version with no notes. Parked for this release by the controller.
- **Where:** [`pre-publish-check.ts`](../../packages/dev-tools/src/pre-publish-check.ts),
  [`changelog-adopter-visible.md`](../../.claude/rules/changelog-adopter-visible.md)
- **Fix:** measure the limit, add a size check to release-readiness, and cache the vendor page.
