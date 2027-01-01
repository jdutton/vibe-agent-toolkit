/**
 * The projection router: the one module that answers "which parser reads this path".
 *
 * ADR I4 (one router): path -> mime (`mimeTypeForPath`, or a collection's
 * declared `mimeType`) -> parser kind (`parserKindForMimeType`, unless the file is on
 * the credentials list, which is `withheld` whatever its type) is composed here
 * and nowhere else; no other shipping `src` file imports either table function
 * (enforced by `packages/dev-tools/test/parser-kind-router-boundary.test.ts`).
 * A directory is not routed here: callers that walk directories keep their own
 * `isDirectory` test.
 *
 * A lane outside the projection (the registry's read and sizing tally, `vat
 * validate`'s checks overlap gate) routes through {@link parseRoutingFor} and
 * {@link parserKindForResolvedPath}, so it reaches the projection lane's verdict.
 *
 * It is also the only maker of a {@link FileDecision}, which every read, key and
 * parse takes: a kind asked here tells a lane what a file is, and only a decision
 * lets it read one. A kind a contract fixes is {@link decideMarkdown}. The
 * extension tests still spelled outside this module are a counted, reviewed
 * list, recorded as a known defect ("parser-kind decisions outside the router")
 * and held by `packages/dev-tools/test/integration/parser-kind-decisions.integration.test.ts`.
 */

import { basename } from 'node:path';

import { createRegistryIssue, type IssueCode, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { DataKind, MapKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import picomatch from 'picomatch';

import { type CollectionMatcher, compileCollectionMatcher } from '../collection-matcher.js';
import { type ContentKey, contentKeyParts, type FileDecision, hasParser, isWithheldKey, type KeyedContent, NO_PARSER_KIND, type ParserDecision, type ParserKind, WITHHELD_KIND } from '../content-key.js';
import { type DocumentParserKind, mimeTypeForPath, parserKindForMimeType, tableTypeOf } from '../mime-type.js';
import type { CollectionConfig, ProjectConfig } from '../schemas/project-config.js';
import type { DataVariant } from '../schemas/projection-data.js';
import type { ResourceRealizationRow } from '../schemas/projection-resources.js';
import type { TsVariant } from '../schemas/projection-ts.js';

import type { FilePlace } from './crawl-source.js';
import { dataClaimsFor, type DataClaims } from './data-claims.js';
import { credentialFileNamed, credentialFileOf, credentialsListDigest, rootNamesListedFolder } from './data-credential-files.js';
import { DATA_VARIANT_BY_EXTENSION, DEFAULT_DATA_ROUTE_GLOBS, dataExtensionOf } from './data-default-routes.js';
import { KEPT_KEYS } from './data-kept-keys.js';
import { canonicalJson } from './digest.js';
import { type PlacedPath, type RootedExtents, rootsByExtent } from './extent-roots.js';
import { realPlaceOf, type RunRoot } from './identity.js';
import { relativize } from './root-relative-path.js';
import type { RowSetInstanceId } from './row-set-id.js';
import { tsVariantOf } from './ts-variant.js';

/**
 * The type of one path: the run's collection resolver's answer when it has one,
 * the built-in table's otherwise.
 */
export function mimeFor(
  resolver: CollectionMimeResolver | undefined,
  absolutePath: string,
  relativePath: string,
): string | null {
  return resolver === undefined ? mimeTypeForPath(absolutePath) : resolver.mimeFor(absolutePath, relativePath);
}

/**
 * The parser kind for a type alone, with `none` for a type no parser reads.
 *
 * Private: a type cannot say that a file's text is withheld, so no caller is
 * given a kind by one. The `ParserKind` return type binds the two modules' kind
 * sets: a kind added in `mime-type.ts` and not to `content-key.ts`'s
 * `PARSER_KINDS` fails to compile.
 */
function parserKindForMime(mime: string | null): ParserKind {
  return parserKindForMimeType(mime) ?? NO_PARSER_KIND;
}

/**
 * Every path that names a file: as it is asked for, under the other spelling of its root, and where it really lies, which
 * is looked up unless `place` says it of this very path. Asked in turn, the free ones first.
 */
function* namesOf(absolutePath: string, root: RunRoot | undefined, place: FilePlace): Generator<string> {
  yield absolutePath;
  for (const [from, to] of root === undefined || root.real === root.typed ? [] : [[root.real, root.typed], [root.typed, root.real]] as const) {
    const path = safePath.relative(from, absolutePath);
    if (!relativeEscapesRoot(path)) yield safePath.join(to, path);
  }
  const real = (place === 'look' ? undefined : place.realPlaceOf(absolutePath, root)) ?? realPlaceOf(absolutePath, root);
  if (real !== absolutePath) yield real;
}

function isListed(absolutePath: string, root: RunRoot | undefined, place: FilePlace): boolean {
  for (const name of namesOf(absolutePath, root, place)) {
    if (credentialFileNamed(name) !== undefined) return true;
  }
  return false;
}

/**
 * What a decision stands on. A `path` is judged against the credentials list where the decision is made, whoever asks:
 * a listed file is `withheld`, whatever its type. So is a `contract`'s, which has it parsed for the run all the same.
 * A `record` is a decision already taken, of a source, of a key or of nothing known, and is carried on.
 */
type Basis = { readonly by: 'path' | 'contract'; readonly root: RunRoot | undefined; readonly place: FilePlace } | { readonly by: 'record'; readonly filedAs: ParserKind };

/** The one place a {@link FileDecision} is made, and the one that says whether a file is on the credentials list. */
function decided<K extends ParserKind>(path: string, kind: K, basis: Basis): FileDecision<K> {
  if (basis.by === 'record') return { path, parserKind: kind, filedAs: basis.filedAs } as FileDecision<K>;
  const filedAs = isListed(path, basis.root, basis.place) ? WITHHELD_KIND : kind;
  return { path, parserKind: basis.by === 'contract' ? kind : filedAs, filedAs } as FileDecision<K>;
}

/**
 * Whether a type alone routes to a kind: what a reader holding a stored row's type and a kind
 * already decided asks. Never true of `withheld`, which no type decides.
 */
export function mimeRoutesTo(mime: string | null, kind: string): boolean {
  return parserKindForMime(mime) === kind;
}

/**
 * Which parser handles a document, judged by its path alone.
 *
 * Path-only: it IGNORES a collection's declared `mimeType`. Its two
 * cross-package callers, `agent-skills/src/walk-link-graph.ts` and
 * `cli/src/pipeline-oracles/parse-fact-snapshot.ts`, therefore answer `none` for
 * a `.ts` file a collection types `text/markdown` while the projection and
 * registry lanes answer `markdown`. That divergence is recorded, not fixed here;
 * whether they should take the run's resolver is a follow-up. A lane that has
 * the resolver uses {@link decideResolvedPath} instead.
 */
export function parserKindForPath(filePath: string): ParserKind {
  return decidePath(filePath).parserKind;
}

export function decideFile(absolutePath: string, mime: string | null, root: RunRoot | undefined, place: FilePlace): FileDecision {
  return decided(absolutePath, parserKindForMime(mime), { by: 'path', root, place });
}

/** What takes a listed file off the list, for a fix: a new name, another folder, or both when both list it. */
export function wayOffCredentialsList(absolutePath: string): string {
  const names = [...namesOf(absolutePath, undefined, 'look')];
  const isListedAs = (rename: (name: string) => string): boolean => names.some((name) => credentialFileNamed(rename(name)) !== undefined);
  if (!isListedAs((name) => safePath.join(name, '../any-name'))) return 'Rename the file so that its name is not on that list';
  const move = 'Move the file out of the folder that puts it on that list';
  return isListedAs((name) => basename(name)) ? `${move}, and rename it so that its name is not` : move;
}

/** The decision of a file whose path alone routes it, for a lane with no root: {@link parserKindForPath}, as a decision. */
export function decidePath(absolutePath: string): FileDecision {
  return decideFile(absolutePath, mimeTypeForPath(absolutePath), undefined, 'look');
}

/**
 * The decision of a file read as markdown whatever its path says: a document a CONTRACT makes
 * markdown (a `SKILL.md`, an agent or command file, an OKF document), or one a skill links. One on the
 * credentials list is still parsed, for the run alone: its key says `withheld`, so nothing files it. A
 * lane the document is no contract of asks {@link isWithheld} first, and leaves it unread.
 */
export function decideMarkdown(absolutePath: string): FileDecision<'markdown'> {
  return decideDocument(absolutePath, 'markdown');
}

/** {@link decideMarkdown}, for a lane that reads a document by either parser. */
export function decideDocument<K extends DocumentParserKind>(absolutePath: string, parserKind: K): FileDecision<K> {
  return decided(absolutePath, parserKind, { by: 'contract', root: undefined, place: 'look' });
}

/** The decision of a document whose origin nobody recorded, such as a copy in a finished build: parsed for the run, filed nowhere. */
export function decideUnrecorded<K extends DocumentParserKind>(absolutePath: string, parserKind: K): FileDecision<K> {
  return decided(absolutePath, parserKind, { by: 'record', filedAs: WITHHELD_KIND });
}

export function isWithheld({ filedAs }: ParserDecision): boolean {
  return filedAs === WITHHELD_KIND;
}

/** The decision a content key already carries, to read again the file it was made of. */
export function decideKeyed(absolutePath: string, key: ContentKey): FileDecision {
  const kind = contentKeyParts(key).parserKind;
  return decided(absolutePath, kind, { by: 'record', filedAs: kind });
}

/** The decision of a copy VAT wrote of a file: the source's, since the copy's own name says nothing of what it holds. */
export function decideCopy<K extends ParserKind>(copyPath: string, source: FileDecision<K>): FileDecision<K> {
  return decided(copyPath, source.parserKind, { by: 'record', filedAs: source.filedAs });
}

/** The decision of a text cut out of a read one, such as its frontmatter block: the one that text was read by. */
export function decisionOfText<K extends ParserKind>({ key, parserKind }: Pick<KeyedContent<K>, 'key' | 'parserKind'>): ParserDecision<K> {
  return decided('', parserKind, { by: 'record', filedAs: contentKeyParts(key).parserKind });
}

/**
 * One file that two collections declare incompatible types for. A pair, not a
 * list: naming two is enough for the author's first edit.
 */
export interface CollectionMimeConflict {
  /** Root-relative path of the file the collections disagree about. */
  path: string;
  /** The two collections, in the order the config declares them. */
  collections: readonly [string, string];
  /** What each of them declared, positionally paired with {@link collections}. */
  mimeTypes: readonly [string, string];
}

/**
 * The run's answer to "what is this file", and the config errors it found asking.
 * Stateful: one path is walked once per extent, so the conflict accumulator
 * outlives a single `collectRealization` call and reports each file once.
 */
export interface CollectionMimeResolver {
  /** The root the run's files are under, or `undefined` for a caller with none: what a file's place is judged by. */
  readonly root: RunRoot | undefined;
  /** Type one path, recording a conflict rather than throwing on one. */
  mimeFor(absolutePath: string, relativePath: string): string | null;
  /** Every conflict seen so far, one per path, in first-encounter order. Read it after the population. */
  readonly conflicts: readonly CollectionMimeConflict[];
  /**
   * A digest of the routing rules, folded into the store key by `storeKeyFor`
   * (merge.ts, which says why). Declaration ORDER is part of it and must not be
   * sorted away: the first match is the one a conflict row names. The credentials
   * list is in it, so what was stored under another list is not served. So is a root
   * typed through a listed folder (`.ssh`): its files are withheld, and the same
   * tree typed another way holds them under other keys.
   */
  readonly fingerprint: string;
}

/** What a fingerprint says of a routing no collection contributes to: a legible literal, as nearly every run carries it. */
export const NO_DECLARED_MIME_TYPES = 'mime:none-declared';

/** A collection that actually declares a type, the only kind that participates. */
interface DeclaringCollection {
  /** The collection's name, as the config keys it. */
  name: string;
  /** The type it declares. */
  mimeType: string;
  /** Its patterns, as declared: the fingerprint's input. */
  config: CollectionConfig;
  /** Its patterns compiled once, when the resolver is built. */
  matches: CollectionMatcher;
}

/**
 * Build the run's MIME resolver from the project's collections.
 *
 * Only a collection that declares a `mimeType` participates. However many
 * declare the SAME type, that is the answer; two distinct values are recorded as
 * a {@link CollectionMimeConflict} and the file takes `mime-type.ts`'s answer, so
 * the run completes with every offending file named. (One file parsed by two
 * parsers is not representable: a blob has one content key.)
 */
export function createCollectionMimeResolver(
  collections: Readonly<Record<string, CollectionConfig>> | undefined,
  root: RunRoot | undefined,
): CollectionMimeResolver {
  const declaring: DeclaringCollection[] = Object.entries(collections ?? {})
    .flatMap(([name, config]) => (
      config.mimeType === undefined
        ? []
        : [{ name, mimeType: config.mimeType, config, matches: compileCollectionMatcher(config) }]
    ));
  const conflicts: CollectionMimeConflict[] = [];
  // Keyed on the path: one file is one authoring mistake however many extents realize it.
  const reported = new Set<string>();
  // Off the same `declaring` array the matcher uses, in declaration order.
  const declared = declaring.length === 0
    ? NO_DECLARED_MIME_TYPES
    : canonicalJson(declaring.map((candidate) => ({
      name: candidate.name,
      mimeType: candidate.mimeType,
      include: candidate.config.include,
      exclude: candidate.config.exclude ?? null,
    })));

  const listedAs = root !== undefined && root.typed !== root.real && rootNamesListedFolder(root.typed) ? root.typed : undefined;

  return {
    root,
    conflicts,
    fingerprint: canonicalJson({ declared, credentialsList: credentialsListDigest(), ...(listedAs !== undefined && { typedRoot: listedAs }) }),
    mimeFor(absolutePath: string, relativePath: string): string | null {
      const matched = declaring.filter((candidate) => candidate.matches(absolutePath));
      const winner = matched[0];
      if (winner === undefined) {
        return mimeTypeForPath(absolutePath);
      }
      const rival = matched.find((candidate) => candidate.mimeType !== winner.mimeType);
      if (rival === undefined) {
        return winner.mimeType;
      }
      if (!reported.has(relativePath)) {
        reported.add(relativePath);
        conflicts.push({
          path: relativePath,
          collections: [winner.name, rival.name],
          mimeTypes: [winner.mimeType, rival.mimeType],
        });
      }
      return mimeTypeForPath(absolutePath);
    },
  };
}

/**
 * The parser kind a resolved path goes to through a run's collection MIME resolver,
 * so a declared `mimeType` overrides the extension table, and the credentials list overrides both.
 */
export function parserKindForResolvedPath(
  absolutePath: string,
  resolver: CollectionMimeResolver,
  baseDir: string | undefined,
  place: FilePlace,
): ParserKind {
  return decideResolvedPath(absolutePath, resolver, baseDir, place).parserKind;
}

/** Whether a file, were it on no list, is a document a parser reads: what a run leaves unread by withholding it. */
export function isDocumentByType(absolutePath: string, resolver: CollectionMimeResolver, baseDir: string | undefined): boolean {
  return hasParser(parserKindForMime(typeOf(absolutePath, resolver, baseDir)));
}

function typeOf(absolutePath: string, resolver: CollectionMimeResolver, baseDir: string | undefined): string | null {
  return mimeFor(resolver, absolutePath, baseDir === undefined ? absolutePath : relativize(absolutePath, baseDir));
}

export function decideResolvedPath(absolutePath: string, resolver: CollectionMimeResolver, baseDir: string | undefined, place: FilePlace): FileDecision {
  return decideFile(absolutePath, typeOf(absolutePath, resolver, baseDir), resolver.root, place);
}

/**
 * A parse routing: its collection MIME resolver and the directory declarations are relative to
 * (`undefined` for a registry not yet given one, which matches declarations against the absolute path).
 */
export interface ParseRouting<Base extends string | undefined> {
  readonly resolver: CollectionMimeResolver;
  readonly baseDir: Base;
}

/**
 * The one constructor of a parse routing from a project config: the registry's read and sizing,
 * `vat validate`'s checks overlap gate, and a caller judging what the gate decides all build theirs
 * here, never a resolver of their own.
 */
export function parseRoutingFor<Base extends string | undefined>(config: ProjectConfig | undefined, baseDir: Base, root: RunRoot | undefined): ParseRouting<Base> {
  return { resolver: createCollectionMimeResolver(config?.resources?.collections, root), baseDir };
}

/** One compiled glob list: whether a root-relative path matches any of its patterns. */
export type PathMatcher = (relativePath: string) => boolean;

/** Every instance's globs are matched this way: dot directories and dot files are ordinary path segments. */
const ROUTE_GLOB_OPTIONS = { dot: true } as const;

/** Compile a glob list once; an absent or empty list matches nothing. */
export function compileGlobs(patterns: readonly string[] | undefined): PathMatcher {
  return patterns === undefined || patterns.length === 0 ? () => false : picomatch([...patterns], ROUTE_GLOB_OPTIONS);
}

/** Never routed by any instance, whatever the config says: a dependency's files are not the project's. */
export const IN_NODE_MODULES: PathMatcher = compileGlobs(['**/node_modules/**']);

/** The default routes, in the order they are asked; the first match names the variant. */
const DEFAULT_DATA_ROUTES: ReadonlyArray<{ readonly matches: PathMatcher; readonly variant: DataKind }> = DEFAULT_DATA_ROUTE_GLOBS
  .map(({ globs, variant }) => ({ matches: compileGlobs(globs), variant }));

/** `a`, `a or b`, `a, b or c`: a list as a sentence spells it. */
function spokenList(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1) ?? ''}`;
}

/** The extensions `include` routes, for a message: spelled from {@link DATA_VARIANT_BY_EXTENSION}, never by hand. */
const INCLUDED_EXTENSIONS = spokenList([...DATA_VARIANT_BY_EXTENSION.keys()]);

/**
 * The `data` instance's static routing for one project config, its globs compiled once. Build it
 * with {@link dataRoutingFor}; ask it with {@link dataRouteFor}.
 */
export interface DataRouting {
  /** Whether the config declares `resources.extractors.data` (an empty block counts). */
  readonly declared: boolean;
  /** Whether a declared instance that examined nothing is legitimate (`allowEmpty: true`). */
  readonly allowEmpty: boolean;
  /** The `exclude` globs: a match is never routed. */
  readonly exclude: PathMatcher;
  /** The `jsonc` globs: a match is `jsonc` whatever its extension. */
  readonly jsonc: PathMatcher;
  /** The `include` globs: a match is routed by its extension. */
  readonly include: PathMatcher;
  /** Each `include` glob with its own matcher, so one that routes nothing can be named. */
  readonly includeGlobs: ReadonlyArray<{ readonly glob: string; readonly matches: PathMatcher }>;
  /** The collections declaring `validation.dataSchema`: a path one claims is routed by its extension. */
  readonly claims: DataClaims;
}

/**
 * The one constructor of a data routing from a project config. Pure: no file system, no process state.
 *
 * @param config - The project config
 * @param claims - The config's claims when the caller already compiled them (the registry asks for
 *   claims alone first), so the decider is compiled once per holder
 */
export function dataRoutingFor(config: ProjectConfig | undefined, claims: DataClaims = dataClaimsFor(config?.resources)): DataRouting {
  const data = config?.resources?.extractors?.data;
  return {
    declared: data !== undefined,
    allowEmpty: data?.allowEmpty === true,
    exclude: compileGlobs(data?.exclude),
    jsonc: compileGlobs(data?.jsonc),
    include: compileGlobs(data?.include),
    includeGlobs: (data?.include ?? []).map((glob) => ({ glob, matches: compileGlobs([glob]) })),
    claims,
  };
}

/**
 * The variant the `data` instance reads one path as, or undefined when it does not read it. One
 * variant per path: `exclude` removes it; else a credentials file the built-in rule reads by name (an `.npmrc`, `ini`) is that variant; else a `jsonc`
 * glob makes it `jsonc`, a default's path included (`jsonc: ['**\/*.json']` reads every
 * `package.json` as `jsonc`, and a `json` declared read of it answers from that row set); else a
 * default names its variant ({@link DEFAULT_DATA_ROUTES}, in order); else an `include` glob routes it by extension
 * ({@link DATA_VARIANT_BY_EXTENSION}, case-insensitive; any other extension is not routed); else a
 * collection declaring `validation.dataSchema` that claims it ({@link DataRouting.claims}) routes it by
 * extension the same way.
 * `**\/node_modules/**` is never routed. A credentials file the globs route is then decided by the
 * built-in rule no glob overrides (`data-credential-files.ts`, which owns each kind's stance): a
 * `.yarnrc.yml` is variant `yarnrc`, read through its key allowlist, and every other kind is not routed. The globs see the path under its root,
 * and the credentials rule its absolute paths, real and typed. Pure: a function of those and the routing alone.
 */
export function dataRouteFor(file: PlacedPath, routing: DataRouting): DataVariant | undefined {
  const decision = dataRouteDecision(file, routing);
  return 'variant' in decision ? decision.variant : undefined;
}

/**
 * How the `data` instance's routing decides one path: the variant it reads the path as, or why it
 * reads it not at all.
 */
type DataRouteDecision =
  | { readonly variant: DataVariant }
  /**
   * `excluded`: an `exclude` glob matches it. `unrouted`: no rule routes it (`**\/node_modules/**`
   * included). `credentials`: a glob or a claim routes it, and the credentials rule refuses it.
   */
  | { readonly unrouted: 'excluded' | 'unrouted' | 'credentials' };

/** The one routing decision behind {@link dataRouteFor}, with why a path is not routed. Pure. */
export function dataRouteDecision(file: PlacedPath, routing: DataRouting): DataRouteDecision {
  const { path: relativePath } = file;
  if (IN_NODE_MODULES(relativePath)) return { unrouted: 'unrouted' };
  if (routing.exclude(relativePath)) return { unrouted: 'excluded' };
  const credential = credentialFileOf(file);
  if (credential?.stance === 'ini') return { variant: 'ini' };
  const globVariant = globVariantFor(relativePath, routing);
  const routed = globVariant === undefined ? claimedRouteFor(relativePath, routing) : { variant: globVariant };
  if (!('variant' in routed)) return routed;
  if (credential === undefined) return routed;
  return credential.stance === 'yarnrc' ? { variant: 'yarnrc' } : { unrouted: 'credentials' };
}

/** The variant the globs alone route a path to, before the credentials rule ({@link dataRouteDecision}). */
function globVariantFor(relativePath: string, routing: DataRouting): DataVariant | undefined {
  if (routing.jsonc(relativePath)) return 'jsonc';
  const byDefault = DEFAULT_DATA_ROUTES.find((route) => route.matches(relativePath));
  if (byDefault !== undefined) return byDefault.variant;
  return routing.include(relativePath) ? dataExtensionOf(relativePath) : undefined;
}

/** How a claim routes a path no glob routes: by its extension's variant; an unclaimed path is `unrouted`. */
function claimedRouteFor(relativePath: string, routing: DataRouting): DataRouteDecision {
  const variant = routing.claims.claimsOf(relativePath).length > 0 ? dataExtensionOf(relativePath) : undefined;
  return variant === undefined ? { unrouted: 'unrouted' } : { variant };
}

/** The kind each type of data or script reads as: that of the extensions it is given. */
const MAP_KIND_BY_MIME: ReadonlyMap<string | null, DataKind | TsKind> = new Map<string | null, DataKind | TsKind>([
  ...[...DATA_VARIANT_BY_EXTENSION].map(([extension, kind]) => [mimeTypeForPath(`a${extension}`), kind] as const),
  ...(['ts', 'js'] as const).map((kind) => [mimeTypeForPath(`a.${kind}`), kind] as const),
]);

const markdownOf = (mime: string | null): 'markdown' | undefined => (parserKindForMime(mime) === 'markdown' ? 'markdown' : undefined);

/**
 * The kind a parsed file arrives in a map as, or undefined when no map is given it parsed. A path has one kind: `jsonc`
 * by a glob of the `data` instance's own list, else by a default ({@link DEFAULT_DATA_ROUTES}), else by the type a
 * collection declares for it if VAT's tables name that type and the path alone does not say it, else by its name, as
 * `data`, `ts` and VAT's Markdown read it. A script that is declared a script stays the kind its name says. What `data` and `ts` include, exclude or refuse plays no part. Pure.
 *
 * @param mime - Its realization's type: a collection's when that is not what the path alone says
 * @param jsonc - {@link DataRouting.jsonc}
 */
export function mapKindFor(path: string, mime: string | null, jsonc: PathMatcher): Exclude<MapKind, 'raw'> | undefined {
  if (jsonc(path)) return 'jsonc';
  const byDefault = DEFAULT_DATA_ROUTES.find((route) => route.matches(path));
  if (byDefault !== undefined) return byDefault.variant;
  const type = tableTypeOf(mime);
  const script = tsVariantOf(path);
  if (type === undefined || type === mimeTypeForPath(path)) return dataExtensionOf(path) ?? script ?? markdownOf(mimeTypeForPath(path));
  const declared = MAP_KIND_BY_MIME.get(type) ?? markdownOf(type);
  // One type covers several script kinds, and only the path tells them apart.
  return declared === 'ts' || declared === 'js' ? script ?? declared : declared;
}

/** What the emptiness rule reads of any instance's routing. */
interface DeclaredRouting {
  /** Whether the config declares the instance's `resources.extractors` block (an empty block counts). */
  readonly declared: boolean;
  /** Whether a declared instance that examined nothing is legitimate (`allowEmpty: true`). */
  readonly allowEmpty: boolean;
}

/** What names a listed file each instance would have routed. */
const CREDENTIAL_FILE_NOT_ROUTED = { data: 'DATA_CREDENTIAL_FILE_NOT_ROUTED', ts: 'TS_CREDENTIAL_FILE_NOT_ROUTED' } as const satisfies Record<RowSetInstanceId, IssueCode>;

/**
 * Why an instance's routing is a config error over one run's extent, or undefined when it is not: a
 * declared instance that routed no path, so every `<instance>__*` relation would answer from nothing.
 * `allowEmpty: true` excuses it. For `data`, an `include` glob that matches nothing while the block
 * routes other files is not a refusal: it is the {@link dataIncludeGlobInertFindings} warning. Pure.
 */
export function routingEmptiness(instance: RowSetInstanceId, routedCount: number, routing: DeclaredRouting, refusedCredentialFiles: number): string | undefined {
  if (!routing.declared || routing.allowEmpty || routedCount > 0) return undefined;
  const why = refusedCredentialFiles === 0 ? ''
    : ` The built-in credentials rule refused ${String(refusedCredentialFiles)} file(s) it would have routed (${CREDENTIAL_FILE_NOT_ROUTED[instance]}), and a credentials file is never routed.`;
  return `resources.extractors.${instance} is declared, but it routed no file in this run's extent.${why} Fix its globs,`
    + ' or set allowEmpty: true when an empty instance is expected.';
}

/** What {@link dataIncludeGlobInertFindings} emits. */
const DATA_INCLUDE_GLOB_INERT_CODE = 'DATA_INCLUDE_GLOB_INERT' satisfies IssueCode;

/**
 * One `DATA_INCLUDE_GLOB_INERT` finding per `include` glob that matches no path
 * outside `**\/node_modules/**` in the extent with an extension
 * {@link DATA_VARIANT_BY_EXTENSION} routes (a typo, or a glob for another extension, which
 * `include` never routes), so the glob is never ignored without a word. A finding rather than a
 * refusal: the other routed files still answer, and a refusal of every `data__*` statement would
 * make a tree that legitimately lacks one routed file unqueryable. `allowEmpty: true` excuses it. A
 * glob whose paths an earlier rule also decides (`exclude`, `jsonc`, a default) still matches, so it
 * is not named. Pure.
 */
export function dataIncludeGlobInertFindings(
  realizations: readonly Pick<ResourceRealizationRow, 'path' | 'contentState'>[],
  routing: DataRouting,
): readonly ValidationIssue[] {
  if (!routing.declared || routing.allowEmpty || routing.includeGlobs.length === 0) return [];
  const candidates = realizations
    .filter(({ path, contentState }) => contentState !== 'none' && !IN_NODE_MODULES(path) && dataExtensionOf(path) !== undefined)
    .map(({ path }) => path);
  return routing.includeGlobs
    .filter(({ matches }) => !candidates.some((path) => matches(path)))
    .map(({ glob }) => createRegistryIssue(
      DATA_INCLUDE_GLOB_INERT_CODE,
      `resources.extractors.data.include glob "${glob}" matches no ${INCLUDED_EXTENSIONS} file in this run's extent, so it routes`
        + ' nothing, and a data__* statement about a file it was meant to route answers zero rows. Fix the glob (an include'
        + ' routes by extension; list another extension under jsonc instead), or set allowEmpty: true when it is expected'
        + ' to match nothing.',
      { field: 'resources.extractors.data.include' },
    ));
}

/**
 * The `ts` instance's static routing for one project config, its globs compiled once. Build it with
 * {@link tsRoutingFor}; ask it with {@link tsRouteDecision}. No `include` (the extension decides)
 * and no per-glob variant (one variant per path).
 */
export interface TsRouting extends DeclaredRouting {
  /** The `exclude` globs: a match is never routed. */
  readonly exclude: PathMatcher;
}

/** The one constructor of a ts routing from a project config. Pure: no file system, no process state. */
export function tsRoutingFor(config: ProjectConfig | undefined): TsRouting {
  const block = config?.resources?.extractors?.ts;
  return { declared: block !== undefined, allowEmpty: block?.allowEmpty === true, exclude: compileGlobs(block?.exclude) };
}

/**
 * How the `ts` instance's routing decides one path: the variant it reads the path as, or why it
 * reads it not at all.
 */
type TsRouteDecision =
  | { readonly variant: TsVariant }
  /**
   * `node-modules`: under `**\/node_modules/**`. `excluded`: an `exclude` glob matches it. `extension`: not a routed extension.
   * `credentials`: a routed extension, and the credentials rule refuses the file.
   */
  | { readonly unrouted: 'node-modules' | 'excluded' | 'extension' | 'credentials' };

/**
 * The `ts` instance's routing decision for one path. `**\/node_modules/**` is never routed; else
 * `exclude` removes the path, whatever its variant; else {@link tsVariantOf} names the variant, unless
 * the file is on the credentials list (`.env.js`), whose text no instance stores. No TypeScript is
 * loaded. Pure: a function of the placed path and the routing alone.
 */
export function tsRouteDecision(file: PlacedPath, routing: TsRouting): TsRouteDecision {
  if (IN_NODE_MODULES(file.path)) return { unrouted: 'node-modules' };
  if (routing.exclude(file.path)) return { unrouted: 'excluded' };
  const variant = tsVariantOf(file.path);
  if (variant === undefined) return { unrouted: 'extension' };
  return credentialFileOf(file) === undefined ? { variant } : { unrouted: 'credentials' };
}

/** A run's files, with what says which root each is under. */
export interface RealizedExtents extends RootedExtents {
  readonly resourceRealizations: readonly Pick<ResourceRealizationRow, 'extentId' | 'path' | 'contentState' | 'contentKey' | 'mime'>[];
}

/**
 * Whether a realized file is on the credentials list: its key says it, which the population made having followed its links.
 * One not keyed yet is decided now, as the read that keys it will decide it.
 */
export function isListedRealization({ contentKey, mime }: Pick<ResourceRealizationRow, 'contentKey' | 'mime'>, absolutePath: string, root: RunRoot, place: () => FilePlace): boolean {
  return contentKey === null ? isWithheld(decideFile(absolutePath, mime, root, place())) : isWithheldKey(contentKey);
}

/**
 * Whether an instance may read a listed file as `variant`: only as one that keeps an allowlist of its keys. A name decides
 * the variant, and a name can be a link to a listed file, so the stage asks this of the file's own key.
 */
export function readsListedAs(variant: string): boolean {
  return Object.hasOwn(KEPT_KEYS, variant);
}

/** Each realized file the credentials rule refuses an instance, once, in the order met, with what such a file holds. */
function refusedFiles({ resourceRealizations, ...extents }: RealizedExtents, decide: (file: PlacedPath) => DataRouteDecision | TsRouteDecision): readonly (readonly [path: string, what: string])[] {
  const rootOf = rootsByExtent(extents);
  return [...new Map(resourceRealizations.flatMap((realization) => {
    const { extentId, path, contentState, contentKey } = realization;
    if (contentState === 'none') return [];
    const file = { root: rootOf(extentId), path };
    const named = credentialFileOf(file)?.what;
    // A file its name and key both clear is not put to the routing (and its claims). One without a key is, before it is looked up.
    const isCleared = named === undefined && contentKey !== null && !isWithheldKey(contentKey);
    if (isCleared || !isForCredentials(decide(file))) return [];
    if (named === undefined && !isListedRealization(realization, safePath.join(file.root.real, path), file.root, () => 'look')) return [];
    return [[path, named ?? 'a link to one'] as const];
  }))];
}

/** Whether a listed file's routing comes to its refusal: by its name, or as a variant no listed file is read as. */
const isForCredentials = (decision: DataRouteDecision | TsRouteDecision): boolean => ('unrouted' in decision ? decision.unrouted === 'credentials' : !readsListedAs(decision.variant));

/**
 * One `DATA_CREDENTIAL_FILE_NOT_ROUTED` finding per realized credentials file a glob or a
 * collection's `dataSchema` claim would have routed and the built-in rule refuses (`data-credential-files.ts`), so a check author learns why a
 * `data__*` statement about it answers zero rows. Only the path is named; nothing of the file is
 * read. A path the project's own `exclude` removes is not named: the project already decided it.
 * Pure.
 */
export function dataCredentialFileFindings(
  projection: RealizedExtents,
  routing: DataRouting,
): readonly ValidationIssue[] {
  return refusedFiles(projection, (file) => dataRouteDecision(file, routing)).map(([path, what]) =>
    createRegistryIssue(
      CREDENTIAL_FILE_NOT_ROUTED.data,
      `"${path}" is a credentials file (${what}), so the data instance never stores it, whatever`
        + ' resources.extractors.data glob or collection dataSchema claim matches it: its rows would be kept in the projection store under the cache root,'
        + ' which CI caches. The rule is built in, and a data__* statement about this file answers zero rows. Read the'
        + ' setting from a file that holds no secret, or route it away with resources.extractors.data.exclude, or waive'
        + ' this one path under resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED to silence this warning.',
      { field: 'resources.extractors.data', location: path },
    ));
}

/** The `DOCUMENT_WITHHELD` warning of one document, for every lane that would have read it. */
export function documentWithheldIssue(absolutePath: string, location: string): ValidationIssue {
  return createRegistryIssue(
    'DOCUMENT_WITHHELD',
    'This document is on the list of files that hold credentials, so nothing in it was read or checked: not its links, its frontmatter or its markup. '
      + `${wayOffCredentialsList(absolutePath)}, if it holds none.`,
    { location },
  );
}

/**
 * One {@link documentWithheldIssue} per realized document that is listed ({@link isListedRealization}), so a check over what
 * documents say passes over none without a word, and a run served from the store names the same. A
 * listed file no parser reads (a `.env`) is named by none.
 */
export function withheldDocumentFindings({ resourceRealizations, ...extents }: RealizedExtents): readonly ValidationIssue[] {
  const rootOf = rootsByExtent(extents);
  const found = new Map<string, string>();
  for (const realization of resourceRealizations) {
    const { extentId, path, mime, contentState } = realization;
    if (contentState === 'none' || !hasParser(parserKindForMime(mime))) continue;
    const root = rootOf(extentId);
    const absolutePath = safePath.join(root.real, path);
    if (isListedRealization(realization, absolutePath, root, () => 'look')) found.set(path, absolutePath);
  }
  return [...found].map(([path, absolutePath]) => documentWithheldIssue(absolutePath, path));
}

/**
 * {@link dataCredentialFileFindings} for the `ts` instance: one `TS_CREDENTIAL_FILE_NOT_ROUTED` finding per listed script
 * (`.env.js`) its extension would have routed. A check that bans an import passes over such a file, and its author must
 * learn it was not read. Pure.
 */
export function tsCredentialFileFindings(projection: RealizedExtents, routing: TsRouting): readonly ValidationIssue[] {
  return refusedFiles(projection, (file) => tsRouteDecision(file, routing)).map(([path, what]) =>
    createRegistryIssue(
      CREDENTIAL_FILE_NOT_ROUTED.ts,
      `"${path}" is a credentials file (${what}), so the ts instance never reads it: a ts__* or ts_imports statement answers`
        + ' zero rows about it, and an import it makes is not followed. The rule is built in. Rename the script if it holds no'
        + ' secret, or route it away with resources.extractors.ts.exclude, or waive this one path under'
        + ' resources.validation.allow.TS_CREDENTIAL_FILE_NOT_ROUTED to silence this warning.',
      { field: 'resources.extractors.ts', location: path },
    ));
}
