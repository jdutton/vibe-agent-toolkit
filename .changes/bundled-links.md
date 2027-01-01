### Fixed

- **A built skill, plugin or marketplace could hold a file git ignores, one outside the project, or one under `.git`,** when a
  link led to it, and no command said so. 0.1.42 and earlier, and the 0.2.0 release candidates, are affected. The build now
  refuses such a file and says what to do: [what a bundle may hold](https://github.com/jdutton/vibe-agent-toolkit/blob/main/docs/architecture/skill-packaging.md#what-a-bundle-may-hold).
  A file a skill holds or links to is a finding, exit 1; `claude plugin build` and `claude marketplace publish` exit 2 for any other.
  - **What to do:** after upgrading, rebuild before you publish. If the build is refused, delete `dist/skills` and
    `dist/.claude`: a refused build leaves the earlier output there, and publish would ship it.
  - **For what is already published:** list the links in each release's source (`git ls-tree -r <tag>`, mode `120000`), compare
    the bundle's files with the tag's, and repeat in each submodule. Replace any password, key or token you find: removing the
    bundle does not take it back.
- **A submodule's tracked file is no longer reported as ignored.** Its ignored file now is.

### Breaking

- **A file reached through a symbolic link is refused when git ignores it, it is in another repository, or it is outside the
  project,** whatever made the link: pnpm, a workspace, `npm link`, `dist/latest`, a readme or license that is a link. Name the
  file itself under `files:`, or have your build copy it into the project and name the copy.
- **A document's link into a repository inside the project** (a submodule, a clone, a git worktree) is refused for a file that
  the project ignores or that repository has not committed, and for a submodule whose `.git` is gone. Commit the file there, or
  do what the message says.
- **A document's link to a new file above the config's folder** is refused until the file is added to git.
- **A skill whose folder is a link** out of the project or to an ignored folder is refused. Name its real path, or put the
  folder there.
- **`validation.allow` and `validation.severity` never make a refused file ship.** Name a file git ignores under `files:`.
- **`vat skills build` refuses a file when git cannot say whether it is ignored** (`LINK_TARGET_UNREADABLE`). Make `git status`
  work in that folder.
- **`vat resources validate` judges a link by the file it leads to,** in a document's text (`LINK_TO_GITIGNORED`) and its
  frontmatter (`FRONTMATTER_LINK_TO_GITIGNORED`), so a run that passed can fail. Link to a file git tracks.
