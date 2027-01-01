/**
 * No shipping `src` file decides a parser kind on its own unless it is on a
 * reviewed list: the projection router (`packages/resources/src/projection/router.ts`)
 * is the one decision.
 *
 * The import boundary (`parser-kind-router-boundary.test.ts`) holds who may
 * compose the two `mime-type.ts` tables. This test holds the other ways a site
 * can decide a kind without importing either table:
 *
 * 1. **A kind literal.** Any `'markdown'` or `'html'` string literal in a value
 *    position: a call argument, `const k = 'markdown'`, a ternary arm,
 *    `{ kind: 'markdown' }`, a comparison. A literal in a type position (a
 *    `ParserKind` declaration, an annotation, a `satisfies` type) decides
 *    nothing at run time and is not counted. Every file holding one is in
 *    {@link KIND_LITERAL_SITES} at its exact count.
 * 2. **A decision the caller makes.** {@link CALLER_DECIDES} are the ways past the path's own answer: a
 *    document a contract makes markdown (a `SKILL.md`, an OKF document), one whose parser the caller
 *    names, a copy judged by its source, and text handed over in memory, whose origin only the caller
 *    knows. Every file calling one is in {@link CALLER_DECIDED_SITES} at its exact count, so a new one is
 *    read by a person: whether the kind is right, and whether the path handed over is the text's own. An
 *    import under another name would escape the count, so it is a find of its own.
 * 3. **An extension literal.** A string literal naming an extension the router
 *    hands to a document parser (`'.md'`, `'.HTML'`), its dotless spelling
 *    (`ext === 'md'`), a template part that is one (`` `${stem}.md` ``), or a
 *    regex literal that matches one, is how a hand-written `endsWith` routing
 *    starts. The set is derived from the router itself, never hand-kept. A
 *    dotless spelling that is also a kind (`'html'`, `'markdown'`) is counted
 *    once, as a kind literal. Every file holding one is in
 *    {@link EXTENSION_SITES} at its exact count.
 *
 * 4. **A text taken from a file.** {@link TEXT_READERS} give a lane text without any decision, or under the one it hands
 *    over: of what `@vibe-agent-toolkit/utils/io` exports, everything not in {@link IO_CONTENTLESS}. Every file using one, called or
 *    handed on, is in {@link TEXT_READ_SITES} at its exact count: a person has asked what becomes of the
 *    text when the file is on the credentials list. Left out: `packages/utils/src/io/`, which defines and wraps them, and
 *    a call on `outside`, which states a purpose of its own. A read by another function of a module that wraps one is not seen.
 *
 * A decision is made by the router alone: its type is branded, and a cast to it anywhere else fails here.
 *
 * Every list is asserted both ways: a file found and not listed (or at another
 * count) fails, and a listed file holding none fails. Sites whose reason is
 * {@link PRE_EXISTING} are the hand-written decisions recorded in
 * `docs/contributing/known-defects.md` ("parser-kind decisions outside the
 * router"): moving them onto the router changes what they decide.
 *
 * The private packages (`dev-tools`, `lab`) are out of scope: they ship to no user.
 */

import { type DocumentParserKind, parserKindForPath } from '@vibe-agent-toolkit/resources';
import { toForwardSlash } from '@vibe-agent-toolkit/utils';
import * as io from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { packageSources } from '../src/package-sources.js';
import { nodesOf, sourceOf } from '../src/typescript-ast.cjs';

import { disagreements, type ReviewedSite, shippingFinds } from './reviewed-sites.js';

/** The document parser kinds, bound to the type: a kind added there and not here fails to compile. */
const KIND_SET = { markdown: true, html: true } as const satisfies Record<DocumentParserKind, true>;
const KINDS: readonly string[] = Object.keys(KIND_SET);

/** The one module that may spell a kind or a routed extension. */
const ROUTER = 'packages/resources/src/projection/router.ts';

/** The table the router composes: it owns the kind and extension spellings. */
const MIME_TABLE = 'packages/resources/src/mime-type.ts';

/** The functions by which a caller, not the path alone, decides what a text is or whose it is. */
const CALLER_DECIDES: ReadonlySet<string> = new Set([
  'decideMarkdown', 'markdownFile', 'decideDocument', 'decideUnrecorded', 'decideCopy', 'decisionOfText', 'keyContent', 'keyedFromBytes', 'parseContentCached',
]);

/** What `@vibe-agent-toolkit/utils/io` exports that gives the text or the bytes of a file, or a handle that does. */
const IO_CONTENT: ReadonlySet<string> = new Set([
  'openForReading', 'openForReadingSync', 'readDecodableBytes', 'readFile', 'readFileForText', 'readFileSync', 'readRegularFile', 'readTextContent',
  'readTextContentSync',
]);

/** Every other function and object it exports: none gives what a file holds, but `outside`, whose reads each state a purpose. */
const IO_CONTENTLESS: ReadonlySet<string> = new Set(`
  CopyLinkEscapesSourceError DirectorySpellingIndex DirectoryWalkRevisitedError FollowedWalk FsLookupCache TreeRollbackIncompleteError applyTreePlan
  applyTreePlanOrLeftover assertLocalChain assumeProjectRoot canonicalPath changeDirectory chmod contentAnswer copyRegularFile copyTree createSymlink
  createSymlinkAsync currentDirectory direntKindFollowing direntKindFollowingSync disposeTempDir disposeTempDirAfterFailure disposeTempDirSync
  dynamicImportPath ensureTimingDirectory entryIdentities entryPresentAs entryPresentIn envSnapshot exceedsDecodableLength existsSync fileContentHash
  fillPathSpellings fillRealpaths findConfigFile findNodeWorkspaceRoot findProjectRoot foldsCase followedKind followedKindSync followedRealpath
  followedRealpathSync followedStat followedStatSync fsBoundary homeDirectory isInsideByIdentity isLinkAt isLinkChainRefusedError isParkedTreeEntry
  isTreeChangeResidue isUnderRoot isWithinUnder libraryCall lstat lstatSync makeDirectoryUnder markVatCacheRoot mkdir mkdirSync mkdirSyncReal
  mkdirSyncRealAs mkdtemp modelCacheDirectory normalizePath normalizeTimingDirectory normalizedTmpdir openOnceSync opendirNamesSync
  operatorEnvironment operatorUserName outside pathPresent pathSpellingFrom planTreeChanges proveTreeReadable readEnv readOperatorEnv
  readTimingProcess readdir readdirSync readlink readlinkSync realpath realpathNative realpathNativeSync realpathRowFrom realpathSync
  recogniseVatCacheRoot refuseEscapingLinks refuseSharedTempState rename renameFileAtomic renameFileAtomicAs replaceFile requireConfirmedAbsent
  requireFollowedStat requireFollowedStatSync requireTestScratch resetProjectRootCaches resolveAssetReference resolveFromImportMeta resolvePackage rm
  rmSync rmdir sameEntry setEnv spellingWalkRoot stat statSync statWalkedTo symlink symlinkCapability symlinkSync tempDirectoryName
  transientRefusalClause treeChain treeContainment unlink unlinkSync untrustedLinkRefusal untrustedTextRefusal vatCacheRoot vatLinkCacheDirectory
  walkedPlaceSync win32FoldedName withPlaceKindSnapshot withTempDir withWalkPlaceKindSnapshot withoutPlaceKindSnapshot writeFile writeFileSync
  writeFileUnder writeTimingDump ENV_NAMES NON_ABSOLUTE_ANY_PLATFORM_RE NON_BARE_SPECIFIER_RE
`.trim().split(/\s+/));

/** The functions that give the text or the bytes of a file, and the one that decodes bytes. */
const TEXT_READERS: ReadonlySet<string> = new Set([
  ...IO_CONTENT, 'readTextContentSyncOutside', 'decodeTextContent', 'readShippedText', 'readContentWithKey', 'readWithBytes', 'createReadStream', 'readSync',
]);

/** Where {@link TEXT_READERS} are defined and wrapped. */
const IO_MODULE = 'packages/utils/src/io/';

/** The reason every pre-existing hand-written decision carries. */
const PRE_EXISTING = 'pre-existing extension decision; moving it onto the router changes behaviour, see known-defects';

/** Reviewed files whose kind literals are allowed, at their exact count. */
const KIND_LITERAL_SITES: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/post-build-checks.ts', { count: 3, reason: PRE_EXISTING }],
  ['packages/agent-skills/src/walk-link-graph.ts', { count: 1, reason: 'compares the router answer it was given' }],
  ['packages/claude-marketplace/src/scanners/python-stdlib-modules.generated.ts', { count: 1, reason: 'the Python html module name, not a parser kind' }],
  ['packages/discovery/src/detectors/format-detector.ts', { count: 1, reason: 'discovery file-format label, not a parse' }],
  ['packages/resources/src/content-key.ts', { count: 2, reason: 'the parser-kind vocabulary a content key carries' }],
  ['packages/resources/src/modules/inside-context.ts', { count: 1, reason: 'tells a map the kind already decided' }],
  ['packages/resources/src/modules/map-file.ts', { count: 1, reason: 'asks for the job of a map kind already decided' }],
  ['packages/resources/src/modules/markdown-tree.ts', { count: 1, reason: 'labels what the parse gave, not a parser kind' }],
  ['packages/resources/src/modules/read-tree.ts', { count: 1, reason: 'compares the task of a job already made' }],
  ['packages/resources/src/modules/run-program.ts', { count: 1, reason: 'compares what the parse gave' }],
  ['packages/resources/src/parse-worker.ts', { count: 1, reason: 'compares the task of a job already made' }],
  ['packages/resources/src/parse-cache.ts', { count: 1, reason: 'compares a stored kind with the facts it filed' }],
  ['packages/resources/src/parse-pool.ts', { count: 1, reason: 'labels a parser-unavailable error with no job, not a parse' }],
  ['packages/resources/src/parse-timing.ts', { count: 2, reason: 'names each parser the timing probe loads' }],
  ['packages/resources/src/testing/blob-writer-contract.ts', { count: 1, reason: 'the one kind the blob-writer contract mints its test keys under' }],
  ['packages/resources/src/parser-loader.ts', { count: 1, reason: 'loads the parser for a kind already decided' }],
  ['packages/resources/src/projection/blob-population.ts', { count: 1, reason: 'compares a content key kind already decided' }],
  ['packages/resources/src/projection/blob-resource-facts.ts', { count: 2, reason: 'compares a content key kind already decided' }],
  ['packages/resources/src/projection/claude-memory.ts', { count: 2, reason: 'a marked token type, not a parser kind' }],
  ['packages/resources/src/remark-parser.ts', { count: 2, reason: 'an mdast node type, not a parser kind' }],
  ['packages/resources/src/types/resources.ts', { count: 1, reason: 'the ResourceType enum label, not a parse' }],
]);

/** Reviewed files that decide for themselves ({@link CALLER_DECIDES}), at their exact count. */
const CALLER_DECIDED_SITES: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/parsers/frontmatter-parser.ts', { count: 2, reason: 'a frontmatter block cut out of a document, under the decision of the text it was cut from' }],
  ['packages/agent-skills/src/post-build-checks.ts', { count: 4, reason: 'a packaged file, judged by its source' }],
  ['packages/agent-skills/src/skill-identity.ts', { count: 1, reason: 'a SKILL.md' }],
  ['packages/agent-skills/src/skill-packager.ts', { count: 1, reason: 'a SKILL.md' }],
  ['packages/agent-skills/src/skill-text-lane.ts', { count: 4, reason: 'a SKILL.md, and the documents its links and mentions reach' }],
  ['packages/agent-skills/src/validators/packaging-validator.ts', { count: 1, reason: 'a document a skill bundles' }],
  ['packages/agent-skills/src/validators/referenced-path-missing.ts', { count: 1, reason: 'a document of an installed plugin' }],
  ['packages/claude-marketplace/src/compatibility-analyzer.ts', { count: 1, reason: 'a markdown file of a plugin' }],
  ['packages/claude-marketplace/src/inventory/extract-skill.ts', { count: 1, reason: 'a SKILL.md' }],
  ['packages/claude-marketplace/src/settings/settings-compat-checker.ts', { count: 1, reason: 'a SKILL.md' }],
  ['packages/cli/src/commands/claude/org/skills.ts', { count: 2, reason: 'hands over the text of an archive entry, under the path the entry has in the skill' }],
  ['packages/cli/src/commands/inventory.ts', { count: 1, reason: 'hands over the SKILL.md text it was given, under the file the pool asks for' }],
  ['packages/cli/src/commands/skills/skill-discovery.ts', { count: 1, reason: 'a SKILL.md' }],
  ['packages/resources/src/content-key.ts', { count: 1, reason: 'the read of a file, which keys the bytes it read' }],
  ['packages/resources/src/modules/inside-context.ts', { count: 1, reason: 'a function of its own by that name: the object a map of Markdown is given' }],
  ['packages/resources/src/okf/validate.ts', { count: 1, reason: 'an OKF document, markdown by the format spec' }],
  ['packages/resources/src/parse-dispatcher.ts', { count: 1, reason: 'the in-memory parse, under the decision its caller took' }],
  ['packages/resources/src/projection/content-cache.ts', { count: 4, reason: 'the run reader: a contract document, a copy by its source, asked again of itself, and git bytes under the file asked for' }],
  ['packages/resources/src/resource-registry.ts', { count: 1, reason: 'a packaged copy, by its source' }],
  ['packages/resources/src/testing/test-content-key.ts', { count: 1, reason: 'keys a test text' }],
]);

/** Reviewed files that take a text from a file ({@link TEXT_READERS}), at their exact count. */
const TEXT_READ_SITES: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/bundle-copy.ts', { count: 1, reason: 'opens a file to prove it readable, and reads nothing' }],
  ['packages/agent-skills/src/post-build-checks.ts', { count: 2, reason: 'a packaged document, read by the decision of its source; past the parse cap its text goes to the link check alone' }],
  ['packages/agent-skills/src/skill-source/content-hash.ts', { count: 1, reason: 'bytes, hashed' }],
  ['packages/agent-skills/src/skill-source/sources/url-source.ts', { count: 1, reason: 'the bytes of an archive the operator names, unpacked and never said' }],
  ['packages/agent-skills/src/skill-test/eval-grader.ts', { count: 1, reason: "the grader's own answer" }],
  ['packages/agent-skills/src/skill-test/run-harness.ts', { count: 6, reason: "what a test run reads: its `evals.json`, its reports, and the staged skill, searched for the run's own names" }],
  ['packages/agent-skills/src/skill-text-lane.ts', { count: 1, reason: 'the run reader, asked with a decision' }],
  ['packages/agent-skills/src/validators/manifest-text.ts', { count: 1, reason: 'a manifest a command works on, what the parser says of it through the helper' }],
  ['packages/agent-skills/src/validators/packaging-validator.ts', { count: 1, reason: 'a document outside a run, asked first whether it is listed' }],
  ['packages/claude-marketplace/src/compatibility-analyzer.ts', { count: 3, reason: 'a script and a config of a plugin, whose caller leaves a listed file out, and its manifest, what the parser says of it through the helper' }],
  ['packages/claude-marketplace/src/validators/plugin-validator.ts', { count: 1, reason: 'the manifest of a plugin, what the parser says of it through the helper' }],
  ['packages/cli/src/commands/claude/marketplace/publish-tree.ts', { count: 1, reason: 'a `marketplace.json` VAT built' }],
  ['packages/cli/src/commands/claude/org/skills.ts', { count: 2, reason: 'a SKILL.md of an archive, read for its name, under its decision, and the bytes of a file to upload' }],
  ['packages/cli/src/commands/claude/plugin/helpers.ts', { count: 1, reason: 'a `package.json`, what the parser says of it through the helper' }],
  ['packages/cli/src/commands/claude/plugin/plugin-validators.ts', { count: 2, reason: "a plugin's own JSON files, what the parser says of them through the helper" }],
  ['packages/cli/src/commands/doctor.ts', { count: 1, reason: "this repository's own `package.json`" }],
  ['packages/cli/src/pipeline-oracles/parse-fact-snapshot.ts', { count: 1, reason: 'the keyed read, asked with a decision' }],
  ['packages/cli/src/qa-snapshot/store.ts', { count: 2, reason: 'a snapshot VAT wrote' }],
  ['packages/cli/src/utils/package-json.ts', { count: 1, reason: 'a `package.json`, what the parser says of it through the helper' }],
  ['packages/cli/src/utils/project-root-policy.ts', { count: 2, reason: 'a file the operator names on the command line, for the command that asked' }],
  ['packages/cli/src/utils/projection-store.ts', { count: 1, reason: 'a hash a test wrote' }],
  ['packages/cli/src/utils/shipped-text.ts', { count: 1, reason: '`readShippedText`, whose callers this test looks at' }],
  ['packages/rag/src/embedding-providers/onnx-utils.ts', { count: 1, reason: 'the word list of a model' }],
  ['packages/rag/src/embedding-providers/openai-request.ts', { count: 1, reason: 'the answer of a service' }],
  ['packages/resource-compiler/src/compiler/markdown-text.ts', { count: 1, reason: 'a document to compile, stored nowhere, what the parser says of it through the helper' }],
  ['packages/resources/src/config-parser.ts', { count: 2, reason: "the project's config, what the parser says of it through the helper" }],
  ['packages/resources/src/content-key.ts', { count: 2, reason: 'the keyed read itself' }],
  ['packages/resources/src/external-link-cache.ts', { count: 2, reason: "VAT's own cache file, by its own method" }],
  ['packages/resources/src/modules/files.ts', { count: 1, reason: 'a module of a map; a listed file is refused before' }],
  ['packages/resources/src/modules/program.ts', { count: 1, reason: 'a program VAT stored' }],
  ['packages/resources/src/parse-dispatcher.ts', { count: 1, reason: 'the keyed read, asked with a decision' }],
  ['packages/resources/src/projection/content-cache.ts', { count: 5, reason: 'the run reader, asked with a decision, and the read past the parse cap, whose text its caller stores nowhere' }],
  ['packages/resources/src/projection/crawl-source.ts', { count: 2, reason: 'a `.git` pointer, and the git index' }],
  ['packages/resources/src/resource-registry.ts', { count: 1, reason: 'the keyed read, asked with a decision' }],
  ['packages/resources/src/schema-loader.ts', { count: 1, reason: 'a schema; a listed file is refused before' }],
  ['packages/resources/src/vendored-typescript.ts', { count: 1, reason: 'the TypeScript this package ships' }],
  ['packages/utils/src/testing/archive-fixtures.ts', { count: 1, reason: 'an archive a test made' }],
  ['packages/utils/src/testing/tree-snapshot.ts', { count: 2, reason: 'bytes a test hashes' }],
]);

/** The types only a decision has. */
const DECISION_TYPE = /\b(?:File|Parser)Decision\b/;

/** Reviewed files whose routed-extension literals are allowed, at their exact count. */
const EXTENSION_SITES: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/content-type-routing.ts', { count: 1, reason: 'bundle subdirectory a packaged file lands in, not its parser' }],
  ['packages/agent-skills/src/post-build-checks.ts', { count: 7, reason: PRE_EXISTING }],
  ['packages/agent-skills/src/skill-packager.ts', { count: 3, reason: `${PRE_EXISTING}; one strips .md from a SKILL file name` }],
  ['packages/agent-skills/src/skill-text-lane.ts', { count: 1, reason: 'strips .md from a SKILL file name' }],
  ['packages/agent-skills/src/validators/packaging-validator.ts', { count: 2, reason: PRE_EXISTING }],
  ['packages/agent-skills/src/validators/skill-validator.ts', { count: 1, reason: PRE_EXISTING }],
  ['packages/claude-marketplace/src/compatibility-analyzer.ts', { count: 2, reason: `${PRE_EXISTING}; one is the documents Claude Code reads as markdown` }],
  ['packages/claude-marketplace/src/inventory/extract-plugin.ts', { count: 1, reason: 'the Claude Code agent and command file set' }],
  ['packages/cli/src/commands/claude/org/skills.ts', { count: 2, reason: 'the skill documents of an uploaded skill archive, markdown by contract' }],
  ['packages/cli/src/commands/skill/review.ts', { count: 1, reason: 'refuses a non-SKILL argument to vat skill review' }],
  ['packages/cli/src/qa-snapshot/capture.ts', { count: 1, reason: 'names a snapshot artifact it writes, not a parse' }],
  ['packages/cli/src/utils/help-loader.ts', { count: 1, reason: 'names the CLI help doc it loads, not a parse' }],
  ['packages/cli/src/utils/validate-help-files.ts', { count: 1, reason: 'lists the CLI help docs it ships' }],
  ['packages/discovery/src/detectors/format-detector.ts', { count: 1, reason: 'discovery file-format label, not a parse' }],
  ['packages/resource-compiler/src/compiler/markdown-compiler.ts', { count: 1, reason: 'strips .md to name a compiled module' }],
  ['packages/resource-compiler/src/transformer/path-resolver.ts', { count: 1, reason: 'TypeScript import specifiers of compiled .md modules' }],
  ['packages/resources/src/content-transform.ts', { count: 3, reason: 'output-labelling table, not a parse' }],
  ['packages/resources/src/link-classify.ts', { count: 1, reason: 'classifies an href as a local file, not a parse' }],
  ['packages/resources/src/link-validator.ts', { count: 1, reason: PRE_EXISTING }],
  ['packages/resources/src/okf/discovery.ts', { count: 1, reason: 'OKF documents are .md by the format spec' }],
  ['packages/resources/src/projection/agentic-tags.ts', { count: 3, reason: 'Claude Code harness file names, as the harness spells them' }],
  ['packages/resources/src/projection/builtin-checks.ts', { count: 1, reason: 'Claude Code rules file name, as the harness spells it' }],
  ['packages/resources/src/projection/harness/claude-code-entry-names.ts', { count: 1, reason: 'Claude Code rules file extension, as the harness spells it' }],
  ['packages/resources/src/projection/harness/claude-code.ts', { count: 4, reason: 'the harness memory-file extension list, transcribed' }],
  ['packages/utils/src/testing/archive-fixtures.ts', { count: 3, reason: 'names hostile archive entries a fixture plants, not a parse' }],
]);

/**
 * Text pre-checks: a file matching none holds no such literal, so its parse is skipped. A string
 * literal is its text between quotes, a template part its text between a quote or `}` and a quote
 * or `$`, and a regex literal spells an extension after `\.`. A detector self-test holds every
 * kind, every extension the MIME table routes and every one of those shapes against them.
 */
const MAY_SPELL_KIND = /['"`](?:markdown|html)['"`]/;
const MAY_SPELL_ROUTED_EXTENSION = /['"`}]\.?(?:md|markdown|html?|txt)['"`$]|\\\.[^\n]*(?:md|markdown|htm|txt)/i;

/** Whether `text` is an extension the router hands to a document parser: a `.env` file, whose text is withheld, goes to none. */
function isRoutedExtension(text: string): boolean {
  return /^\.[a-z0-9]+$/i.test(text) && KINDS.includes(parserKindForPath(`x${text}`));
}

/**
 * The extensions a regex literal's `\.` alternatives spell, `html?` expanded to
 * both spellings: enough to see `/\.html?$/i` and `/\.(md|markdown)$/`.
 */
function regexExtensions(pattern: string): string[] {
  const found: string[] = [];
  for (const match of pattern.matchAll(/\\\.\(?(?:\?:)?([a-z0-9?|]+)/gi)) {
    for (const alternative of (match[1] ?? '').split('|')) {
      const stem = alternative.replace(/\?$/, '');
      found.push(`.${stem}`);
      if (alternative.endsWith('?')) found.push(`.${stem.slice(0, -1)}`);
    }
  }
  return found;
}

/** Every node of `body` outside a type position: a literal type's subtree is never visited. */
function valueNodesOf(body: string): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isLiteralTypeNode(node)) return;
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(body));
  return nodes;
}

/** The kind literals `body` holds in value positions. */
function kindLiterals(body: string): string[] {
  if (!MAY_SPELL_KIND.test(body)) return [];
  return valueNodesOf(body)
    .filter((node): node is ts.StringLiteralLike => ts.isStringLiteralLike(node))
    .map((node) => node.text)
    .filter((text) => KINDS.includes(text));
}

/** Whether an identifier only names something: an import or export of it, its definition, a key, or a part of a type. */
function isNamingOnly(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isTypeQueryNode(parent) || ts.isTypeNode(parent)) return true;
  if (ts.isBindingElement(parent)) return parent.propertyName !== undefined && parent.name === node;
  const isDefinition = ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)
    || ts.isPropertySignature(parent) || ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent) || ts.isParameter(parent);
  return isDefinition && parent.name === node;
}

/** Whether a name is a member of `outside`, whose every read states a purpose of its own. */
const isOutside = ({ parent }: ts.Node): boolean => ts.isPropertyAccessExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'outside';

/** Every use of `names` in `body`, called or handed on, but on `outside`, and each import of one under another name. */
function usesOf(names: ReadonlySet<string>, body: string): string[] {
  if (![...names].some((name) => body.includes(name))) return [];
  // With parents: what a name is there for is asked of the node around it.
  return nodesOf(ts.createSourceFile('module.ts', body, ts.ScriptTarget.Latest, true)).flatMap((node) => {
    if (ts.isImportSpecifier(node)) {
      const from = node.propertyName?.text;
      return from !== undefined && names.has(from) ? [`${from} as ${node.name.text}`] : [];
    }
    if (ts.isStringLiteralLike(node)) return ts.isElementAccessExpression(node.parent) && names.has(node.text) ? [node.text] : [];
    return ts.isIdentifier(node) && names.has(node.text) && !isNamingOnly(node) && !isOutside(node) ? [node.text] : [];
  });
}

const callerDecisions = (body: string): string[] => usesOf(CALLER_DECIDES, body);
const textReads = (body: string): string[] => usesOf(TEXT_READERS, body);

/** The casts to a decision's type in `body`. */
function decisionCasts(body: string): string[] {
  if (!DECISION_TYPE.test(body)) return [];
  const source = sourceOf(body);
  return nodesOf(source)
    .filter((node) => (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && DECISION_TYPE.test(node.type.getText(source)))
    .map((node) => node.getText(source));
}

/** Whether `text` is a routed extension spelled without its dot (`'md'`), and not a kind, which the kind list counts. */
function isDotlessRoutedExtension(text: string): boolean {
  return !KINDS.includes(text) && isRoutedExtension(`.${text}`);
}

/** The routed-extension literals in `body`: string, dotless, template and regex literals. */
function extensionLiterals(body: string): string[] {
  if (!MAY_SPELL_ROUTED_EXTENSION.test(body)) return [];
  return nodesOf(sourceOf(body)).flatMap((node) => {
    if (ts.isStringLiteralLike(node)) {
      return isRoutedExtension(node.text) || isDotlessRoutedExtension(node.text) ? [node.text] : [];
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      return isRoutedExtension(node.text) ? [node.text] : [];
    }
    if (ts.isRegularExpressionLiteral(node)) {
      return regexExtensions(node.text).some((ext) => isRoutedExtension(ext)) ? [node.text] : [];
    }
    return [];
  });
}

describe('only the router decides a parser kind', () => {
  it('every kind literal outside the router is a reviewed site, at its reviewed count, and every reviewed site holds one', () => {
    expect(disagreements(shippingFinds(kindLiterals, [ROUTER, MIME_TABLE]), KIND_LITERAL_SITES)).toEqual([]);
  });

  it('every caller that decides for itself or hands over text is a reviewed site, at its reviewed count, and every reviewed site is one', () => {
    expect(disagreements(shippingFinds(callerDecisions, [ROUTER]), CALLER_DECIDED_SITES)).toEqual([]);
  });

  it('every caller that takes the text of a file is a reviewed site, at its reviewed count, and every reviewed site is one', () => {
    const found = [...shippingFinds(textReads, [])].filter(([file]) => !toForwardSlash(file).startsWith(IO_MODULE));
    expect(disagreements(new Map(found), TEXT_READ_SITES)).toEqual([]);
  });

  it('every function and object of the io entry is said to give what a file holds or not to', () => {
    const exported = Object.entries(io).filter(([, value]) => typeof value === 'function' || typeof value === 'object').map(([name]) => name);
    expect(exported.filter((name) => IO_CONTENT.has(name) === IO_CONTENTLESS.has(name)), 'in neither set, or in both').toEqual([]);
    expect([...IO_CONTENT, ...IO_CONTENTLESS].filter((name) => !exported.includes(name)), 'exported no more').toEqual([]);
  });

  it('a decision is made by the router alone, and by the one test helper', () => {
    expect([...shippingFinds(decisionCasts, []).keys()].sort((a, b) => (a < b ? -1 : 1))).toEqual([ROUTER, 'packages/resources/src/testing/test-content-key.ts'].sort((a, b) => (a < b ? -1 : 1)));
  });

  it('every routed-extension literal outside the router is a reviewed site, at its reviewed count, and every reviewed site holds one', () => {
    expect(disagreements(shippingFinds(extensionLiterals, [ROUTER, MIME_TABLE]), EXTENSION_SITES)).toEqual([]);
  });
});

describe('the parser-decision detectors', () => {
  it('see a kind literal in every value position, and none in a type position', () => {
    const body = [
      "await parseFileCached(p, 'markdown', route);",
      "const k = 'html';",
      "const t = isHtml ? 'html' : 'markdown';",
      "const o = { kind: 'markdown' };",
      "if (kind === 'html') {}",
      "type Kind = 'markdown' | 'html';",
      "let v: 'markdown' = x;",
      "const c = 'markdown' satisfies 'markdown' | 'html';",
      'await parseFileCached(decideMarkdown(p), route);',
      "// parseFileCached(p, 'markdown')",
    ].join('\n');
    expect(kindLiterals(body)).toEqual(['markdown', 'html', 'html', 'markdown', 'markdown', 'html', 'markdown']);
  });

  it('see every use by which a caller decides, called, handed on or as a member, and an import under another name', () => {
    const body = [
      "import { decideMarkdown, keyContent as k } from '@vibe-agent-toolkit/resources';",
      'await read(decideMarkdown(p)); await read(content.markdownFile(p));',
      'export { decideMarkdown }; const other = decidePath(p); paths.map(decideMarkdown);',
      '// decideCopy(p, source)',
    ].join('\n');
    expect(callerDecisions(body)).toEqual(['keyContent as k', 'decideMarkdown', 'markdownFile', 'decideMarkdown']);
  });

  it('see every call that takes a text, by name or as a member, and none that states its purpose', () => {
    const body = "import { readFile as r } from 'x'; readTextContent(p); fs.readFileSync(p); await cache.readWithBytes(d); outside.readFileSync('vatAsset', p); // readFile(p)";
    expect(textReads(body)).toEqual(['readFile as r', 'readTextContent', 'readFileSync', 'readWithBytes']);
  });

  it.each([
    ['a handle opened', '(await openForReading(p)).readAll();', ['openForReading']],
    ['the bytes of a regular file', 'readRegularFile(p); readDecodableBytes(p);', ['readRegularFile', 'readDecodableBytes']],
    ['a reader handed on', 'paths.map(readTextContentSync); const read = readFile;', ['readTextContentSync', 'readFile']],
    ['a reader in an object', 'const io = { read: readFile, readFileSync };', ['readFile', 'readFileSync']],
    ['a member by its text', "io['readFile'](p);", ['readFile']],
    ['one taken out of the module', "const { readFile: r, openForReadingSync } = await import('x');", ['readFile', 'openForReadingSync']],
    ['a name alone', "import { readFile } from 'x'; export { readFile }; type R = typeof readFile; interface F { readFile(): void } const o = { readFile: 1 };", []],
  ])('see %s', (_what, body, found) => {
    expect(textReads(body)).toEqual(found);
  });

  it('see a cast to a decision in either form, and not an annotation', () => {
    const body = 'const a = { path } as FileDecision<K>; const b = <ParserDecision>c; const d: FileDecision = decidePath(p); const e = f as unknown as r.FileDecision;';
    expect(decisionCasts(body)).toEqual(['{ path } as FileDecision<K>', '<ParserDecision>c', 'f as unknown as r.FileDecision']);
  });

  it('see extension literals of any case and regex literals, and no unrouted one', () => {
    const body = [
      "if (p.endsWith('.md') || p.endsWith('.HTML')) {}",
      "const s = new Set(['.markdown', '.py', '.json']);",
      String.raw`const r = /\.html?$/i; const q = /\.(?:md|txt)$/; const z = /\.py$/;`,
      "// p.endsWith('.htm')",
      'const f = `${stem}.md`; const g = `${dir}/${stem}.HTM`; const h = `${stem}.py`; const n = `${dir}/SKILL.md`;',
      "if (ext === 'md' || ext === 'txt' || ext === 'py' || ext === 'html') {}",
    ].join('\n');
    expect(extensionLiterals(body)).toEqual([
      '.md',
      '.HTML',
      '.markdown',
      String.raw`/\.html?$/i`,
      String.raw`/\.(?:md|txt)$/`,
      '.md',
      '.HTM',
      'md',
      'txt',
    ]);
  });

  it('see every kind and every routed extension in every literal shape: the pre-checks skip no file that holds one', () => {
    const table = packageSources().get(MIME_TABLE) ?? '';
    const routed = [...table.matchAll(/'(\.[a-z0-9]+)'/gi)].map((match) => match[1] ?? '').filter((ext) => isRoutedExtension(ext));
    expect(routed.length).toBeGreaterThanOrEqual(5);
    const quoted = (text: string): string[] => [`f('${text}');`, `f("${text}");`, `f(\`${text}\`);`];
    const spelled = routed.flatMap((ext) => [
      ...quoted(ext),
      ...quoted(ext.toUpperCase()),
      ...(KINDS.includes(ext.slice(1)) ? [] : quoted(ext.slice(1))),
      `f(\`${ext}\${a}\`);`,
      `f(\`\${a}${ext}\${b}\`);`,
      `f(\`\${a}${ext}\`);`,
      `f(/\\${ext}$/);`,
      String.raw`f(/\.(?:py|${ext.slice(1)})$/);`,
    ]);
    expect(spelled.filter((body) => extensionLiterals(body).length !== 1)).toEqual([]);
    expect(KINDS.flatMap((kind) => quoted(kind)).filter((body) => kindLiterals(body).length !== 1)).toEqual([]);
  });

  it('hold a reviewed list both ways', () => {
    const reviewed = new Map([['a.ts', { count: 1, reason: 'r' }], ['b.ts', { count: 2, reason: 'r' }]]);
    expect(disagreements(new Map([['a.ts', ['x']], ['b.ts', ['x', 'y']]]), reviewed)).toEqual([]);
    expect(disagreements(new Map([['a.ts', ['x']], ['b.ts', ['x', 'y']], ['c.ts', ['z']]]), reviewed)).toEqual(['c.ts (1, reviewed 0) -> z']);
    expect(disagreements(new Map([['a.ts', ['x', 'x']], ['b.ts', ['x', 'y']]]), reviewed)).toEqual(['a.ts (2, reviewed 1) -> x, x']);
    expect(disagreements(new Map([['a.ts', ['x']]]), reviewed)).toEqual(['b.ts is listed but holds none']);
  });
});
