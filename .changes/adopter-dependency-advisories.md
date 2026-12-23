### Security

- **`@vibe-agent-toolkit/resources` no longer installs `markdown-link-check`, and
  `@vibe-agent-toolkit/utils` requires `proxy-agent` ^8.0.3**, so VAT no longer brings in basic-ftp 5.3.1.
  Reinstall to pick it up. If your package manager's `why basic-ftp` (`npm explain`, `bun why`,
  `pnpm why`) still shows 5.x under a VAT package, delete that lockfile entry and install again.
- **GitHub withdrew picomatch [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)
  (ReDoS on a crafted extglob such as `+(*a)`) on 2026-11-18, so VAT no longer carries an ignore
  for it.** No fixed picomatch has shipped and VAT still resolves 4.0.x, so a hostile glob in a
  plugin `vat audit` reads may still hang that run. Audit untrusted plugins with a timeout.
- **`@vibe-agent-toolkit/rag-lancedb` still installs sharp 0.33.5** (three libvips advisories) via
  `@lancedb/lancedb`'s optional `@huggingface/transformers`. VAT never loads it; no action needed.
