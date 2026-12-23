/** Runs one parity row and compares what it did with what the captured data says it did. */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { vi } from 'vitest';

import { ExternalLinkValidator, type LinkValidationResult } from '../../src/external-link-validator.js';
import { ResourceRegistry } from '../../src/resource-registry.js';

import { probeLink, recordRetryWaits, type ProbeOutcome, type ProbeRequest } from './external-link-parity-probe.js';
import { DEFAULT_TIMEOUT_MS, siteAnswers, type ParityRow } from './external-link-parity-rows.js';
import { startParityServers } from './external-link-parity-servers.js';
import { childProxyEnvironment, stubProxySettings } from './proxy-variables.js';

/** Everything a row records. A field that does not apply to the outcome is `null`. */
export interface Observation {
  readonly outcome: ProbeOutcome['outcome'];
  readonly alive: boolean | null;
  readonly status: number | null;
  /** The finding a validation run reports; `null` when it reports none. */
  readonly code: string | null;
  /** That finding's text, or the error when the check itself failed. */
  readonly message: string | null;
  /** What the servers saw, in order. */
  readonly requests: readonly string[];
  /** The wait asked for before each retry. */
  readonly waitsMs: readonly number[];
  /** Whether the answer was stored for the next run. */
  readonly cached: boolean | null;
}

/**
 * Why an adopter sees something other than what was captured. V7 and V8 are about authenticated
 * links, which no row checks, so they can explain nothing here.
 */
const CHANGE_NAMES = {
  V1: 'a server that never answers is a timeout',
  V2: 'the URL is requested as written',
  V3: 'a malformed URL is one finding, not a failed run',
  V4: 'a redirect to a bad target is one finding, not a crash',
  V5: 'the status decides and the body is not read',
  V6: 'Retry-After dates are honoured, and a wait is 250 ms to 60 s',
  V9: 'only Basic answers a challenge',
  V10: 'a proxy that refuses or fails is an error, never stored',
  V11: 'an answer that may pass is never stored',
  V12: 'a dead link says its status',
  V13: 'a request does not ask the server to close, which made some cut a long body short',
} as const;

type ChangeName = keyof typeof CHANGE_NAMES;

/**
 * One field that no longer matches the capture. `text only` may explain a message and nothing else,
 * so a changed verdict can never pass as a wording change.
 */
export type NamedDifference = {
  readonly [Field in keyof Observation]: {
    readonly field: Field;
    readonly now: Observation[Field];
    readonly because: Field extends 'message' ? ChangeName | 'text only' : ChangeName;
  };
}[keyof Observation];

export interface CapturedRow {
  /** What markdown-link-check did. History, once it is gone: never recapture it from other code. */
  readonly captured: Observation;
  /** The same finding as other Node versions word it; `null` when every version agrees. */
  readonly otherNodeMessage: string | null;
  readonly differences: readonly NamedDifference[];
}

const FIELDS = ['outcome', 'alive', 'status', 'code', 'message', 'requests', 'waitsMs', 'cached'] as const satisfies ReadonlyArray<keyof Observation>;

const nameOf = (because: NamedDifference['because']): string =>
  because === 'text only' ? because : `${because} (${CHANGE_NAMES[because]})`;

/** The name of a system error, such as `ECONNRESET`: the rest of its text is the system's too. */
const SYSTEM_ERROR = /\bECONN[A-Z]+\b/;

/**
 * Whether a run on `platform` must give the row's message. The data was captured elsewhere, and
 * Windows words a connection failure its own way, so there the code speaks for such a message.
 */
export function comparesMessage(row: CapturedRow, platform: NodeJS.Platform): boolean {
  const named = row.differences.find((difference) => difference.field === 'message');
  const expected = named === undefined ? row.captured.message : named.now;
  return platform !== 'win32' || !SYSTEM_ERROR.test(expected ?? '');
}

/**
 * Every way `now` departs from the data: a difference nobody named, a named one with another value,
 * and a named one that does not occur. Empty when the data tells the whole story.
 */
export function unexplained(row: CapturedRow, now: Observation): string[] {
  const captured =
    row.otherNodeMessage !== null && now.message === row.otherNodeMessage
      ? { ...row.captured, message: row.otherNodeMessage }
      : row.captured;
  const fields = FIELDS.filter((field) => field !== 'message' || comparesMessage(row, process.platform));
  return fields.flatMap((field) => {
    const [named, ...repeats] = row.differences.filter((difference) => difference.field === field);
    if (repeats.length > 0) return [`${field}: named more than once`];
    const seen = `captured ${JSON.stringify(captured[field])}, now ${JSON.stringify(now[field])}`;
    const changed = !isDeepStrictEqual(captured[field], now[field]);
    if (named === undefined) return changed ? [`${field}: unnamed difference, ${seen}`] : [];
    if (!changed) return [`${field}: ${nameOf(named.because)} no longer occurs, ${seen}`];
    if (isDeepStrictEqual(named.now, now[field])) return [];
    return [`${field}: ${nameOf(named.because)} expects ${JSON.stringify(named.now)}, ${seen}`];
  });
}

type ProxySettings = Readonly<Record<string, string>>;

async function probeHere(request: ProbeRequest, proxySettings: ProxySettings): Promise<ProbeOutcome> {
  stubProxySettings(proxySettings);
  const { waitsMs, restore } = recordRetryWaits(request);
  try {
    return await probeLink(request, waitsMs);
  } finally {
    restore();
    vi.unstubAllEnvs();
  }
}

const CHILD_SCRIPT = safePath.join(import.meta.dirname, 'external-link-parity-child.ts');
const PACKAGE_DIR = safePath.resolve(import.meta.dirname, '..', '..');

/** Only stops a runaway child. A check that never settles ends by itself, well before this. */
const CHILD_BOUND_MS = 50_000;

async function probeInChild(request: ProbeRequest, proxySettings: ProxySettings): Promise<ProbeOutcome> {
  const args = ['--import', 'tsx', CHILD_SCRIPT, JSON.stringify(request)];
  const options = { cwd: PACKAGE_DIR, env: childProxyEnvironment(proxySettings), timeout: CHILD_BOUND_MS };
  const ending = await new Promise<{ failed: boolean; stdout: string; stderr: string }>((resolve) => {
    execFile(NODE_EXECUTABLE, args, options, (error, stdout, stderr) => {
      resolve({ failed: error !== null, stdout, stderr });
    });
  });
  if (ending.stdout === '') throw new Error(`the child reported nothing: ${ending.stderr}`);
  const outcome = JSON.parse(ending.stdout) as ProbeOutcome;
  const endsInFailure = outcome.outcome === 'crashed' || outcome.outcome === 'never settled';
  if (ending.failed !== endsInFailure) {
    throw new Error(`the child reported "${outcome.outcome}" but ended ${ending.failed ? 'in failure' : 'cleanly'}: ${ending.stderr}`);
  }
  return outcome;
}

/** The answer each document's link gets. Every document has a link of its own, so rows can run together. */
const answers = new Map<string, LinkValidationResult>();
vi.spyOn(ExternalLinkValidator.prototype, 'validateLinks').mockImplementation((urls) =>
  Promise.resolve(
    urls.map((url) => {
      const answer = answers.get(url);
      if (answer === undefined) throw new Error(`no row gave an answer for ${url}`);
      return { ...answer, url };
    }),
  ),
);

/** The finding a validation run makes of `result`, from the registry itself. */
async function findingFor(
  result: LinkValidationResult,
  directory: string,
): Promise<Pick<Observation, 'code' | 'message'>> {
  // Stands in for the row's URL, so one that Markdown cannot carry still gets its finding.
  const url = `https://page.invalid/${randomUUID()}`;
  answers.set(url, result);
  const document = safePath.join(directory, 'page.md');
  writeFileSync(document, `[link](${url})\n`);
  const registry = new ResourceRegistry({ baseDir: directory });
  await registry.addResource(document);
  const { issues } = await registry.validate({ checkExternalUrls: true });
  if (issues.length > 1) throw new Error(`one link made ${String(issues.length)} findings`);
  return { code: issues[0]?.code ?? null, message: issues[0]?.message ?? null };
}

/** Run `row` against servers of its own and record what happened. */
export async function observe(row: ParityRow, scratch: string): Promise<Observation> {
  const servers = await startParityServers(siteAnswers, { logHeaders: row.logHeaders === true });
  try {
    const directory = mkdtempSync(safePath.join(scratch, 'row-'));
    const request: ProbeRequest = {
      url: row.url(servers.at),
      cacheDir: safePath.join(directory, 'cache'),
      timeoutMs: row.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
    const probe = row.ownProcess === true ? probeInChild : probeHere;
    const outcome = await probe(request, row.env?.(servers.at) ?? {});
    const seen = { outcome: outcome.outcome, requests: servers.requests(), waitsMs: outcome.waitsMs };
    if (outcome.outcome !== 'answered') {
      const message = 'message' in outcome ? servers.normalise(outcome.message) : null;
      return { ...seen, alive: null, status: null, code: null, message, cached: null };
    }
    const { code, message } = await findingFor(outcome.result, directory);
    return {
      ...seen,
      alive: outcome.result.status === 'ok',
      status: outcome.result.statusCode,
      code,
      message: message === null ? null : servers.normalise(message),
      cached: outcome.cached,
    };
  } finally {
    await servers.close();
  }
}
