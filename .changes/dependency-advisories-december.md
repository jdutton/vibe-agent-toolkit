### Security

- **`@vibe-agent-toolkit/utils` now requires `tar` ^8.1.2, `@vibe-agent-toolkit/agent-skills` and
  `@vibe-agent-toolkit/resource-compiler` require `glob` ^14.0.6, and `@vibe-agent-toolkit/cli` and
  `@vibe-agent-toolkit/resources` require `semver` ^7.8.6**, so VAT's own dependencies no longer resolve
  the node-tar, glob and semver versions with newly published advisories (tar 7.x has no fixed
  release). Reinstall to pick them up. An install that includes `rag` still carries tar 7 through
  onnxruntime-node, which uses it only in its own install script, never on archives VAT reads.
- **Tar archives are now read by the tar 8 parser, which is stricter; a tarball that no longer installs
  was refused for one of these reasons, so repack it with a current `tar`.** Now refused as unreadable:
  a duplicate or malformed PAX header, `path`, `linkpath` or `size` in a global PAX header, a GNU long
  name after a PAX header, a PAX `size` on a directory, bytes after a lone empty block, a leading empty
  block, and a tape volume header or link that declares a body. A PAX GNU sparse file and an old-GNU `N`
  name record are listed as types VAT does not read, so they are refused as such. A file or directory
  header that carries a link name is now accepted. A metadata record too large to read is refused as
  unreadable, where it was refused as a special entry.
- **`@vibe-agent-toolkit/resources` still installs css-what 6.x** (three moderate selector-parsing
  advisories, fixed only in 8.1.0) through `markdown-link-check`, whose `cheerio-select` accepts no
  newer. VAT hands it fixed selectors only; no action needed.
