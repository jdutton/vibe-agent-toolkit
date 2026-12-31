/**
 * Resources command group
 */

import { EXAMINED_ALLOWED } from '@vibe-agent-toolkit/resources';
import { Command, Option } from 'commander';

import { baseOption } from '../../utils/base-option.js';
import { lazyAction } from '../../utils/optional-backend.js';
import { collectRepeated } from '../../utils/repeatable-option.js';

import { builtinCheckList, builtinSqlTwins } from './builtin-help.js';
import { SUPERVISION_SIGNAL_CONTRACT } from './check-supervisor.js';
import { checkCommand } from './check.js';
import { queryCommand } from './query.js';
import { scanCommand } from './scan.js';

/** What every subcommand's `--debug` flag says it does. */
const DEBUG_HELP = 'Enable debug logging';

/**
 * The derived relations and the one filter that makes a budget sum correct.
 *
 * Shared by `query` and `check` because a declared check is where the wrong
 * sum does its damage: it gates silently on a number four times too large.
 */
const DERIVED_RELATIONS_HELP = `Derived relations (evaluated only when a statement names one):
  edges, edge_resolutions, lens_contexts -- the resolved link graph.
  claude_context_chains, claude_context_loads -- what Claude Code loads at
  each working location, the rows behind vat claude context.
  workspace_packages, workspace_dependencies, workspace_conditions -- each
  root's npm, yarn, bun or pnpm workspace: its members, the member each
  dependency names, and what VAT could not tell. When no root can answer,
  all three are refused with the step's code (WORKSPACE_*,
  DATA_REQUEST_UNROUTED) leading the message: RUN_INCOMPLETE when a rerun
  may answer (a root input hit the time cap, changed under the run, lost
  its parse worker, or found the file busy or the machine out of open files), INPUT_UNREADABLE otherwise.

  VAT ships no context budget: what a launch chain may cost is your call,
  written as your own check over these rows. A launch sum MUST count only
  launchCharge = 'charged':

    SELECT l.chainId,
           SUM(CASE WHEN l.launchCharge = 'charged' THEN l.bytes END) AS bytes,
           SUM(l.launchCharge = 'unknown-size') AS unsized
      FROM claude_context_loads l
     GROUP BY l.chainId

  claude_context_loads also carries every path-scoped rule and every file
  that is not paid at launch; unfiltered, the same sum on one adopter was
  wrong by 725,714 bytes. sizeCliff is NOT the filter -- it is the 4 MiB
  CLAUDE.md cliff's verdict, and 'loaded' holds rows no launch charges.

  An 'unknown-size' row has no bytes and SUM() skips NULL, so the unsized
  count is what stops a chain whose largest file could not be sized from
  passing. (A WHERE on 'charged' would also filter those rows away.)

  changed_files -- what this change touched under the root: path, status
  (added | modified | deleted | renamed | type-changed), oldPath and
  similarity (for a rename). The working tree, staged or not, plus untracked
  files git does not ignore, is snapshotted as one tree and diffed against
  the MERGE BASE of --base <ref> and HEAD, so what <ref> moved since is never
  listed and a move is a rename whether or not it was git-added. A
  conflicted file is listed as it stands on disk, markers and all. A
  statement reading it without --base, with a ref that names no commit or
  has several merge bases (USAGE_INVALID), with a git that did not finish
  (BACKEND_UNAVAILABLE), or over a tree that cannot answer -- no merge base,
  a shallow clone cut short of it, no commits, not a working tree
  (INPUT_UNREADABLE) -- is REFUSED, never answered with an empty relation. query exits 2 with that code as error.code; a check is
  RESOURCE_CHECK_BROKEN with it as reason.refusal. --base is read only when
  a statement names it:

    SELECT c.path FROM changed_files c
     WHERE c.path LIKE 'docs/specs/%' AND c.status != 'deleted'`;

/** The serializations the resources verbs offer of one document. */
const OUTPUT_YAML = 'yaml';
const OUTPUT_JSON = 'json';
const OUTPUT_TEXT = 'text';

/**
 * A verb's `--format` option, refusing any value it does not offer.
 *
 * A factory rather than a shared instance: Commander mutates an `Option` as it
 * is added, so one object handed to two commands is one object two commands
 * disagree about. `.choices()` because a bare `.option()` let `validate
 * --format bogus` fall through to YAML at exit 0.
 *
 * @param choices - The formats this verb offers; the first is the default
 * @returns A fresh option for one command
 */
function formatOption(...choices: [string, ...string[]]): Option {
  return new Option('--format <format>', `Output format: ${choices.join(', ')} (default ${choices[0]})`)
    .choices(choices)
    .default(choices[0]);
}

/**
 * The hidden `--supervised-by` option `query` and `check` share.
 *
 * Hidden because it is not an operator's flag: it is how a supervising parent tells the child it
 * spawned to do the work rather than spawn one of its own — who started it, the parent's pid, and
 * where to append its progress, in ONE value. Passed by hand it is refused (the pid is not the
 * process's parent). Documenting it would invite adopters to depend on a file whose only contract
 * is the `.strict()` schema the same build reads it with.
 */
function supervisedByOption(): Option {
  return new Option('--supervised-by <spec>', 'Internal: <standalone|phase>:<supervisor pid>:<progress log>').hideHelp();
}

/** The `--format` option `scan`, `query` and `check` share. */
function yamlOrJsonFormat(): Option {
  return formatOption(OUTPUT_YAML, OUTPUT_JSON);
}

export function createResourcesCommand(): Command {
  const resources = new Command('resources');

  resources
    .description('Markdown resource scanning and link validation (run before commit)')
    .helpCommand(false) // Disable redundant 'help' command, use --help instead
    .addHelpText(
      'after',
      `
Example:
  $ vat resources validate docs/       # Validate markdown in docs directory

Configuration:
  Create vibe-agent-toolkit.config.yaml in project root. See --help --verbose for schema.
`
    );

  resources
    .command('scan [path]')
    .description('Discover markdown resources in directory')
    .option('--debug', DEBUG_HELP)
    .option('--verbose', 'Show full file list with details')
    .option('--collection <id>', 'Filter by collection ID')
    .addOption(yamlOrJsonFormat())
    .action(scanCommand)
    .addHelpText(
      'after',
      `
Description:
  Scans for markdown files and reports what it found. Publishes the shared
  report envelope on stdout as YAML, or JSON with --format json (the same
  document; schema: packages/cli/schemas/resources-scan.json).

Path Argument Behavior:
  WITH path: Scans all *.md/*.html recursively under path, still applying the
             config's resources.exclude patterns
  WITHOUT path: Uses vibe-agent-toolkit.config.yaml include + exclude patterns

Filtering:
  --collection <id>: Only scan files in specified collection
                     (requires config mode - no path argument). A name
                     resources.collections does not declare is refused (exit 2)

Output Fields (the shared report envelope):
  status:     ok | findings | error. findings means a file was enumerated
              but not admitted (RESOURCE_UNREADABLE, RESOURCE_PARSE_LIMIT_EXCEEDED,
              RESOURCE_PARSE_WORKER_DIED), a document was left unread for
              being on the credentials list (DOCUMENT_WITHHELD, a warning),
              or it scanned NOTHING (RESOURCE_CHECK_BROKEN)
  examined:   Files enumerated, admitted or not
  durationMs: Wall time of the run
  data.root:  The one absolute path every data.files[].path is relative to
  data.extentSource:
              Which enumerator produced the population ('git' or 'filesystem')
  data.collections:
              Per-collection resource counts ({resourceCount}); {} when none
  data.files: (only with --verbose) {path, links, anchors, contentKey} per file

Exit Codes:
  0 - Scanned at least one file, and admitted every file it enumerated
  1 - A file it could not read or whose parse was refused, or scanned nothing
      (RESOURCE_CHECK_BROKEN): the path or config enumerates no markdown, or
      --collection names a collection no file matched
  2 - The scan could not run: [path] names no directory, a directory the OS
      will not list, an undeclared --collection, or an unusable config
  The code is derived from the document's status and summary, never chosen
  beside it.

Requirements:
  projectRoot: optional (falls back to cwd with a warning)
  config:      optional (uses defaults if absent)

  See docs/concepts/roots-and-config.md for terminology.

Examples:
  $ vat resources scan docs/                    # Scan all *.md under docs/
  $ vat resources scan --verbose                # Include full file details
  $ vat resources scan --collection guides      # Only scan guides collection
`
    );

  resources
    .command('query <sql> [path]')
    .description('Run one read-only SQL statement against the resource projection')
    .option('--debug', DEBUG_HELP)
    // Repeatable, NOT variadic: a variadic option consumes every token up to the
    // next flag, which on this command means the [path] positional. See
    // collectRepeated for the incident.
    .option(
      '--param <value>',
      'A value bound to the next ? placeholder in the statement (repeatable, bound in the order given)',
      collectRepeated,
    )
    .addOption(baseOption())
    .option(
      '--budget <seconds>',
      'Run the statement in a child process killed after this many seconds without progress'
      + ' (none by default; 0 equals omitting it)',
    )
    .addOption(supervisedByOption())
    .addOption(yamlOrJsonFormat())
    .action(queryCommand)
    .addHelpText(
      'after',
      `
Description:
  Populates this tree's resource projection and runs ONE read-only SQL
  statement against it. Answers questions no command reports a field for --
  which files carry which headings, what links at what, which paths were
  refused and why.

  One tree, one answer. The statement always runs against an in-memory
  database holding THIS tree's projection and nothing else. A selected
  projection store makes the population cheap and is never queried -- it is
  one database per VAT release shared by every root on the machine.

The corpus is the TRACKED TREE, not your configured resource set:
  The projection holds every file git tracks (plus untracked, non-ignored
  work). .gitignore IS honoured -- nothing under node_modules reaches it.
  resources.include and resources.exclude are NOT: they scope vat resources
  scan and vat resources validate, and the projection ignores them.

  Measured on one adopter: scan reported 1,473 files and the projection held
  11,685 members, including 142 rows under a path that config excluded.

  That is what a projection IS -- the tree, not a view of it -- and it is what
  makes a query able to ask about files no collection claims. But it means a
  WHERE clause is the only thing narrowing your statement. Write the exclusion
  into the SQL:

    SELECT path FROM resource_realizations
     WHERE path NOT LIKE 'docs/architecture/adrs/archive/%'

One query, and read-only:
  The statement must BE a query -- its first significant token has to be
  SELECT, WITH or VALUES. Anything else (ATTACH, PRAGMA, DELETE, EXPLAIN) is
  refused before it reaches SQLite. That is a gate on statement KIND and
  deliberately not an inspection of your SQL; EXPLAIN is excluded even though
  it is side-effect free, because admitting a prefix keyword would mean
  deciding safety by looking PAST the first token.

  A write is refused before it runs, read off the statement's compiled
  program rather than by pattern-matching its text, so WITH ... DELETE is
  refused too. The connection also stays in PRAGMA query_only as a second guard.

  One statement only -- SQLite compiles the first and discards the rest WITHOUT
  error, so trailing text would be silently ignored. A comment after the
  terminating semicolon is fine ('SELECT 1;  -- see ADR-14').

Bounding the run (--budget):
  Without --budget the statement runs in this process, as it always has: no
  second process, nothing more loaded, and Ctrl-C ends it, because no process
  running the SQL installs a signal handler. A statement that never returns
  runs until you stop it.

  --budget <seconds> runs it in a child process instead, killed once it goes
  that long WITHOUT PROGRESS. The clock resets when the child has booted, when
  its population completes, and when the statement returns; at each file a map
  runs on; and, once a run finds its cache failed, or too full for the rows of
  data and TypeScript files, at each file it computes. A run killed, or
  dead of anything else, before it finished has no answer: status: error,
  RUN_INCOMPLETE, exit 2, and the message says where it stopped. A healthy
  statement slower than the budget is killed too: one statement is one unit.

  --budget 0 equals omitting it. A value that is blank, negative, not a
  number, or that parses to zero without being written 0 (1e-400, -0) is
  refused (USAGE_INVALID, exit 2).

  Under --budget the statement and every --param travel on the child's
  command line, which every platform bounds; a statement too long for it is
  RUN_INCOMPLETE, and its message names --budget 0. This process holds the
  child's whole answer before writing it, so a result large enough can
  exhaust this process's memory where the unbounded run would have written
  it.

  The contract below applies only under --budget; without it, Ctrl-C ends
  the one process, as it always has.

${SUPERVISION_SIGNAL_CONTRACT}

Output Fields (the shared report envelope; schema: packages/cli/schemas/resources-query.json):
  status:     ok | findings | error. A statement that selects NO row over a
              populated tree is ok -- an empty answer is an answer
  examined:   Resources in the population the statement ran over (the
              tracked tree), never the rows it selected. 0 is refused as
              RESOURCE_CHECK_BROKEN: a statement over nothing answers nothing
  findings:   One DATA_FILE_NO_ROWS (or TS_FILE_NO_ROWS) error per routed
              data (or ts) file that has no rows this run (malformed, not
              text, past a cap, unreadable): every such file when the
              statement names a data__* (or ts__*, ts_imports) relation,
              and only the files the workspace step reads (each
              package.json, pnpm-workspace.yaml) when it names only
              workspace_* relations. Either way every routed file is
              extracted. The rows answer without that file; data__routes
              names its state and code. A statement the workspace
              relations refuse (exit 2) still carries these findings.
              Also one MAP_FILE_NO_ROWS error per file that a map
              (resources.maps) the statement reaches could not turn
              into rows
  durationMs: Wall time of the run
  data.root:  The project the statement was asked about
  data.columns:
              The statement's result columns, in order -- present even when it
              selected no row
  data.population: 'derived' or 'store' -- whether the rows were built this run or
              read from the projection store. Reported because it cannot be
              inferred: a correct hit and a correct re-derivation produce
              identical rows
  data.populationSecs:
              What that population cost. The store's whole job is to make it
              cheap, so this is the number that says whether it did
  data.lensSecs:
              What evaluating the derived relations cost. Not part of
              populationSecs: a store hit does not make a lens cheaper
  data.lensesEvaluated:
              Which lenses that covers -- only those whose relations the
              statement names. An empty list is a statement that asked for
              none, not a lens that stopped running
  data.lensPopulation:
              'none', 'derived' or 'store' -- the same tell for a lens that
              populates its own lane (claude-context). 'none' when no evaluated
              lens populated anything
  data.maps:  For each map (resources.maps) the statement reaches, the files it
              read, and the files config chose whose kind its module does not
              take, by extension. Absent when it reaches none
  data.reduces:
              For each reduce (resources.reduces) the statement reaches, its
              state ('ran'), the rows it was given, the rows it gave and the
              seconds it took, loading its module included. Absent when it
              reaches none
  data.rows:  The selected rows, exactly as SQLite holds them -- a boolean as
              0/1, a date and a JSON column as text. Values are NOT decoded,
              because decoding needs a table spec and arbitrary SQL has none

${DERIVED_RELATIONS_HELP}

Path Argument:
  [path] says where to LOOK FOR the project -- root discovery walks up from
  it -- and never narrows the corpus. The projection is always the whole
  tracked tree, so \`vat resources query <sql> docs/\` answers about the same
  tree as \`vat resources query <sql>\` (root in the document names it); a
  WHERE clause on path is the only scope a statement has. This differs from
  scan and validate, whose [path] restricts the crawl. A path that does not
  exist, or is not a directory, is refused (exit 2).

Exit Codes:
  0 - The statement ran over a populated tree (whatever it selected)
  1 - The population was empty (RESOURCE_CHECK_BROKEN), or a routed data or ts
      file, or a file of a map the statement reaches, has no rows
      (DATA_FILE_NO_ROWS, TS_FILE_NO_ROWS, MAP_FILE_NO_ROWS; the answer is
      still published)
  2 - The statement was refused -- not a query, a second statement, a
      placeholder with no --param behind it, a name the projection lacks
      (USAGE_INVALID) -- a derived relation it reads could not be evaluated
      (that relation's own code; a refused WORKSPACE_* relation is
      RUN_INCOMPLETE when a rerun may answer, INPUT_UNREADABLE otherwise),
      a map it reaches cannot be used or is given no file, a reduce it
      reaches is wrong as written, or the module file of any map or reduce is
      not there (CONFIG_INVALID), a reduce it reaches failed over the rows of
      this run (INPUT_UNREADABLE) or ran out of time (RUN_INCOMPLETE),
      or [path] names no directory, or the
      crawl failed, or a --budget run was killed or died before it finished
      (RUN_INCOMPLETE)
  The code is derived from the document's status and summary, never chosen
  beside it.

Requirements:
  projectRoot: optional (falls back to cwd with a warning)
  config:      optional (uses defaults if absent)

Examples:
  $ vat resources query 'SELECT path FROM resource_realizations LIMIT 5'
  $ vat resources query --budget 30 'SELECT COUNT(*) AS n FROM blob_references'
  $ vat resources query 'SELECT COUNT(*) AS n FROM blobs'
  $ vat resources query 'SELECT * FROM blob_conditions'      # what was refused
  $ vat resources query 'SELECT rawRef FROM blob_references WHERE syntacticForm = ?' --param markdown-link
  $ vat resources query "SELECT pattern FROM claude_rule_patterns WHERE status = 'inert'"
`
    );

  resources
    .command('check [path]')
    .description('Run VAT\'s built-in checks and the project\'s declared SQL assertions over its resource projection')
    .option('--debug', DEBUG_HELP)
    .option(
      '--check <name>',
      'Run only this check, by its built-in name or its key in resources.checks (repeatable).'
      + ' It answers as in a full run; broken inputs it does not read are not reported',
      collectRepeated,
    )
    .addOption(baseOption())
    .option('-v, --verbose', 'Print warning and info findings on stderr too, not only the errors')
    .option(
      '--budget <seconds>',
      'Kill the run if it goes this long without completing a unit of work'
      + ' (default: 300; 0 removes the bound and can then hang forever)',
    )
    .addOption(supervisedByOption())
    .addOption(yamlOrJsonFormat())
    .action(checkCommand)
    .addHelpText(
      'after',
      `
Description:
  Runs every check: VAT's built-in checks, plus every assertion declared
  under \`resources.checks\` in vibe-agent-toolkit.config.yaml, against the
  same projection \`vat resources query\` reads -- and fails the run when any
  error-severity check is violated. --check <name> runs only that check,
  or each one named when given more than once, and evaluates only the
  lenses and relations their statements name.
  DATA_FILE_NO_ROWS, TS_FILE_NO_ROWS, MAP_FILE_NO_ROWS and the data and map
  routing warnings are then reported only for an instance or map they read, so a passing --check run does not
  say a full run passes.

  A query answers a question once. This runs the questions a project decided
  were worth asking every time.

Built-in checks (run with or without a config file):
${builtinCheckList()}

  Each later check covers the one before it. A rules file whose frontmatter
  VAT cannot read puts no glob in claude_rule_patterns, so the inert check
  cannot see its globs -- that is what the frontmatter check is for (the
  usual cause is an unquoted glob starting with * , a YAML alias). A rules
  file reached through a SYMLINK is realized at no path at all, so it has
  neither pattern rows nor a blob and both of those checks pass on it --
  that is what the link check is for.

  They are TypeScript predicates over the projection's rows, never SQL, so
  adding one never makes a query engine part of anybody's gate. Config only
  ADDS to this set or moves a severity in it -- a directory with no
  vibe-agent-toolkit.config.yaml runs exactly the same built-ins.

  Severity moves through the CODE, like any other code vat emits:

    resources:
      validation:
        severity:
          CLAUDE_RULE_GLOB_INERT: ignore   # or warning / error

  Not CUSTOM:<name> -- that space is for checks YOU declare, below.

  --check <name> takes a built-in name exactly as it takes a declared key.
  In data.checks each built-in entry carries \`builtin: true\`, so a rule vat
  supplied is distinguishable from one this project wrote.

Asking a built-in's question yourself:
  The facts are ordinary projection rows, so the built-in is the default
  REPORT and not the only way to ask. Copy one of these into resources.checks
  under a name of its own (a built-in's name is refused) and narrow it -- a
  WHERE clause, a different severity, your own message:

${builtinSqlTwins()}

  Note \`status = 'inert'\` and not \`status != 'matched'\`: 'unevaluated'
  means vat never ran the matcher for that one pattern (it exhausted the
  expansion budget; the rule's other patterns are still evaluated), and 'gitignored' means the glob covers ignored files vat never
  reads but Claude Code does. Neither status means the glob is dead.

${DERIVED_RELATIONS_HELP}

  A ratchet -- no file may grow past its recorded size -- needs no new
  mechanism. Carry the baseline inline and select what grew:

    sql: |
      WITH baseline(path, ceiling) AS (VALUES ('CLAUDE.md', 6200))
      SELECT r.path, b.bytes, baseline.ceiling
        FROM baseline
        JOIN resource_realizations r ON r.path = baseline.path
        JOIN blobs b ON b.contentKey = r.contentKey
       WHERE b.bytes > baseline.ceiling

Declaring a check:
  resources:
    checks:
      orphan-skills:
        description: Every SKILL.md must be referenced by a plugin
        sql: SELECT path FROM resource_realizations WHERE ...
        severity: error        # optional; error is the default

  The statement selects the VIOLATIONS -- zero rows is a pass. Each returned
  row becomes one finding, and its columns are that finding's evidence.

  Four column names are RESERVED, matched exactly (case-sensitive):
    path              anchors the finding to that file
    finding_severity  error | warning | info -- this row's severity; NULL
                      means the check's declared one
    finding_line      1-based line in that file; NULL omits it
    finding_column    1-based column in that line; needs a finding_line
  Any other value in a reserved column (finding_severity 'high' or 'Error',
  finding_line 0) FAILS the check as RESOURCE_CHECK_BROKEN rather than being
  guessed at. A column that differs only in case (Finding_Line) is a warning,
  and is evidence only.

  No projection table has a finding_* column, so SELECT * never sets one: a
  table's own severity, line or column is evidence. Alias on purpose to place
  a finding: SELECT r.path, b.line AS finding_line FROM ...

  Findings are ordinary validation issues with the code CUSTOM:<name>, so
  resources.validation.severity can downgrade or ignore one you inherited.

  Optional per check: examined: <SQL> -- a second statement returning ONE
  count of what the check ranged over: ${EXAMINED_ALLOWED}.
  Any other result is RESOURCE_CHECK_BROKEN.
  Zero violations over nothing reads exactly like zero over everything, so
  a check that declares examined publishes
  examined: N on its data.checks entry, and N = 0 FAILS the run as
  RESOURCE_CHECK_EXAMINED_NOTHING (error, not overridable; the check's own
  violations are still reported). allowEmpty: true declares zero legitimate:
  no finding, and every data.checks entry of that check carries
  allowEmpty: true, whatever it counted.
  allowEmpty without examined is refused at config load. An examined
  statement that fails is RESOURCE_CHECK_BROKEN. A check that reads a table
  of a map (resources.maps), itself or through a reduce
  (resources.reduces), and declares none gets the count of files its
  maps read. Otherwise examined is OPTIONAL: a
  check without it can pass over an empty population. Declare it; a
  consumer can require it on every data.checks entry.

  Optional per check: with: <CTE definitions> -- written without the WITH
  keyword (name [(columns)] AS [NOT] [MATERIALIZED] (SELECT ...), comma-
  separated, optionally led by RECURSIVE). VAT prepends them to sql AND to
  examined when the config loads, so the population both range over is
  written once. examined never sees a CTE that sql defines in its own WITH;
  with: is how the two share one. A statement with its own leading WITH is
  merged (with: definitions first) and the result is WITH RECURSIVE when
  either side is. A name defined both in with: and in the statement's own
  WITH, a with: that begins with WITH, holds anything but definitions, or
  ends inside an unclosed /* comment is refused as CONFIG_INVALID at with:.

    with: pkgs AS (SELECT * FROM workspace_packages WHERE workspaceRoot = 0)
    sql: SELECT path FROM pkgs WHERE ...
    examined: SELECT COUNT(*) FROM pkgs

  A check's SQL runs through the same surface as vat resources query, so
  the same rule applies: it must be a query, beginning SELECT, WITH or VALUES.
  A comment after the terminating semicolon is accepted.

A check that cannot run FAILS:
  A renamed column breaks a check's SQL. That is reported as an error naming
  the check and listing the columns the projection actually has -- never
  skipped, because a check that stopped running looks exactly like one that
  passed.

  That report carries the code RESOURCE_CHECK_BROKEN, and NO
  resources.validation.severity entry can silence it -- the config schema
  refuses it as a severity key. Downgrade or ignore the CHECK all you like;
  you cannot downgrade the news that it stopped checking.

Checks run over the TRACKED TREE, not your configured resource set:
  resources.include and resources.exclude scope vat resources scan and vat
  resources validate. They do NOT scope the projection, so they do not scope
  a check. .gitignore IS honoured -- nothing under node_modules reaches it --
  but a path you excluded in config is still in the corpus and a check will
  fire on it.

  Measured on one adopter: scan reported 1,473 files while the same tree's
  projection held 11,685 members, 142 of them under a config-excluded archive
  directory. A correct "every ADR carries frontmatter" check produced a real
  false finding on a frozen historical file nobody intends to fix.

  Narrow the check itself -- a WHERE clause is the only scope it has. The
  [path] argument does not narrow it either: it says where to LOOK FOR the
  project (root discovery walks up from it), and a path that does not exist
  or is not a directory is refused at exit 2 rather than resolved to
  whatever project the current directory is in.

    sql: |
      SELECT path FROM resource_realizations
       WHERE path LIKE 'docs/architecture/adrs/%'
         AND path NOT LIKE 'docs/architecture/adrs/archive/%'

A check with NOTHING TO RUN OVER fails the same way:
  Zero findings is the pass condition, so a run whose projection enumerated no
  members passed every check while asserting nothing. If checks ran and
  \`examined\` is 0, that is reported as RESOURCE_CHECK_BROKEN at error and the
  run fails. Usual causes: a broad .gitignore pattern, a shallow or
  sparse CI checkout, or a root that resolved somewhere other than intended.

A run with NO CHECKS AT ALL fails too:
  \`data.checksRun: 0\` is RESOURCE_CHECK_BROKEN at error and exit 1, for the
  same reason: a gate that checked nothing produces the same document as a
  gate that was deleted.

  Declaring none of your own no longer reaches that state -- the built-ins
  above run regardless, so checksRun is never 0 for that reason. You get a
  stderr warning instead, and data.checks names exactly what did run. Reaching
  0 now means not even a built-in executed, which is a bug in vat.

A run that HANGS is killed and reported, not waited on:
  A check's SQL is adopter-authored and unbounded -- an accidental cross join
  or a WITH RECURSIVE that never terminates runs forever, and nothing inside
  the process can stop it (the query is synchronous and holds the event loop).
  So the work runs in a child process and --budget <seconds> bounds it.

  The budget is time WITHOUT PROGRESS, not total runtime: the clock resets
  every time the run finishes a unit (the child's startup, the population,
  then each reduce the checks reach, then each check, then once more when
  the checks are done and the document is being built). So a large repository with many rules is never at risk
  while its rules keep finishing, and a slow boot on a loaded machine is not
  charged to the population. Default 300.

  That per-unit property holds for the CHECKS. It does NOT hold for the
  population, which reports progress only when it FINISHES -- so for that one
  unit the budget is a total bound, and a population slower than the budget is
  killed however healthily it is working. Two exceptions: it reports each file
  a map runs on, and, once a run finds its cache failed, or too full for the
  rows of data and TypeScript files, each file it computes. Most of
  it is one uninterruptible parse stage, so the default is set well above every
  tree anyone has measured rather than pretending to instrument it. Two MEASURED trees, for scale, and
  neither of them is yours: VAT's own repository is ~1.2s warm and 33-35s with
  a cold parse cache; a 9,992-file adopter tree is ~5s warm and 16.5s cold. On
  a tree much larger than that with a cold parse cache, raise the bound.

  A run that did not finish NEVER exits 0 and never looks like a pass. It is
  reported three different ways -- two interruptions, and a child whose own
  exit contradicts its report:

    Killed by the budget -- exit 1, status: findings, and a
    RESOURCE_CHECK_BROKEN finding naming the unit that was in flight (a named
    check, or the document being built) and the bound that was blown.

    Died -- the child ran out of memory materialising a result set (Node aborts
    with SIGABRT), or something outside killed it (a runner's OOM killer sends
    SIGKILL, a step timeout or a cancelled job sends SIGTERM), or it crashed in
    native code (SIGSEGV), or it could not be started at all. Once the
    population is in, also exit 1, status: findings, RESOURCE_CHECK_BROKEN --
    naming what ended it, with the remedy that ending actually earns, and
    saying plainly that raising --budget is not it.

    Contradicted -- the child wrote a complete report and then exited with a
    code that report does not derive. Neither is trusted, and the report is
    replaced: once the population is in, exit 1, status: findings,
    RESOURCE_CHECK_BROKEN saying so.

  Every way, the checks that COMPLETED keep their entry under checks (including
  rows), but their individual violations are NOT in issues -- the progress the
  child records is costs, not findings. Read that issue list as incomplete.

  Interrupted before the population finished -- killed, dead or contradicted
  during the child's startup or its population -- nothing was examined, so
  the command could not do its job: exit 2, status: error. The document is
  still published, with data.population, populationSecs, lensSecs and
  lensesEvaluated null, examined 0, and \`error\` naming the phase and what
  happened.


  --budget 0 removes the bound and runs everything in this process. Nothing
  will then stop a runaway statement. It has to be written exactly 0: an empty
  --budget, and any other value that PARSES to zero (1e-400 underflows, -0 is
  negative zero), are refused rather than read as 0 -- an unset shell variable
  must not silently remove the bound.
  Ctrl-C still works at a keyboard. Under --budget 0 this process runs the
  SQL and installs no signal handler -- a process blocked in synchronous
  SQLite survives SIGINT once a handler exists. Supervised, the child runs
  the SQL in the terminal's process group and installs no handler either, so
  a terminal's Ctrl-C ends it directly; the supervising process handles the
  terminating signals while it supervises, only to SIGKILL the child and
  then end of the same signal.

${SUPERVISION_SIGNAL_CONTRACT}

Output:
  The document goes to stdout. stderr carries each finding for a reader as
  "  location:line: severity: message [code]", indented two spaces, and its
  fix, when it has one, on the next line as "    Fix: ...": every error,
  errors first, and the warning and info ones only with --verbose.

Output Fields (the shared report envelope; schema: packages/cli/schemas/resources-check.json):
  status:    ok | findings | error -- a literal statement about \`findings\`.
             An interrupted run is \`findings\` (its RESOURCE_CHECK_BROKEN is
             one); \`error\` is a run that produced no document -- exit 2
  examined:  How many members the projection enumerated -- the corpus the
             checks ran AGAINST, where data.checksRun is how many rules ran.
             Four checks over 8,000 files and four over 0 are otherwise the
             same document, and only one of them is a gate. It counts the
             TRACKED TREE and not your configured resource set, so it is
             legitimately far larger than scan's examined -- see above
  findings:  One row per violation ({code, severity, message, location?,
             line?, column?}). A finding one check produced (its violation,
             or a broken / examined-nothing refusal about it) also carries
             check: <name>; a declared check's violation carries evidence:
             the row's non-reserved columns as SQLite returned them (a BLOB
             as the message renders it), plus path when its text is no
             location (absolute, climbing, empty): that finding has no
             location. A path that is not text breaks the check. Rows it could not read carry reason: {column, value,
             row, allowed}; an examined statement that returned no count,
             {statement, rows, columns?, value?, allowed}; a statement over
             a derived relation that refused, {refusal: <that code>}. A
             whole-run finding has no check
  summary:   {errors, warnings, info} over findings; exit 1 iff errors > 0
  durationMs: wall time of the whole run
  data.checksRun:
             How many checks ran. Read it: no findings from four checks and no
             findings from NO checks are otherwise the same document
  data.checks:
             What each check COST -- {name, durationSecs, rows} per check, or
             {name, durationSecs, broken} for one whose statement threw, plus
             \`builtin: true\` on the ones vat supplied (absent, never false, on
             a rule you declared), and examined (+ allowEmpty) on a check that
             declares examined, once that statement completed, or that reads a
             map and declares none (then with examinedByMaps: true) -- absent,
             never 0, otherwise -- and examinedNothing: true exactly when that check
             earned RESOURCE_CHECK_EXAMINED_NOTHING, and nearMisses: the
             columns that nearly name a reserved one (case and _ aside,
             or a bare severity, line or column; the stderr
             warning's, absent when none). rows is what the check SELECTED, and it is
             a memory signal: rows are fully materialised. It is not a finding
             count -- a severity override of 'ignore' drops findings the check
             still selected, so sum(rows) and summary legitimately disagree
  data.populationSecs, data.lensSecs, data.population, data.root:
             What the shared population cost, and where it came from. NOT
             charged to any check: every check's durationSecs is its own
             statement and nothing else, so populationSecs + lensSecs + the
             secs of each entry in data.reduces are the terms that reconcile
             them against durationMs. Null (all of them,
             with lensesEvaluated) only on a run interrupted before its
             population completed
  data.lensesEvaluated:
             Which lenses lensSecs covers -- those whose relations some check
             the run runs names. Empty means no check read a derived relation
  data.lensPopulation:
             'none', 'derived' or 'store' -- where a populating lens's own rows
             came from; 'none' when no evaluated lens populated anything. Null
             as data.population is
  data.maps: Per map the checks read: the files it read, and those config chose
             whose kind its module does not take, by extension
  data.reduces:
             Per reduce the checks reach: its state ('ran'), the rows it was
             given, the rows it gave and the seconds it took, loading its
             module included. One that failed is in no entry: each check that
             reaches it says why

Exit Codes:
  0 - No error-severity findings
  1 - At least one (a violation, a broken check, an empty corpus, a check
      whose declared examined statement counted 0, a file a map the checks
      read has no rows for, a routed data file with
      no rows (every one when any check the run runs names a data__*
      relation; only the files the workspace step reads when those checks
      name only workspace_* relations; under --check, the named
      checks decide), no check having run at all, or a run killed by --budget,
      DEAD, or contradicted by its own exit once its population was in)
  2 - System error, an unknown --check name, a [path] that names no directory,
      an unusable --budget (an empty one, or one that means zero without being
      written 0), or a run killed, dead or contradicted before its population
      completed
  The code is derived from the document's status and summary, never chosen
  beside it: status error is 2, error-severity findings are 1.

Examples:
  $ vat resources check
  $ vat resources check --check claude-rule-glob-inert   # one built-in
  $ vat resources check --check one --check another      # two, in one run
  $ vat resources check --budget 60
`
    );

  resources
    .command('validate [path]')
    .description('Validate markdown resources (link integrity, anchors)')
    .option('--debug', DEBUG_HELP)
    .option('-v, --verbose', 'Print warning and info findings on stderr too, and publish a data.files row per resource')
    .option('--frontmatter-schema <path>', 'Validate frontmatter against JSON Schema file (.json or .yaml)')
    .addOption(
      new Option('--validation-mode <mode>', 'Validation mode for --frontmatter-schema: strict (default) or permissive')
        .choices(['strict', 'permissive'])
        .default('strict'),
    )
    .addOption(formatOption(OUTPUT_YAML, OUTPUT_JSON, OUTPUT_TEXT))
    .option('--collection <id>', 'Filter by collection ID')
    .option('--check-external-urls', 'Validate external URLs (default: false, slow operation)')
    .option('--check-html-anchors', 'Strictly validate HTML fragment anchors against element ids (default: false; HTML fragments are often runtime-defined by JS)')
    .option('--no-cache', 'Disable every disk cache for this run: the parse cache and the external URL cache (parses every file and checks every URL again; the stored URL answers are replaced or removed)')
    .option('--no-check-frontmatter-links', 'Skip frontmatter URI-reference link validation across all collections (default: enabled)')
    .action(lazyAction('resources validate', null, {
      file: 'commands/resources/validate.js',
      name: 'validateCommand',
      load: async () => (await import('./validate.js')).validateCommand,
    }))
    .addHelpText(
      'after',
      `
Description:
  Validates links and anchors in markdown files, frontmatter against a
  collection's frontmatterSchema, and each data file a collection's
  dataSchema claims against that schema.

Path Argument Behavior:

  WITH path argument (e.g., "vat resources validate docs/"):
    • Scans all *.md files recursively under the specified directory
    • The path REPLACES the config's resources.include patterns...
    • ...but resources.exclude STILL APPLIES, so a path run never scans
      build output, vendored trees, or test fixtures the project excluded
    • Use for: Quick validation of a specific directory tree

  WITHOUT path argument (e.g., "vat resources validate"):
    • Uses vibe-agent-toolkit.config.yaml to determine files to scan
    • Applies include AND exclude patterns from config
    • SHOWS collection statistics and per-collection validation rules
    • Validates frontmatter and claimed data files against collection-specific
      schemas (frontmatterSchema, dataSchema; if configured)
    • Use for: Full project validation with collection-aware rules

  Collections apply in both modes — membership is decided per file against the
  collection's own patterns, so a path run still gets collection-specific
  schemas for whatever it scanned.

Filtering:
  --collection <id>: Only validate files in specified collection
                     (requires config mode - no path argument). It scopes the
                     whole report -- findings, examined and so the exit code --
                     to that collection's files. A finding at a path that is no
                     resource (a file the collection matched and could not read)
                     stays in it. A name resources.collections does not declare
                     is refused (USAGE_INVALID, exit 2)

Output Formats:
  --format yaml (default)
    The shared report envelope on stdout (schema:
    packages/cli/schemas/resources-validate.json).

  --format json
    The same document as JSON.

  --format text
    One line per finding on stdout, location:line: severity: message [code],
    then a status line with the counts and the number of resources examined.

  Under yaml and json, stderr carries the same lines for a reader: every error
  finding, errors first, and the warning and info ones only with --verbose.

Output Fields (the shared report envelope):
  status:     ok | findings | error -- ok when nothing was found, findings when
              anything was (at any severity), error when the run could not
              finish (exit 2, with error.code saying which refusal)
  examined:   Resources validated
  findings:   Every finding, flat -- {code, severity, message, location, line?,
              link?, fix?, reference?}; location is relative to data.root
  summary:    {errors, warnings, info} over findings; exit 1 iff errors > 0
  durationMs: Wall time of the run
  data.root:  The project root, the one base every location and path is
              relative to
  data.collections:
              Per configured collection: resourceCount, hasSchema,
              validationMode?, filesWithErrors, and summary over the findings
              in its files; {} when the project configures none
  data.population:
              'store' or 'derived' -- whether the membership was served from
              the projection store or derived this run (derived too under
              VAT_PROJECTION_STORE=0, which skips only the store)

  examined: 0 is never a pass. A run that validated no resource (a
  declared --collection that matched no file, a path with no markdown, an enumeration
  emptied by exclude or a sparse checkout) carries RESOURCE_CHECK_BROKEN at
  error and exits 1 — the document is not a verdict, and the code is not
  overridable. The same finding line goes to stderr, or under --format text
  is a line of the stdout document instead.

Verbosity:
  -v, --verbose
    Adds data.files: one {path, status, summary} row per resource validated,
    the clean ones included, and prints warning and info findings on stderr
    beside the errors. Every envelope field is identical in both modes.

Validation Checks:
  - Internal file links (relative paths)
  - Anchor links within files (#heading)
  - Cross-file anchor links (file.md#heading)
  - External URLs (only with --check-external-urls flag)

External URL Validation:
  By default, external URLs are NOT validated (for speed).
  Use --check-external-urls to enable HTTP checking of external links.
  External-URL findings (EXTERNAL_URL_DEAD/TIMEOUT/ERROR) are configurable
  warnings — they do NOT fail the build by default. Promote them to errors
  or silence them via resources.validation.severity in your config.
  Answers are kept for 24 hours, working and dead links alike, in the system
  temp directory, for all projects. Answers that may soon change (a timeout,
  a 401, a 429, most 5xx) are not kept. --no-cache asks every link again:
  the new answer replaces the stored one, or removes it when it is not kept.

Caching:
  Two disk caches: parse results (keyed by file content, so a changed file is
  never served stale) under the cache root (VAT_CACHE_DIR, else
  <tmpdir>/.vat-cache), and external-URL checks under <tmpdir>/.vat-link-cache.
  --no-cache reads NEITHER in this run — it is not external-URL-specific. It
  still updates the stored answers of external-URL checks.
  'vat cache clear' deletes them.

HTML Fragment Anchor Validation:
  By default, HTML fragment anchors (#id) are NOT validated against the
  target file's element ids — HTML fragments are frequently defined at
  runtime by JS (hash routers, hash query-params), so a static miss is not
  proof of breakage. Use --check-html-anchors to strict-check fully-static
  HTML against literal id/name attributes. Markdown anchor checking is
  unaffected — heading slugs are statically authoritative and always checked.

Frontmatter Validation:
  --frontmatter-schema <path>
    Validate frontmatter against JSON Schema file.

    Behavior:
      - Files without frontmatter: OK (unless schema requires fields)
      - Extra fields: OK by default (unless schema sets additionalProperties: false)
      - YAML syntax errors: Always reported

    Common pattern: Define minimum required fields, allow extras.

    Example schema:
      {
        "type": "object",
        "required": ["title", "description"],
        "properties": {
          "title": { "type": "string" },
          "description": { "type": "string" },
          "category": { "enum": ["guide", "reference", "tutorial"] }
        }
      }

  --validation-mode <mode>
    Validation mode for the --frontmatter-schema schema (default: strict).
    A collection's validation.mode in config sets its own, defaulting to permissive.

    Modes:
      - strict: Enforce schema exactly (respect additionalProperties: false)
      - permissive: Allow extra fields (schema layering use case)

    Use permissive mode when:
      - Multiple schemas validate the same frontmatter
      - Schemas define different sets of fields
      - Extra fields should not cause validation failures

Exit Codes:
  0 - No error-severity finding (warnings and info never fail it)
  1 - At least one error-severity finding, or nothing validated
      (RESOURCE_CHECK_BROKEN)
  2 - The run could not finish: [path] or --frontmatter-schema names nothing
      (USAGE_INVALID), an input the OS will not read (INPUT_UNREADABLE), or an
      unusable config (CONFIG_INVALID). Also invalid usage rejected before the
      verb runs -- an unknown option, or a --format or --validation-mode value
      outside its choices: Commander's message on stderr, no document
  The code is derived from the document's status and summary, never chosen
  beside it.

Requirements:
  projectRoot: optional (falls back to cwd with a warning)
  config:      optional (uses defaults if absent)

  See docs/concepts/roots-and-config.md for terminology.

Examples:

  Mode 1: Quick directory scan (no collections)
  $ vat resources validate docs/
    Validates all *.md in docs/ recursively
    Ignores config file, no collection stats

  Mode 2: Project validation with collections
  $ vat resources validate
    Uses vibe-agent-toolkit.config.yaml
    Shows collection stats and applies collection-specific validation

  Filter by collection
  $ vat resources validate --collection guides
    Only validates files in the guides collection
    Requires config mode (no path argument)

  With frontmatter schema (Mode 1)
  $ vat resources validate docs/ --frontmatter-schema schema.json
    Validates docs/ with single schema for all files

  With external URL validation
  $ vat resources validate docs/ --check-external-urls
    Validates all links including HTTP checks of external URLs

  Note: For collection-specific schemas, use Mode 2 (no path argument)
        and configure schemas per collection in config file
`
    );

  return resources;
}

export { showResourcesVerboseHelp } from './help.js';
