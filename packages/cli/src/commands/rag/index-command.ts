/**
 * RAG index command - index markdown resources into vector database
 */

import { type IndexResult, partialIndexResultOf } from '@vibe-agent-toolkit/rag';
import { LanceDBRAGProvider } from '@vibe-agent-toolkit/rag-lancedb';
import { notAdmittedCount, notAdmittedFindings, type RunContentCache } from '@vibe-agent-toolkit/resources';
import { buildReport, toFindings, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';

import { refusalCodeOf } from '../../utils/command-refusal.js';
import { endWithRefusal, endWithReport, NOTHING_FINISHED } from '../../utils/document-writer.js';
import { reportFindings } from '../../utils/issue-rendering.js';
import { createLogger } from '../../utils/logger.js';
import { assertReadableDirectoryArgument, projectRootOrNull } from '../../utils/project-root-policy.js';
import { requireWritableDatabase } from '../../utils/rag-database.js';
import { loadResourcesWithConfig, NO_HOME_SETTLED_LISTENER, withRunContext } from '../../utils/resource-loader.js';

import { RAG_GATE, resolveDbPath } from './command-helpers.js';
import type { RagIndexReport } from './index-schema.js';

interface IndexOptions {
  db?: string;
  debug?: boolean;
}

const RAG_DOCUMENT_INDEX_FAILED = 'RAG_DOCUMENT_INDEX_FAILED';

/** One document the index does not hold, as its finding. */
function notIndexedIssue(location: string, reason: string): ValidationIssue {
  return {
    code: RAG_DOCUMENT_INDEX_FAILED,
    severity: 'error',
    message: `${location} is not in the index, so its content is not searchable: ${reason}`,
    location,
  };
}

/**
 * The provider's per-resource failures, as findings located at each resource's
 * path.
 *
 * The provider names a failure by the registry id; the operator needs the file,
 * so the id is mapped back through `locations` — and kept as the location when
 * the registry never mapped it, which only a provider inventing ids could cause.
 *
 * @param errors - `IndexResult['errors']`, absent when nothing failed
 * @param locations - Registry id to the resource's path relative to the crawl root
 * @returns One `RAG_DOCUMENT_INDEX_FAILED` issue per failure
 */
export function providerIndexIssues(
  errors: IndexResult['errors'],
  locations: ReadonlyMap<string, string>,
): ValidationIssue[] {
  return (errors ?? []).map((entry) => notIndexedIssue(locations.get(entry.resourceId) ?? entry.resourceId, entry.error));
}

/**
 * The provider's warnings (a chunk budget clamped to the model's limit, a metadata
 * value it could not store, a file on the credentials list it left out), as findings: the provider prints nothing itself.
 *
 * @param warnings - `IndexResult['warnings']`, absent when there were none
 * @param locations - Registry id to the resource's path relative to the crawl root
 * @returns One warning per entry, under its own code, at the document it is about
 */
function providerWarningIssues(warnings: IndexResult['warnings'], locations: ReadonlyMap<string, string>): ValidationIssue[] {
  return (warnings ?? []).map(({ code, message, resourceId }) => ({
    code,
    severity: 'warning',
    message,
    ...(resourceId === undefined ? {} : { location: locations.get(resourceId) ?? resourceId }),
  }));
}

/** What the provider recorded — per-resource failures and its own warnings — as findings. */
function providerIssues(
  result: Pick<IndexResult, 'errors' | 'warnings'>,
  locations: ReadonlyMap<string, string>,
): ValidationIssue[] {
  return [...providerIndexIssues(result.errors, locations), ...providerWarningIssues(result.warnings, locations)];
}

/** What {@link buildIndexReport} needs from a finished run. */
interface IndexReportInput {
  /** Resources submitted: every file the crawl enumerated, read or not. */
  examined: number;
  /** The counters only: the failures arrive as `issues`, already located. */
  result: Pick<IndexResult, 'resourcesIndexed' | 'resourcesSkipped' | 'resourcesEmpty' | 'resourcesUpdated' | 'resourcesWithheld' | 'chunksCreated' | 'chunksDeleted'>;
  /** Every document the index does not hold, from both sources. */
  issues: readonly ValidationIssue[];
  durationMs: number;
}

/**
 * The report for a finished index run.
 *
 * The status is DERIVED from the findings, never asserted: this used to be a
 * hardcoded `status: 'success'` beside an unconditional `process.exit(0)`, so a
 * run that failed a fifth of its corpus told the user — and any CI step parsing
 * it — that everything was fine. A dropped document is an error finding (exit
 * 1): the run finished, and the counters report everything that did land.
 */
export function buildIndexReport(input: IndexReportInput): RagIndexReport {
  const { result } = input;
  return buildReport({
    examined: input.examined,
    findings: toFindings([...input.issues]),
    data: {
      resourcesIndexed: result.resourcesIndexed,
      resourcesSkipped: result.resourcesSkipped,
      resourcesEmpty: result.resourcesEmpty,
      resourcesUpdated: result.resourcesUpdated,
      resourcesWithheld: result.resourcesWithheld,
      chunksCreated: result.chunksCreated,
      chunksDeleted: result.chunksDeleted,
    },
    gate: RAG_GATE,
    durationMs: input.durationMs,
  });
}

/**
 * The run's content reader, to be read after the run closes, which is sound only when every file
 * under `root` keyed from disk: a member keyed by its object ID is read through the run's git object
 * readers, and the run closes them. `vat rag index` is a disk lane (`RUN_MEMBER_BYTES`), so this
 * holds; asked inside the run, before it closes, so a lane that ever read members from git fails
 * here, loudly, rather than at the first read after the close.
 *
 * @param content - The run's content reader
 * @param root - The run's root
 * @returns `content`
 * @throws {Error} When files under `root` key from git
 */
export function contentReadableAfterRun(content: RunContentCache, root: string): RunContentCache {
  if (content.memberKeysUnder(root) !== 'disk') {
    throw new Error(`vat rag index: the run keyed git members under ${root}, so its reader cannot be read after the run closes.`);
  }
  return content;
}

export async function indexCommand(
  pathArg: string | undefined,
  options: IndexOptions
): Promise<void> {
  const logger = createLogger({ debug: options.debug ?? false });
  const startTime = Date.now();

  let report: RagIndexReport;
  // Held outside the `try`: a run the database then refuses still names every file it could not read or parse,
  // every document the provider failed before the refusal, and every finding of a finished index.
  let notAdmitted: readonly ValidationIssue[] = [];
  let locations: ReadonlyMap<string, string> = new Map();
  let indexed: IndexResult | undefined;
  try {
    // The path is the root to crawl: one that names nothing, or that the OS
    // will not list, refuses before any database is opened.
    if (pathArg !== undefined) assertReadableDirectoryArgument(pathArg);

    // Resolve projectRoot at the CLI boundary.
    // `vat rag index` uses `tolerate null` (spec §7) — rag config-loading
    // produces its own error if config is required.
    const cwd = currentDirectory();
    const projectRoot = projectRootOrNull(cwd);

    // Resolve database path (allow `--db <path>` without a projectRoot).
    const dbPath = resolveDbPath(options.db, projectRoot ?? undefined);
    logger.debug(`Database path: ${dbPath}`);

    // Load resources. The run needs a non-null root, so when projectRoot is
    // null we fall back to cwd for the crawl baseDir. Indexing doesn't surface
    // URI-reference resolution, so cwd is fine here. The crawl is the run's only
    // lane: the registry it admits is data once the run closes.
    const crawlRoot = projectRoot ?? cwd;
    // One run around the load. Plain data leaves it, and the run's content
    // reader: the index reads each resource's text through it, so a file the
    // crawl read is indexed from that same read, never read a second time. The
    // run reads every file from disk (as a build does), so the reader needs nothing the
    // run closes (`contentReadableAfterRun` refuses one that would); the registry view
    // does not leave it.
    const { allResources, notAdmittedLog, config, content } = await withRunContext({ verb: 'rag index', projectionStore: 'on-demand', root: crawlRoot, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, async (run) => {
      const loaded = await loadResourcesWithConfig(pathArg, run, 'none', logger);
      // The declared population is the admitted one PLUS every file the crawl
      // enumerated and did not admit (unreadable, or its parse refused). Such a
      // file never reaches `indexResources`, so it is in none of the provider's
      // counters: it is reported and counted here, through the one contract every
      // crawling verb uses, or a corpus missing a document is reported clean.
      return {
        allResources: loaded.registry.getAllResources(),
        notAdmittedLog: loaded.registry.getNotAdmitted(),
        config: loaded.config,
        content: contentReadableAfterRun(run.population.content, crawlRoot),
      };
    });
    const notAdmittedFiles = notAdmittedCount(notAdmittedLog);
    notAdmitted = notAdmittedFindings(
      notAdmittedLog,
      { locationRoot: crawlRoot, consequence: 'it is not in the index and its content is not searchable' },
      config?.resources?.validation ?? {},
    );
    logger.debug(`Found ${allResources.length} resources to index (${String(notAdmittedFiles)} enumerated but not admitted)`);
    requireWritableDatabase(dbPath, options.db !== undefined && options.db !== '');

    // Create RAG provider in admin mode (readonly: false)
    const ragProvider = await LanceDBRAGProvider.create({
      dbPath,
      readonly: false,
    });

    locations = new Map(allResources.map((resource) => [
      resource.id,
      toForwardSlash(safePath.relative(crawlRoot, resource.filePath)),
    ]));
    const indexResult = await ragProvider.indexResources(allResources, content);
    indexed = indexResult;
    await ragProvider.close();

    const recorded = providerIssues(indexResult, locations);
    // Every one, on stderr: this verb has no `--verbose`.
    reportFindings([...notAdmitted, ...recorded], { verbose: true, write: logger.warn });
    report = buildIndexReport({
      examined: allResources.length + notAdmittedFiles,
      result: indexResult,
      issues: [...notAdmitted, ...recorded],
      durationMs: Date.now() - startTime,
    });
  } catch (error) {
    const partial = partialIndexResultOf(error) ?? indexed;
    // The writer says them on stderr, with the refusal.
    const recorded = partial ? providerIssues(partial, locations) : [];
    return endWithRefusal('rag index', refusalCodeOf(error), error, 'yaml', RAG_GATE, { ...NOTHING_FINISHED, findings: toFindings([...notAdmitted, ...recorded]) });
  }
  endWithReport('rag index', report, 'yaml');
}
