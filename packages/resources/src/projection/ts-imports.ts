/**
 * The pure string rules behind the derived `ts_imports` relation: the facts of an import that depend on
 * the file's path or on the running Node, so they cannot be stored with the per-file rows. Posix string
 * folding only: no host, no cwd, no filesystem.
 */

import { isBuiltin } from 'node:module';

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';

import { TS_INSTANCE, type TsImportRow, type TsImportsRow, type TsRouteRow } from '../schemas/projection-ts.js';

import { bareSpecifierPackage, SCHEME_PREFIX, SLASH } from './bare-specifier.js';
import { rowSetIdText, type RowSetIdText } from './row-set-id.js';

/** 1 when the specifier starts with `node:` or the running Node says it is a built-in module. */
export function isBuiltinSpecifier(specifier: string): boolean {
  return specifier.startsWith('node:') || isBuiltin(specifier);
}

/**
 * A relative specifier (`.`, `..`, or starting `./` or `../`) folded against the importing file's
 * directory, by `.` and `..` segments only, on the posix string. A fold that climbs above the root keeps
 * its leading `..` segments (`../../x` from `a/b.ts` gives `../x`). An empty result is `.`. NULL for a
 * specifier that is not relative.
 */
export function lexicalTargetOf(path: string, specifier: string): string | null {
  const relative =
    specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
  if (!relative) {
    return null;
  }
  const folded = path.split(SLASH).slice(0, -1);
  for (const segment of specifier.split(SLASH)) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (folded.length > 0 && folded.at(-1) !== '..') {
        folded.pop();
      } else {
        folded.push('..');
      }
    } else {
      folded.push(segment);
    }
  }
  return folded.length === 0 ? '.' : folded.join('/');
}

/**
 * The kinds that declare or reference a module rather than import it by package: a `/// <reference>`
 * directive and an ambient `declare module 'm'` (its name may be a wildcard such as `*.css`). Their
 * `package` is NULL and their `builtin` false whatever the specifier looks like.
 */
const NON_IMPORTING_KINDS: ReadonlySet<TsImportRow['kind']> = new Set(['referencePath', 'referenceTypes', 'referenceLib', 'ambient']);

/** @returns Whether a row of this kind imports a module by name: a `/// <reference>` and an ambient `declare module` do not */
export function isImportingKind(kind: TsImportRow['kind']): boolean {
  return !NON_IMPORTING_KINDS.has(kind);
}

/**
 * The lexical target of a row's specifier: a `referencePath` names a file relative to the directive's
 * own file whether or not it starts with `./` (only an absolute path or a scheme names none), and TypeScript
 * reads a backslash in it as a separator (`..\g.d.ts` is `../g.d.ts`); every other kind folds a relative
 * specifier alone, and a `referenceTypes` or `referenceLib` names no file.
 */
function lexicalTargetOfRow(kind: TsImportRow['kind'], path: string, authored: string): string | null {
  if (kind === 'referenceTypes' || kind === 'referenceLib') return null;
  const specifier = kind === 'referencePath' ? toForwardSlashAnyPlatform(authored) : authored;
  const folded = lexicalTargetOf(path, specifier);
  if (folded !== null || kind !== 'referencePath' || specifier === '' || specifier.startsWith('/') || SCHEME_PREFIX.test(specifier)) return folded;
  return lexicalTargetOf(path, `./${specifier}`);
}

/**
 * Build `ts_imports`: for each route whose pair is `facts`, in route order, its row set's
 * `ts__imports` rows in the order given (primary-key order), each with the facts its path and the
 * running Node decide. Pure: the stage hands it the routes and the imports it read through the run's
 * reader (store on) or holds in hand (store off), so both backings build it identically.
 *
 * @param routes - The run's `ts__routes` rows
 * @param imports - The `ts__imports` rows of the routed `facts` pairs
 * @returns The relation's rows
 */
export function tsImportsRows(routes: readonly TsRouteRow[], imports: readonly TsImportRow[]): TsImportsRow[] {
  const byPair = new Map<RowSetIdText, TsImportRow[]>();
  for (const row of imports) {
    const text = rowSetIdText({ contentKey: row.blob, instance: TS_INSTANCE, variant: row.variant });
    const held = byPair.get(text);
    if (held === undefined) byPair.set(text, [row]);
    else held.push(row);
  }
  return routes.flatMap((route) => {
    if (route.state !== 'facts' || route.blob === null) return [];
    const pairRows = byPair.get(rowSetIdText({ contentKey: route.blob, instance: TS_INSTANCE, variant: route.variant })) ?? [];
    return pairRows.map(({ blob: _blob, ...row }): TsImportsRow => ({
      root: route.root,
      path: route.path,
      ...row,
      package: row.specifier === null || !isImportingKind(row.kind) ? null : bareSpecifierPackage(row.specifier),
      builtin: row.specifier !== null && isImportingKind(row.kind) && isBuiltinSpecifier(row.specifier),
      lexicalTarget: row.specifier === null ? null : lexicalTargetOfRow(row.kind, route.path, row.specifier),
    }));
  });
}
