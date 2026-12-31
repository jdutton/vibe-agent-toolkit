### Fixed

- **A built skill, plugin or marketplace could hold a file git ignores, or one outside the project,** when a symbolic link led
  to it, and no command said so. 0.1.42 and earlier, and the 0.2.0 release candidates, are affected.
  - **What to do:** look in the bundles you published for files reached by a link. A bundle holds only copies, so list the links
    in the source of each release (`git ls-tree -r <tag>`, mode `120000`) and see where they lead. Replace any password, key or
    token you find: removing the bundle does not take it back.
  - Such a file is now refused by `vat validate`, `build`, `skills validate`, `skills package`, `audit`, `claude plugin build` and
    `marketplace publish`: `LINK_TO_GITIGNORED_FILE` or `LINK_OUTSIDE_PROJECT` for a skill, `INPUT_UNREADABLE` (exit 2) for a
    plugin's or marketplace's own files, all of them named at once.
- **A file under `.git` could be bundled,** and `.git/config` can hold a token. It never ships now. If you published one, replace
  what it held.
- **`vat skills build` bundled a file when git could not say whether it is ignored.** It is now `LINK_TARGET_UNREADABLE`. Make
  `git status` work in that folder.
- **A submodule's tracked file is no longer reported as ignored,** and its ignored file now is: each file is asked about in its
  own repository.

### Breaking

- **Some links that built before are refused.** Copy the file into the project, or name the file itself under `files:`:
  - a package linked from outside the repository, by `npm link` or from a pnpm store outside the project;
  - a link into a submodule, into another repository inside the project, or from outside a repository into one, as a plugin
    `source` may have;
  - without the repository, as in a container that holds only the project's folder: a link that leaves the folder, which
    includes one to a workspace package beside it.
