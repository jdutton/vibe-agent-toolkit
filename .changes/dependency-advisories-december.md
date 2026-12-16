### Security

- **`@vibe-agent-toolkit/utils` now requires `tar` ^8.0.2, `@vibe-agent-toolkit/agent-skills` and
  `@vibe-agent-toolkit/resource-compiler` require `glob` ^14.0.6, and `@vibe-agent-toolkit/cli` and
  `@vibe-agent-toolkit/resources` require `semver` ^7.8.6**, so a fresh install no longer resolves
  the node-tar, glob and semver versions with newly published advisories (tar 7.x has no fixed
  release). Reinstall to pick them up; no code change is needed. A tar archive holding a tape volume
  header that declares a body is now refused as unreadable; before, the header was listed as an entry
  VAT does not read.
- **`@vibe-agent-toolkit/resources` still installs css-what 6.x** (three moderate selector-parsing
  advisories, fixed only in 8.1.0) through `markdown-link-check`, whose `cheerio-select` accepts no
  newer. VAT hands it fixed selectors only; no action needed.
