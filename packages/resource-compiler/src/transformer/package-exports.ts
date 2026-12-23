/**
 * Where a package's `exports` map one path of it to, by Node's rules. Node answers this only of files it
 * would load and only for `require`, or through a flag; the compiler asks it of a document, for an `import`.
 */

type Conditions = ReadonlySet<string>;

/** What an `import` takes, then what a `require` would, for a package that has nothing else. */
const CONDITIONS: readonly Conditions[] = [new Set(['import', 'node', 'default']), new Set(['require', 'node', 'default'])];

/**
 * The file `exports` map `subpath` to.
 *
 * @param exports - The manifest's `exports`, whatever it holds
 * @param subpath - The path in the package: `./docs/core.md`
 * @returns The file's path in the package, not checked to be there; `null` for a path the map closes;
 *   `undefined` when it says nothing of the path
 */
export function exportedPath(exports: unknown, subpath: string): string | null | undefined {
  if (!isRecord(exports)) return undefined;
  const key = Object.hasOwn(exports, subpath) && !subpath.includes('*') ? subpath : patternFor(Object.keys(exports), subpath);
  if (key === undefined) return undefined;
  const [before = '', after = ''] = key.split('*');
  const matched = key.includes('*') ? subpath.slice(before.length, subpath.length - after.length) : '';
  for (const conditions of CONDITIONS) {
    const target = targetOf(exports[key], conditions);
    if (typeof target === 'string') return target.replaceAll('*', () => matched);
    if (target === null) return null;
  }
  return null;
}

/** The pattern key that says most of `asked`: the longest before its `*`, then the longest. */
function patternFor(keys: readonly string[], asked: string): string | undefined {
  const matching = keys.filter((key) => {
    const [before = '', after, ...more] = key.split('*');
    return after !== undefined && more.length === 0 && asked.length > before.length + after.length && asked.startsWith(before) && asked.endsWith(after);
  });
  return matching.toSorted((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
}

/** The first target the conditions allow, in the manifest's order: `null` for a closed path, `undefined` for none. */
function targetOf(entry: unknown, conditions: Conditions): string | null | undefined {
  if (typeof entry === 'string' || entry === null) return entry;
  if (Array.isArray(entry)) return entry.map((one) => targetOf(one, conditions)).find((target) => typeof target === 'string' && isTarget(target));
  if (!isRecord(entry)) return undefined;
  for (const [condition, inner] of Object.entries(entry)) {
    const target = conditions.has(condition) ? targetOf(inner, conditions) : undefined;
    if (target !== undefined) return target;
  }
  return undefined;
}

/** Whether a string may be a target: one that may not is passed over in a list. */
function isTarget(target: string): boolean {
  return target.startsWith('./') && !/\/(?:\.{1,2}|node_modules)(?:\/|$)/.test(target.slice(1));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
