/**
 * The `data` instance's extractor for variant `yarnrc`: a `.yarnrc.yml`'s YAML
 * rows (`data-yaml.ts`), kept only through a key allowlist, so a Yarn auth
 * token never becomes a row.
 *
 * It runs in the parse worker only (ADR I8): `data-extractor.ts` is its one
 * importer. It parses nothing and imports no parser library; it filters what
 * the YAML extractor answered.
 *
 * ## The allowlist, never secrets
 *
 * A `.yarnrc.yml` routinely holds `npmAuthToken` and `npmAuthIdent`, top level
 * and under each `npmScopes.<scope>` and `npmRegistries.<registry>`.
 * {@link KEPT_KEYS} holds the reviewed list of the only top-level keys
 * kept: a key not on it (an
 * `httpProxy` URL can hold a password) is dropped with its whole subtree. Under a
 * kept key, every member whose key starts with `npmAuth` is dropped, with its
 * subtree, at any depth. A row that copies a dropped row through an alias is
 * dropped too, so `nodeLinker: *token` cannot carry a token into a kept key.
 * No tag is kept: it is text of the file, on a kept key too. A document whose root
 * is no map (`npmAuthToken "x"` on every line is one long text to YAML) is a defect
 * of the file; one that sets nothing keeps its empty root.
 *
 * ## URLs under a kept key
 *
 * A kept key's URL can carry a credential too: `npmRegistryServer:
 * https://user:token@host`, a registry URL used as a map key, a plugin `spec`
 * with `?token=`. The stance is to DROP, not to rewrite: a scalar whose value or
 * a member whose key holds such a URL is dropped with its subtree (rewriting a
 * key would mean rewriting the pointer of every descendant). The WHATWG URL
 * parser decides: a password, a query, or a username outside `ssh:` and
 * `git+ssh:` marks a credential. A value the parser rejects is a credential
 * whenever, with whitespace removed, it holds an `@` or a `?` anywhere, so a
 * value like `git@github.com:a/b.git` is dropped too: an accepted over-drop. The
 * exemptions are a value that is wholly an npm package descriptor
 * (`left-pad@*`, `react@^18.0.0`, `@scope/name@1.x`, `@scope/name@^1 || 2`, `react@>=16 <18`,
 * `@yarnpkg/plugin-workspace-tools`), the content of `packageExtensions` keys and plugin names, and a
 * path-shaped value (no `?`, `:` or `\`, every `@` first or after a `/`, such as
 * `.yarn/plugins/@yarnpkg/plugin-x.cjs`): each is kept. An `npm:` alias descriptor (`left-pad@npm:1`) is
 * an accepted over-drop: its colon is also a credential shape. A
 * flow-collection key (`? {npmAuthToken: x}`), which the YAML extractor answers
 * as its source text, is dropped as well, and so is any key that contains `npmAuth` and any key that is an alias (its text
 * is the anchor's value). Every other value under a kept key is kept as written.
 *
 * A defect is answered with a fixed message that names only the defect's code:
 * the YAML extractor's own message can quote the file (a `%YAML` directive's
 * version, an alias name), so none of it is passed on. A cap breach carries only
 * a limit name and a number. The kept rows keep their source line and column; ordinals,
 * parents, child counts, `aliasOf`, condition sequence numbers and the
 * documents' and file's counts and depths are renumbered over what is kept. A
 * condition a dropped row raised is dropped with it.
 */


import type { OutputLimitName, ParseLimits } from '../parse-limits.js';

import type { DataExtraction, ExtractedDataCondition, ExtractedDataDocument, ExtractedDataNode, ExtractedDataRows } from './data-extractor.js';
import { AUTH_KEY_PREFIX, KEPT_KEYS } from './data-kept-keys.js';
import { settleRows } from './data-row-rules.js';
import { lineStarts } from './line-index.js';

/** The schemes whose username-only userinfo names the ssh user (`git+ssh://git@host/x`), never a secret. */
const SSH_SCHEMES: ReadonlySet<string> = new Set(['ssh:', 'git+ssh:']);

/** An npm scope or package name: letters of either case, digits, `-`, `.`, `_`, `~`. Anchored, one quantifier. */
const PACKAGE_NAME = /^[\w.~-]+$/;

/**
 * A descriptor's range: the characters of a semver range, compound ones included (`*`, `^18.0.0`, `1.x`,
 * `^1 || 2`, `>=16 <18`): letters, digits, spaces and `. - + _ * ^ ~ | < > =`. None of `/ : ? # \ @` is in
 * it. Anchored, one quantifier.
 */
const PACKAGE_RANGE = /^[\w .+*^~|<>=-]+$/;

/**
 * Whether a text is wholly an npm package descriptor: an optional `@scope/`, a package name, and an
 * optional `@range` ({@link PACKAGE_NAME}, {@link PACKAGE_RANGE}). Split on fixed characters so no
 * regex nests a quantifier. A bare `SEC@h` (no slash) matches too and is kept as a descriptor shape:
 * no package manager sends that form as a URL.
 */
function isPackageDescriptor(text: string): boolean {
  let rest = text;
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/');
    if (slash < 0 || !PACKAGE_NAME.test(rest.slice(1, slash))) return false;
    rest = rest.slice(slash + 1);
  }
  const parts = rest.split('@');
  const [name, range] = parts;
  if (parts.length > 2 || name === undefined || !PACKAGE_NAME.test(name)) return false;
  return parts.length === 1 || (range !== undefined && PACKAGE_RANGE.test(range));
}

/**
 * Whether a text is path-shaped: no `?`, `:` or `\`, and every `@` is the first character or follows a
 * `/` (a scope segment), so `.yarn/plugins/@yarnpkg/plugin-x.cjs` and `@yarnpkg/plugin-x` qualify while
 * `//SEC@h` and `SEC@h/x` do not. Fixed-character scan, no regex.
 */
function isPathShaped(text: string): boolean {
  if (text.includes('?') || text.includes(':') || text.includes('\\')) return false;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (at > 0 && text[at - 1] !== '/') return false;
  }
  return true;
}

/**
 * Whether a text no URL parser accepts can carry a credential. The rule is
 * conservative and does not emulate the parser: with all whitespace removed, an `@` or a `?` anywhere in
 * the text is a credential. It over-drops (`what-is-this?`, `git@github.com:a/b.git`) and never keeps
 * userinfo or a query behind an odd scheme, slash or backslash. The exemptions: a text that is
 * wholly a package descriptor ({@link isPackageDescriptor}) or is path-shaped ({@link isPathShaped}),
 * each judged on the original text, trimmed, not on the whitespace-stripped one. An `npm:` alias range
 * (`left-pad@npm:1`) holds a colon and is an accepted over-drop.
 */
function looseUrlCarriesCredential(text: string): boolean {
  const trimmed = text.trim();
  if (isPackageDescriptor(trimmed) || isPathShaped(trimmed)) return false;
  return /[@?]/.test(text.replaceAll(/\s/g, ''));
}

/**
 * Whether text holds a URL that can carry a credential. The WHATWG URL parser (the one npm and Yarn
 * effectively use) decides: a password, or for any scheme but ssh a username or a query, is a credential
 * (`https:\\u:pw@h`, `https:u:pw@h` included). A username alone under ssh or git+ssh names the ssh user. A
 * value the parser rejects is a credential whenever it holds an `@` or a `?`, unless it is wholly a
 * package descriptor or is path-shaped ({@link looseUrlCarriesCredential}).
 */
function urlCarriesCredential(text: string): boolean {
  if (!URL.canParse(text)) return looseUrlCarriesCredential(text);
  const url = new URL(text);
  if (url.password !== '') return true;
  return url.search !== '' || (!SSH_SCHEMES.has(url.protocol) && url.username !== '');
}

/** Whether a node's key or string value is a URL that can carry a credential, or a key that is not a plain scalar. */
function carriesCredential(node: ExtractedDataNode): boolean {
  const { key, value } = node;
  if (key !== null && (key.includes(AUTH_KEY_PREFIX) || key.startsWith('{') || key.startsWith('[') || urlCarriesCredential(key))) return true;
  return typeof value === 'string' && urlCarriesCredential(value);
}

/**
 * Whether a member's key is an alias (`*k : x`): the key's text is the anchor's value, so a key
 * aliasing a dropped value would carry it into a pointer. A plain key cannot start with `*`.
 */
function keyIsAlias(node: ExtractedDataNode, text: string, starts: readonly number[]): boolean {
  if (node.key === null) return false;
  return text.charAt((starts[node.line - 1] ?? 0) + node.column - 1) === '*';
}

/** A node's identity across the stream: ordinals restart per document. */
const idOf = (doc: number, ordinal: number): string => `${String(doc)}:${String(ordinal)}`;

/**
 * Whether one node is kept, given what was decided for the nodes before it (a
 * parent and an anchored original always come first in pre-order).
 */
function isKept(node: ExtractedDataNode, kept: ReadonlyMap<string, number>, aliasKey: boolean): boolean {
  if (node.parent === null) return true;
  if (!kept.has(idOf(node.doc, node.parent))) return false;
  if (node.aliasOf !== null && !kept.has(idOf(node.doc, node.aliasOf))) return false;
  if (node.depth === 2 && (node.key === null || !KEPT_KEYS.yarnrc.has(node.key))) return false;
  return !aliasKey && !carriesCredential(node);
}

/** Said of a root YAML reads as a text, a number or a list. */
const NOT_A_MAP = 'The Yarn settings file is not a map of settings (each is `key: value`), and its text is never quoted:';

/** The largest depth of a container among the nodes; 0 when there is none. */
function maxContainerDepth(nodes: readonly ExtractedDataNode[]): number {
  let deepest = 0;
  for (const node of nodes) if (node.type === 'object' || node.type === 'array') deepest = Math.max(deepest, node.depth);
  return deepest;
}

/**
 * Keep a `.yarnrc.yml`'s YAML extraction through the allowlist.
 *
 * @param extraction - What `extractYamlRows` answered for the file
 * @param text - The file's decoded text, which `extraction` was read from
 * @param limits - The output caps in force
 * @returns The kept rows, or the extraction's own defect or breach
 */
export function keptYarnrcRows(extraction: DataExtraction, text: string, limits: Pick<ParseLimits, OutputLimitName>): DataExtraction {
  if (extraction.outcome === 'defect') {
    return { ...extraction, message: `The Yarn settings file is not readable as YAML (${extraction.code}); its text is never quoted.` };
  }
  if (extraction.outcome !== 'rows') return extraction;
  const { rows } = extraction;
  const notAMap = rows.nodes.find(({ parent, type }) => parent === null && type !== 'object' && type !== 'null');
  if (notAMap !== undefined) {
    const { line, column } = notAMap;
    return { outcome: 'defect', code: 'DATA_PARSE_ERROR', message: `${NOT_A_MAP} at line ${String(line)}, column ${String(column)}`, at: { line, column } };
  }
  const starts = lineStarts(text);
  const kept = new Map<string, number>();
  const nextOrdinal = new Map<number, number>();
  const nodes: ExtractedDataNode[] = [];
  for (const node of rows.nodes) {
    if (!isKept(node, kept, keyIsAlias(node, text, starts))) continue;
    const ordinal = nextOrdinal.get(node.doc) ?? 0;
    nextOrdinal.set(node.doc, ordinal + 1);
    kept.set(idOf(node.doc, node.ordinal), ordinal);
    const mapped = (old: number | null): number | null => (old === null ? null : (kept.get(idOf(node.doc, old)) ?? null));
    nodes.push({ ...node, ordinal, parent: mapped(node.parent), aliasOf: mapped(node.aliasOf), tag: null, childCount: 0 });
  }
  const childCounts = new Map<string, number>();
  for (const node of nodes) if (node.parent !== null) childCounts.set(idOf(node.doc, node.parent), (childCounts.get(idOf(node.doc, node.parent)) ?? 0) + 1);
  const counted = nodes.map((node) => ({ ...node, childCount: childCounts.get(idOf(node.doc, node.ordinal)) ?? 0 }));

  const nextSeq = new Map<number, number>();
  const conditions: ExtractedDataCondition[] = rows.conditions.flatMap((condition) => {
    const node = condition.node === null ? null : kept.get(idOf(condition.doc, condition.node));
    if (node === undefined) return [];
    const seq = nextSeq.get(condition.doc) ?? 0;
    nextSeq.set(condition.doc, seq + 1);
    return [{ ...condition, seq, node }];
  });
  const documents: ExtractedDataDocument[] = rows.documents.map((document) => {
    const own = counted.filter(({ doc }) => doc === document.doc);
    return { ...document, nodeCount: own.length, maxDepth: maxContainerDepth(own) };
  });
  const filtered: ExtractedDataRows = {
    files: [{ ...rows.files[0], nodeCount: counted.length, maxDepth: maxContainerDepth(counted) }],
    documents,
    nodes: counted,
    conditions,
  };
  return settleRows(filtered, limits);
}
