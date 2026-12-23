### Breaking

- **A directory VAT cannot list under a `files:` pattern stops `vat skills build`, `vat build`,
  `vat claude plugin build`, `vat skills validate`, `vat validate`, `vat verify` and `vat skill review`**
  (exit 2). Its files were left out of the skill without a word. Make it readable, or narrow the pattern.
  `vat audit` goes on, and reports `SCAN_PATH_UNREADABLE` on each skill that needs it; `--exclude` drops that.
  A directory that lists its names but lets none of its files be looked at counts too.
- **An http(s) URL with a `\` in its login (`https://corp\user:password@host/...`) is refused**, wherever a
  command takes a git or `.zip` URL: programs disagree on which server it names. Write `%5C` for the `\`.
- **`vat skill test run` refuses a URL given as `--out` or `--workdir`** (`USAGE_INVALID`). It made
  directories named after the URL, its login included.
- **`vat skill test run` needs `--evals` for a `url:` skill with a query, unless the skill ships its own
  `evals.json`** (`USAGE_INVALID`). VAT hides the query, so it cannot keep a suite for it by name.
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
- **`vat claude marketplace publish` shows an `ssh://` remote with its user** (`ssh://git@host/...`), so the
  `git push` it suggests works, and shows any URL as you wrote it, less its login and query.
- **`vat skill test run` keeps the harness directory and starter `evals.json` of a `url:` skill with a login
  under a new name.** Move an `evals.json` you filled in to the path the next run prints.
- **Each `vat skill test run` of a `url:` skill with a query gets a harness directory of its own.** Under
  `--workdir`, which VAT never empties, they pile up: remove old ones, or use `--out` instead.
- **`vat audit --warn-unreferenced-files` no longer reports a directory whose name ends in `.md`**, nor
  the files behind a link with such a name. The link itself is still reported.
- **`vat audit --warn-unreferenced-files` lists files in path order.**
- **`@vibe-agent-toolkit/utils` now depends on `glob`**, so every package that uses it installs it.

### Added

- **`@vibe-agent-toolkit/utils/expand`: `expandFilePattern`**, the files a glob pattern names in one
  directory. The caller says what one it cannot list does: `unreadable: 'refuse'` throws, `{ degrade }` is told.
- **`@vibe-agent-toolkit/utils/io`: `operatorEnvironment`**, the live environment, to look names up in.
- **`@vibe-agent-toolkit/utils/process`: `spawnSync`**, counted.
- **`@vibe-agent-toolkit/utils`: `shownUrl` and `hideUrlSecrets`**, a URL, or a text that quotes some, without
  logins and http(s) queries, and `loginCannotBePlaced`, whether a URL's login cannot be told from the rest.
- **`@vibe-agent-toolkit/utils/path`: `nodeModulesAbove`**, the `node_modules` directories Node searches
  from a directory upwards.
- **`@vibe-agent-toolkit/agent-skills`: the type `UnreadableGlobPath`**, a row of that `unreadable` list.

### Fixed

- **A login in a URL you give a command, or the query of an http(s) one, no longer reaches what VAT prints,
  names or writes**, nor does one in the places listed here. A URL in a project's own files can still be
  quoted elsewhere: `vat inventory` prints an MCP server's `url` as it is written.
  If you shared any of these, change the login: the report, harness directory, `staged.manifest.json` and
  `provenance.json` of `vat skill test run`; `data.provenance.url` of `vat audit <git-url>`, and the clone
  `--debug` keeps; the sources in `vat corpus scan`'s `summary.yaml`; the commit message
  `vat claude marketplace publish` writes from `publish.sourceRepo`; the URL of an MCP server in audit
  evidence; and the refusal and `--debug` log of any command given such a URL. The query is shown as `?***`.
- **A `.zip` skill source with a query after its name (`https://host/skill.zip?signature=...`) is
  downloaded.** It was taken for a git repository and refused.
- **A `.zip` skill source can carry a login** (`https://user:password@host/skill.zip`), sent when the server
  asks for one. It was refused.
- **A query on a GitHub `/tree/` URL is no longer read as part of the ref or the path.**
- **`vat audit --warn-unreferenced-files` reports a directory it cannot list as `SCAN_PATH_UNREADABLE`**, on
  each skill that holds it. The files in it were left out without a word.
- **On Windows, `vat audit --warn-unreferenced-files` names files with forward slashes**, and finds a file
  that a skill mentions as `references/a.md` without linking it.
- **`vat skill test run` no longer writes its starter `evals.json` over one saved while it ran**, or through
  a dangling link.
