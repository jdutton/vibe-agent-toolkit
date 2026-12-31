### Fixed

- **A built skill, plugin or marketplace could hold a file git ignores, or one outside the project,** when a symbolic link led
  to it, and no command said so. 0.1.42 and earlier, and the 0.2.0 release candidates, are affected.
  - **What to do:** after upgrading, rebuild before you publish. If the build is refused, delete `dist/skills` and
    `dist/.claude`: a refused build leaves the earlier output there, and publish would ship it.
  - **For what is already published:** list the links in each release's source (`git ls-tree -r <tag>`, mode `120000`), compare
    the bundle's files with the tag's, and repeat in each submodule. Replace any password, key or token you find: removing the
    bundle does not take it back.
  - For a skill, `vat skills build`, `skills package`, `skills validate`, `build`, `validate` and `audit` now refuse such a file
    with `LINK_TO_GITIGNORED_FILE`, `LINK_OUTSIDE_PROJECT` or `LINK_TARGET_UNREADABLE` (exit 1). For a plugin's or a
    marketplace's own files, `build`, `claude plugin build` and `claude marketplace publish` refuse it with `INPUT_UNREADABLE`
    (exit 2), all of them named at once, before anything is written.
  - `vat validate` also checks the files a marketplace's config names and each plugin's `source:` folder. Neither it nor
    `vat audit` looks inside a plugin's folder: build it to find out.
- **The advice to `allow` an ignored file once its risk has been reviewed is gone.** `validation.allow` and `validation.severity`
  silence the finding; the file does not ship. Name it under `files:`.
- **A file under `.git` could be bundled,** and `.git/config` can hold a token. It never ships now. If you published one, replace
  what it held.
- **`vat skills build` bundled a file when git could not say whether it is ignored.** It is now `LINK_TARGET_UNREADABLE`. Make
  `git status` work in that folder.
- **A submodule's tracked file is no longer reported as ignored,** and its ignored file now is: each file is asked about in its
  own repository.

### Breaking

- **A file that the config, a document or a plugin's own file reaches through a symbolic link is refused** when it is ignored,
  outside the repository, or untracked outside the config's folder, whatever made the link. The message says what to do: name
  the file itself, or have your build copy it into the project and name the copy. This includes:
  - a package manager's or a workspace's link: `node_modules/foo/x` where `foo` leads into `.pnpm`, a workspace package's build
    output, `node_modules/.bin/tool`. A tracked file through a workspace link still ships when the config names it, and so does
    a package installed as a real folder;
  - `npm link`, a package store outside the repository, and a worktree's `node_modules` linked to another checkout;
  - a build's output through a link: `dist/latest`, `dist/x -> ../build/x`, `bazel-bin`, Nix's `result`, or a tracked link to a
    generated file;
  - any link in a project that itself sits in an ignored folder of a larger repository;
  - a link into a submodule or another repository inside the project and, with no repository, a link that leaves the project's
    folder;
  - a readme, license, changelog, `plugin.json` or plugin `source:` that is a link to such a file or folder.
