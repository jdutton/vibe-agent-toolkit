### Breaking

- **A directory VAT cannot list under a `files:` pattern stops `vat skills build`, `vat build`,
  `vat claude plugin build` and `vat skills validate`** (exit 2). Its files were left out of the skill
  without a word. Make it readable, or narrow the pattern. `vat audit` reports it as
  `SCAN_PATH_UNREADABLE` for that skill and goes on.
- **`vat skill test run` refuses a skill source holding a named pipe, socket or device**
  (`INPUT_UNREADABLE`), which was left out without a word. Remove it.
- **An `npm:` skill source is looked for only in `node_modules` of the repository and the directories
  above it.** `NODE_PATH` and Node's global folders are no longer searched: install the package in the
  repository.
- **A `url:` skill source that is a `.zip` follows at most 5 redirects**, and is refused when its server
  sends it compressed again (`Content-Encoding`).
- **`collectPreBuildGlobFindings` (`@vibe-agent-toolkit/agent-skills`) requires a third argument**
  (library only): `'refuse'` to throw on a directory it cannot list, `'report'` to get it in the new
  `unreadable` list of the result.
- **`computeDirContentHash` (`@vibe-agent-toolkit/agent-skills`) is removed** (library only), with no
  replacement.

### Changed

- **A `.zip` skill source is downloaded through the proxy your environment names** (`HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY`). List the host in `NO_PROXY` to reach it directly.
- **A `.zip` skill source has 5 minutes to download**, not 30 seconds, but a slow server is given up on
  sooner: 10 seconds to connect, 15 for the headers, 30 with no data.
- **The hashes in `vat skill test run`'s `provenance.json` change once for the same skill.** Do not compare
  them with those of an earlier version.
- **`vat audit --warn-unreferenced-files` no longer reports a directory whose name ends in `.md`**, nor
  the files behind a link with such a name.
- **`@vibe-agent-toolkit/utils` now depends on `glob`**, so every package that uses it installs it.

### Added

- **`@vibe-agent-toolkit/utils/expand`: `expandFilePattern`**, the files a glob pattern names in one
  directory. It throws on a directory it cannot list.
- **`@vibe-agent-toolkit/utils/io`: `operatorEnvironment`**, the live environment, to look names up in.
- **`@vibe-agent-toolkit/utils/process`: `spawnSync`**, counted.
- **`@vibe-agent-toolkit/utils/path`: `nodeModulesAbove`**, the `node_modules` directories Node searches
  from a directory upwards.
- **`@vibe-agent-toolkit/agent-skills`: the type `UnreadableGlobPath`**, a row of that `unreadable` list.

### Fixed

- **A login or an http(s) query in the URL of a `url:` skill source is no longer written to
  `staged.manifest.json`, the entries of `provenance.json`, or the message of a failed fetch.** If you
  shared those, change the login. Known gap: when that URL is the skill `vat skill test run` tests, the
  report's `data.skill` and the harness directory's name still show it: use a git credential helper.
- **A `.zip` skill source with a query after its name (`https://host/skill.zip?signature=...`) is
  downloaded.** It was taken for a git repository and refused.
- **`vat audit --warn-unreferenced-files` reports a directory it cannot list as `SCAN_PATH_UNREADABLE`.**
  The files in it were left out without a word.
- **On Windows, `vat audit --warn-unreferenced-files` names files with forward slashes**, and finds a file
  that a skill mentions as `references/a.md` without linking it.
- **`vat skill test run` no longer writes its starter `evals.json` over one saved while it ran**, or through
  a dangling link.
