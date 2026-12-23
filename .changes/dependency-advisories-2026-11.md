### Security

- **`@vibe-agent-toolkit/resource-compiler` now depends on `glob` ^14** (was ^10), **and
  `@vibe-agent-toolkit/agent-skills` gets `glob` 14 through `@vibe-agent-toolkit/utils`**, clearing GHSA-3g3m-2fjr-6pw4 and, through glob's `minimatch` 11,
  GHSA-g3hv-75wg-m249. No action needed unless you pin `glob` or `minimatch` below those majors.
