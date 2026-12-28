### Fixed

- **`npm install -g` of a package that only depends on VAT no longer adds VAT's plugin to your Claude
  Code.** A plugin's install hook now acts only for the package you named. To add one that came as a
  dependency, or through pnpm or bun: `npx vibe-agent-toolkit claude plugin install npm:<package>`.
