/**
 * Tree-copy stream for plugin build.
 *
 * {@link planPluginCopy} decides what of <sourceDir> ships, and {@link copyPlannedPlugin} copies it. Everything does, except:
 *   - .claude-plugin/ (owned by plugin.json merge-write)
 *   - agent-instruction files at any depth, in ANY case (CLAUDE.md, Claude.md,
 *     agents.md, …) — a case-insensitive filesystem resolves every spelling to
 *     the same lookup Claude Code performs
 *   - anything the caller names in `exclude` (glob, or a bare/trailing-slash
 *     directory name; a pattern matching nothing is returned to the caller)
 *
 * Symlinks are judged before anything is copied, identically on both crawl
 * routes: a FILE symlink whose target this copy ships is copied by content and
 * reported; one that leaves the source, does not resolve, names a directory,
 * or names a file the copy leaves out stops the copy by name
 * ({@link PluginSymlinkRefusedError}) before the first byte lands. Every file is
 * then judged as anything VAT ships is (`shippingRefusals`): a tracked folder that
 * a link has replaced is listed by git as if its files were still there.
 *
 * Respects .gitignore via crawlDirectory (respectGitignore: true, the default).
 * Returns counts keyed to the spec's YAML summary extension.
 */


import { AGENT_INSTRUCTION_FILE_PATTERNS, toAnyDepthGlobs } from '@vibe-agent-toolkit/agent-skills';
import { assertUnresolvableLink, everywhere, forEachInOrder, type FsFaultContext, isGlob, mapConcurrentFailingInOrder, safePath, toForwardSlash, VatError, withFsFault } from '@vibe-agent-toolkit/utils';
import { crawlDirectory, crawlPathFilter, type CrawlOptions } from '@vibe-agent-toolkit/utils/crawl';
import { gitFindRoot } from '@vibe-agent-toolkit/utils/git';
import { lstat, readdir, requireFollowedStat, realpathNative, pathPresent } from '@vibe-agent-toolkit/utils/io';
import picomatch from 'picomatch';

import { PLUGIN_SYMLINK_REFUSED_CODE } from '../../../utils/command-error-codes.js';
import { copyFileIntoMarketplace } from '../../../utils/marketplace-io.js';
import { type ShippedInput, shippingRefusals } from '../../../utils/shipped-input.js';
import { isWithin } from '../../audit/distributed-tree.js';

export interface PluginCopyOptions {
  sourceDir: string;
  /** The folder of the config that names the plugin. */
  projectRoot: string;
  /**
   * Names of `skills/<dir>` entries that ANOTHER build phase produces, and which
   * this verbatim copy must therefore leave alone.
   *
   * A skill is produced by the packager (pool-packaged, or packaged in place from
   * the plugin's own source), never by a verbatim copy — copying a skill dir
   * wholesale is what used to ship eval suites, scratch files, and un-rewritten
   * links to plugin consumers. Callers must pass exactly the dirs they produced:
   * a `skills/` subdirectory that is NOT a skill (a shared helper dir, a template
   * dir, the parent of a nested skill) has no other producer, so excluding it here
   * would drop it from the bundle entirely.
   */
  excludeSkillDirs?: readonly string[];
  /**
   * Project-specific patterns (relative to `sourceDir`) to leave out of the
   * bundle — the `exclude:` knob on the marketplace plugin entry.
   *
   * The escape hatch for junk the defaults below cannot know about (scratch dirs,
   * design notes, internal fixtures). Additive to the built-in exclusions.
   *
   * Accepts a glob (`scratch/**`) or a bare directory name with or without a
   * trailing slash (`scratch`, `scratch/`), which covers the whole subtree — see
   * {@link expandExcludePattern}. A pattern that matches nothing comes back in
   * {@link TreeCopyResult.unusedExcludePatterns}; it is never silently ignored.
   */
  exclude?: readonly string[];
  /**
   * Sink for notices about INPUTS this copy ignored — currently only a
   * per-plugin `marketplace.json`, which VAT generates at the marketplace level.
   *
   * Deliberately NOT the channel for anything about what shipped. A `warn`
   * string can only ever become a log line, and a file vanishing from a bundle
   * has to reach the build's `issueCounts` or a CI consumer reads `warnings: 0`
   * for a build that shipped less than the config asked for. Facts about the
   * copied set are RETURNED (see {@link TreeCopyResult}) so the caller can
   * materialize them as coded findings.
   */
  warn?: (message: string) => void;
}

export interface TreeCopyResult {
  commandsCopied: number;
  hooksCopied: number;
  agentsCopied: number;
  mcpCopied: number;
  filesCopied: number;
  /**
   * Caller `exclude:` patterns that matched no file in this copy, in the order
   * the author wrote them and spelled exactly as authored.
   *
   * Returned rather than logged: zero matches means the knob no-oped, which is a
   * finding about the delta between the declared config and the shipped bundle —
   * the caller turns each into a coded issue that reaches `issueCounts`. Empty
   * (never `undefined`) when every pattern did work, so the caller never has to
   * distinguish "no dead patterns" from "this lane doesn't report them".
   */
  unusedExcludePatterns: string[];
  /**
   * Root-relative paths of the in-tree FILE symlinks this copy resolved and
   * copied BY CONTENT (each is also counted in `filesCopied`), in copy order.
   *
   * The tell for the one symlink shape that ships. A bundle is a plain tree —
   * there is no symlink-preserving copy — so the target's bytes travel under the
   * link's name; the caller can say so. Every other shape (a link out of the
   * source, a dangling one, a directory link, a link to a file this copy leaves
   * out) is refused by name before the first copy: see
   * {@link PluginSymlinkRefusedError}. Empty (never `undefined`) when the
   * source holds no symlinks.
   */
  symlinksCopied: string[];
  /**
   * Root-relative paths, sorted, of the files this copy left out only because git does not track
   * them: never an ignored file, or one `exclude:` names.
   */
  untrackedLeftOut: string[];
}

/** What a plugin copy will do, and why it may not. */
export interface PluginCopyPlan {
  /** Its links that no bundle can ship. */
  readonly badLinks: PluginSymlinkRefusedError | undefined;
  /** Why each file that may not ship may not, by its path. */
  readonly refused: ReadonlyMap<string, string>;
  /** In copy order: each file, and its name in the bundle. */
  readonly files: readonly { readonly source: ShippedInput; readonly rel: string }[];
  readonly found: Pick<TreeCopyResult, 'unusedExcludePatterns' | 'symlinksCopied' | 'untrackedLeftOut'>;
}

/** Why one symlink in the plugin source cannot be shipped. */
export type SymlinkRefusalReason =
  /** Its target is outside the plugin source — the bundle would carry a file from elsewhere on the build host. */
  | 'escapes-source'
  /** It does not resolve: dangling, or a self-referential loop. */
  | 'unresolvable'
  /** It resolves to a directory (inside the source). */
  | 'directory'
  /**
   * It resolves to an in-tree file this copy leaves out — excluded by the
   * caller's `exclude:`, by a built-in exclusion, produced by another phase
   * (a skill dir), or never listed (gitignored / untracked on the git route).
   * Following it would ship under the alias the very bytes the copy refused
   * under their own name.
   */
  | 'target-excluded';

/**
 * One refused symlink: where it is in the source, and why it cannot ship.
 *
 * `path` is root-relative and forward-slashed — the spelling the adopter's
 * `exclude:` would name. `target` (same coordinates) travels ONLY with
 * `'target-excluded'`, the one reason that is about WHICH in-tree file the
 * link names: an escaping target is a build-host path the message must not
 * carry, a dangling one has none, and a directory's is not actionable.
 */
export type RefusedSymlink =
  | { path: string; reason: Exclude<SymlinkRefusalReason, 'target-excluded'> }
  | { path: string; reason: 'target-excluded'; target: string };

function describeRefusal(entry: RefusedSymlink): string {
  switch (entry.reason) {
    case 'escapes-source':
      return 'points outside the plugin source, so the bundle would carry a file from elsewhere on the build host';
    case 'unresolvable':
      return 'does not resolve to anything (dangling, or a loop)';
    case 'directory':
      return 'is a directory symlink; a bundle is a plain tree and cannot carry a directory alias';
    case 'target-excluded':
      return `resolves to '${entry.target}', which this copy leaves out (excluded, gitignored, untracked, or`
        + ' packaged by another phase), so the bundle would carry the excluded bytes under the link\'s name';
  }
}

/**
 * The copy stopped because the plugin source holds symlinks that cannot ship.
 *
 * The sibling of the listing refusal (`DirectoryListingRefusedError` from the
 * crawl): thrown BEFORE the first byte is copied, with every offender named,
 * so a failing build leaves no half-written bundle and the operator fixes the
 * whole list in one pass. Measured before this existed: on the git route a
 * directory or dangling symlink threw a raw `ENOTSUP` / `ENOENT` out of
 * `copyFile` after earlier files had already landed, and a file symlink out of
 * the source was copied by content with no diagnostic at all; on the walk route
 * every symlink was silently dropped.
 *
 * The message speaks the bundle's coordinates (root-relative paths), never the
 * build host's absolute paths, and names the remedy — the `exclude:` knob — in
 * the same terms the listing refusal does.
 */
export class PluginSymlinkRefusedError extends VatError {
  readonly refused: readonly RefusedSymlink[];

  constructor(refused: readonly RefusedSymlink[]) {
    const lines = refused.map((entry) => `  - '${entry.path}' ${describeRefusal(entry)}`);
    super(
      PLUGIN_SYMLINK_REFUSED_CODE,
      `Refusing to copy the plugin source: ${refused.length} symbolic link(s) cannot be shipped in a bundle,`
        + ` so nothing was copied.\n${lines.join('\n')}\n`
        + 'Replace each link with the file it points at, or name it in the plugin\'s `exclude:` list to leave'
        + ' it out of the bundle deliberately.',
    );
    this.refused = refused;
  }
}

/**
 * Built-in exclusions for the verbatim plugin copy.
 *
 * The agent-instruction list ONLY. `NEVER_PACKAGE_IN_SKILL_BUNDLE` also carries
 * the navigation patterns, and importing that here would strip the front page off
 * three in five real plugins: measured, 50 of 86 installed plugins ship
 * a plugin-root `README.md` (57 of 94 when first measured — the population moves as
 * plugins come and go; the ratio is what carries the argument, so re-measure rather
 * than cite this as current), and `copyDistributionFiles` copies READMEs to the marketplace root
 * on purpose. A README is vestigial *inside a skill bundle* and load-bearing at a
 * plugin root — that asymmetry is why the two lists must stay separate.
 */
const EXCLUDE_PATTERNS = [
  '.claude-plugin/**',
  ...toAnyDepthGlobs(AGENT_INSTRUCTION_FILE_PATTERNS),
];

/** What a plugin's folder holds under a name its readers look for: a link there is told what to put in its place. */
const BY_DEFAULT_NAME: ReadonlySet<string> = new Set(['README.md', 'CHANGELOG.md']);

/**
 * picomatch options for caller `exclude:` patterns.
 *
 * `dot: true` matches the crawler's own compilation ({@link crawlDirectory}) —
 * without it an exclude aimed at a dot-directory silently never fires, and the
 * two matchers in this one function would disagree about the same pattern.
 */
const PICOMATCH_OPTIONS = { dot: true } as const;

/** One caller-supplied `exclude:` pattern, its compiled matcher, and its hit count. */
interface ExcludeMatcher {
  /** The pattern exactly as the author wrote it — what any warning must quote. */
  pattern: string;
  isMatch: (relativePath: string) => boolean;
  hits: number;
}

/**
 * Expand one `exclude:` pattern into the spellings that make a directory-shaped
 * pattern mean the same thing in both crawl lanes.
 *
 * `crawlDirectory`'s `git ls-files` fast path only ever yields FILE paths, so a
 * bare `scratch` (or `scratch/`) matched nothing there, while the non-git walker
 * prunes directories and did match. Same config, opposite result, decided by
 * whether the plugin source happens to sit in a git repo — and the git case is
 * the one that ships. A non-glob pattern is therefore expanded to itself PLUS its
 * subtree; a pattern that is already a glob is passed through untouched.
 *
 * A bare FILE name (`keep.md`) also picks up a `keep.md/**` spelling, which
 * matches nothing — harmless, and cheaper than guessing file-vs-directory from
 * the string.
 */
function expandExcludePattern(pattern: string): string[] {
  // Hand-rolled rather than /\/+$/ — a trailing-repetition regex on caller input
  // is the shape sonarjs/slow-regex rejects, and this cannot backtrack.
  let trimmed = pattern;
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  if (trimmed === '' || isGlob(trimmed)) {
    return [pattern];
  }
  return [trimmed, `${trimmed}/**`];
}

/** Compile the caller's `exclude:` patterns into hit-counting matchers. */
function buildExcludeMatchers(patterns: readonly string[]): ExcludeMatcher[] {
  return patterns.map((pattern) => ({
    pattern,
    isMatch: picomatch(expandExcludePattern(pattern), PICOMATCH_OPTIONS),
    hits: 0,
  }));
}

/**
 * Does any caller `exclude:` pattern claim this path? Records a hit on EVERY
 * matching pattern (not just the first) so the zero-match warning below cannot
 * accuse a pattern that is genuinely doing work but is shadowed by another.
 */
function isExcludedByCaller(rel: string, matchers: ExcludeMatcher[]): boolean {
  let excluded = false;
  for (const matcher of matchers) {
    if (matcher.isMatch(rel)) {
      matcher.hits += 1;
      excluded = true;
    }
  }
  return excluded;
}

/**
 * The per-kind counter buckets, named explicitly rather than derived by omission
 * from {@link TreeCopyResult}: the result also carries non-numeric fields, and an
 * `Omit<…, 'filesCopied'>` silently swept the next one into the `+= 1` below.
 */
type CountedBucket = 'commandsCopied' | 'hooksCopied' | 'agentsCopied' | 'mcpCopied';

function classifyRelative(rel: string): CountedBucket | undefined {
  if (rel.startsWith('commands/')) return 'commandsCopied';
  if (rel.startsWith('hooks/')) return 'hooksCopied';
  if (rel.startsWith('agents/')) return 'agentsCopied';
  if (rel === '.mcp.json') return 'mcpCopied';
  return undefined;
}

/** One path the copy considers: where it is, and its spelling inside the bundle. */
interface SourceEntry {
  abs: string;
  rel: string;
}

/**
 * Split the crawl's paths into regular files and symlinks by `lstat`, on BOTH
 * routes — this is the one predicate the two crawl lanes share. The walker
 * never yields a symlink (see {@link sweepSymlinks}), so there it finds none;
 * `git ls-files` yields every tracked symlink as an ordinary path, so there it
 * is what stops `copyFile` from being the first thing to notice.
 */
async function partitionByLstat(
  sourceDir: string,
  files: readonly string[],
): Promise<{ regular: SourceEntry[]; links: SourceEntry[] }> {
  const regular: SourceEntry[] = [];
  const links: SourceEntry[] = [];
  // The plugin's source is this build's INPUT: an entry the OS will not examine is the source's fault.
  const isLink = await mapConcurrentFailingInOrder(files, (abs) =>
    withFsFault({ side: 'source', origin: 'content', action: 'examine the plugin file', path: abs }, async () => (await lstat(abs)).isSymbolicLink()));
  for (const [index, abs] of files.entries()) {
    const entry = { abs, rel: toForwardSlash(safePath.relative(sourceDir, abs)) };
    (isLink[index] === true ? links : regular).push(entry);
  }
  return { regular, links };
}

/**
 * The fault context for a call on the plugin source tree.
 *
 * The source directory itself is named by the project config
 * (`getPluginSourceDir`), so a refusal of it is config-origin; anything beneath
 * it was found inside that input, so it is content-origin.
 *
 * @param sourceDir - The plugin source directory
 * @param action - What the call was doing, for the message
 * @param path - The path the call acted on
 * @returns The context for {@link withFsFault}
 */
function pluginSourceFault(sourceDir: string, action: string, path: string): FsFaultContext {
  return { side: 'source', origin: path === sourceDir ? 'config' : 'content', action, path };
}

/**
 * Every symlink under `sourceDir` that the exclude list admits — the half of the
 * population the walk route cannot see.
 *
 * `crawlDirectory`'s walker skips every symlink entry unless `followSymlinks`
 * is set, and following would not do either: a directory link would be
 * traversed (its contents yielded under the link's name) and a dangling one
 * silently skipped as absence. Neither is "here is a symlink, decide". So on
 * the walk route this pass lists them itself, with the SAME membership filter
 * the crawl applied, and hands each one to the same judgement the git route's
 * tracked symlinks get. A directory that will not list is not swallowed here:
 * the crawl has already refused it by name before this runs.
 *
 * Only the walk route needs it. Inside a repository `git ls-files` already
 * yields the tracked symlinks, and a sweep there would also find IGNORED ones
 * (`node_modules/.bin/*` is nothing but symlinks) and refuse a bundle for links
 * the crawl had correctly left out. The route is read the way the crawl reads
 * it — is there a repository above `sourceDir` — with one gap: a repository
 * whose `git ls-files` fails makes the crawl fall back to the walker, and that
 * run gets no sweep. A repository with no working `git` already hard-fails the
 * default scan elsewhere, so the gap is not widened here.
 */
async function sweepSymlinks(
  sourceDir: string,
  isMember: (relativePath: string) => boolean,
): Promise<SourceEntry[]> {
  const found: SourceEntry[] = [];
  const walk = async (dir: string): Promise<void> => {
    // The plugin's source is this build's INPUT: a listing the OS refuses is the source's fault.
    const entries = await withFsFault(pluginSourceFault(sourceDir, 'list the plugin source', dir), () => readdir(dir, { withFileTypes: true }));
    // In order: `found` is depth-first listing order.
    await forEachInOrder(entries, async (entry) => {
      const abs = safePath.join(dir, entry.name);
      const rel = toForwardSlash(safePath.relative(sourceDir, abs));
      if (!isMember(rel)) return;
      if (entry.isSymbolicLink()) {
        found.push({ abs, rel });
      } else if (entry.isDirectory()) {
        await walk(abs);
      }
    });
  };
  await walk(sourceDir);
  return found;
}

/**
 * Judge one symlink: undefined for the one shape that ships (in-tree, copied by
 * content), or the refusal that stops the copy.
 *
 * `shipped` is the set of root-relative REGULAR files this copy will land —
 * after the crawl's membership (built-in exclusions, gitignore, tracking) and
 * the caller's `exclude:`. A link ships only when its target is in that set:
 * "in-tree" alone is not enough, because the tree is not the bundle. Every
 * way a file can be left out — a caller pattern, `.claude-plugin/**`, a skill
 * dir another phase produces, a gitignored or untracked path on the git route
 * — is a way a one-line alias would put its bytes back, under a different
 * name, with nothing to say so. Asking "would the target ship on its own?"
 * closes all of them with the copy's own answer rather than re-deriving each
 * exclusion here.
 */
async function classifySymlink(
  link: SourceEntry,
  sourceDir: string,
  realSource: string,
  shipped: ReadonlySet<string>,
): Promise<RefusedSymlink | undefined> {
  let real: string;
  try {
    // The chain is read beneath the plugin source first: a link to a network path is refused (a
    // classified source fault, below) before the kernel is asked to follow it.
    real = await realpathNative(link.abs, sourceDir);
  } catch (error) {
    // 'unresolvable' is what the message says it is: the OS looked and found
    // nothing (dangling, a loop, reparse data Windows cannot follow). A link
    // whose target the OS REFUSES to resolve, or could not look at (EIO, and
    // Windows' ambiguous UNKNOWN), is neither — reporting it as dangling sends
    // the operator to fix a link that is fine — so it stops the copy as the
    // classified fault every write lane gives: the input's, with the "check the
    // permission / share" remedy.
    // The action names the link: a refusal on its chain names the place refused, which may be its target.
    assertUnresolvableLink(error, { side: 'source', origin: 'content', action: `resolve the symbolic link ${link.rel}`, path: link.abs });
    return { path: link.rel, reason: 'unresolvable' };
  }
  if (!isWithin(realSource, real)) return { path: link.rel, reason: 'escapes-source' };
  const targetStat = await withFsFault({ side: 'source', origin: 'content', action: 'examine the symbolic link target', path: real }, () => requireFollowedStat(real, realSource));
  if (targetStat.isDirectory()) return { path: link.rel, reason: 'directory' };
  const target = toForwardSlash(safePath.relative(realSource, real));
  return shipped.has(target) ? undefined : { path: link.rel, reason: 'target-excluded', target };
}

/**
 * Judge every symlink and split them: the ones that ship, and the ones that
 * stop the copy. Sorted by path so the refusal reads the same on every
 * filesystem — `readdir` order is not stable across platforms.
 */
async function judgeSymlinks(
  sourceDir: string,
  links: readonly SourceEntry[],
  shipped: ReadonlySet<string>,
): Promise<{ copyable: SourceEntry[]; refused: RefusedSymlink[] }> {
  const copyable: SourceEntry[] = [];
  const refused: RefusedSymlink[] = [];
  if (links.length === 0) return { copyable, refused };
  const realSource = await withFsFault(pluginSourceFault(sourceDir, 'resolve the plugin source', sourceDir), () => realpathNative(sourceDir, sourceDir));
  const sorted = [...links].toSorted((a, b) => a.rel.localeCompare(b.rel));
  const verdicts = await mapConcurrentFailingInOrder(sorted, (link) => classifySymlink(link, sourceDir, realSource, shipped));
  for (const [index, link] of sorted.entries()) {
    const verdict = verdicts[index];
    if (verdict === undefined) copyable.push(link);
    else refused.push(verdict);
  }
  return { copyable, refused };
}

/** See {@link TreeCopyResult.untrackedLeftOut}. It compiles `exclude` for itself: a hit here is no file the copy left out. */
async function untrackedLeftOut(everyFile: Omit<CrawlOptions, 'unreadable'> & { readonly baseDir: string }, tracked: readonly string[], exclude: readonly string[]): Promise<string[]> {
  // Outside a repository the copy took every file. A directory git cannot list holds no tracked file the copy missed.
  if (gitFindRoot(everyFile.baseDir) === null) return [];
  const onDisk = await crawlDirectory({ ...everyFile, includeUntracked: true, unreadable: { degrade: () => undefined } });
  const matchers = buildExcludeMatchers(exclude);
  const known = new Set(tracked);
  return onDisk
    .filter((file) => !known.has(file))
    .map((file) => toForwardSlash(safePath.relative(everyFile.baseDir, file)))
    .filter((rel) => !isExcludedByCaller(rel, matchers))
    .sort((a, b) => a.localeCompare(b));
}

/** Decide what of a plugin's folder ships. Nothing is written, and what may not ship is in the plan, not thrown. */
export async function planPluginCopy(options: PluginCopyOptions): Promise<PluginCopyPlan> {
  const { sourceDir, projectRoot, excludeSkillDirs = [], exclude: callerExclude = [], warn } = options;

  // The plugin source is the tree this copy reads: every probe passes it as `within`, and a probe
  // the OS refuses is the source's fault, never "nothing to copy".
  if (!pathPresent(sourceDir, { follow: sourceDir }, everywhere('source'), 'probe')) {
    // No folder: every pattern declared for it matched nothing.
    return { badLinks: undefined, refused: new Map(), files: [], found: { unusedExcludePatterns: [...callerExclude], symlinksCopied: [], untrackedLeftOut: [] } };
  }

  const authorMarketplaceJson = safePath.join(sourceDir, '.claude-plugin', 'marketplace.json');
  if (warn && pathPresent(authorMarketplaceJson, { follow: sourceDir }, everywhere('source'), 'probe')) {
    warn(
      `Ignoring ${toForwardSlash(authorMarketplaceJson)}: marketplace.json is VAT-generated ` +
        `at the marketplace level and cannot be supplied per-plugin.`,
    );
  }

  const exclude = [
    ...EXCLUDE_PATTERNS,
    ...excludeSkillDirs.flatMap((name) => expandExcludePattern(`skills/${name}`)),
  ];

  // A directory the crawl cannot LIST stops the copy, by name. The alternative —
  // enumerate around it and copy what was seen — ships a plugin missing every
  // file beneath that directory while the build reports success, which is the
  // silent-drop shape this whole function is built to refuse (see the
  // zero-match report below). Refusing here also runs BEFORE the first copy,
  // so a build that fails leaves no half-written bundle to be mistaken for one.
  // Only the walk route lists directories; inside a repository `git ls-files`
  // answers and a refusal surfaces on the file copy instead.
  const everyFile = { outputs: [], baseDir: sourceDir, include: ['**/*'], exclude, absolute: true, filesOnly: true, respectGitignore: true };
  const crawled = await crawlDirectory({
    ...everyFile,
    unreadable: {
      refuse: {
        root: sourceDir,
        remedy:
          'Fix the permissions on that directory, or name it in the plugin\'s `exclude:` list to leave it out of the bundle deliberately.',
        side: 'source',
      },
    },
  });

  // Caller `exclude:` patterns are applied HERE rather than handed to the crawl,
  // for two reasons: the two crawl lanes disagree about directory-shaped patterns
  // (see expandExcludePattern), and a pattern that matches nothing must be
  // reportable — a file the crawl never returns is a drop nothing can observe.
  const excludeMatchers = buildExcludeMatchers(callerExclude);
  const notExcludedByCaller = (entry: SourceEntry): boolean => !isExcludedByCaller(entry.rel, excludeMatchers);

  // Symlinks are decided BEFORE the first copy, on both routes, and by one
  // judgement (see classifySymlink). The two lanes used to disagree twice over:
  // the walker dropped every symlink silently, while `git ls-files` handed them
  // to `copyFile`, which followed a link out of the source (shipping a file from
  // elsewhere on the build host) and threw a raw errno on a directory or
  // dangling one after earlier files had already landed. Collect first, judge,
  // then copy — the same shape as the listing refusal above, so a build that
  // fails on a symlink leaves no half-written bundle either.
  const { regular, links: crawledLinks } = await partitionByLstat(sourceDir, crawled);
  const links = gitFindRoot(sourceDir) === null
    ? [...crawledLinks, ...(await sweepSymlinks(sourceDir, crawlPathFilter(['**/*'], exclude)))]
    : crawledLinks;
  // A link the caller excluded is left out like any other excluded path — and
  // that is the remedy the refusal names, so it must count as a hit here.
  // The regular files are filtered FIRST so the judgement can ask whether a
  // link's target is one of them (see classifySymlink) — and so a caller
  // pattern that matches only a link's target still records its hit.
  const shippedRegular = regular.filter(notExcludedByCaller);
  const { copyable, refused } = await judgeSymlinks(
    sourceDir,
    links.filter(notExcludedByCaller),
    new Set(shippedRegular.map((entry) => entry.rel)),
  );
  const inputOf = ({ abs, rel }: SourceEntry): ShippedInput => ({ path: abs, projectRoot, namedBy: BY_DEFAULT_NAME.has(rel) ? 'fixed' : 'plugin' });
  const files = [...shippedRegular, ...copyable].map((entry) => ({ rel: entry.rel, source: inputOf(entry) }));
  const badByDefaultName = refused.flatMap(({ path }) => (BY_DEFAULT_NAME.has(path) ? [inputOf({ abs: safePath.join(sourceDir, path), rel: path })] : []));

  return {
    badLinks: refused.length > 0 ? new PluginSymlinkRefusedError(refused) : undefined,
    refused: shippingRefusals([...files.map(({ source }) => source), ...badByDefaultName]),
    files,
    found: {
      symlinksCopied: copyable.map((entry) => entry.rel),
      // A typo'd or wrong-shaped exclude pattern used to be perfectly silent: the
      // knob no-oped and the junk shipped anyway. Zero matches is the only evidence
      // the author can get, so it always leaves this function — as DATA, on the one
      // channel the caller can count, not as a log line beside `warnings: 0`.
      unusedExcludePatterns: excludeMatchers.filter((matcher) => matcher.hits === 0).map((matcher) => matcher.pattern),
      untrackedLeftOut: await untrackedLeftOut(everyFile, crawled, callerExclude),
    },
  };
}

/** Copy what {@link planPluginCopy} found into the plugin's folder of the marketplace tree. The caller has refused a plan that names a refusal. */
export async function copyPlannedPlugin({ files, found }: PluginCopyPlan, destDir: string): Promise<TreeCopyResult> {
  const result: TreeCopyResult = { commandsCopied: 0, hooksCopied: 0, agentsCopied: 0, mcpCopied: 0, filesCopied: 0, ...found };
  // In order: bundle writes, where the first failed copy is the one reported.
  await forEachInOrder(files, async ({ source, rel }) => {
    // A link's file lands under the link's name. The plugin file is read first (INPUT_UNREADABLE),
    // then the bundle written (RUN_INCOMPLETE).
    await copyFileIntoMarketplace(source, { root: destDir, relative: rel }, `plugin file ${rel}`, `${rel} into the plugin bundle`);
    result.filesCopied += 1;

    const bucket = classifyRelative(rel);
    if (bucket) {
      result[bucket] += 1;
    }
  });
  return result;
}
