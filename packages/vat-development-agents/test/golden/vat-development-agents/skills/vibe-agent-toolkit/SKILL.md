---
name: vibe-agent-toolkit
description: Use when starting VAT work or deciding which VAT sub-skill applies.
  Router that points at sub-skills for adoption, skill authoring, audit,
  distribution, RAG, knowledge resources, repository checks, skill review, and
  enterprise org admin.
---

# Vibe Agent Toolkit

**Vibe Agent Toolkit (VAT)** is a toolkit for skills, plugins, marketplaces and knowledge resources: it audits them, builds and distributes them across Claude surfaces, and indexes and queries markdown for RAG and the resource projection. Write skill content once; VAT handles validation, packaging, plugin/marketplace layout, and npm publishing. VAT is not an agent runtime.

This is a router skill. Load the sibling sub-skill that matches the work you're doing — each sub-skill owns one slice of VAT's surface and is designed to be pulled in on demand.

## When to Use VAT

Good fits:

- Publishing a Claude skill or plugin to npm with a proper marketplace layout
- Validating plugins / skills / marketplaces with `vat audit` before shipping
- Enforcing frontmatter schemas across large markdown corpora
- Wiring RAG indexing over a markdown corpus
- Replacing lint and guard scripts that walk a repository's files with checks

Poor fits:

- Non-TypeScript/JavaScript projects
- A single private skill with no packaging, validation or distribution need

## Picking a Sub-skill

| If you're working on... | Load |
|---|---|
| New project setup, `vibe-agent-toolkit.config.yaml` orientation, repo structure, vibe-validate integration, npm postinstall | `vibe-agent-toolkit:vat-adoption-and-configuration` |
| Writing or revising a SKILL.md — frontmatter, body, references, packagingOptions, validation overrides | `vibe-agent-toolkit:vat-skill-authoring` |
| `vat audit` on plugins, marketplaces, skills, or settings — including `--compat`, `--exclude`, `--user`, CI use | `vibe-agent-toolkit:vat-audit` |
| Markdown collections, `resources:` config, frontmatter schema validation, `vat resources validate` | `vibe-agent-toolkit:vat-knowledge-resources` |
| Writing or porting a lint, guard script or CI check over many files: whether it is SQL, a map, a reduce or a script, and the traps | `vibe-agent-toolkit:vat-repo-checks` |
| Asking the resource projection SQL questions (`vat resources query`), and the tables, config keys and error codes of `vat resources check`, its maps and its reduces | `vibe-agent-toolkit:vat-knowledge-resources` |
| `vat build`, `vat verify`, plugin/marketplace layout, npm publishing, postinstall | `vibe-agent-toolkit:vat-skill-distribution` |
| `vat rag index` / `vat rag query`, **installing the opt-in RAG backends**, embedding providers, vector stores, chunking | `vibe-agent-toolkit:vat-rag` |
| Pre-publication quality review, `vat skill review`, validation-code triage | `vibe-agent-toolkit:vat-skill-review` |
| Behaviorally testing a packaged skill in isolation — `vat skill test run`/`configure`, friction triage, auth modes, security caveats | `vibe-agent-toolkit:vat-skill-testing` |
| Anthropic Admin API: org users, cost/usage, workspace skills, `ANTHROPIC_ADMIN_API_KEY` | `vibe-agent-toolkit:vat-enterprise-org` |
| Programmatic markdown/frontmatter edits — moving files, updating references, schema-evolution migrations; comment-preserving FrontmatterEditor + rewriteBodyLinks | `vibe-agent-toolkit:markdown-rewriting` |
| Auditing a codebase for COHERENCE rather than bugs — does every lane implement one contract, does a status tell the truth, is a passing test suite blind | `vibe-agent-toolkit:coherence-audit` |

## CLI Surface at a Glance

```bash
vat --help                 # top-level help
vat validate               # validate sources: links + checks + skills (no build needed)
vat build                  # build all artifacts (skills → claude plugins)
vat verify                 # verify built artifacts (after vat build)
vat skills validate        # validate skill quality
vat resources validate     # validate markdown collections
vat resources query <sql>  # one read-only SQL statement over the resource projection
vat resources check        # the SQL assertions alone; vat validate runs them too — a CI step only for --check/--budget
vat audit                  # audit plugins/skills/marketplaces/settings
vat rag index docs/        # index markdown for RAG (needs @vibe-agent-toolkit/rag-lancedb)
vat skill review <path>    # pre-publication review
vat claude org --help      # enterprise admin surface
```

Each sub-skill covers its slice of the CLI in depth — don't memorize this table, load the sub-skill when you need detail.

## Getting Help

- `vat --help` and `vat <group> --help --verbose` for CLI depth
- Repo docs: the VAT repository's `docs/` directory carries the full setup guide, architecture notes, and design references (not bundled with this plugin)
- Contributor reference docs (debugging VAT, install architecture) live under `docs/contributing/` in the VAT repo
