### Changed

- **To add a plugin from an npm package, run `npx vibe-agent-toolkit claude plugin install npm:<package>`.**
  It works with every package manager. The install hook no longer covers them all: npm 12, now npm's
  `latest`, blocks install scripts unless you allow them. With npm 12 the hook needs
  `npm install -g --allow-scripts=<package> <package>`; for VAT itself,
  `npm install -g --allow-scripts=@vibe-agent-toolkit/vat-development-agents vibe-agent-toolkit`.
- **If you publish a plugin package, drop `2>/dev/null` from its `postinstall` line.** It hid the
  reason when an install failed: `vat claude plugin install --npm-postinstall || exit 0`.

### Fixed

- **`npm install -g` of a package that only depends on VAT no longer adds VAT's plugin to your Claude
  Code.** A plugin's install hook now acts only for the package you named, by its own name, by an alias
  (`npm install -g tools@npm:@acme/tools`) or with `--location=global`. To add one that came as a
  dependency, or through pnpm or bun, use the `npx` command above. To remove one that was added
  unasked: `npx vibe-agent-toolkit claude plugin uninstall vibe-agent-toolkit@vat-skills`.
