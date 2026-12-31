---
name: vat-adoption-and-configuration
description: Use when starting a new VAT project, adding VAT to an existing repo, or orienting to `vibe-agent-toolkit.config.yaml`. Covers project setup, repo structure, package.json wiring, vibe-validate integration, and the npm postinstall hook.
---

# VAT Adoption and Configuration

This skill covers the top-level orientation for adopting VAT in a project: installing the CLI, the overall shape of `vibe-agent-toolkit.config.yaml`, repo structure conventions, vibe-validate integration, and how npm postinstall wires plugin registration. Per-section deep-dives live in the sibling skills listed below.

## Installing VAT

VAT ships as the `vibe-agent-toolkit` npm package with a `vat` CLI:

```bash
# Global install (most common during development)
npm install -g vibe-agent-toolkit

# Or run without installing
npx vibe-agent-toolkit <command>
bunx vibe-agent-toolkit <command>

# As a runtime dependency (recommended for published packages that ship skills)
npm install --save vibe-agent-toolkit
```

To add VAT's skills to Claude Code, run `npx vibe-agent-toolkit claude plugin install npm:@vibe-agent-toolkit/vat-development-agents`. On npm 10 and 11 the global install adds them too; npm 12 blocks install scripts unless you pass `--allow-scripts=@vibe-agent-toolkit/vat-development-agents`.

Once installed, `vat --help` lists the top-level command groups. `vat <group> --help` and `vat <group> <cmd> --help --verbose` cover the rest.

## Recommended Repo Structure

```
my-skills-project/
├── package.json                        # includes "vat" block (see below)
├── vibe-agent-toolkit.config.yaml      # single source of truth for VAT
├── resources/
│   ├── skills/                         # SKILL.md sources
│   │   ├── SKILL.md                    # router skill (optional, for multi-skill bundles)
│   │   └── my-skill.md
│   └── content/                        # non-skill markdown (RAG, collections)
├── schemas/                            # JSON Schemas for resource collections
├── docs/                               # project documentation
└── dist/                               # generated (gitignored): vat build output
```

Three conventions are load-bearing:

1. **`vibe-agent-toolkit.config.yaml` at the project root** — VAT commands pick up this file when run from the project root or a subdirectory.
2. **SKILL.md files live under `resources/skills/`** — any path works, but this one is what `vat build` and `vat audit` expect by default.
3. **`dist/` is the only write target** — everything VAT generates goes there, and it's gitignored.

## `vibe-agent-toolkit.config.yaml` Shape

```yaml
skills:
  include: ["resources/skills/SKILL.md", "resources/skills/*.md"]
  defaults:
    linkFollowDepth: 2
    excludeNavigationFiles: true
    targets: ['claude-code']
  config:
    my-skill:
      linkFollowDepth: 1
    used-in-place:
      publish: false    # in-place: validated at source, never built or expected in dist/

resources:
  collections:
    docs:
      include: ["docs/**/*.md"]
      validation:
        frontmatterSchema: "schemas/doc.schema.json"
        mode: permissive
  extractors:
    data:                     # which JSON/JSONC/JSON Lines/YAML/.npmrc files become data__* rows
      jsonc: ["**/turbo.json"]

claude:
  marketplaces:
    my-marketplace:
      owner: { name: "my-org" }
      publish:
        changelog: CHANGELOG.md
        readme: README.md
      plugins:
        - name: my-plugin
          description: "What this plugin does"

rag:
  stores:
    default:
      db: .rag-db/
      include: ["docs/**/*.md"]
```

Sections and the skills that own their details:

| Section | Owning skill |
|---|---|
| Top-level structure, section orientation (there is no `version:` key — the npm package version is the only version VAT has) | this skill (`vat-adoption-and-configuration`) |
| `skills:` (include, defaults, per-skill config, packagingOptions) | `vibe-agent-toolkit:vat-skill-authoring` |
| `resources:` (collections, schemas, validation modes, SQL checks (`resources.checks`), data-file routing (`resources.extractors.data`)) | `vibe-agent-toolkit:vat-knowledge-resources` |
| `claude:` (marketplaces, plugins, publish, owner) | `vibe-agent-toolkit:vat-skill-distribution` |
| `rag:` (stores, embedding providers) | `vibe-agent-toolkit:vat-rag` |

When adding to a section, load the owning skill rather than re-deriving the shape from this file.

## Config lives at the VAT project root

A VAT project is a directory that contains a `vibe-agent-toolkit.config.yaml`. That file is authoritative for the project: it defines `resources`, `skills`, `claude`, and (optionally) `rag`. Nothing outside the config contributes to its behavior — there is no ambient configuration, no inheritance from parent directories, and no merge with sibling configs.

VAT commands (`vat build`, `vat verify`, `vat skills validate`, `vat skills build`) read the config at the directory they are invoked from. Run them from the project root or from a subdirectory, or pass `--cwd <path>` to point them at a specific project. If you run a lifecycle command from somewhere that has no config, it will not find one — there is no upward walk here.

**Multiple `vibe-agent-toolkit.config.yaml` files in one git repository mean multiple distinct VAT projects.** Each project is independent: configs do not compose, do not merge, and do not inherit from one another. Running VAT from outside any project directory operates on a union of whatever projects it discovers, but each project's rules are applied only to its own skills — per-skill packaging overrides in `project-a/vibe-agent-toolkit.config.yaml` never affect skills under `project-b/`.

`vat audit` is the one command that knowingly spans projects, and even there it does not compose: audit is a general-purpose read-only scan that you may point at any path, configured or not. When it encounters a SKILL.md inside a configured VAT project, it walks UP to that skill's nearest-ancestor `vibe-agent-toolkit.config.yaml` and applies **only** that skill's packaging rules (from its own project's `skills.config.<name>`) to the finding. This is display sanity, not federation — audit never merges config data across project boundaries.

In practice, prefer one `vibe-agent-toolkit.config.yaml` per git repository. Multiple configs in a single repo are reasonable only for:

- Committed test harnesses or fixtures that define their own toy VAT projects (for VAT's own tests, or for an adopter's integration tests).
- Genuinely unrelated projects that happen to share a monorepo and each ship their own skills.

If you are tempted to use nested configs to "share" or "override" settings across related skills, fold everything into one project-level config instead — that's what `skills.defaults` and `skills.config.<name>` are for.

## `package.json` Wiring

For projects that publish skills via npm, three fields tie VAT into the npm lifecycle:

```json
{
  "name": "@myorg/my-skills",
  "dependencies": {
    "vibe-agent-toolkit": "latest"
  },
  "scripts": {
    "build": "vat build",
    "postinstall": "vat claude plugin install --npm-postinstall || exit 0"
  },
  "vat": {
    "skills": ["my-skill-one", "my-skill-two"]
  }
}
```

- **`dependencies.vibe-agent-toolkit`** — runtime dep, not dev. Needed so the postinstall hook can find `vat`.
- **`scripts.postinstall`** — registers the built plugin into the user's `~/.claude/plugins/` tree after `npm install -g <this package>`; as a dependency, or in a local install, it installs nothing. npm 12 blocks it unless the user adds `--allow-scripts=<this package>`, so tell users to run `npx vibe-agent-toolkit claude plugin install npm:<this package>` instead. The `|| exit 0` keeps `npm install` from aborting if the hook can't run (unusual but defensive).
- **`vat.skills`** — declares which skill names this package ships. `vat verify` cross-checks this list against `skills.include` in `vibe-agent-toolkit.config.yaml`; mismatches fire `PACKAGE_JSON_LISTS_UNKNOWN_SKILL` / `PACKAGE_JSON_MISSING_SKILL`. The list is a packaging contract with npm, not a build input — `vat build` discovers skills from the config globs.

The full distribution pipeline (build, verify, npm publish, marketplace layout, managed settings) lives in `vibe-agent-toolkit:vat-skill-distribution`.

## vibe-validate Integration

If the project uses vibe-validate (recommended), wire VAT into the validation config:

```yaml
# vibe-validate.config.yaml (or relevant section)
phases:
  - name: vat-validate
    parallel: false
    commands:
      - name: vat validate
        run: vat validate
  - name: vat-build-and-verify
    parallel: false
    commands:
      - name: vat build
        run: vat build
      - name: vat verify
        run: vat verify
```

`vat validate` runs the source-only checks — links, the project's `resources.checks` SQL plus VAT's built-in checks, and SKILL.md frontmatter — that need no build, so it is the first CI-before-build gate. It populates the resource projection twice (the checks run in a supervised child of their own), so time it on your tree before putting it in a pre-commit hook. `vat verify` runs the full artifact check (resources → skills → marketplace → consistency) against the built `dist/` tree; it's the authoritative gate before `npm publish`, so it runs after `vat build`. In this repo's own config, `bun run validate` already does this — adopters typically mirror the pattern.

`vat validate` runs the declared `resources.checks` (standing SQL assertions) and VAT's default-on built-in checks as its `checks` phase whenever `resources:` is configured — the same supervised run as `vat resources check`, under that command's default bound (300 s without progress), which `vat validate` cannot change. `vat verify` does not run them. Reach for `vat resources check` directly when you need `--check <name>` or a different `--budget` — a larger budget lets the checks pass there, not inside `vat validate`. Otherwise do not add a `vat resources check` CI step beside `vat validate`: it runs the same checks twice. What interrupting a checks run does on each platform: `vat resources check --help`. See `vibe-agent-toolkit:vat-knowledge-resources`.

## VAT writes a cache to disk, and CI should persist it

Every resource-scanning verb populates a projection and, by default, keeps it in a SQLite file
under the cache root (`VAT_CACHE_DIR`, else `<tmpdir>/.vat-cache/`) beside the parse cache. A warm
`vat validate` is served from that store. A CI job that restores it re-parses only the files whose
bytes changed; a stored whole tree is reused only when the repository's tree is identical, such as a
rerun of the same commit. VAT writes `CACHEDIR.TAG`, `<namespace>/parse/` and
`<namespace>/projection-<shape>/projection.db` under the root; the external-link caches live in
`<tmpdir>/.vat-link-cache` and never travel with it, since they are network verdicts and one user's
credentialed content. Size: the projection store is most of the root;
measure yours with `du` after a warm run. Internals: [where the caches live](https://github.com/jdutton/vibe-agent-toolkit/blob/main/docs/architecture/resource-scanning-and-caching.md#37a--where-the-caches-live-and-persisting-them-between-ci-runs).

- **Point `VAT_CACHE_DIR` at a directory used only by VAT, outside the checkout**
  (`$RUNNER_TEMP/vat-cache` in GitHub Actions; VAT warns when it is inside the scanned tree), and
  persist that whole directory. VAT tags a new or empty directory with `CACHEDIR.TAG`; `vat cache
  clear` and `vat cache prune` refuse an untagged one. Give concurrent jobs on one runner separate
  directories.
- **Save on pushes to the default branch; only restore on pull requests.** Every run writes the
  facts of files it missed, so saving after each default-branch run keeps the cache warm, and a
  pull request never overwrites it.
- **Run `vat cache prune` before the save.** It drops every other release's namespace and every
  other store shape, so the cache does not grow with each release. Within one release the store
  keeps the three most recently used (written or served) trees per root, the eight most recently
  used roots and the most recent
  content keys whose facts fit 190 MB of stored row bytes (about 130 MB on disk), and, on a separate budget on top of that, the most
  recent `data__*`, `ts__*` and map row sets that fit 500 MB of stored row bytes (350 to 410 MB on disk as measured, which is not a bound),
  and, on a third budget, the most recent stored tsconfig and import-resolution answers that fit
  256 MB of logical row bytes (size on disk not measured). A run that passes any of these budgets by itself says so on stderr;
  the parse cache keeps everything until `vat cache clear`, or until `vat cache prune` runs under
  another release.
- **Key the cache on** runner OS, architecture, installed Node version,
  lockfile hash and the commit, with restore keys the same string without the commit, so a restore
  never crosses OSes, machine kinds, lockfiles or Node versions. A lockfile change can move VAT's
  parser dependencies (caret ranges) and Node's Unicode tables feed the parser, so either can change
  what VAT derives under one cache namespace, which is VAT's version alone. A project running VAT
  from source must also key on VAT's source.
- **A foreign or stale cache misses; it never answers wrong.** The parse cache and the store's blob
  tier are keyed by parser route and the bytes' SHA-256; a stored tree is keyed by the checkout's
  real path and its git tree hash. One exception: changed bytes
  that still read as valid are not detected.
- **A store that fails slows a run and never fails it.** VAT names the file and the error once on stderr
  and goes on without the store. What each notice asks for:
  - `database is locked`: nothing; another `vat` was using it.
  - `unable to open database file`, with no advice after it: look at what is at that path; it may be a
    directory.
  - `Make the file, any -wal and -shm beside it, and their directory writable`: do
    that, or point `VAT_CACHE_DIR` elsewhere.
  - `Free some space`: do that (`vat cache prune` may help), or point `VAT_CACHE_DIR` elsewhere.
  - `The file is damaged`: nothing; the next run that can have it to itself deletes it and starts an
    empty one (`Discarded it and started an empty one`).
  - `The file may be damaged`: nothing; that run checks it first, and deletes it only if it is.
  - `is sound and was kept`, or `This is a defect in VAT`: report the error it quotes; the file is fine.
  - `its lock file ... failed`: make `projection.db.lock` and its directory writable, or delete that
    file while no `vat` command is running.
  - `did not close cleanly`: nothing; the run's result stands.
- **The cache holds your repository's text.** Frontmatter values, headings, link text and targets,
  skill-text match strings and finding messages that may quote source, in both the store and the
  parse cache. Every file `resources.extractors.data` routes is stored whole as `data__*` rows: each
  key and value, from tracked files and from untracked files no ignore rule covers. Treat it under
  the same data-handling rules as the repository, and keep secrets out of routed files.
- **Credentials files of the named kinds are never stored as data rows**, whatever glob matches
  them. The list is closed and matches by file and folder name; it is not a guarantee, so keep secrets out of
  files a glob routes (a `secrets.yml`, or a hard link to a listed file, is routed as ordinary). An
  `.npmrc` is read through its key allowlist as `ini`. A `.yarnrc.yml` or `.yarnrc.yaml` is read
  through a key allowlist that keeps only these top-level keys: `checksumBehavior`, `compressionLevel`, `defaultSemverRangePrefix`, `enableGlobalCache`, `enableImmutableInstalls`, `enableScripts`, `enableStrictSsl`, `enableTelemetry`, `nmHoistingLimits`, `nmMode`, `nodeLinker`, `npmPublishAccess`, `npmPublishRegistry`, `npmRegistries`, `npmRegistryServer`, `npmScopes`, `packageExtensions`, `plugins`, `pnpMode`, `supportedArchitectures`, `yarnPath`; any other key answers zero rows.
  Under them every `npmAuth*` key, any alias key, and any key or value holding a URL with a password,
  a query string, or a username (but not an ssh or git+ssh URL naming only its user), is dropped. These kinds are not routed: `.yarnrc`, `.netrc`, `_netrc`, `.git-credentials`, `.pypirc`, `.env`, `.env.*`, `*.env`, `.envrc`, `.docker/config.json`, `.dockercfg`, `.config/gh/hosts.yml`, `.config/gh/hosts.yaml`, `.aws/credentials`, `.kube/config`, `kubeconfig`, `kubeconfig.yaml`, `kubeconfig.yml`, `*.kubeconfig`, `.pgpass`, `.cargo/credentials`, `.cargo/credentials.toml`, `.gem/credentials`, `.terraformrc`, `terraform.rc`, `*.tfvars`, `*.tfvars.json`, `*.tfstate`, `*.tfstate.backup`, `.ssh/**`, `auth.json`, `local.settings.json`, `credentials.json`, `client_secret*.json`, `*service-account*.json`, `application_default_credentials.json`, `.htpasswd`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.der`, `*.gpg`, `*.jks`, `*.keystore`, `*.ppk`, `*.crt`, `*.cer`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, `id_ed25519_sk`. The warning names each one a glob matched;
  waive one path with `resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED` or `exclude` it,
  rather than overriding the code's severity.
- **If a broad glob already routed a `.yarnrc.yml`, or a file of one of these kinds** (a `.docker/config.json`, a
  `*.tfvars.json`) in an earlier version, rotate its secrets, delete the CI `actions/cache` entries earlier releases saved, and run
  `vat cache clear`; `vat cache prune` does not reach those entries.
- **Tooling that reads the cache** locates it with `vatCacheRoot()`, `vatCacheNamespace()` and
  `vatCacheNamespaceRoot()` from `@vibe-agent-toolkit/resources`, never a hard-coded
  `<tmpdir>/.vat-cache`.
- **`VAT_PROJECTION_STORE=off`** opts out of the store alone; **`VAT_CACHE=0`** vetoes every VAT
  cache. Either costs a full re-derivation on every run.

```yaml
# GitHub Actions (job steps)
steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    id: node
    with:
      node-version: 24
  # The runner context is not available in a job-level env:, so set the variable from a step.
  # bash on every OS: under Windows' default pwsh, $RUNNER_TEMP is an unset variable.
  - shell: bash
    run: echo "VAT_CACHE_DIR=$RUNNER_TEMP/vat-cache" >> "$GITHUB_ENV"
  - uses: actions/cache/restore@v6
    id: vat-cache
    with:
      path: ${{ env.VAT_CACHE_DIR }}
      key: vat-${{ runner.os }}-${{ runner.arch }}-${{ steps.node.outputs.node-version }}-${{ hashFiles('**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock') }}-${{ github.sha }}
      restore-keys: |
        vat-${{ runner.os }}-${{ runner.arch }}-${{ steps.node.outputs.node-version }}-${{ hashFiles('**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock') }}-
  - run: npm ci
  - run: npx --no-install vat validate
  - if: ${{ !cancelled() && github.ref_name == github.event.repository.default_branch }}
    continue-on-error: true    # a prune failure must not redden a green job
    run: npx --no-install vat cache prune
  - if: ${{ !cancelled() && github.ref_name == github.event.repository.default_branch }}
    uses: actions/cache/save@v6
    with:
      path: ${{ env.VAT_CACHE_DIR }}
      # Reuse the restore step's key: hashFiles here would also hash lockfiles that npm ci
      # just unpacked under node_modules, and a different key is never restored.
      key: ${{ steps.vat-cache.outputs.cache-primary-key }}
```

Other CI systems follow the same rules: in Azure Pipelines, `Cache@2` with `path:
$(Agent.TempDirectory)/vat-cache` and `VAT_CACHE_DIR` set to the same path, the same key terms, and `restoreKeys` without the commit.

## First-Time Setup Checklist

1. `npm install -g vibe-agent-toolkit` (or add to local deps)
2. `vat --help` — confirm the CLI resolves
3. Create `vibe-agent-toolkit.config.yaml` with the sections you need (no `version:` key — it is an unrecognized root key)
4. Add `resources/skills/SKILL.md` or a kebab-case SKILL.md file and stage it in git (the skill discovery crawler uses `git ls-files` by default — untracked new files are skipped)
5. `vat skills validate` — report any issues before building
6. `vat build` — produces `dist/` artifacts
7. `vat verify` — full consistency check; should be a no-op when clean
8. If publishing: add the `vat.skills`, `scripts.postinstall`, and `dependencies.vibe-agent-toolkit` entries in `package.json` before `npm publish`

## When Things Are Off

- **"No skills section in config yaml"** — either the file isn't at the project root, or `skills.include` is missing.
- **"Found 0 skills"** — glob doesn't match any SKILL.md files. Confirm the path and that the files are tracked by git (VAT's discovery respects `.gitignore` and `git ls-files`).
- **`PACKAGE_JSON_LISTS_UNKNOWN_SKILL`** — `vat.skills` mentions a name not produced by `skills.include` discovery. Either add the file or remove the name.
- **`vat audit` fires unexpected warnings** — load `vibe-agent-toolkit:vat-audit` for the full audit surface, including `--compat` and `--exclude` flags.

## References

- `vibe-agent-toolkit:vat-skill-authoring` — SKILL.md frontmatter, body structure, references, packagingOptions
- `vibe-agent-toolkit:vat-skill-distribution` — `vat build` / `vat verify` / marketplace / npm publish
- `vibe-agent-toolkit:vat-knowledge-resources` — `resources:` collections, frontmatter schemas, and `vat resources check` (standing SQL assertions)
- `vibe-agent-toolkit:vat-rag` — `rag:` stores, embedding providers, `vat rag index/query`
- `vibe-agent-toolkit:vat-audit` — `vat audit` for plugins, marketplaces, and installed skills
- `vibe-agent-toolkit:vat-skill-review` — pre-publication quality checklist
- [Getting Started Guide](../../../../docs/getting-started.md) — full setup walkthrough
