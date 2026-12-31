---
name: vat-repo-checks
description: Use when writing or porting a lint, guard script or CI check that
  reads many files of a repository. Picks SQL over VAT's tables, a map, a reduce
  or a plain script, with a tested example and the traps that let a check pass
  on nothing.
---

# Repository Checks with VAT

A script that walks the tree to enforce a rule can mostly be a check in `vibe-agent-toolkit.config.yaml`: one SQL statement
that selects the violations. `vat resources check` runs it, and so does `vat validate`. VAT walks, parses and caches, and it
fails the run for a file it was asked to read and could not.

This skill picks the tool and lists the traps. The API is in [the guide](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#maps-rows-of-your-own).
The tables, the config keys and what each error code asks of you are in `vibe-agent-toolkit:vat-knowledge-resources`.

## Take the lightest tool that can say the rule

1. **SQL over tables VAT has.** Data files (`data__values`), imports and exports (`ts_imports`, `ts_import_targets`, `ts__exports`),
   workspace packages, links, front matter, git's file list, and the files this change touched (`changed_files`, with `--base <ref>`).
2. **A map,** when a fact about ONE file is missing. Where a pattern stands in text needs no code: `module: vat:text-search`.
   For a file's structure, or a value out of its text, write a module.
3. **A reduce,** when SQL makes the relation awkward: the path through many files, or a result built up from several.
   To know only what is reached, `WITH RECURSIVE` is enough.
4. **An ordinary script,** only for what none of these is given: type information, the result of a build, the network,
   commits or a range of them, or a digest of a file's bytes.

## An example: every environment variable the code reads is documented

`docs/env.yaml` is a list of names. No table says which variables a script reads, so that is a map. The rest is SQL.

```ts
// tools/env-reads.map.ts
import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

/** Every use of `process` that may read a variable: its name, or null where this map cannot tell which. */
export default defineMap({
  input: { kinds: ['ts', 'tsx', 'js'] },
  tables: { reads: { line: { type: 'integer' }, name: { type: 'text', max: 200, nullable: true } } },
  map({ tree, ts, globalStatus, positionAt }) {
    /** Undefined for the uses known to read none. All that is not known is null, and so reported. */
    const readBy = (use: ts.Identifier): string | null | undefined => {
      const env = use.parent;
      if (ts.isTypeOfExpression(env)) return undefined;
      if (!ts.isPropertyAccessExpression(env)) return null;
      if (env.name.text !== 'env') return undefined;
      const read = env.parent;
      if (ts.isPropertyAccessExpression(read)) return read.name.text;
      return ts.isElementAccessExpression(read) && ts.isStringLiteral(read.argumentExpression) ? read.argumentExpression.text : null;
    };
    const reads: { line: number; name: string | null }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'process' && ['possiblyGlobal', 'imported'].includes(globalStatus(node) ?? '')) {
        const name = readBy(node);
        if (name !== undefined) reads.push({ line: positionAt(node.getStart()).line, name });
      }
      node.forEachChild(visit);
    };
    visit(tree);
    return { reads };
  },
});
```

```yaml
# vibe-agent-toolkit.config.yaml
resources:
  extractors:
    data: { include: ['docs/env.yaml'] }
  maps:
    env_reads: { module: ./tools/env-reads.map.ts, include: ['src/**'] }
  checks:
    env-is-documented:
      description: Every environment variable the code reads is in docs/env.yaml
      with: documented AS (SELECT value AS name FROM data__values WHERE path = 'docs/env.yaml' AND type = 'string')
      sql: |
        SELECT path, line AS finding_line, coalesce(name, 'a read whose name this rule cannot tell') AS problem
        FROM env_reads__reads WHERE name IS NULL OR name NOT IN (SELECT name FROM documented)
        UNION ALL
        SELECT 'docs/env.yaml', NULL, 'lists no variable' WHERE NOT EXISTS (SELECT 1 FROM documented)
```

Plant files that break the rule and files that keep it, and run both:

```js
// test/env-reads.test.mjs
import assert from 'node:assert/strict';
import { runCheckOnFiles } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);
const check = (source, list = '- HOME\n') =>
  runCheckOnFiles({ config, check: 'env-is-documented', files: { 'src/a.ts': source, 'docs/env.yaml': list } });

for (const kept of ['process.env.HOME;', "process.env['HOME'];", 'process.exit(1);', 'const process = { env: {} }; process.env.PORT;']) {
  assert.equal((await check(kept)).outcome, 'passed', kept);
}
for (const [broken, problem] of [
  ['process.env.PORT;', 'PORT'],
  ["process.env['PORT'];", 'PORT'],
  ['const { PORT } = process.env;', 'a read whose name this rule cannot tell'],
  ['const { env } = process; env.PORT;', 'a read whose name this rule cannot tell'],
]) {
  const { outcome, rows } = await check(broken);
  assert.equal(outcome, 'failed', broken);
  assert.deepEqual(rows, [{ path: 'src/a.ts', finding_line: 1, problem }]);
}
assert.deepEqual((await check('process.env.HOME;', '[]\n')).rows.at(-1), { path: 'docs/env.yaml', finding_line: null, problem: 'lists no variable' });
```

The rule starts from a `process` that is the global or an import, so it does not see `globalThis.process`, `import { env } from 'node:process'`,
`import proc from 'node:process'` or `const process = require('node:process')`. The imports are rows of `ts_imports`: a rule that must hold against
them adds that arm. Say in the check's `description` what a rule leaves out.

## Traps

**The rule**

- **Porting a script: run both on the same planted files, both ways.** List what the old script refused and what it let pass, its odd
  cases too, and compare the answers. A port that only passes on today's tree has shown nothing: today's tree breaks no rule.
- **"The map saw nothing" must not read as "there is nothing".** State one property ("each use of `process`"), list the forms known to
  be harmless, and give a row to all else. A list of the node types you thought of passes on the one you did not.
- **A check fails when its own vocabulary is missing.** A list that was emptied, or a name that was changed, makes a rule pass
  or fail for the wrong reason. Give it an arm of its own, as `lists no variable` above.
- **State what was examined.** A check over a map gets a count of the files mapped. Any other needs its own `examined` statement, or it
  passes on an empty population.
- **A constant copied into a map's `parameters` goes stale.** If a file of the repository has the value, let the map give the
  measured fact as a column, and compare it in SQL with that file's row in `data__values`.

**The files**

- **Globs are case-sensitive.** `**/*.md` misses `README.MD`, and nothing reports it. A script that lower-cased the path did not
  miss it. [This statement](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#vat-resources-check-path) lists the files a rule should read and does not.
- **`include` chooses files, and the module's `input.kinds` turns some away.** A glob whose files are all turned away is the
  `MAP_GLOB_KIND_MISMATCH` warning in a run, but not in `runCheckOnFiles`. A glob that gives the map any file says nothing of the rest:
  `src/**` or `*.{ts,tsx}` with `kinds: ['ts']` skips each `.tsx` in silence. Write `*.ts` and `*.tsx` as two globs to be told.
- **A map is given no path.** It has the text or tree, its `kind` and its `parameters`, and a script's `tree.fileName` is not the file's name. VAT adds `path` to each row, so a rule about where
  a file lies is SQL.

**The SQL**

- **`true` in `data__values` is the integer 1,** as the number 1 is. Test `type = 'boolean'` too.
- **`REGEXP` on a value that is no text is null,** and a null row is not selected, under `NOT` either. Test `type`, or
  write `CAST(value AS TEXT) REGEXP '...'`.
- **A reduce's `rows` cannot read `rowid`.** Name the relation's own columns, or number rows with `row_number() OVER (ORDER BY ...)`.
