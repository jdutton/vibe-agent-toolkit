### Security

- **`@vibe-agent-toolkit/resources` now requires `parse5` ^8.1.1**, so the HTML link parser no longer
  resolves a parse5 7.x with GHSA-wp8c-jm64-5g84 (CVE-2026-133245: a crash from a pair of lone
  surrogates). `markdown-link-check`, which brought in parse5 7.x too, is removed.
  Reinstall to pick it up.
