---
paths:
  - "packages/cli/src/commands/audit.ts"
  - "packages/cli/src/commands/audit/**"
  - "packages/cli/src/commands/audit-settings.ts"
---

# `vat audit` enumerates through the `crawl` lane; only its CLASSIFICATION is its own

`vat audit` enumerates its subject tree through the `crawl` lane (`crawlDirectory`) like every
other command — `packages/cli/src/commands/audit/scan-population.ts` is a consumer of the lane, not
a walker.

What stays audit's own is CLASSIFICATION: which files are subjects (`SKILL.md`, the two registry
files, a `.claude-plugin/` marker), subtree ownership between a plugin and the skills beneath it,
and the two exclude bases. What a directory IS has one answer, for one that is named and one that is
met: it is each thing whose manifest is present (`manifestsAt`, `hasManifest` in `audit.ts`). Do not
decide it from what a manifest holds, or again in another place. A named directory is walked as its parent's walk
would walk it. What naming adds is what its manifest declares (`tellOf`), and each listed plugin that this walk did not
meet has a walk of its own (`auditTargets`). A directory is one subject, by its real path (`placeOf`): never compare the
text of two paths to decide whether it was audited.

Do not converge that with `discovery.scan()` (it classifies skills/markdown for a different
question) and do not add a second walker: a new `node:fs` import or directory listing in a command
module is a lint error (`local/commands-import-boundary`).
