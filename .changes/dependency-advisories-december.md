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
- **`@vibe-agent-toolkit/resources` still installs domutils 3.x** (two high and four moderate advisories,
  GHSA-42h4-gpjh-8xhf, GHSA-5pwf-qwq7-cwxj, GHSA-67qx-9g9r-35qr, GHSA-f3vc-4w2g-4762,
  GHSA-pvqx-4ghw-x6gp and GHSA-qx47-vpjg-465w, fixed only in 4.1.0) through `markdown-link-check`, whose `cheerio` 1.2.0 (its newest
  release) stops working on domutils 4, so do not override it. It is used only by
  `vat resources validate --check-external-urls` and `ExternalLinkValidator`, on one URL at a time from the
  files you check. A link written to carry very deep markup can make that run slow, never wrong: check
  external URLs only in files you trust until a fixed `cheerio` is out.
