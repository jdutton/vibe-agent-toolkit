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
An entry is `{ key, value }`, both nodes, and its line is `positionAt(key.start).line`.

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
A use may lie inside its own declaration (`const next = () => next()`), so a map that follows `declarationsOf` into bodies puts them on a
list and reads each later, once: one that reads them at once, and skips those it is in, loses rows without a word.

A map of `markdown` is given the `mdast` tree VAT parses the file into, front matter included as a `yaml` node, and `fences`, its fenced
blocks in order. Each has the words after its opening marks in `info`, its `text`, and `parse`, which gives what a map of a file of that kind is given:

```ts
import { defineMap } from 'vibe-agent-toolkit/authoring';

const KINDS = new Map<string, 'json' | 'yaml'>([['json', 'json'], ['yaml', 'yaml'], ['yml', 'yaml']]);

/** Every JSON or YAML example that VAT cannot read, by its first line. */
export default defineMap({
  input: { kinds: ['markdown'] },
  tables: { broken: { line: { type: 'integer' }, language: { type: 'text', oneOf: ['json', 'yaml'] } } },
  map: ({ fences }) => ({
    broken: fences.flatMap(({ info, parse, positionAt }) => {
      const language = KINDS.get(/^[\w-]+/.exec(info)?.[0].toLowerCase() ?? '');
      return language !== undefined && parse(language) === null ? [{ line: positionAt(0).line, language }] : [];
    }),
  }),
});
```

`parse` takes every kind but `markdown` and `raw`. Null means that VAT could not read the text as that kind, not that the text is wrong. A fence's
`positionAt` takes a place in the fence's text, so also a `start` in what `parse` gives, and answers with the place in the file.
The types of the tree are those of `@types/mdast`, which this package depends on; the tree itself is
`Root` ([all of it](../cli/docs/resources.md#maps-rows-of-your-own)).

### Check its types first

A run takes the types out and does not check them, so run `tsc -p tools` before it, with this as `tools/tsconfig.json`:

```json
{
  "compilerOptions": {
    "strict": true, "noEmit": true, "target": "es2024", "module": "nodenext", "types": [], "skipLibCheck": true,
    "allowImportingTsExtensions": true, "erasableSyntaxOnly": true
  },
  "include": ["**/*.ts"]
}
```

The last two options are a run's own rules: an import says the file's real extension (`./shared.ts`), and no TypeScript is used that
leaves more than types to take out, such as a constructor's `private name: string`, an `enum` or a `namespace`.

It also finds a test that `ts` has not got. `ts.isStringLiteralLike`, `ts.isTypeAssertionExpression`, `ts.isParameter`, `ts.isPropertySignature`
and `ts.isMethodSignature` are among those left out, because TypeScript 7.1 has none by those names. Compare the kind instead:
`node.kind === ts.SyntaxKind.Parameter`. Walk a tree with `node.forEachChild`; there is no `ts.forEachChild`.

### Before you design its tables

Three limits decide what a map can keep, so count first:

- **Free text, one file:** half the file's size, less its indentation and line breaks, plus 256 bytes. It is what `text` columns
  without a `oneOf` hold, and a text repeated in one table counts once.
- **Rows, one file:** 16,384, all tables of the map together.
- **Rows into a reduce:** 1,000,000 for each root, all its lists together.

Two things that keep a map of scripts below them: do not copy what VAT has rows of, such as imports and exports (`ts_imports`,
`ts__exports`); and write a set that many rows share once, in a table of its own, and have each row name it by a number.

Do not resolve imports yourself: `ts_import_targets` has the file each one leads to, `paths` and workspace packages included. There is an example of a rule that [follows them](#a-rule-that-follows-imports).

### Using it

What `defineMap` returns has nothing to call: only VAT calls a map. Share a helper function between modules instead: maps and
reduces may import local files.
Name the map under `resources.maps` in `vibe-agent-toolkit.config.yaml`, in two words or more joined by `_`, as for a reduce, and its tables are SQL relations
([how](../cli/docs/resources.md#maps-rows-of-your-own)).

An `include` that lists packages by hand misses the next one. This check finds each package of which the map `long_lines_raw` reads no file:

```sql
SELECT path FROM workspace_packages
WHERE NOT workspaceRoot AND NOT EXISTS (SELECT 1 FROM long_lines_raw__routes r WHERE r.path GLOB dir || '/*')
```

`vibe-agent-toolkit/testing` runs one on a text of your own, with the parameters your config gives it:

```ts
import { runMapOnText } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);
const result = await runMapOnText({ config, map: 'long_lines_raw', kind: 'raw', text: 'short\n' });
// { outcome: 'rows', tables: { long_lines: [] }, printed: [] }, or { outcome: 'failed', code, message, printed }
```

`kind` is the kind to read the text as, one the map lists. It has no path, so it withholds nothing: test with made-up tokens.

### Testing a check

`runCheckOnFiles` runs a whole check of your config, with its maps and reduces, over the files you give it:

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
left, and `passed` otherwise, warnings or not. A `broken` check mostly has no `rows`, just as one that found nothing: assert
the `outcome` first, or a test that wants no rows passes on a check that never ran. `printed` is what the modules print, and a warning when the SQL names a
column nearly as VAT does (`line` for `finding_line`), or reads `ts_import_targets` when no config compiles a file. A check that reads
`ts_import_targets` needs a `package.json` among its files whose script runs `tsc` over a `tsconfig.json` that includes the others: without, the table
has no rows, and the check passes on a file it should report. What a map prints for a credential file is withheld, and what a reduce prints over rows of one. A map,
or a `data` or `ts` block of your config, that the check reads and that gets none of the files breaks it, unless config says `allowEmpty`. Without such a block
`printed` says so, as it does for an `include` glob of `data` that meets none of them. Other misspelt paths are not noticed, so state `examined`. Every file counts, one your `.gitignore` names too.
Over no files the outcome is `broken`. A path must be relative, with forward slashes. It needs git, and
each call makes a small repository, and lists your own when the check reaches a module of yours, so give one call many
files rather than making many calls.

## From a file to a finding

Some rules need more than one file, and more than SQL says well. This one is about services that need each other in a loop:
a map reads each file, a reduce follows the needs from service to service, and a check reports what the reduce found.
To know only WHAT is reached, `WITH RECURSIVE` in the check is enough. Write a reduce when you need the path itself, or a result SQL
cannot build up. A rule that one map and SQL can say needs none.
The types and the tests come from this package, so add it to your project: `npm install --save-dev vibe-agent-toolkit`.

```yaml
# services/a.yaml
name: a
needs: [b]
```

```yaml
# services/b.yaml
name: b
needs:
  - a
```

**1. The map** turns one file into rows, and knows of no other file:

```ts
// tools/service-needs.map.ts
import { defineMap } from 'vibe-agent-toolkit/authoring';

/** What each service says it needs, and on which line. */
export default defineMap({
  input: { kinds: ['yaml'] },
  tables: {
    needs: { service: { type: 'text', max: 64 }, target: { type: 'text', max: 64 }, line: { type: 'integer' } },
  },
  map: ({ tree, nodeAt, positionAt }) => ({
    needs: tree.documents.flatMap((document) => {
      const service = nodeAt(document, 'name')?.value;
      const targets = nodeAt(document, 'needs')?.value;
      if (typeof service !== 'string' || !Array.isArray(targets)) return [];
      return targets.flatMap((target: unknown, index) => {
        const at = nodeAt(document, 'needs', index);
        return typeof target === 'string' && at !== null ? [{ service, target, line: positionAt(at.start).line }] : [];
      });
    }),
  }),
});
```

**2. The reduce** gets rows of all the files at once, in lists it names under `input.rows`, and gives rows:

```ts
// tools/service-loops.reduce.ts
import { defineReduce } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text' } as const;

/** Every need that leads back to the service that has it. */
export default defineReduce({
  input: { rows: { needs: { path: text, service: text, target: text, line: { type: 'integer' } } } },
  tables: { loops: { path: { type: 'text', max: 1024 }, line: { type: 'integer' }, loop: { type: 'text', max: 512 } } },
  reduce({ rows, bounded }) {
    const needsOf = new Map<string, string[]>();
    for (const { service, target } of rows.needs) needsOf.set(service, [...(needsOf.get(service) ?? []), target]);
    const loops = rows.needs.flatMap(({ path, service, target, line }) => {
      const cameFrom = new Map([[target, service]]);
      for (const name of cameFrom.keys()) { // also visits the names added below
        for (const next of needsOf.get(name) ?? []) if (!cameFrom.has(next)) cameFrom.set(next, name);
      }
      let at = cameFrom.get(service);
      if (at === undefined) return [];
      let loop = service;
      for (; at !== undefined && at !== service; at = cameFrom.get(at)) loop = `${at} > ${loop}`;
      return [{ path, line, loop: bounded(`${service} > ${loop}`, 512).text }];
    });
    return { loops };
  },
});
```

**3. The config** names both, gives the reduce a SQL statement for each list it asks for, and has the check:

```yaml
# vibe-agent-toolkit.config.yaml
resources:
  maps:
    service_needs:
      module: ./tools/service-needs.map.ts
      include: ['services/*.yaml']
  reduces:
    service_loops:
      module: ./tools/service-loops.reduce.ts
      rows:
        needs: SELECT root, path, service, target, line FROM service_needs__needs
  checks:
    no-service-loops:
      description: No service needs itself through others
      sql: SELECT path, line AS finding_line, loop FROM service_loops__loops
      examined: SELECT count(*) FROM service_needs__needs
```

A table's relation is `<map or reduce>__<table>`. VAT adds `root` and `path` to a map's rows, and `root` to a reduce's:
a reduce that wants to say which file a row is about asks for `path` and gives it back, as this one does.
VAT's own count does not see a `rows` statement that selects nothing: declare `examined` over the reduce's input, selected the same way. Its own table serves only if it holds what was looked at, not just what was found.

**4. The finding.** `vat resources check` now reports `services/a.yaml` line 3, with `loop: a > b > a` as its evidence, and
`services/b.yaml` line 4. Take `- a` out of `b.yaml`, and it passes.

**5. The test.** `vibe-agent-toolkit/testing` has one function for each piece. Each takes your config file, so a piece runs with the
module and parameters a run gives it:

```js
// test/service-loops.test.mjs
import assert from 'node:assert/strict';
import { runCheckOnFiles, runMapOnText, runReduceOnRows } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);

// The map, on one text.
const mapped = await runMapOnText({ config, map: 'service_needs', kind: 'yaml', text: 'name: b\nneeds:\n  - a\n' });
assert.deepEqual(mapped, { outcome: 'rows', tables: { needs: [{ service: 'b', target: 'a', line: 3 }] }, printed: [] });

// The reduce, on rows, without the SQL that gets them in a run.
const need = (service, target) => ({ path: `services/${service}.yaml`, service, target, line: 2 });
const reduced = await runReduceOnRows({ config, reduce: 'service_loops', rows: { needs: [need('a', 'b'), need('b', 'a'), need('c', 'a')] } });
assert.equal(reduced.outcome, 'rows');
assert.deepEqual(reduced.tables.loops.map(({ loop }) => loop), ['a > b > a', 'b > a > b']);

// All of it, SQL too, on files: some that break the rule, and some that keep it.
const looped = await runCheckOnFiles({ config, check: 'no-service-loops', files: { 'services/a.yaml': 'name: a\nneeds: [b]\n', 'services/b.yaml': 'name: b\nneeds: [a]\n' } });
assert.equal(looped.outcome, 'failed');
assert.deepEqual(looped.rows[0], { path: 'services/a.yaml', finding_line: 2, loop: 'a > b > a' });
const straight = await runCheckOnFiles({ config, check: 'no-service-loops', files: { 'services/a.yaml': 'name: a\nneeds: [b]\n' } });
assert.equal(straight.outcome, 'passed');
```

`runReduceOnRows` wants every list the reduce asks for, in any order of rows, each row with exactly the declared columns: a
boolean is 0 or 1, as SQL has it, and `root` is left out, because the rows are those of one root. It answers as `runMapOnText` does. Neither
withholds anything of a credential file, having no path: test with made-up tokens. A run drops what a module prints, so read `printed` here.

### When a piece fails

The code is in `code` of a test's result or of one of its `findings`, and in a report at `reason.refusal`. For a file a map failed on, the finding is `MAP_FILE_NO_ROWS`, and the code is in its message. The message says which piece, and where in it.

| Code | What it asks of you |
|---|---|
| `CONFIG_INVALID` | Fix what you wrote. The module does not compile or stops as it loads; `parameters` do not fit; `rows` and `input.rows` name different lists; a statement of a reduce names a column that is not there, does not select exactly the declared columns, or calls a function like `random()`; or no file reaches the map: fix `include`, or set `allowEmpty: true` on the map if that is right. |
| `RESOURCE_CHECK_BROKEN` with no `reason.refusal` | Fix the check's own SQL. |
| `MAP_FAILED` | Fix the map, or `exclude` the file it is not for. It threw on that file or gave a row its `tables` do not allow, such as a text longer than `max`: cut it with `bounded`, or raise `max`. |
| `INPUT_UNREADABLE`, message holding `REDUCE_FAILED` | The same for a reduce, over the rows of this run. Fix the module if it threw or gave a wrong row; fix the statement if a value it selects is not of the declared type, or allow it with `nullable: true`. |
| `DATA_PARSE_ERROR`, `TS_PARSE_ERROR` | Fix the file, or `exclude` it: it does not parse. |
| `PARSE_LIMIT_EXCEEDED` | Do what its message says: give fewer or shorter rows, or `exclude` the file. |
| `MAP_CREDENTIAL_FILE` | `exclude` the file: VAT does not show a file that may hold secrets to a map that keeps its text. |
| `RUN_INCOMPLETE` | Run again: the reduce ran out of time or lost its thread. If it stays, the reduce is too slow for its rows: select fewer. |

A map with no rows for a file fails the run with `MAP_FILE_NO_ROWS`, which names the file. Fix that first: a rule
about what is missing may report falsely without that file's rows. A map or reduce that no
check reaches is not run, and is a `MAP_UNUSED` warning. [All codes](../../docs/validation-codes.md#map-codes-of-one-file), and
[all of what config takes](../cli/docs/resources.md#reduces-rows-from-rows).

## A rule that follows imports

`ts_import_targets` has the file each import leads to. This is a whole rule over it, that nothing `site/` imports, however far, is in `server/`:

```yaml
resources:
  reduces:
    site_imports:
      module: ./tools/site-imports.reduce.ts
      rows:
        steps: |
          SELECT DISTINCT root, path, ordinal, target, targetKind AS kind FROM ts_import_targets
          UNION ALL
          SELECT *, NULL, 'unanswered' FROM (
            SELECT root, path, ordinal FROM ts_imports WHERE kind <> 'ambient' AND NOT builtin
            EXCEPT
            SELECT root, path, ordinal FROM ts_import_targets)
  checks:
    site-without-server:
      description: Nothing that site/ imports, however far, is in server/
      sql: |
        SELECT path, line AS finding_line, specifier, target, f.kind
        FROM site_imports__found f JOIN ts_imports USING (root, path, ordinal)
      examined: SELECT count(*) FROM ts_imports WHERE path GLOB 'site/*'
```

```ts
// tools/site-imports.reduce.ts
import { defineReduce } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text', max: 1024 } as const;
/** The kinds of an import without a target that this rule passes over. */
const PASSED = ['external', 'builtin', 'lib'];

export default defineReduce({
  input: { rows: { steps: { path: { type: 'text' }, ordinal: { type: 'integer' }, target: { type: 'text', nullable: true }, kind: { type: 'text' } } } },
  tables: { found: { path: text, ordinal: { type: 'integer' }, target: { ...text, nullable: true }, kind: text } },
  reduce({ rows }) {
    const stepsOf = Map.groupBy(rows.steps, ({ path }) => path);
    const files = new Set([...stepsOf.keys()].filter((path) => path.startsWith('site/')));
    const found: typeof rows.steps[number][] = [];
    for (const file of files) { // also visits the files added below
      for (const step of stepsOf.get(file) ?? []) {
        if (step.target === null ? !PASSED.includes(step.kind) : step.target.startsWith('server/')) found.push(step);
        else if (step.target !== null) files.add(step.target);
      }
    }
    return { found };
  },
});
```

It follows the imports that VAT resolves to a file of the repository, and reports those that VAT could not resolve. Those have no `target`, and their `kind` says why:

- `memberUndeclared`: a workspace package that no `package.json` above the file declares.
- `outputUnmapped`: one whose build output no config makes. If git has that output file, the row has it as its `target`, and the rule follows it.
- `unresolved`: that too, or a file that is not there, or one the compiler does not read, such as CSS or an image. To leave those out by extension, end the
  check's `sql` with `WHERE (specifier GLOB '*.css' OR specifier GLOB '*.svg') IS NOT TRUE`.
- `unanswered`, this statement's own word: an import in a file that no config compiles, or one the compiler does not follow, such as
  `createRequire`. The configs are those that a `package.json` script or `resources.typescript.configs` names.

Some of what it does not see:

- `external` is a bare name that is no workspace member and that no `paths` matches. That is a `file:` or `link:` dependency and a bundler's alias too, and the rule passes over them.
  A name in your own scope gets it too when no member has it, such as a package since removed.
- Only files with `ts_imports` rows are read, so no `.vue` or `.svelte`.
- What only asks where a file is has no row: `require.resolve('a')`, `createRequire(u).resolve('a')`, `import.meta.resolve('a')`.
- The answers are the compiler's, with the `types` condition. A `.d.ts`, beside a `.js` or in a member, may stand for one that imports more, and Node or a bundler may load another file.

Look for what is missing with `EXCEPT`, as here: `NOT EXISTS` by `root` and `path` reads the whole table again for each row, because `config`
comes between them in its key.

`ts_*` tables are by path and `ts__*` tables by a file's text, so use `ts_*`. Only for what they lack, such as the names a file exports or imports,
join `ts__routes` on `blob` and `variant` for the path. `blob` is for joins only: its form changes with the cache, so never compare it with a hash of your own.
This finds each name a file re-exports with `export ... from` at its top level, and what it is from:

```sql
SELECT path, e.line AS finding_line, name, specifier
FROM ts__exports e
JOIN ts__routes USING (blob, variant)
JOIN ts__imports i ON i.blob = e.blob AND i.variant = e.variant AND i.ordinal = e.import
WHERE e.kind IN ('reexport', 'star', 'namespace')
ORDER BY path, e.seq
```

`ts__import_names` joins `ts__routes` the same way, and its `import` is the `ordinal` of its `ts__imports` row. A name imported and then exported
(`import { a } from './a.js'; export { a }`) is no `export ... from`: join the two tables on `blob`, `variant` and `local`.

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
