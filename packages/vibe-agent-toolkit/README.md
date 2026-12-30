# vibe-agent-toolkit

> Toolkit for skills, plugins, marketplaces and knowledge resources

VAT audits Claude skills, plugins, marketplaces and settings; builds, verifies and publishes skills
and plugins; validates markdown knowledge resources against schemas and link integrity; and
indexes and queries them for RAG and through the resource projection. It is not an agent runtime.

## Installation

```bash
npm install -g vibe-agent-toolkit
```

To add VAT's skills to Claude Code (npm 12 blocks the install hook that did it):

```bash
npx vibe-agent-toolkit claude plugin install npm:@vibe-agent-toolkit/vat-development-agents
```

## Quick Start

```bash
# Show version and help
vat --version
vat --help

# Scan markdown resources
vat resources scan docs/

# Validate link integrity
vat resources validate docs/
```

## Features

- **Audit**: `vat audit` on plugins, marketplaces, skills and settings, including Claude-surface compatibility
- **Skills and plugins**: validate, build, verify, test and publish skills, plugins and marketplaces
- **Knowledge resources**: markdown collections with frontmatter schemas and link integrity
- **RAG and projection**: index and query markdown (`vat rag`), and ask SQL questions of the resource projection (`vat resources query`)
- **CLI-First**: Human-readable YAML output, machine-parseable structure
- **Configurable**: Project-level configuration via YAML
- **Cross-Platform**: Works on Windows, macOS, Linux

## Writing a map

A map turns one file into rows. `vibe-agent-toolkit/authoring` has `defineMap` and the types of what a map declares,
receives and returns.

```ts
import { defineMap } from 'vibe-agent-toolkit/authoring';

/** Every line that is too long. */
export default defineMap({
  input: { kinds: ['raw'] },
  tables: { long_lines: { line: { type: 'integer' }, length: { type: 'integer' } } },
  parameters: { limit: { type: 'integer' } },
  map: ({ text, parameters }) => ({
    long_lines: text.split('\n').flatMap(({ length }, at) => (length > parameters.limit ? [{ line: at + 1, length }] : [])),
  }),
});
```

A map of JSON or YAML is given the file parsed, by the parser VAT's own `data` rows come from:

```ts
import { type DataNode, defineMap } from 'vibe-agent-toolkit/authoring';

/** The node an alias names, or the node itself. */
const named = (node: DataNode | null) => (node?.type === 'alias' ? node.target : node);

/** Every port the services of a compose file list in its short form, and where it is written. */
export default defineMap({
  input: { kinds: ['json', 'yaml'] },
  tables: { ports: { line: { type: 'integer' }, port: { type: 'text', max: 40 } } },
  map: ({ tree, nodeAt, positionAt }) => ({
    ports: tree.documents.flatMap((document) => {
      const services = named(nodeAt(document, 'services'));
      if (services?.type !== 'object') return [];
      return services.entries.flatMap(({ value: service }) => {
        const ports = named(nodeAt(service, 'ports'));
        if (ports?.type !== 'array') return [];
        return ports.items.flatMap(({ start, value }) => (typeof value === 'object' ? [] : [{ line: positionAt(start).line, port: String(value) }]));
      });
    }),
  }),
});
```

`value` is a node's plain meaning; `entries` and `items` are the nodes as written, so a repeated key and an alias still show.

A map of `ts`, `tsx`, `dts` or `js` is given TypeScript's own tree, and `ts`, the functions that read one:

```ts
import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

/** Every environment variable the code reads by name, and where. */
export default defineMap({
  input: { kinds: ['ts', 'tsx', 'js'] },
  tables: { reads: { line: { type: 'integer' }, name: { type: 'text', max: 100 } } },
  map({ tree, ts, bounded, positionAt }) {
    const reads: { line: number; name: string }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.expression.getText() === 'process.env') {
        reads.push({ line: positionAt(node.getStart()).line, name: bounded(node.name.text, 100).text });
      }
      node.forEachChild(visit);
    };
    visit(tree);
    return { reads };
  },
});
```

A `.d.ts` file is `dts` alone. The tree is frozen, so a write to it throws, and so does its method `update`. VAT parses with
TypeScript 6.0.3 whatever your project installs, and a file with newer syntax fails with `TS_PARSE_ERROR`. The types are
those of the `typescript` 6.0.3 this package depends on. Errors such as "Property 'isPropertyAccessExpression' does not exist on
type 'TsApi'" or "has no exported member 'Node'" mean that `vibe-agent-toolkit` finds no `typescript`, or version 7: let it
resolve 6.0.3, for one by lifting an override of it. An override to 5.9.3 compiles, against types the trees may not match.

Two more functions say what a name in the file refers to. `declarationsOf(name)` gives what the file declares for it, imports
included, as nodes of the same tree. `globalStatus(name)` says how a use stands to the global of that name: `hidden` by the file's own
declaration, `imported`, or `possiblyGlobal`, which is also the answer in doubt. It is null for what is no use of a name, which a rule
skips ([both in full](../cli/docs/resources.md#maps-rows-of-your-own)):

```ts
import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

const NETWORK = new Set(['fetch', 'WebSocket']);

/** Each place that may use the network by a global. */
export default defineMap({
  input: { kinds: ['ts', 'tsx', 'js'] },
  tables: { globals: { line: { type: 'integer' }, name: { type: 'text', oneOf: ['fetch', 'WebSocket'] } } },
  map({ tree, ts, declarationsOf, globalStatus, positionAt }) {
    const globals: { line: number; name: 'fetch' | 'WebSocket' }[] = [];
    /** `require('m')`, which leaves the answer in doubt: see below. */
    const isRequire = (node: ts.Expression | undefined): boolean =>
      node !== undefined && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require';
    /** By every declaration it has: another may give it the global. */
    const isRequired = (name: ts.Identifier): boolean => {
      const made = declarationsOf(name) ?? [];
      return made.length > 0 && made.every((each) => ts.isVariableDeclaration(each) && isRequire(each.initializer));
    };
    const visit = (node: ts.Node): void => {
      // The spelling first: to ask is dearer.
      if (ts.isIdentifier(node) && NETWORK.has(node.text) && globalStatus(node) === 'possiblyGlobal' && !isRequired(node)) {
        globals.push({ line: positionAt(node.getStart()).line, name: node.text as 'fetch' | 'WebSocket' });
      }
      node.forEachChild(visit);
    };
    visit(tree);
    return { globals };
  },
});
```

At the top level of a file with no `import` or `export`, a `var`, a function or an `enum` may be the global itself, so a use of it is
`possiblyGlobal`: `var fetch = require('node-fetch')` too, which this map allows by what declares it. A `const` or `let` there is `hidden`,
unless the file has a top-level `using`.
`globalThis.fetch` is a member, so no use of a name: finding it is the map's own work. The two read one file, with no
type checker, so where an import leads is a question for SQL over the rows. A map that asks neither pays nothing for them.

What `defineMap` returns has nothing to call: only VAT calls a map. Share a helper function between modules instead.
Name the map under `resources.maps` in `vibe-agent-toolkit.config.yaml`, and its tables are SQL relations
([how](../cli/docs/resources.md#maps-rows-of-your-own)).

`vibe-agent-toolkit/testing` runs one on a text of your own, with the parameters your config gives it:

```ts
import { runMapOnText } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);
const result = await runMapOnText({ config, map: 'long_lines_raw', kind: 'raw', text: 'short\n' });
// { outcome: 'rows', tables: { long_lines: [] }, printed: [] }, or { outcome: 'failed', code, message, printed }
```

`kind` is the kind to read the text as, one the map lists. It has no path, so it withholds nothing: test with made-up tokens.

### Testing a check

`runCheckOnFiles` runs a whole check of your config, with its maps, over the files you give it:

```ts
import { runCheckOnFiles } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);
const result = await runCheckOnFiles({ config, check: 'no-home-paths', files: { 'docs/a.md': '/home/someone\n' } });
// { outcome: 'failed', rows: [{ path: 'docs/a.md', finding_line: 1 }], findings: [], examined: 1, printed: [] }
```

It gives what `vat resources check --check no-home-paths` would, over a repository that holds only those files, and
stores nothing. `rows` are what the SQL selected, also where a run could not use them and reports none.
`findings` are all others, such as a file no map could read. The outcome is `broken` when the check gave no answer or
examined nothing it may not: its map could not be used, say, or no file reached it. It is `failed` when an error is
left, and `passed` otherwise, warnings or not. `printed` is what the modules print, and a warning when the SQL names a
column nearly as VAT does (`line` for `finding_line`). What a map prints for a credential file is withheld. An
`unmapped` glob that meets none of the files is not reported, and every file counts, one your `.gitignore` names too.
Over no files the outcome is `broken`. A path must be relative, with forward slashes. It needs git, and
each call makes a small repository, and lists your own when the check reaches a module of yours, so give one call many
files rather than making many calls.

## Documentation

- [CLI Reference](../cli/docs/index.md) - Complete command documentation (or run `vat --help --verbose`)
- [Architecture](../../docs/architecture/README.md) - Package structure
- [Getting Started](../../docs/getting-started.md) - Detailed guide

## Development

This is the umbrella package that provides the `vat` command and the address modules are written against. The command is
implemented in `@vibe-agent-toolkit/cli`. An addition to the types is first tried in `test/later-types.ts`, a second copy
of them that every module in `test/modules` must still compile against.

## License

MIT © Jeff Dutton
