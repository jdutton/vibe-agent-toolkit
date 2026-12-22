### Security

- **`@vibe-agent-toolkit/resources` now requires `parse5` ^8.1.1**, so the HTML link parser no longer
  resolves a parse5 7.x with GHSA-wp8c-jm64-5g84 (CVE-2026-133245: a crash from a pair of lone
  surrogates). Reinstall to pick it up. An install still carries parse5 7.x through
  `markdown-link-check`, whose `cheerio` 1.2.0 (its newest release) accepts no newer; it parses only
  the HTML rendered from your own markdown when checking external links, so no action needed.
