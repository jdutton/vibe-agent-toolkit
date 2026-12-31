/**
 * Post-build integrity checks for packaged skills.
 *
 * Run after packageSkill() completes — all files are copied, all links rewritten.
 * Detects unreferenced files and broken links in the packaged output.
 */

import { dirname } from 'node:path';

import {
  decideCopy,
  decideDocument,
  decideMarkdown,
  decideUnrecorded,
  type DocumentParserKind,
  type FileDecision,
  isWithheld,
  NO_GIT_MEMBERS,
  parseFileCached,
  type ParseDispatcher,
  type ParseRoute,
  RunContentCache,
  wayOffCredentialsList,
  withParseDispatcher,
} from '@vibe-agent-toolkit/resources';
import { type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, type FollowedKind, forEachInOrder, type FsFaultContext, mapConcurrentFailingInOrder, safePath, toForwardSlash, withFsFault, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import { FollowedWalk, followedKindSync, direntKindFollowingSync, readdirSync, readFile } from '@vibe-agent-toolkit/utils/io';

import { type PackagingTarget } from './content-type-routing.js';
import { normalizeRelPath } from './files-config.js';
import { parseRefusalIssue } from './parse-refusal-issues.js';
import { runContentOf } from './skill-text-lane.js';
import { detectMissingReferencedPaths } from './validators/referenced-path-missing.js';
import { evaluate, makeRuleContext, materializeIssue } from './validators/rule-engine/index.js';

/**
 * Regex matching markdown inline links: [text](href).
 *
 * The negated character classes were once documented here as "non-backtracking
 * by design". That was wrong, and it is why this regex sat quadratic behind a
 * disable comment for so long: they backtrack, each step just fails fast — and
 * the cost was never inside one match attempt, it was the scan RESTARTING at
 * every bracket of a run. See the note on the lookbehind below.
 */
// The `(?<!\[)` is load-bearing, not cosmetic. Without it a run of `[` with no
// closing bracket makes the engine restart the `[^\]]*` scan at EVERY bracket,
// which is quadratic: measured 2,632 ms on 40k brackets. Because any match
// starting at the second `[` of a run is also matchable from the first (the
// negated class admits `[`), skipping non-initial brackets loses no match and
// makes the scan linear — the same input drops to 0.1 ms.
const INLINE_LINK_REGEX = /(?<!\[)\[(?:[^\]\\]|\\.)*\]\(([^)]*)\)/g;

/**
 * Regex matching fenced code blocks (``` ... ```), including optional language hint.
 * Non-greedy body keeps matches scoped to a single block.
 */
const FENCED_CODE_REGEX = /```[\s\S]*?```/g;

/**
 * Regex matching inline code spans (`...`). Excludes newlines so runaway
 * backticks in prose don't swallow unrelated content.
 */
const INLINE_CODE_REGEX = /`[^`\n]*`/g;

/**
 * Strip markdown code spans and fenced code blocks (their line ends stay, so a line keeps its number) from content before
 * scanning for links. Link-like patterns inside code are examples/templates
 * (e.g. `[text](path.md)` or ``` ```[x]({{var}}) ``` ```), not real links.
 */
function stripCodeBlocks(content: string): string {
  return content.replaceAll(FENCED_CODE_REGEX, (block) => '\n'.repeat(block.split('\n').length - 1)).replaceAll(INLINE_CODE_REGEX, '');
}

/** One entry of a packaged output that is not a directory. */
interface PackagedFile {
  readonly path: string;
  /** What it is, or what its link leads to. */
  readonly kind: Exclude<FollowedKind, 'directory'>;
}

/**
 * A packaged output as its checks see it: listed once, when this is made, and each document's text
 * read once. So make it when every file is in place, and let nothing be written there until the
 * checks are done.
 */
export class PackagedOutput {
  readonly dir: string;
  /** Every file, links followed; a dangling link is one too. */
  readonly files: readonly PackagedFile[];
  /** The paths of {@link files}, forward-slashed. */
  readonly paths: ReadonlySet<string>;
  /** Parses the output's documents, reading each through the reader {@link text} reads it through. */
  readonly dispatcher: ParseDispatcher;
  readonly #texts = new Map<string, Promise<string>>();
  readonly #sources: ReadonlyMap<string, string> | undefined;

  /**
   * @param dir - Absolute path to the packaged output
   * @param dispatcher - The run's parse dispatcher; it must carry the run's content reader
   * @param sources - The file each packaged one is a copy of, by its forward-slashed path, or
   *   `undefined` for a caller that did not package it: nothing then says what a file here holds, so
   *   none of it is filed
   */
  constructor(dir: string, dispatcher: ParseDispatcher, sources: ReadonlyMap<string, string> | undefined) {
    this.dir = dir;
    this.#sources = sources;
    this.dispatcher = dispatcher;
    if (sources !== undefined) runContentOf(dispatcher).noteCopies(sources);
    this.files = walkDir(dir);
    this.paths = new Set(this.files.map(({ path }) => toForwardSlash(path)));
  }

  /** Whether the packager handed over what each file is a copy of. */
  get isRecorded(): boolean {
    return this.#sources !== undefined;
  }

  /** The file a packaged one is a copy of, when that is on record. */
  sourceOf(path: string): string | undefined {
    return this.#sources?.get(toForwardSlash(path));
  }

  /** The file on the credentials list a packaged one holds, its source or itself, when it is one. */
  listedSourceOf(path: string): string | undefined {
    const source = this.sourceOf(path) ?? path;
    return isWithheld(decideMarkdown(source)) ? source : undefined;
  }

  /** The decision a document is read by: its source's, since a copy's own name may not say what it holds. */
  decide<K extends DocumentParserKind>(path: string, parserKind: K): FileDecision<K> {
    if (this.#sources === undefined) return decideUnrecorded(path, parserKind);
    return decideCopy(path, decideDocument(this.sourceOf(path) ?? path, parserKind));
  }

  /** The markdown and HTML documents, in listing order. */
  documents(): string[] {
    return this.files.map(({ path }) => path).filter((path) => path.endsWith('.md') || isHtml(path));
  }

  /**
   * A document's raw UTF-8 text (a mark at its start kept, UTF-16 not decoded), from the read its
   * parse is made from. A document too large to parse has no such read, and is read here.
   *
   * @param path - One of {@link documents}
   */
  text(path: string): Promise<string> {
    let text = this.#texts.get(path);
    if (text === undefined) {
      text = this.#read(path);
      this.#texts.set(path, text);
    }
    return text;
  }

  async #read(path: string): Promise<string> {
    try {
      const { keyed, bytes } = await runContentOf(this.dispatcher).readWithBytes(this.decide(path, isHtml(path) ? 'html' : 'markdown'));
      return bytes === null ? keyed.content : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf-8');
    } catch (error) {
      if (parseRefusalIssue(error, path, this.dir) === undefined) throw error;
      return (await readFile(path)).toString('utf-8');
    }
  }
}

/** Whether a packaged file is one the HTML parser reads. */
export function isHtml(path: string): boolean {
  return path.endsWith('.html') || path.endsWith('.htm');
}

/**
 * Recursively collect every file in a packaged output directory — `root`, VAT's own output,
 * the tree every link beneath it is read in before the kernel follows it.
 */
function walkDir(root: string): PackagedFile[] {
  // The tree walked is the package just written: a directory it cannot resolve is the output's fault.
  const guard = new FollowedWalk('destination', root);
  guard.enter(root);
  return walkInto(root, root, guard);
}

function walkInto(dir: string, root: string, guard: FollowedWalk): PackagedFile[] {
  const files: PackagedFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = safePath.join(dir, entry.name);
    // Output tree: a link is how the entry got there, so follow it. A dangling
    // one is still an entry the package ships, and is listed like any file. A
    // link back into the tree is refused by the walk guard, not recursed.
    const kind = withFsFaultSync(outputProbe(fullPath), () => direntKindFollowingSync(dir, entry, root));
    if (kind === 'directory') {
      guard.enter(fullPath);
      appendAll(files, walkInto(fullPath, root, guard));
    } else {
      files.push({ path: fullPath, kind });
    }
  }
  return files;
}

/** The fault context of a probe of the packaged output: a refused probe or link chain is the output's. */
function outputProbe(path: string): FsFaultContext {
  return { side: 'destination', origin: 'content', action: `examine the packaged output at ${path}`, path };
}

/** A local link of a content file, without its fragment. */
interface LocalLink {
  readonly href: string;
  readonly line: number | undefined;
}

/**
 * Extract local file links from markdown content.
 * Skips external URLs, anchor-only links, and mailto links.
 * Also skips link-like patterns inside fenced code blocks and inline code
 * spans — those are examples/templates, not real links.
 */
function extractLocalLinks(content: string): LocalLink[] {
  const stripped = stripCodeBlocks(content);
  const links: LocalLink[] = [];
  let line = 1;
  let counted = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_LINK_REGEX.exec(stripped)) !== null) {
    const href = match[1];
    line += stripped.slice(counted, match.index).split('\n').length - 1;
    counted = match.index;
    // Skip empty, external URLs, anchors, mailto
    if (!href || href.startsWith('http://') || href.startsWith('https://') ||
        href.startsWith('#') || href.startsWith('mailto:')) {
      continue;
    }
    // Strip fragment
    const [withoutFragment] = href.split('#');
    if (withoutFragment) {
      links.push({ href: withoutFragment, line });
    }
  }
  return links;
}

/**
 * Extract local file hrefs from a content file — markdown or HTML.
 *
 * For markdown: regex-matches `[text](href)` links, skipping code blocks.
 * For HTML/HTM: uses the parse5-based HTML parser and returns `local_file` hrefs only.
 * Fragments are stripped from all returned hrefs.
 *
 * No refused file ships (the packager refuses one before writing anything), so an
 * HTML file the parse worker refuses here was refused on this run's read-back: it
 * is the not-admitted finding at it (`refused`), never a raw throw.
 *
 * @param filePath - A packaged content file
 * @param output - The packaged output it is in, whose directory a refusal is located against
 */
async function extractLocalHrefs(filePath: string, output: PackagedOutput): Promise<HrefRead> {
  if (isHtml(filePath)) {
    let result: Awaited<ReturnType<typeof parseFileCached>>;
    try {
      // The packaged output this build just wrote: a refused read is the destination's, not the user's input.
      result = await parseFileCached(output.decide(filePath, 'html'), { dispatcher: output.dispatcher, side: 'destination' });
    } catch (error) {
      const refused = parseRefusalIssue(error, filePath, output.dir);
      if (refused === undefined) throw error;
      return { links: [], refused };
    }
    return {
      links: result.links
        .filter(link => link.type === 'local_file')
        .map(link => {
          const [withoutFragment] = link.href.split('#');
          return { href: withoutFragment ?? '', line: link.line };
        })
        .filter(({ href }) => href.length > 0),
    };
  }
  // Markdown: read content and regex-match. The packaged output, as above.
  const content = await withFsFault({ side: 'destination', action: `read back the packaged ${filePath} to check its links` }, () => output.text(filePath));
  return { links: extractLocalLinks(content) };
}

/** A content file's local links, and the finding when the worker refused to parse it this run. */
interface HrefRead {
  readonly links: readonly LocalLink[];
  readonly refused?: ValidationIssue;
}

/**
 * Remediation for a link broken because a glob `files:` entry's never-package
 * filter refused its target.
 *
 * The registry `fix` for `PACKAGED_BROKEN_LINK` says to report a VAT bug. That is
 * right for the population it was written for and actively wrong here — VAT
 * dropped the file deliberately, by policy — so the issue is re-fixed rather than
 * re-coded. Deliberately NOT a new code: the finding is the same one (a link in
 * the output resolves to nothing, still an error, still blocking), and `code` is
 * what adopters key `validation.severity` / `validation.allow` on, so splitting it
 * would silently orphan every existing `PACKAGED_BROKEN_LINK` override.
 */
const NEVER_PACKAGED_LINK_FIX =
  'Nothing to report — VAT dropped this file on purpose (a `files:` glob never packages ' +
  'agent-instruction or navigation files). Ship it by adding an explicit `files:` entry that ' +
  'names it (`source: <path>`), point the link at content that does ship, or drop the link.';

/** The same, for a link in a copy of a file on the credentials list: VAT reads no link in one, so it rewrote none. */
function withheldLinkFix(source: string): string {
  return 'This file is on the list of files that hold credentials, so VAT neither followed nor rewrote its links. ' +
    `${wayOffCredentialsList(source)}, or drop the link.`;
}

/** The same for an output with no record of what its files are copies of: the cause may be that one, or VAT. */
const UNRECORDED_LINK_FIX =
  'If this file is a copy of one on the list of files that hold credentials (docs/validation-codes.md, DATA_CREDENTIAL_FILE_NOT_ROUTED), '
  + 'VAT neither followed nor rewrote its links: rename or move the source file so that it is not on that list, or drop the link. '
  + 'Otherwise report the issue: it indicates a VAT bug.';

/** The `fix` of a broken link whose cause is known not to be a VAT bug; nothing when it is not. */
function brokenLinkFix(file: string, output: PackagedOutput, wasDropped: boolean): Pick<ValidationIssue, 'fix'> {
  if (wasDropped) return { fix: NEVER_PACKAGED_LINK_FIX };
  const listed = output.listedSourceOf(file);
  if (listed !== undefined) return { fix: withheldLinkFix(listed) };
  return output.isRecorded ? {} : { fix: UNRECORDED_LINK_FIX };
}

/**
 * Extra detail (with a leading space) when a broken link's target is a file a
 * glob `files:` entry actually dropped in THIS build, otherwise `''`.
 *
 * Keyed on the drop, never on the basename. A basename test claimed a glob had
 * refused the file in builds where no glob ran at all — a false story on a
 * build-BLOCKING error, whose prescribed remedy ("declare it explicitly") is not
 * even satisfiable when the link resolves outside the skill output dir, since
 * `dest` is schema-guarded to stay inside it.
 */
function neverPackagedClause(href: string, wasDropped: boolean): string {
  if (!wasDropped) return '';
  const name = href.slice(href.lastIndexOf('/') + 1);
  return (
    ` — '${name}' was matched by a glob 'files:' entry and dropped: it is never packaged` +
    ` into a skill bundle. Declare it explicitly (source: <path>/${name}) to ship it, or drop the link.`
  );
}

/** Which link is broken. Where a link of a file on the credentials list leads is text of that file: its line says which. */
function brokenLinkDetail({ href, line }: LocalLink, from: string, isListed: boolean, wasDropped: boolean): Pick<ValidationIssue, 'line'> & { readonly detail: string } {
  if (!isListed) return { detail: `link: ${href} from ${from}${neverPackagedClause(href, wasDropped)}` };
  return { detail: `the link on line ${line ?? '?'} of ${from}, a file on the list of files that hold credentials`, ...(line !== undefined && { line }) };
}

/**
 * Check links from a content file against allFileSet and return PACKAGED_BROKEN_LINK
 * issues for any that don't resolve to a file in the packaged output.
 *
 * Shared by markdown and HTML broken-link checks to eliminate duplicate resolve/emit logic.
 *
 * `droppedDestSet` holds skill-output-relative dests a glob `files:` entry dropped
 * (from `applyFilesConfig`). Empty for callers with no files-config context, which
 * is the honest answer for them: they cannot know that anything was dropped, so
 * they must not claim it was.
 */
function collectBrokenLinkIssues(
  sourceFile: string,
  links: readonly LocalLink[],
  output: PackagedOutput,
  droppedDestSet: ReadonlySet<string>,
): ValidationIssue[] {
  const { dir: outputDir, paths: allFileSet } = output;
  const issues: ValidationIssue[] = [];
  const relativeSourcePath = toForwardSlash(safePath.relative(outputDir, sourceFile));
  const isListed = output.listedSourceOf(sourceFile) !== undefined;
  for (const link of links) {
    const resolved = toForwardSlash(safePath.resolve(dirname(sourceFile), link.href));
    if (!allFileSet.has(resolved)) {
      // A link whose target is a directory that EXISTS in the output is valid —
      // walkDir populates allFileSet with FILES only, so directory paths are never
      // in the set. Reached today only for a directory the packager materialized
      // itself (a `files:` dest tree); an AUTHORED directory link never survives
      // this far, because the packager flattens bundled resources into `resources/`
      // and so strips any link that has no packaged counterpart (skill-packager.ts
      // `bundledLinkTemplate`). Before that strip existed, the slash spelling
      // (`concepts/`) survived rewrite verbatim and landed here pointing at a
      // directory the output does not have — failing the build under
      // PACKAGED_BROKEN_LINK, whose remediation text blames a VAT bug.
      const isExistingDirectory = withFsFaultSync(outputProbe(resolved), () => followedKindSync(resolved, outputDir)) === 'directory';
      if (isExistingDirectory) {
        continue;
      }
      // Built-path edge extraction: a link whose target is absent from the
      // packaged output. The engine resolves this to PACKAGED_BROKEN_LINK
      // (a link-rewriter bug) rather than LINK_MISSING_TARGET via phase: 'built'.
      const code = evaluate(makeRuleContext({ subject: 'edge', phase: 'built', existsAtSource: false }));
      if (code !== null) {
        const wasDropped = droppedDestSet.has(toForwardSlash(safePath.relative(outputDir, resolved)));
        const { detail, ...where } = brokenLinkDetail(link, relativeSourcePath, isListed, wasDropped);
        const issue = materializeIssue(code, { location: relativeSourcePath, detail });
        issues.push({ ...issue, ...where, ...brokenLinkFix(sourceFile, output, wasDropped) });
      }
    }
  }
  return issues;
}

/**
 * Walk the markdown and HTML link graph starting at SKILL.md and return the set of
 * referenced file paths (normalized to forward slashes).
 *
 * SKILL.md itself is always included as the root. Traversal follows `.md`, `.html`,
 * and `.htm` links transitively so an HTML file referenced only by another HTML file
 * is not reported as unreferenced.
 */
async function collectReferencedPaths(output: PackagedOutput): Promise<Set<string>> {
  const { dir: outputDir, paths: allFileSet } = output;
  const referenced = new Set<string>();
  const skillMdPath = safePath.join(outputDir, 'SKILL.md');
  const fileQueue: string[] = [skillMdPath];
  const visited = new Set<string>();

  // SKILL.md itself is the root — always referenced
  referenced.add(toForwardSlash(skillMdPath));

  // In order: a breadth-first worklist that grows from its own results, guarded by `visited`.
  await forEachInOrder(fileQueue, async (filePath) => {
    const normalized = toForwardSlash(filePath);
    if (visited.has(normalized)) return;
    visited.add(normalized);

    if (withFsFaultSync(outputProbe(filePath), () => followedKindSync(filePath, outputDir)) === 'absent') return;

    // A refused file's finding is {@link checkPackagedLinks}'s to report: it reads every content file.
    const { links } = await extractLocalHrefs(filePath, output);

    for (const { href } of links) {
      const resolved = toForwardSlash(safePath.resolve(dirname(filePath), href));
      referenced.add(resolved);

      // Traverse .md, .html, and .htm files transitively
      const isTraversable =
        (resolved.endsWith('.md') || resolved.endsWith('.html') || resolved.endsWith('.htm')) &&
        allFileSet.has(resolved) &&
        !visited.has(resolved);
      if (isTraversable) {
        fileQueue.push(resolved);
      }
    }
  });

  return referenced;
}

/**
 * Record packaged files whose output-relative path appears anywhere in any
 * packaged content file (markdown or HTML) — inside code blocks, inline code
 * spans, or prose — as "documented" references.
 *
 * A file that a skill author chose to bundle but never documents is the real
 * problem this check exists to catch; documentation by code-block invocation
 * is still documentation. By contrast, `collectReferencedPaths` is intentionally
 * strict (only formal link syntax) because it also walks the transitive link
 * graph, which would be unbounded if we followed substring hits.
 */
async function addMentionReferences(
  output: PackagedOutput,
  referenced: Set<string>,
  candidates: string[],
): Promise<void> {
  const contentFiles = output.documents();
  if (candidates.length === 0 || contentFiles.length === 0) {
    return;
  }

  // The packaged output this build just wrote: a refused read is the destination's.
  const contents = await Promise.all(
    contentFiles.map(f => withFsFault({ side: 'destination', action: `read back the packaged ${f} to find what it mentions` }, () => output.text(f))),
  );
  const haystack = contents.join('\n');

  for (const candidate of candidates) {
    const relativePath = toForwardSlash(safePath.relative(output.dir, candidate));
    if (haystack.includes(relativePath)) {
      referenced.add(toForwardSlash(candidate));
    }
  }
}

/**
 * Check that every file in the packaged output is referenced from some markdown or HTML file.
 *
 * Two-pass detection:
 * 1. Walk formal link graph from SKILL.md (strict, transitive, covers .md and .html/.htm).
 * 2. For files not covered by pass 1, check whether their output-relative path
 *    is mentioned anywhere in packaged content files (markdown or HTML).
 *    Authors often document CLI scripts via invocation examples rather than
 *    formal links, and that counts as documented.
 *
 * A third way to not be an orphan is to be DECLARED: `filesConfigDests` carries
 * the `files:` dests the packager just materialized (the return value of
 * `applyFilesConfig`). Naming a `source`/`dest` pair in config is proof of intent
 * on equal footing with a link or a mention — the rule engine has always modeled
 * it as a peer clause (`ctx.inFilesConfig`) — so the caller MUST pass the list.
 * Omitting it makes every `files:`-injected file (a vendored engine, a generated
 * schema, a data pack — none of them meant for a human reader) fail the build as
 * a file the author forgot to document. The parameter defaults to empty only so a
 * check against an output dir with no `files:` config reads cleanly.
 *
 * @param output The packaged skill output.
 * @param filesConfigDests Skill-output-relative dests declared in `files:`, as
 *   returned by `applyFilesConfig`. Normalized here so a hand-built list spelled
 *   `./x` or with backslashes still matches.
 */
export async function checkUnreferencedFiles(
  output: PackagedOutput,
  filesConfigDests: readonly string[],
): Promise<ValidationIssue[]> {
  const declaredDests = new Set(filesConfigDests.map(d => normalizeRelPath(d)));
  const allFiles = output.files.map(({ path }) => path);
  const referenced = await collectReferencedPaths(output);

  // Second pass: treat any path mention in packaged content files as documentation.
  const candidates = allFiles.filter(f => !referenced.has(toForwardSlash(f)));
  await addMentionReferences(output, referenced, candidates);

  // Find unreferenced files
  const issues: ValidationIssue[] = [];
  for (const file of allFiles) {
    const normalized = toForwardSlash(file);
    if (!referenced.has(normalized)) {
      const relativePath = toForwardSlash(safePath.relative(output.dir, file));
      // Built-path file extraction: a packaged file reachable by neither link
      // nor mention nor files: declaration. The engine resolves this to
      // PACKAGED_UNREFERENCED_FILE for a skill-bundled copy at the built phase —
      // and to nothing at all when the file is declared, which is why the
      // declaration must be reported here rather than assumed false.
      const code = evaluate(makeRuleContext({
        subject: 'file',
        phase: 'built',
        copyRole: 'skill-bundled',
        reachableFromSkillMd: false,
        referencedHow: 'none',
        inFilesConfig: declaredDests.has(relativePath),
      }));
      if (code !== null) {
        issues.push(materializeIssue(code, { location: relativePath, detail: relativePath }));
      }
    }
  }

  return issues;
}

/**
 * Check that every bundled-subdirectory path the packaged docs NAME is present in
 * the packaged output — the inverse of {@link checkUnreferencedFiles}.
 *
 * Markdown links are deliberately out of scope here; {@link checkBrokenPackagedLinks}
 * already covers a link with a missing target, at error severity. This lane sees
 * only the bare tokens the markdown AST did not claim — a path inside a code
 * block, a code span, or prose — which is the population nothing else can reach.
 *
 * See `validators/referenced-path-missing.ts` for the measured precision argument
 * behind each filter, and for why this is a warning rather than an error.
 *
 * SKILL-LOCAL, and there is nothing wider to be local to. `detectMissingReferencedPaths`
 * once took a `siblingSearchRoot` that measured better (1.9% vs 3.8% on a 52-skill
 * corpus) and had no caller able to supply one — the packager knows its own output
 * directory, not the plugin the skill will be installed into. That parameter and its
 * ~90-line walk are now deleted rather than kept as a seam; the shipped rate is 3.8%.
 *
 * ⚠️ This walk has NO exclusions, unlike `checkPackagedSizeLimit`'s, and the two are
 * asking different questions rather than disagreeing. The size check asks what the
 * Skills API will WEIGH, so it drops `evals/`, `node_modules/` and `.git/` because the
 * uploader does. This one asks whether the packaged BUNDLE is self-consistent, and the
 * bundle is what installs as a Claude Code plugin — `evals/` and all. A `.md` inside a
 * bundled `evals/` really is shipped to a plugin user, so a path it names really is
 * missing from what they get.
 *
 * ⛔ `target` is required and is not defaulted. The routed-spelling guard inside
 * the detector has to ask the SAME routing function the packager asked, and a
 * default here is exactly how it came to ask a different one: it used the
 * extension-only `claude-code` rule for every target, so `claude-web` bundles
 * reported files that shipped.
 *
 * @param output The packaged skill output.
 * @param target The packaging target the output was produced for.
 */
export function checkMissingReferencedPaths(output: PackagedOutput, target: PackagingTarget): Promise<ValidationIssue[]> {
  // A finding quotes the path a document names, so a copy of a file on the credentials list is not asked.
  const docFiles = output.documents().filter(f => f.endsWith('.md') && output.listedSourceOf(f) === undefined);
  return detectMissingReferencedPaths(docFiles, output.dir, target, { dispatcher: output.dispatcher });
}

/**
 * {@link checkPackagedLinks} of an output nothing else is checking: listed and read for this call.
 *
 * @param outputDir Absolute path to the packaged skill output.
 * @param droppedDests As {@link checkPackagedLinks}
 * @param route The run's parse dispatcher, which carries the run's content reader (`{ dispatcher: undefined }` for a one-off check)
 */
export function checkBrokenPackagedLinks(
  outputDir: string,
  droppedDests: readonly string[],
  route: ParseRoute,
): Promise<ValidationIssue[]> {
  return withPackagedOutput(outputDir, (output) => checkPackagedLinks(output, droppedDests), route);
}

/**
 * Run `work` over the packaged output at `outputDir`, on the run's dispatcher or, outside a run, on
 * one of its own whose documents come from disk.
 */
export function withPackagedOutput<T>(outputDir: string, work: (output: PackagedOutput) => Promise<T>, route: ParseRoute): Promise<T> {
  return withParseDispatcher(
    (dispatcher) => work(new PackagedOutput(outputDir, dispatcher, undefined)),
    { dispatcher: route.dispatcher, policy: { content: new RunContentCache(NO_GIT_MEMBERS) } },
  );
}

/**
 * Check that every local file link in packaged markdown and HTML files resolves to a file
 * that exists in the packaged output.
 *
 * @param output The packaged skill output.
 * @param droppedDests Skill-output-relative dests a glob `files:` entry matched
 *   and the never-package list refused — `applyFilesConfig(...).dropped`, mapped
 *   to `.dest`. A link resolving to one of THESE is broken by deliberate policy,
 *   and gets a remediation that says so instead of the generic "report a VAT bug".
 *   Empty for callers that never ran a files config (e.g.
 *   `checkShippedPluginSkillLinks`, which inspects an already-built plugin
 *   tree): they cannot know a drop happened, so they correctly claim no cause.
 * @returns The broken links, and a not-admitted finding at any other content file
 *   the parse worker refused for this run (located against the output)
 */
export async function checkPackagedLinks(output: PackagedOutput, droppedDests: readonly string[]): Promise<ValidationIssue[]> {
  const droppedDestSet = new Set(droppedDests.map(d => normalizeRelPath(d)));
  const linkableFiles = output.documents();

  // Independent reads; a failure is the first by file order, and the issues are
  // folded afterwards in that order.
  const reads = await mapConcurrentFailingInOrder(linkableFiles, (sourceFile) => extractLocalHrefs(sourceFile, output));
  return linkableFiles.flatMap((sourceFile, index) => {
    const read = reads[index];
    if (read?.refused !== undefined) return [read.refused];
    return collectBrokenLinkIssues(sourceFile, read?.links ?? [], output, droppedDestSet);
  });
}
