/**
 * The ONE writer of a `vat` command's document: on stdout, or, in a supervised child, on the pipe
 * its supervisor reads it from ({@link publishToSupervisor}).
 *
 * Every shape a command publishes is registered in `report-schemas.ts`, and
 * this module is how it leaves: the document is looked up by verb, passed
 * through the run-integrity refusal the registry's denominator declares,
 * validated against its own published schema, rendered as yaml, json or text,
 * and — for the `end…` functions — the process ends on the code the WRITTEN
 * document derives. `local/no-stdout-outside-writer` keeps every other route
 * to stdout out of `commands/`.
 *
 * 🔑 **Validated before a byte leaves.** A document the published schema
 * rejects is a defect in VAT, and it throws here — the last resort ends it on
 * `ERROR` — rather than shipping a shape an adopter's parser was promised
 * would never appear.
 */


import {
  buildErrorReport,
  CODE_REGISTRY,
  errorDiagnostics,
  ExitCode,
  exitCodeForReport,
  type Finding,
  type Gate,
  type RefusalCode,
  type Report,
  type ValidationIssue,
} from '@vibe-agent-toolkit/schema';
import { isBrokenPipeError, isFsFaultError, suppressedFaultsOf } from '@vibe-agent-toolkit/utils';
import { TREE_CLEANUP_INCOMPLETE_CODE, writeFileSync, type TreeChangeWarning } from '@vibe-agent-toolkit/utils/io';
import { REPORT_OUTPUT, writeOutput } from '@vibe-agent-toolkit/utils/process';
import { parse as parseYaml } from '@vibe-agent-toolkit/utils/yaml';

import {
  artifactShapeFor,
  exitCodeForExternal,
  reportShapeFor,
  type DocumentFormat,
  type ExternalOutcome,
  type ExternalVerb,
  type LegacyVerb,
  type ReportVerb,
} from '../report-schemas.js';

import { errorMessageOf, refusalCodeOf, withFsFaultRemedy } from './command-refusal.js';
import { debugDiagnosticsEnabled } from './debug-diagnostics.js';
import { formatFindingLine, isLeftover, reportFindings, reportLeftovers } from './issue-rendering.js';
import { renderYamlDocument, writeStdoutSync } from './output.js';
import { findingsAddedByRunIntegrity, withRunIntegrity } from './run-integrity.js';
import { hideTypedUrlSecrets } from './typed-urls.js';

/**
 * The generic `--format text` rendering: one line per finding, then the status
 * line with the counts and the denominator.
 */
function renderReportText(report: Report<unknown>, unit: string): string {
  const { errors, warnings, info } = report.summary;
  const lines = report.findings.map(formatFindingLine);
  if (report.status === 'error') lines.push(`error: ${report.error.message} [${report.error.code}]`);
  lines.push(`status: ${report.status} — ${errors} errors, ${warnings} warnings, ${info} info (examined ${report.examined} ${unit})`);
  return `${lines.join('\n')}\n`;
}

/** Set in a supervised child ({@link publishToSupervisor}). */
let supervised = false;

/**
 * Put a rendered document where this process publishes it.
 *
 * On stdout: the ordinary stream write, not {@link writeStdoutSync}. A document follows progress
 * written through `console.log`, and a synchronous fd-1 write would jump ahead of anything still
 * buffered there. `makeStdioBlocking()` at startup makes both channels synchronous, so nothing is lost
 * at `process.exit`.
 *
 * To a supervisor: every byte handed over before it returns. A supervisor that is gone ends this child
 * in silence on its document's code. A report that cannot be written for any other reason is said on
 * stderr and ends the child; it is never refused in a second document after the first.
 */
function publish(text: string): void {
  if (!supervised) {
    process.stdout.write(text);
    return;
  }
  try {
    writeOutput(REPORT_OUTPUT, Buffer.from(text, 'utf8'));
  } catch (error) {
    if (isBrokenPipeError(error)) return;
    writeStderrLine(`This run's report could not be handed to the process supervising it: ${errorMessageOf(error)}`);
    process.exit(ExitCode.ERROR);
  }
}

/**
 * Write `document` in a structured format — `text` has no structure, so it is YAML.
 *
 * YAML opens with `---` and has NO trailing marker: `---` opens a document, so a
 * trailer made every stdout a two-document stream a plain `YAML.parse()` refused.
 */
function writeStructured(document: unknown, format: DocumentFormat): void {
  publish(format === 'json' ? `${JSON.stringify(document, null, 2)}\n` : `---\n${renderYamlDocument(document)}`);
}

/**
 * The document a report verb publishes, without writing it: the run-integrity
 * refusal its registered denominator declares, then its published schema.
 *
 * Pure — it says nothing on stderr: for a lane that needs the published counts
 * before writing. {@link writeDocument} goes through it too, and says the refusal. (A phase of `vat build` / `validate` / `verify` hands
 * back its report BEFORE this pass: the orchestrator judges zero examined on
 * the whole run.)
 *
 * @param verb - The registered verb
 * @param report - The document as the verb built it
 * @returns The document as published
 * @throws When the verb is unregistered or its schema rejects the document (a defect)
 */
export function publishedReport<T>(verb: ReportVerb, report: Report<T>): Report<T> {
  const entry = reportShapeFor(verb);
  const published = withRunIntegrity(report, entry.examined);
  entry.schema.parse(published);
  return published;
}

/**
 * Say on stderr, once, the run-integrity refusal `withRunIntegrity` added to
 * `report` to make `judged` — nothing when it stood down. The ONE place that
 * refusal reaches a human: {@link writeDocument} calls it for every report
 * verb, and `runPhase` for an orchestrated phase its own verb's writer never
 * sees. A verb never prints it itself; the refusal is not in the findings it
 * built, so its own reporting cannot double it.
 *
 * @param report - The report as the verb built it
 * @param judged - The same report after the run-integrity pass
 */
export function announceRunIntegrity(report: Report<unknown>, judged: Report<unknown>): void {
  // A refusal is an error, which every verbosity prints.
  reportFindings(findingsAddedByRunIntegrity(report, judged), { verbose: false, write: writeStderrLine });
}

/** One line on stderr — the `write` every writer-side {@link reportFindings} takes. */
function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Make this process a supervised child: its document goes to {@link REPORT_OUTPUT}, the pipe its
 * supervisor reads, and its findings and error line are left to that supervisor, which says them as
 * it forwards the document. Called before anything can be refused, so a refusal arrives there too.
 */
export function publishToSupervisor(): void {
  supervised = true;
}

/** Error reports whose message stderr already carries: said once by {@link announceErrorOf}, or composed by {@link composeRefusal}. */
const errorSaid = new WeakSet<object>();

/** Is `document` a report on the envelope's error branch: `status: error` with an `error.message`? */
function isErrorDocument(document: unknown): document is { readonly status: 'error'; readonly error: { readonly message: string } } {
  if (typeof document !== 'object' || document === null) return false;
  const { status, error } = document as { status?: unknown; error?: unknown };
  return status === 'error' && typeof error === 'object' && error !== null
    && typeof (error as { message?: unknown }).message === 'string';
}

/**
 * Say an error report's message on stderr, once per report, at every `--format` — the ONE owner of
 * "a refusal says why", for every writer and for `runPhase`. A report {@link composeRefusal} built
 * already said it; a supervised child leaves it to the supervisor ({@link publishToSupervisor}).
 */
export function announceErrorOf(document: unknown): void {
  if (!isErrorDocument(document) || errorSaid.has(document) || supervised) return;
  errorSaid.add(document);
  writeStderrLine(document.error.message);
}

/**
 * Whether a document's findings belong on stderr too — the ONE rule, for the writer and every
 * verb: not in a supervised child ({@link publishToSupervisor}), and not when stdout is the
 * generic `--format text` rendering, which already lists every one.
 *
 * @param verb - The registered verb
 * @param format - How its document is rendered
 */
export function findingsGoToStderr(verb: ReportVerb, format: DocumentFormat): boolean {
  return !supervised && (format !== 'text' || reportShapeFor(verb).renderText !== undefined);
}

/**
 * Publish a report verb's document.
 *
 * @param verb - The registered verb, as typed after `vat`
 * @param report - The document as the verb built it
 * @param format - How to render it
 * @returns The document actually written — after the run-integrity refusal
 * @throws When the verb is unregistered or its schema rejects the document (a defect)
 */
export function writeDocument<T>(verb: ReportVerb, report: Report<T>, format: DocumentFormat): Report<T> {
  return publishDocument(verb, report, format, []);
}

/**
 * {@link writeDocument}, given the leftovers stderr already carries as a refusal's message.
 *
 * 🔑 **The one path that publishes a leftover says it**, once, at every verbosity, on the lanes
 * {@link findingsGoToStderr} allows. {@link reportFindings} skips them, so none is said twice.
 *
 * @param saidAsMessage - Leftovers the refusal's message already said ({@link endWithLeftoverRefusal})
 */
function publishDocument<T>(verb: ReportVerb, report: Report<T>, format: DocumentFormat, saidAsMessage: readonly Finding[]): Report<T> {
  const entry = reportShapeFor(verb);
  const written = publishedReport(verb, report);
  announceErrorOf(report);
  if (findingsGoToStderr(verb, format)) {
    announceRunIntegrity(report, written);
    reportLeftovers(written.findings.filter((finding) => !saidAsMessage.some((said) => sameLeftover(said, finding))), writeStderrLine);
  }
  if (format === 'text') {
    const text = entry.renderText === undefined
      ? renderReportText(written, entry.examined.unit)
      : entry.renderText(written);
    if (text !== '') publish(text);
  } else {
    writeStructured(written, format);
  }
  return written;
}

/** The same leftover: one message naming one entry. */
function sameLeftover(a: Finding, b: Finding): boolean {
  return isLeftover(a) && isLeftover(b) && a.message === b.message && a.link === b.link;
}

/**
 * Publish a report verb's document and end on the code it derives.
 *
 * @param verb - The registered verb
 * @param report - The document as the verb built it
 * @param format - How to render it
 */
export function endWithReport<T>(verb: ReportVerb, report: Report<T>, format: DocumentFormat): never {
  process.exit(exitCodeForReport(writeDocument(verb, report, format)));
}

/** What finished before a refusal: the work a partial run already did. */
export interface FinishedWork {
  readonly examined: number;
  readonly findings: readonly Finding[];
  readonly data: unknown;
}

/** The explicit "nothing finished" — spelled out at the call site, never defaulted. */
export const NOTHING_FINISHED: FinishedWork = Object.freeze({ examined: 0, findings: [], data: null });

/**
 * Publish the envelope's error branch — the run could not do its job — with
 * whatever finished, and end on `ERROR`.
 *
 * The finished work's findings go to stderr here, so no verb prints them before
 * refusing. The message also goes to stderr, where a human reads it; `INTERNAL_ERROR`
 * adds the stack, since that one is VAT's defect to report, and under
 * `--debug` every refusal does — the flag exists to name the throw site.
 *
 * @param verb - The registered verb
 * @param code - Which refusal: `USAGE_INVALID` for the invocation's mistake,
 *   `INPUT_UNREADABLE` for an input that cannot be read, `INTERNAL_ERROR` only
 *   for a failure VAT did not anticipate
 * @param error - The thrown value, or the message
 * @param format - How to render the document
 * @param gate - The gate the run was judged by
 * @param finished - The work that finished, or {@link NOTHING_FINISHED}
 */
export function endWithRefusal(
  verb: ReportVerb,
  code: RefusalCode,
  error: unknown,
  format: DocumentFormat,
  gate: Gate,
  finished: FinishedWork,
): never {
  const report = composeRefusal({ code, error, gate, finished, printFinished: findingsGoToStderr(verb, format), alsoPublished: [] });
  process.exit(exitCodeForReport(writeDocument(verb, report, format)));
}

/**
 * {@link endWithRefusal} for a refusal that IS a leftover (`applyTreePlanOrLeftover`'s
 * `leftover`): said once on stderr by the message; the document carries it as the
 * TREE_CLEANUP_INCOMPLETE warning. The one place that warning is composed.
 */
export function endWithLeftoverRefusal(verb: ReportVerb, leftover: unknown, format: DocumentFormat, gate: Gate, finished: FinishedWork): never {
  const said = [leftoverIssueOf(leftover)];
  const report = composeRefusal({ code: refusalCodeOf(leftover), error: leftover, gate, finished, printFinished: findingsGoToStderr(verb, format), alsoPublished: said });
  process.exit(exitCodeForReport(publishDocument(verb, report, format, said)));
}

/**
 * A refusal's message — the code's own description when the thrown value carries
 * none — and the stack, for a VAT defect or under `--debug`. Neither holds the login or query of a URL.
 */
export function refusalText(code: RefusalCode, error: unknown): { message: string; diagnostics: string | undefined } {
  const raw = errorMessageOf(error);
  return {
    message: raw === '' ? CODE_REGISTRY[code].description : hideTypedUrlSecrets(withFsFaultRemedy(raw, error)),
    diagnostics: code === 'INTERNAL_ERROR' || debugDiagnosticsEnabled() ? hideTypedUrlSecrets(errorDiagnostics(error)) : undefined,
  };
}

/** Say {@link refusalText} on stderr, and return the message the published document carries. */
function announceRefusal(code: RefusalCode, error: unknown): string {
  const { message, diagnostics } = refusalText(code, error);
  // A supervised child leaves the message to the supervisor that forwards its document.
  if (!supervised) process.stderr.write(`${message}\n`);
  if (diagnostics !== undefined) process.stderr.write(`${diagnostics}\n`);
  return message;
}

/**
 * The envelope's error branch for a refusal, with its human half already on
 * stderr — what {@link endWithRefusal} writes, for the lane that hands the
 * report on instead (a phase an orchestrator folds, or an orchestrator's own
 * refusal).
 *
 * @param code - Which refusal (see {@link endWithRefusal})
 * @param error - The thrown value, or the message
 * @param gate - The gate the run was judged by
 * @param finished - The work that finished, or {@link NOTHING_FINISHED}
 * @returns The error report, not yet published — its leftovers are said by the writer that publishes it
 */
export function refusalReport(code: RefusalCode, error: unknown, gate: Gate, finished: FinishedWork): Report<unknown> {
  return composeRefusal({ code, error, gate, finished, printFinished: false, alsoPublished: [] });
}

/** What {@link composeRefusal} composes a refusal from. */
interface RefusalParts {
  readonly code: RefusalCode;
  readonly error: unknown;
  readonly gate: Gate;
  readonly finished: FinishedWork;
  /** Whether the finished work's findings go to stderr (the publishing lane, per {@link findingsGoToStderr}). */
  readonly printFinished: boolean;
  /** Findings the document carries that stderr already has in the refusal's message. */
  readonly alsoPublished: readonly Finding[];
}

/** Every refusal's one composition: message, then finished findings; leftovers by {@link publishDocument}. */
function composeRefusal(parts: RefusalParts): Report<unknown> {
  const { code, error, gate, finished } = parts;
  const message = announceRefusal(code, error);
  const leftovers = leftoverIssuesOf(error);
  if (parts.printFinished) reportFindings(finished.findings, { verbose: true, write: writeStderrLine });
  const report = buildErrorReport({
    error: { code, message },
    gate,
    examined: finished.examined,
    findings: [...finished.findings, ...parts.alsoPublished, ...leftovers],
    data: finished.data,
  });
  // Said above, ahead of the finished findings — never again by the writer that publishes it.
  if (!supervised) errorSaid.add(report);
  return report;
}

/**
 * What the failure path could not clean up — a temporary directory, a staged tree —
 * recorded beside the thrown error (`suppressedFaultsOf`), as warnings naming each.
 * Recorded beside, never on its cause chain: a leftover is never the run's refusal.
 */
export function leftoverIssuesOf(error: unknown): Array<ValidationIssue & Finding> {
  return suppressedFaultsOf(error).map((fault) => leftoverIssueOf(fault));
}

/**
 * A finished tree change's leftovers (`applyTreePlan`'s `warnings`, a packager's `residue`) as
 * warnings, said by {@link publishDocument}.
 */
export function leftoverIssuesOfWarnings(warnings: readonly TreeChangeWarning[]): Array<ValidationIssue & Finding> {
  return warnings.map(({ message, path }) => leftoverIssue(message, path));
}

/**
 * The {@link leftoverIssue} a failure to remove something stands for: its message, and — for a
 * classified fault — the path it names (the entry left).
 *
 * @param fault - What the removal threw: a parked entry an uninstall or a clear could not delete
 *   (`applyTreePlanOrLeftover`'s `leftover`), or a suppressed fault beside a refusal
 */
export function leftoverIssueOf(fault: unknown): ValidationIssue & Finding {
  return leftoverIssue(errorMessageOf(fault), isFsFaultError(fault) ? fault.path : undefined);
}

/**
 * Something a run made and could not remove — a temporary directory, a staged or parked tree —
 * as the ONE warning every lane names it with ({@link TREE_CLEANUP_INCOMPLETE_CODE}), whether the
 * run then refused or finished.
 *
 * @param message - What was left, and why it stayed
 * @param path - The entry left, when known: its `link`
 */
export function leftoverIssue(message: string, path: string | undefined): ValidationIssue & Finding {
  return {
    code: TREE_CLEANUP_INCOMPLETE_CODE,
    severity: 'warning',
    message,
    // `link`, never `location`: a report's location is project-relative, and this is an absolute path (a temp dir, a staged tree).
    ...(path === undefined ? {} : { link: path }),
    fix: 'Remove what the message names yourself, making it writable first if the OS refused; nothing VAT made uses it.',
  };
}

/** A document another `vat` process wrote, checked to be its verb's, with the report it parses to. */
export interface ForwardedDocument {
  readonly text: string;
  readonly report: Report<unknown>;
}

/**
 * Read a report verb's document another `vat` process already wrote — a
 * supervised child — checking it IS that verb's document: parsed in the format
 * it was asked for and validated against the published schema.
 *
 * @param verb - The registered verb whose document `text` claims to be
 * @param text - The document as the child wrote it
 * @param format - The format the child was asked for
 * @returns The text with the report it parses to, for {@link endWithForwardedDocument}
 * @throws When `text` does not parse, or its schema rejects it — a truncated
 *   write among them, which the caller decides how to report
 */
export function readForwardedDocument(verb: ReportVerb, text: string, format: Exclude<DocumentFormat, 'text'>): ForwardedDocument {
  const parsed: unknown = format === 'json' ? JSON.parse(text) : parseYaml(text);
  reportShapeFor(verb).schema.parse(parsed);
  return { text, report: parsed as Report<unknown> };
}

/**
 * Publish a forwarded document byte for byte and end on the code the document
 * derives — never on the code the process that wrote it happened to exit with.
 *
 * @param document - What {@link readForwardedDocument} accepted
 */
export function endWithForwardedDocument(document: ForwardedDocument): never {
  announceErrorOf(document.report);
  if (!supervised) reportLeftovers(document.report.findings, writeStderrLine);
  try {
    writeStdoutSync(document.text);
  } catch (error) {
    // 🔑 The reader is gone (`... | head -1`): end silently on the document's code, as a document
    // written through the stream does, never as a refusal of a run that finished.
    if (!isBrokenPipeError(error)) throw error;
  }
  process.exit(exitCodeForReport(document.report));
}

/**
 * An external payload's top-level `warnings` list — where an org verb puts the
 * leftovers it built ({@link leftoverIssueOf}) — or nothing.
 */
function externalWarningsOf(payload: unknown): Finding[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const warnings: unknown = (payload as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings)) return [];
  return warnings.filter((entry): entry is Finding => typeof entry === 'object' && entry !== null && typeof (entry as Finding).code === 'string');
}

/**
 * Publish an externally owned payload verbatim and end on the code its
 * registered adapter maps `outcome` to. Every leftover in the payload's
 * top-level `warnings` is said on stderr first, once.
 *
 * @param verb - A verb of an `external` entry
 * @param payload - The payload as its owner shaped it
 * @param format - How to render it (`text` renders YAML)
 * @param outcome - What the external write did
 */
export function writeExternalDocument(verb: ExternalVerb, payload: unknown, format: DocumentFormat, outcome: ExternalOutcome): never {
  if (!supervised) reportLeftovers(externalWarningsOf(payload), writeStderrLine);
  writeStructured(payload, format);
  process.exit(exitCodeForExternal(verb, outcome));
}

/**
 * End an external verb whose run threw: publish `{ error: { code, message } }`
 * — the one failure payload every external verb shares, since the payload it
 * would have passed through never arrived — and end on the code its adapter
 * maps `failed` to. The code is the thrown value's own ({@link refusalCodeOf}):
 * a missing key or a bad argument is `USAGE_INVALID`, a refused or unanswered
 * API call `EXTERNAL_API_FAILED`, anything uncoded `INTERNAL_ERROR`.
 *
 * @param verb - A verb of an `external` entry
 * @param error - What the run threw
 * @param format - How to render the payload
 */
export function endWithExternalRefusal(verb: ExternalVerb, error: unknown, format: DocumentFormat): never {
  const code = refusalCodeOf(error);
  const message = announceRefusal(code, error);
  writeExternalDocument(verb, { error: { code, message } }, format, { kind: 'failed', cause: message });
}

/**
 * The one serializer for a `legacy` entry's document: unvalidated, and typed
 * to the legacy verbs so no report verb can take this path.
 *
 * @param _verb - A verb of a `legacy` entry
 * @param document - The legacy document
 * @param format - How to render it
 * @param text - The verb's own `--format text` rendering, written as-is; with
 *   none (a refusal has no human rendering of its own) `text` renders YAML.
 *   Required, so a caller says which it means
 */
export function writeLegacyDocument(_verb: LegacyVerb, document: unknown, format: DocumentFormat, text: string | undefined): void {
  // The verb's TYPE is the guarantee — only a legacy verb compiles here.
  announceErrorOf(document);
  if (!supervised && isReportShaped(document)) reportLeftovers(document.findings, writeStderrLine);
  if (format === 'text' && text !== undefined) {
    // Synchronously, as `claude context` always wrote it: its text can run long and the verb exits straight after.
    writeStdoutSync(text);
    return;
  }
  writeStructured(document, format);
}

/** Does a legacy document carry a report's `findings` list? */
function isReportShaped(document: unknown): document is { readonly findings: readonly Finding[] } {
  return typeof document === 'object' && document !== null && Array.isArray((document as { findings?: unknown }).findings);
}

/** Validate a payload against its artifact entry's schema, when it declares one. */
function validatedArtifact(name: string, channel: 'stdout' | 'file', payload: unknown): void {
  artifactShapeFor(name, channel).schema?.parse(payload);
}

/**
 * Publish a stdout artifact — a config to paste, a file's text — and nothing else.
 *
 * @param name - The registered stdout artifact
 * @param payload - The artifact; a string for `raw`
 * @param format - `yaml` / `json`, or `raw` to write a string as-is
 */
export function writeArtifact(name: string, payload: unknown, format: Exclude<DocumentFormat, 'text'> | 'raw'): void {
  validatedArtifact(name, 'stdout', payload);
  if (format === 'raw') {
    process.stdout.write(String(payload));
    return;
  }
  writeStructured(payload, format);
}

/**
 * Write a registered file artifact: YAML for a `.yaml`/`.yml` path, JSON otherwise.
 *
 * @param name - The registered file artifact
 * @param path - Where to write it
 * @param payload - The artifact
 */
export function writeArtifactFile(name: string, path: string, payload: unknown): void {
  validatedArtifact(name, 'file', payload);
  const text = /\.ya?ml$/.test(path) ? renderYamlDocument(payload) : `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(path, text, { encoding: 'utf-8' });
}
