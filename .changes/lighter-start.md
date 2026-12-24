### Changed

- **`vat resources scan` starts sooner**: it loads nothing of the marketplace package, and of the
  skill package only the shapes of the reports it makes. No action needed.

### Breaking

- **`FrictionReportSchema` moved** from `@vibe-agent-toolkit/agent-skills` to its subpath
  `@vibe-agent-toolkit/agent-skills/report-shapes`. Import it from there.
