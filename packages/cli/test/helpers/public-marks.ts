/**
 * A map of a project's own, and the check over it: every place a JSON or YAML file marks something public, held to a list
 * of approved counts. The marks are made up, and config names the two properties they are written as.
 */

/** The map. It reads the spelling: a repeated key hides neither value, and an alias is its anchor's site, counted once. */
export const PUBLIC_MARKS = `import { defineMap, type DataNode, type DataObject } from 'vibe-agent-toolkit/authoring';

interface Names { readonly kind_property: string; readonly reason_property: string }
type State = 'missing' | 'empty' | 'present';
interface Site { readonly form: 'property' | 'direct'; readonly at: number; readonly justification: State; readonly shaped: boolean }

const resolved = (node: DataNode): DataNode => (node.type === 'alias' ? node.target : node);
const textOf = (node: DataNode): string | null => {
  const at = resolved(node);
  return at.type === 'string' ? at.value : null;
};
/** Every value of name: a repeated key is read whole, so neither value hides the other. */
const valuesOf = (map: DataObject, name: string) => map.entries.filter(({ key }) => textOf(key) === name);
const says = (map: DataObject, name: string, value: string): boolean =>
  valuesOf(map, name).some((entry) => textOf(entry.value) === value);

/** Present only when every written value is non-blank: one real reason does not cover for a blank one. */
function stateOf(values: readonly (string | null)[]): State {
  if (values.every((value) => value === null)) return 'missing';
  return values.every((value) => value !== null && value.trim() !== '') ? 'present' : 'empty';
}
const justificationIn = (map: DataObject, name: string) => valuesOf(map, name).map(({ value }) => textOf(value));

function siteOf(map: DataObject, siblings: readonly DataNode[], underKey: string | null, names: Names): Site | null {
  if (says(map, 'property', names.kind_property) && says(map, 'value', 'public')) {
    const beside = siblings.map(resolved).filter((node) => node.type === 'object')
      .filter((node) => says(node, 'property', names.reason_property));
    return {
      form: 'property', at: map.start, shaped: true,
      justification: stateOf(beside.flatMap((node) => justificationIn(node, 'value'))),
    };
  }
  const kind = valuesOf(map, 'kind').find(({ value }) => textOf(value) === 'public');
  if (kind === undefined) return null;
  return {
    form: 'direct',
    at: kind.key.start,
    justification: stateOf(justificationIn(map, 'justification')),
    shaped: valuesOf(map, 'justification').length > 0 || underKey === 'classification',
  };
}

/** Aliases are not entered: the copy is the anchor's site, already counted. */
function collect(node: DataNode, siblings: readonly DataNode[], underKey: string | null, sites: Site[], names: Names): void {
  if (node.type === 'array') {
    for (const item of node.items) collect(item, node.items, null, sites, names);
  } else if (node.type === 'object') {
    const site = siteOf(node, siblings, underKey, names);
    if (site !== null) sites.push(site);
    for (const { key, value } of node.entries) {
      collect(key, [], null, sites, names);
      collect(value, [], textOf(key), sites, names);
    }
  }
}

export default defineMap({
  input: { kinds: ['json', 'jsonc', 'yaml'] },
  tables: {
    sites: {
      form: { type: 'text', oneOf: ['property', 'direct'] },
      line: { type: 'integer' },
      column: { type: 'integer' },
      justification: { type: 'text', oneOf: ['missing', 'empty', 'present'] },
      shaped: { type: 'boolean' },
    },
  },
  parameters: { kind_property: { type: 'text' }, reason_property: { type: 'text' } },
  map({ tree, positionAt, parameters }) {
    const sites: Site[] = [];
    for (const document of tree.documents) collect(document, [], null, sites, parameters);
    return { sites: sites.map(({ at, ...site }) => ({ ...site, ...positionAt(at) })) };
  },
});
`;

/** The check, over the tables of `map`. `approved-marks.yaml` states how many marks each file has, by hand. */
export const publicMarksSql = (map: string): string => String.raw`WITH known_unread(path, reason) AS (
  VALUES ('fixtures/broken.json', 'invalid on purpose')
), entry AS (
  SELECT root, doc, CAST(substr(pointer, 12) AS INTEGER) AS nr, MIN(line) AS line,
         MAX(CASE WHEN key = 'path' AND type = 'string' THEN value END) AS path,
         MAX(CASE WHEN key = 'item' AND type = 'string' THEN value END) AS item,
         MAX(CASE WHEN key = 'sites' AND type = 'number' THEN value END) AS sites,
         MAX(CASE WHEN key = 'source' AND type = 'string' THEN value END) AS source,
         MAX(CASE WHEN key = 'approvedBy' THEN value END) AS role,
         COALESCE(MAX(key = 'path'), 0) AS has_path, COALESCE(MAX(key = 'item'), 0) AS has_item,
         COALESCE(MAX(key = 'sites'), 0) AS has_sites
  FROM data__values
  WHERE path = 'approved-marks.yaml' AND pointer GLOB '/approvals/[0-9]*'
    AND length(pointer) - length(replace(pointer, '/', '')) <= 3
  GROUP BY root, doc, nr
), judged AS (
  SELECT *, COALESCE(role = 'owner' AND regexp('\S', source) = 1 AND CASE WHEN has_item
           THEN regexp('\S', item) = 1 AND NOT has_path AND NOT has_sites
           ELSE regexp('\S', path) = 1 AND sites >= 0 AND sites = CAST(sites AS INTEGER) END, 0) AS valid
  FROM entry
), approval AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY root, valid, COALESCE(item, path) ORDER BY doc, nr) AS nth FROM judged
), usable AS (
  SELECT * FROM approval WHERE valid AND nth = 1 AND NOT has_item AND regexp('\.(json|ya?ml)$', path, 'i') = 1
), marks AS (
  SELECT * FROM ${map}__sites WHERE variant <> 'yaml' OR shaped = 1
), counted AS (
  SELECT root, path, COUNT(*) AS found, MIN(line) AS line FROM marks GROUP BY root, path
)
SELECT c.path, c.line AS finding_line, 'site count is not the approved count' AS problem,
       c.found, u.sites AS approved
FROM counted c LEFT JOIN usable u ON u.root = c.root AND u.path = c.path
WHERE u.sites IS NULL OR u.sites <> c.found
UNION ALL
SELECT 'approved-marks.yaml', u.line, 'approval matches no site: ' || u.path, 0, u.sites
FROM usable u
WHERE NOT EXISTS (SELECT 1 FROM counted c WHERE c.root = u.root AND c.path = u.path)
UNION ALL
SELECT 'approved-marks.yaml', a.line,
       'approval is malformed or repeated: ' || COALESCE(a.item, a.path, '?'), NULL, a.sites
FROM approval a WHERE NOT a.valid OR a.nth > 1
UNION ALL
SELECT 'approved-marks.yaml', a.line, 'approval names a kind of file nothing reads: ' || a.path, NULL, a.sites
FROM approval a WHERE a.valid AND NOT a.has_item
  AND regexp('\.(json|ya?ml|md|[cm]?[jt]sx?)$', a.path, 'i') = 0 -- the script reads the last two
UNION ALL
SELECT v.path, v.line, 'approvals is not a list', NULL, NULL FROM data__values v
WHERE v.path = 'approved-marks.yaml' AND v.pointer = '/approvals' AND v.type <> 'array'
UNION ALL
SELECT path, line, 'public mark has no justification: ' || justification, NULL, NULL
FROM marks WHERE justification <> 'present'
UNION ALL
SELECT g.path, NULL, 'no map reads this file', NULL, NULL FROM git_content g
WHERE regexp('\.(json|ya?ml)$', g.path, 'i') = 1
  AND g.path IN (SELECT path FROM resource_realizations WHERE isSymlink = 0) -- not a symlink
  AND NOT EXISTS (SELECT 1 FROM ${map}__routes r WHERE r.root = g.root AND r.path = g.path)
  AND regexp('(^|/)node_modules/', g.path) = 0
  AND g.path NOT IN (SELECT path FROM known_unread)
UNION ALL
SELECT k.path, NULL, 'listed as unread, but read or gone', NULL, NULL FROM known_unread k
WHERE k.path NOT IN (SELECT path FROM git_content) OR k.path IN (SELECT path FROM ${map}__routes)`;
