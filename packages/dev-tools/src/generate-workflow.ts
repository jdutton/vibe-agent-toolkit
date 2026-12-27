#!/usr/bin/env tsx
/**
 * Generate `.github/workflows/validate.yml` from `vibe-validate.config.yaml`.
 *
 * vibe-validate's generator cannot express what this repo's CI needs — a
 * SHA-pinned setup-bun, a frozen install, Node read from `engines`, one
 * composite setup action shared by every workflow — and upstream
 * `vibe-validate generate-workflow` would DELETE the contraband-token step (the
 * adopter-name gate's secret). So the generator is this file, and the
 * workflow's banner names it. What vibe-validate DOES own is the matrix:
 * `ci.nodeVersions`, `ci.os` and `ci.failFast` are read from its config here,
 * so the local gate and the CI matrix keep one source. The parts the gate is
 * split into are read from `gate-parts.ts`.
 *
 * Usage:
 *   bun run --cwd packages/dev-tools generate:workflow           # rewrite validate.yml
 *   bun run --cwd packages/dev-tools generate:workflow --check   # exit 1 if validate.yml is stale
 *
 * `--check` runs inside `validate-structure`.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { ExitCode, type ExitCodeValue } from '@vibe-agent-toolkit/schema';
import { isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { parse as parseYaml } from 'yaml';

import { isEntrypoint, log, PROJECT_ROOT } from './common.js';
import { GATE_CONFIG_PATH as CONFIG_PATH, GATE_PART_GROUPS, partsOf } from './gate-parts.js';

export const WORKFLOW_PATH = '.github/workflows/validate.yml';

/** The matrix vibe-validate's config declares. */
export interface CiMatrix {
  readonly nodeVersions: readonly string[];
  readonly os: readonly string[];
  readonly failFast: boolean;
}

/**
 * Read the CI matrix from `vibe-validate.config.yaml`.
 *
 * @throws When the `ci:` block is absent or names no Node version — a matrix
 *   with nothing in it is not a default this file should invent
 */
export function readCiMatrix(repoRoot: string): CiMatrix {
  const raw = parseYaml(readFileSync(safePath.join(repoRoot, CONFIG_PATH), 'utf8')) as {
    ci?: { nodeVersions?: unknown; os?: unknown; failFast?: unknown };
  } | null;
  const ci = raw?.ci;
  const nodeVersions = Array.isArray(ci?.nodeVersions) ? ci.nodeVersions.map(String) : [];
  const os = Array.isArray(ci?.os) ? ci.os.map(String) : [];
  if (nodeVersions.length === 0 || os.length === 0) {
    throw new Error(`${CONFIG_PATH} must declare ci.nodeVersions and ci.os; the workflow matrix is read from there`);
  }
  return { nodeVersions, os, failFast: ci?.failFast === true };
}

const yamlList = (items: readonly string[], indent: string): string =>
  items.map((item) => `${indent}- ${JSON.stringify(item)}`).join('\n');

/**
 * The packages whose source decides the facts VAT caches: everything the CLI runs.
 * VAT's own CI runs VAT from source, so the lockfile pins none of this code and the
 * cache key carries a hash of it (see the "Restore VAT cache" step's comment).
 * `dev-tools` is here for `vendor-typescript.ts`, which writes the TypeScript `resources` parses with.
 */
const VAT_SOURCE_PACKAGES = ['utils', 'schema', 'resources', 'projection-sqlite', 'discovery', 'agent-skills', 'claude-marketplace', 'cli', 'dev-tools'];
const VAT_SOURCE_GLOBS = VAT_SOURCE_PACKAGES.map((pkg) => `'packages/${pkg}/src/**'`).join(', ');

/**
 * Everything in the VAT cache key but the commit, spelled once: the key appends the
 * commit and the restore prefix is this alone, so the two cannot disagree.
 */
const VAT_CACHE_KEY_PREFIX =
  'vat-${{ runner.os }}-${{ runner.arch }}-${{ steps.setup.outputs.node-version-installed }}' +
  "-${{ hashFiles('bun.lock') }}" +
  `-\${{ hashFiles(${VAT_SOURCE_GLOBS}) }}-`;

/**
 * A part's ceiling in minutes, by its group and its runner. From the median minutes of its phases
 * on that runner plus 2 to 3 of setup (Windows: checks 22, integration 28, a system shard 21;
 * Ubuntu: 13, 19, 13), times 1.4 for the slowest run seen of the whole gate against its median,
 * times about 1.6 so that only a hang reaches it.
 */
const TIMEOUT_MINUTES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  checks: { 'ubuntu-latest': 30, 'windows-latest': 50 },
  integration: { 'ubuntu-latest': 45, 'windows-latest': 65 },
  system: { 'ubuntu-latest': 30, 'windows-latest': 50 },
};

const PARTS = partsOf(GATE_PART_GROUPS);

/** The part that runs the `vat` dogfood steps, the only ones that read VAT's cache. */
const VAT_CACHE_PART = "matrix.part == 'checks'";

/**
 * `{ part: { os: minutes } }` as JSON, for the job's `timeout-minutes` expression.
 *
 * @throws When a part has no ceiling on a runner: the expression would read as no timeout at all
 */
function timeoutTable(os: readonly string[]): string {
  const minutesOf = (group: string, runner: string): number => {
    const minutes = TIMEOUT_MINUTES[group]?.[runner];
    if (minutes === undefined) throw new Error(`TIMEOUT_MINUTES has no ceiling for part "${group}" on ${runner}`);
    return minutes;
  };
  return JSON.stringify(
    Object.fromEntries(PARTS.map(({ name, group }) => [name, Object.fromEntries(os.map((runner) => [runner, minutesOf(group, runner)]))])),
  );
}

/**
 * The workflow text for a matrix.
 *
 * Every step is spelled here, comments included, so the generated file reads
 * as the hand-written one did. A step that must survive regeneration — the
 * contraband token provisioning — lives HERE, so regenerating can never drop
 * it.
 */
export function renderValidateWorkflow(matrix: CiMatrix): string {
  return `# THIS FILE IS GENERATED by \`bun run --cwd packages/dev-tools generate:workflow\` (packages/dev-tools/src/generate-workflow.ts).
# DO NOT EDIT BY HAND — \`validate-structure\` fails when this file differs from what the
# generator produces. The matrix comes from vibe-validate.config.yaml (ci.nodeVersions,
# ci.os, ci.failFast), its parts from packages/dev-tools/src/gate-parts.ts; the toolchain steps come
# from .github/actions/setup.
#
# Each runner of the matrix runs one PART of the gate, side by side; together the parts run every
# phase of vibe-validate.config.yaml once (enforced by: \`validate-structure\`).
name: Validation Pipeline
on:
  push:
    branches:
      - main
  pull_request:
    branches:
      - main
jobs:
  validate:
    name: Run vibe-validate validation
    runs-on: \${{ matrix.os }}
    # A hang must end the job with the test named, not burn GitHub's 6 h default.
    # Per part and runner, from its phases' median minutes plus setup (Windows: checks 22,
    # integration 28, a system shard 21; Ubuntu: 13, 19, 13), times 1.4 for a slow run and about
    # 1.6 so that only a hang reaches it (TIMEOUT_MINUTES in generate-workflow.ts).
    timeout-minutes: \${{ fromJSON('${timeoutTable(matrix.os)}')[matrix.part][matrix.os] }}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      # The matrix Node version, not the floor: this job is the broad validation
      # run, and node-floor.yml is the one that executes the declared floor.
      - name: Setup toolchain
        id: setup
        uses: ./.github/actions/setup
        with:
          node-version: \${{ matrix.node }}
      # VAT's own cache, persisted between runs so the \`vat\` dogfood steps start warm:
      # the vat-adoption-and-configuration skill's key recipe plus a VAT source digest;
      # unlike that recipe, this workflow also saves from pull-request runs.
      # Outside the checkout, set from a step (the runner context is not available in a
      # job-level env:), and in bash: on Windows the default shell is pwsh, where
      # $RUNNER_TEMP is an unset PowerShell variable. GITHUB_ENV carries it into every
      # \`bun run vat\` step vibe-validate spawns. Turbo's strict env mode keeps it out of
      # the test tasks, so the suites never read or write this cache. So only the part that runs
      # the dogfood steps restores it, and only that part saves it: the key is per commit, and
      # two parts writing one key would race.
      - name: Point VAT_CACHE_DIR outside the checkout
        if: ${VAT_CACHE_PART}
        shell: bash
        run: echo "VAT_CACHE_DIR=$RUNNER_TEMP/vat-cache" >> "$GITHUB_ENV"
      # Per runner kind: OS, arch, the installed Node, the lockfile, VAT's own source, then
      # the commit, so every run saves a fresh cache (an exact hit never saves). Restore
      # only from a key that shares everything but the commit: never across lockfile
      # hashes, because a different lockfile can resolve a different parser.
      # VAT's own CI differs from an adopter's here. An adopter runs an installed VAT, so
      # its lockfile pins VAT's code and the cache namespace names that release. This
      # checkout runs VAT from source: the lockfile pins none of it, and the namespace (the version)
      # does not change when parsing or extraction does. Without the source digest a PR
      # that changes extraction restores main's cache, and its dogfood steps check main's
      # parser output. The digest covers the packages the CLI runs, and dev-tools, whose
      # vendor-typescript.ts writes the TypeScript resources parses with (VAT_SOURCE_PACKAGES
      # in generate-workflow.ts), erring wide: a spare miss costs a cold run, a narrow one a
      # wrong answer.
      # "Cache restored from key: ..." in this step's log is a warm start.
      - name: Restore VAT cache
        if: ${VAT_CACHE_PART}
        uses: actions/cache@v6
        with:
          path: \${{ env.VAT_CACHE_DIR }}
          key: ${VAT_CACHE_KEY_PREFIX}\${{ github.sha }}
          restore-keys: |
            ${VAT_CACHE_KEY_PREFIX}
      # The adopter-name gate reads its token list from outside the repo, because a
      # contraband list committed to a public repo is itself the leak. Materialize it
      # from a repo secret into the gitignored default path the gate already looks for.
      #
      # When the secret is absent (a fork, or before it is configured) no file is written
      # and the gate reports that it did NOT run — it never silently reports success. The
      # emptiness test is done in the shell rather than an \`if:\` expression because the
      # \`secrets\` context is not dependable in step-level conditionals.
      - name: Provision contraband token list
        shell: bash
        run: |
          if [ -n "$CONTRABAND_TOKENS" ]; then
            printf '%s\\n' "$CONTRABAND_TOKENS" > .contraband-tokens
            echo "Provisioned contraband token list for the adopter-name gate."
          else
            echo "::warning::CONTRABAND_TOKENS secret is not set - the adopter-name gate will not run."
          fi
        env:
          CONTRABAND_TOKENS: \${{ secrets.CONTRABAND_TOKENS }}
      # The model the RAG suites load, so that they do not need huggingface.co on every run.
      - name: Embedding model
        uses: ./.github/actions/embedding-model
      # NET_AVAILABLE: the suites that reach a public host skip unless it is set:
      # the GitHub clone suites (audit-git-url, corpus-scan) and, on a cold model
      # cache, the suites that embed with the ONNX model (huggingface.co). A
      # hosted runner has the network, so this is the tier that runs them.
      # Locally they stay opt-in (\`NET_AVAILABLE=1 bun run validate\`).
      - name: Run validation
        run: bun run validate:part \${{ matrix.part }}
        env:
          GH_TOKEN: \${{ github.token }}
          NET_AVAILABLE: "1"
      # actions/cache saves in its post step, after every step here: prune first so the
      # saved cache holds only what this build uses and stops growing with each release.
      - name: Prune the VAT cache before it is saved
        # A prune failure (a Windows file handle still open, a refused root) must not
        # turn a green job red: the cost is only a larger saved cache.
        if: always() && ${VAT_CACHE_PART}
        continue-on-error: true
        run: bun run vat cache prune
      # vibe-validate captures a failed step's stdout and stderr to files and summarises
      # them through an extractor that keeps only lines carrying an error keyword, so a
      # verdict without one (\`NEW unused export: …\`) never reaches this log. Print the
      # captures verbatim: the step's own words are the record, not the summary.
      - name: Print failed step output
        if: failure()
        run: bun run print-failed-step-output
    strategy:
      fail-fast: ${matrix.failFast ? 'true' : 'false'}
      matrix:
        os:
${yamlList(matrix.os, '          ')}
        node:
${yamlList(matrix.nodeVersions, '          ')}
        part:
${yamlList(PARTS.map((part) => part.name), '          ')}
  all-validation-passed:
    name: All Validation Passed
    runs-on: ubuntu-latest
    needs:
      - validate
    if: always()
    steps:
      - name: Check all validation jobs
        run: |-
          if [ "\${{ needs.validate.result }}" != "success" ]; then
            echo "❌ Some validation checks failed"
            exit 1
          fi
          echo "✅ All validation checks passed!"
`;
}

/** The workflow text the tree should hold right now. */
export function expectedValidateWorkflow(repoRoot: string): string {
  return renderValidateWorkflow(readCiMatrix(repoRoot));
}

/** Whether the committed workflow matches the generator, with the expected text. */
export function checkValidateWorkflow(repoRoot: string): { inSync: boolean; expected: string } {
  const expected = expectedValidateWorkflow(repoRoot);
  let current = '';
  try {
    current = readFileSync(safePath.join(repoRoot, WORKFLOW_PATH), 'utf8');
  } catch (error) {
    // An absent file is out of sync by definition; anything else is a real failure.
    if (isPathAbsentError(error)) return { inSync: false, expected };
    throw error;
  }
  return { inSync: current.replaceAll('\r\n', '\n') === expected, expected };
}

function main(argv: readonly string[]): ExitCodeValue {
  const check = argv.includes('--check');
  const { inSync, expected } = checkValidateWorkflow(PROJECT_ROOT);
  if (inSync) {
    log(`✓ ${WORKFLOW_PATH} matches vibe-validate.config.yaml`, 'green');
    return ExitCode.OK;
  }
  if (check) {
    log(`✗ ${WORKFLOW_PATH} differs from what the generator produces`, 'red');
    log('  Regenerate with: bun run --cwd packages/dev-tools generate:workflow', 'yellow');
    return ExitCode.FINDINGS;
  }
  writeFileSync(safePath.join(PROJECT_ROOT, WORKFLOW_PATH), expected, 'utf8');
  log(`✓ Regenerated ${WORKFLOW_PATH}`, 'green');
  return ExitCode.OK;
}

if (isEntrypoint(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
