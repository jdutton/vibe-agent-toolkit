# Map and Reduce: An Overview

A short orientation for someone new to VAT. The decision record is
[Fact Extractors](./fact-extractors.md); this page is the plain version. Where something is not
built, it says so.

## The model

VAT judges a repository in two steps.

- A **map** reads one file and writes down facts about it: imports, headings, links, keys in a
  JSON file. It sees only that file's bytes, never its path, so the same bytes always give the same
  facts. VAT stores them keyed by the file's content, so a file that did not change is never read
  again.
- A **reduce** judges across files from those facts. A check or a query is a reduce.

A warm run reuses every stored fact and re-runs only the maps for files that changed, so cost
follows the change, not the size of the repository. Nothing runs unless some reduce names it.

## One rule, from file to finding

[`parse-refusal-readers.test.ts`](../../packages/dev-tools/test/parse-refusal-readers.test.ts)
holds a rule today as a 600-line test: every source file that crawls resources must read the log of
refused parses, or be listed as a file that reports them another way. It re-reads every source file
on every run. As a map and a reduce, intended and not yet written:

1. **Map, per source file.** One row per fact the file states in code, comments excluded: it calls
   a crawl method, it calls the refusal-log reader, it defines function `f`, it calls function `g`.
   The map takes the names to look for (the crawl methods, the reader names) as parameters.
2. **Reduce, over those rows.** A SQL rule joins the rows to the listed builders and the listed
   exceptions, which are a small table the project keeps. A file that crawls, never reads the
   log, is no listed builder and is no listed exception is a finding. So is a listed entry that no
   longer crawls.
3. **Finding.** It names the file and the missing read, in the check finding format.

Edit one file and only its map re-runs; the join runs over stored rows. This map is the kind a
project writes for itself: it takes `ts`, reads the file's syntax tree and asks what a name in it refers to. Until it is written the test stays as it is.

## Which tool to reach for

| The rule needs | Use | State |
|---|---|---|
| A fact VAT already extracts (links, headings, imports, JSON and YAML values) | A **built-in map**: query its table | Built |
| A join, count or filter over rows | A **SQL rule**: `vat resources check` or `query` | Built |
| Where a pattern stands in a file's text | **`vat:text-search`**, a map VAT ships: name the patterns in config | Built |
| A per-file fact VAT does not extract, a function of that file's bytes alone | A **project map** | Built for a file's text (`raw`) and for parsed JSON, YAML, TypeScript, JavaScript and Markdown |
| A judge SQL says badly: a worklist, a fixed point over names | A **code reduce** over named SQL inputs, whose rows a SQL rule reads | Built: it runs on every run |
| A derived relation computed from many files, where redoing it each run is the cost | A **stored reduce**: kept, and run again only when an input it read changed | Built for VAT's own: the TypeScript import graph and the tsconfig relations. For yours, write a code reduce, as in the row above: that VAT stores what it returned is planned, and will not change the module |
| What a running process, the clock, the network, gitignored build output or a type checker answers | **Stay outside VAT** | VAT stores facts about git content only |

Pick the first row that fits. A rule that needs both a new per-file fact and a judgement over it is
a project map plus a SQL rule, not one script.

## Where to read more

[Fact Extractors](./fact-extractors.md) holds the contract, the soundness rule (a served answer
equals a cold recompute), and the evidence. [Roadmap](./roadmap.md) orders what is built next.
