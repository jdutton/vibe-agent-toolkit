import { dirname } from 'node:path';

import type { RefusalCode } from '@vibe-agent-toolkit/schema';
import { linkResolutionFault, appendAll } from '@vibe-agent-toolkit/utils';
import { followedKindSync } from '@vibe-agent-toolkit/utils/io';
import {
  AuthPreflightError,
  resolveAuth,
  type AuthMechanism,
  type AuthMode,
  type AuthStatusProbe,
  type ResolvedAuth,
} from '@vibe-agent-toolkit/utils/process';

/**
 * One preflight check. A FAILED check names the refusal the run publishes when it
 * is the first to fail — decided here, where the check knows what it looked at,
 * so nothing downstream classifies a failure by its message.
 */
export type PreflightCheck =
  | { name: string; passed: true; message: string }
  | { name: string; passed: false; message: string; suggestion?: string; refusal: RefusalCode };

export interface PreflightInput {
  claudeVersionProbe: () => string | null;
  flagParseProbe: (flag: string) => boolean;
  authProbe: AuthStatusProbe;
  evalInputPaths: string[];
  declaredDepDirs: string[];
  integrityOk: () => boolean;
  costEstimate: { evalCount: number; configurations: number; runsPerQuery: number; maxBudgetUsd?: number };
  authMode: AuthMode;
  requireAuth?: AuthMechanism;
  sourceEnv: NodeJS.ProcessEnv;
}

export interface PreflightResult {
  checks: PreflightCheck[];
  passed: boolean;
  resolvedAuth: ResolvedAuth | null;
}

/**
 * The refusal a failed preflight publishes: the FIRST failed check's, in check
 * order — so a missing `claude` binary (checked first) outranks the auth probe it
 * also breaks. `undefined` when every check passed.
 */
export function preflightRefusal(result: PreflightResult): RefusalCode | undefined {
  for (const check of result.checks) {
    if (!check.passed) return check.refusal;
  }
  return undefined;
}

/**
 * Flags vat's spawn argv depends on that `claude --help` DOES document, so their
 * absence is a real, detectable incompatibility and a hard preflight failure.
 *
 * `--no-session-persistence` is here for integrity, not convenience: without it
 * Claude Code writes each headless session — grading nonce, answer key, the whole
 * transcript — to `$CLAUDE_CONFIG_DIR/projects/`, which vat hands the untrusted
 * child. See {@link assembleClaudeArgs}. A `claude` that cannot suppress that
 * cannot run these evals honestly, so it fails closed rather than silently
 * persisting.
 */
const REQUIRED_FLAGS = [
  '--plugin-dir', '--setting-sources', '--output-format',
  '--permission-mode', '--max-budget-usd', '--no-session-persistence',
] as const;

/**
 * Flags vat passes that are functional but NOT listed in `claude --help`.
 *
 * `--max-turns` works and its absence would be load-bearing, but it is
 * undocumented in 2.x — so a help-text probe reports it missing on a claude that
 * supports it perfectly. Reporting these as verified would be a lie in the other
 * direction, so they are surfaced as unverifiable and never fail the run.
 *
 * Keep this list SHORT and re-check it when the vendor documents a flag: an entry
 * here is a check vat is choosing not to make.
 */
const UNVERIFIABLE_FLAGS = ['--max-turns'] as const;

/**
 * Whether each declared path is there. Each is probed beneath its own directory (the operator's
 * declaration): the entry's link chain is read by text before the kernel follows it. A probe the OS
 * refused, or a chain VAT will not hand the kernel, fails the check as UNEXAMINED — never "missing".
 */
function checkExists(label: string, paths: string[]): PreflightCheck {
  const missing: string[] = [];
  const unexamined: string[] = [];
  for (const p of paths) {
    try {
      if (followedKindSync(p, dirname(p)) === 'absent') missing.push(p);
    } catch (error) {
      const fault = linkResolutionFault(error);
      if (fault === undefined) missing.push(p);
      else unexamined.push(`${p} (${fault.errno})`);
    }
  }
  if (missing.length === 0 && unexamined.length === 0) return { name: label, passed: true, message: `all ${paths.length} present` };
  const parts = [
    ...(missing.length > 0 ? [`missing: ${missing.join(', ')}`] : []),
    ...(unexamined.length > 0 ? [`could not be examined: ${unexamined.join(', ')}`] : []),
  ];
  return { name: label, passed: false, message: parts.join('; '), suggestion: 'These are declared but absent or unreadable (exit 2).', refusal: 'INPUT_UNREADABLE' };
}

/**
 * Why a missing flag stops the run. `--no-session-persistence` gets its own text
 * because its absence is not a compatibility inconvenience — it puts the grading
 * nonce and the eval answer key on a disk the skill under test can read.
 */
function upgradeSuggestionFor(flag: string): string {
  return flag === '--no-session-persistence'
    ? 'Upgrade Claude Code. Without --no-session-persistence the harness cannot keep the grading nonce and answer key off a disk the skill under test can read, so it refuses to run.'
    : 'Upgrade Claude Code — this flag is part of the harness spawn and has no fallback.';
}

/**
 * One check per flag the spawn argv carries: gated for the ones `claude --help`
 * documents, informational for the ones it does not (see {@link UNVERIFIABLE_FLAGS}).
 * Both are REPORTED — the probe this replaced said "supported" about every flag
 * without being able to tell, so silence about a flag is exactly the failure mode.
 */
function flagChecks(probe: (flag: string) => boolean): PreflightCheck[] {
  const gated = REQUIRED_FLAGS.map((flag): PreflightCheck => {
    const name = `flag ${flag}`;
    // A claude too old for a flag the spawn carries is the backend lacking what the run needs.
    return probe(flag)
      ? { name, passed: true, message: 'supported' }
      : { name, passed: false, message: 'NOT supported by this claude', suggestion: upgradeSuggestionFor(flag), refusal: 'BACKEND_UNAVAILABLE' };
  });
  const informational = UNVERIFIABLE_FLAGS.map((flag): PreflightCheck => ({
    name: `flag ${flag}`,
    passed: true,
    message: 'passed but undocumented — support not verifiable from --help',
  }));
  return [...gated, ...informational];
}

export function runPreflight(input: PreflightInput): PreflightResult {
  const checks: PreflightCheck[] = [];

  const version = input.claudeVersionProbe();
  appendAll(checks, [
    version
      ? { name: 'claude binary', passed: true, message: version }
      : { name: 'claude binary', passed: false, message: 'not reachable', suggestion: 'Install Claude Code CLI.', refusal: 'BACKEND_UNAVAILABLE' },
    ...flagChecks(input.flagParseProbe),
    input.integrityOk()
      ? { name: 'vendored skill-creator integrity', passed: true, message: 'manifest verified' }
      : { name: 'vendored skill-creator integrity', passed: false, message: 'hash manifest mismatch', suggestion: 'Re-sync the vendored copy.', refusal: 'INPUT_UNREADABLE' },
    checkExists('eval input files', input.evalInputPaths),
    checkExists('declared dependencies', input.declaredDepDirs),
  ]);

  let resolvedAuth: ResolvedAuth | null = null;
  try {
    resolvedAuth = resolveAuth({
      mode: input.authMode,
      ...(input.requireAuth ? { requireAuth: input.requireAuth } : {}),
      sourceEnv: input.sourceEnv,
      probe: input.authProbe,
    });
    const apiKeyPart = resolvedAuth.apiKeySource ? ` (apiKeySource=${resolvedAuth.apiKeySource})` : '';
    const authMethodPart = resolvedAuth.authMethod ? ` authMethod=${resolvedAuth.authMethod}` : '';
    const authMessage = `mechanism=${resolvedAuth.effectiveMechanism}${apiKeyPart}${authMethodPart}`;
    checks.push({
      name: 'auth',
      passed: true,
      message: authMessage,
    });
  } catch (e) {
    const msg = e instanceof AuthPreflightError ? e.message : String(e);
    checks.push({ name: 'auth', passed: false, message: msg, suggestion: 'Adjust --auth / --require-auth or your credentials.', refusal: 'USAGE_INVALID' });
  }

  const { evalCount, configurations, runsPerQuery, maxBudgetUsd } = input.costEstimate;
  const totalExecutions = evalCount * configurations * runsPerQuery;
  const budgetPart = maxBudgetUsd ? `, budget $${maxBudgetUsd}` : '';
  const costMessage = `${evalCount} evals × ${configurations} config × ${runsPerQuery} runs = ${totalExecutions} executions${budgetPart}`;
  checks.push({
    name: 'cost estimate',
    passed: true,
    message: costMessage,
  });

  return { checks, passed: checks.every(c => c.passed), resolvedAuth };
}
