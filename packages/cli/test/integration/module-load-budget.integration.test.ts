/**
 * What a `vat` invocation is allowed to LOAD.
 *
 * The startup work this pins is invisible to every other kind of test: the CLI
 * behaves identically whether or not it loaded the markdown toolchain first, so
 * a careless module-scope `import` re-adds ~2 seconds with every existing test
 * still green. That is not hypothetical — it is exactly what happened. The
 * parser deferral inside `parse-cache.ts` bought nothing at all for a while,
 * because `resources/index.ts` value-exported `parseMarkdown`, and nothing
 * noticed until someone measured by hand.
 *
 * ## Why module loads and not elapsed time
 *
 * A timing assertion is the obvious alternative and the wrong one: it is
 * flaky on shared CI, it needs a threshold nobody can justify, and it fails for
 * reasons that have nothing to do with the property. "Was this module loaded?"
 * is a fact, and it is the fact the optimisation is actually about.
 *
 * ## How
 *
 * `NODE_V8_COVERAGE=<dir>` makes Node write one JSON file per process listing
 * every script it loaded, by URL. Spawn the real built CLI, read the list, and
 * assert what is in it.
 *
 * ## Reading a failure
 *
 * A failure here is not "the test is broken" — it means an import was added
 * that every `vat` invocation now pays for. Find it with the reported URL and
 * either defer it behind `await import(...)` at its use site, or make the
 * export a lazy wrapper (see `parseMarkdown` in `resources/src/index.ts`).
 *
 * The warm-scan case is the one that fails for a second reason: an `await
 * loadParser(...)` hoisted above a per-document loop, to keep a broken install
 * from being blamed on documents. That is a real problem with a different fix —
 * rethrow `ParserUnavailableError` from the catch (`isParserUnavailable`) — and
 * hoisting it has already cost this saving twice.
 */


import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_PARSE_LIMITS } from '@vibe-agent-toolkit/resources';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';

import { DATA_CONFIG } from '../helpers/data-rows.js';
import { loadedScripts as loadedScriptsOf } from '../helpers/loaded-scripts.js';
import { TS_RESOLVE_FILES } from '../helpers/ts-resolve-rows.js';
import { writeTsCorpus } from '../helpers/ts-rows.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const binPath = safePath.resolve(__dirname, '../../dist/bin.js');
const wrapperPath = safePath.resolve(__dirname, '../../dist/bin/vat.js');
const repoRoot = safePath.resolve(__dirname, '../../../..');
const umbrellaWrapperPath = safePath.join(repoRoot, 'packages/vibe-agent-toolkit/bin/vat');
/** The built loader of VAT's vendored TypeScript, the only route by which shipped code reaches it. */
const vendoredTypeScriptLoader = safePath.resolve(__dirname, '../../../resources/dist/vendored-typescript.js');
/** The npm `typescript` this workspace installs (a dev dependency), for the positive control of {@link NPM_TYPESCRIPT_NEEDLE}. */
const npmTypeScript = createRequire(import.meta.url).resolve('typescript');

/**
 * The markdown toolchain, and the module that drags it in.
 *
 * `parse5` is deliberately NOT here, and its absence is a statement of fact
 * rather than an oversight: `html-transform.ts` imports `html-link-parser.js`
 * statically for `rewriteHtmlLinks`, which is synchronous and so cannot become
 * a lazy wrapper without changing its signature. parse5 therefore still loads
 * eagerly — ~38ms, against remark's ~730ms. Adding it to this list would fail
 * immediately; making it pass needs `rewriteHtmlLinks` to go async first.
 */
const PARSER_NEEDLES = ['remark-parse', 'resources/dist/link-parser.js'] as const;

/**
 * One module per command, reachable ONLY through that command's loader.
 *
 * These are what makes the per-command dispatch observable: nothing else in the
 * CLI imports them, so "did `commands/audit.js` load?" answers "did the loader
 * table get walked, or was one entry called?" and nothing else. Each is a file
 * that exists on disk today — `commands/audit.js` is a sibling of the
 * `commands/audit/` DIRECTORY, and the `.js` in the needle is what keeps the two
 * apart.
 *
 * A wrong needle here would make every "is absent" assertion below pass
 * vacuously, which is why the root-`--help` case asserts these same strings are
 * PRESENT. Get one wrong and that case goes red rather than the others going
 * quietly green.
 */
/**
 * The scan every parsing case here runs, from {@link scanCorpus} as its cwd.
 *
 * One constant because three cases must scan the SAME tree: the cold/warm pair
 * below is only evidence if both runs did identical work, and the `VAT_CACHE=0`
 * control is only a control for them if it parses the same documents.
 *
 * The corpus is two linked documents in a private temp dir, never a directory of
 * this repo. What loads is the property here, and two documents load the parser
 * exactly as two hundred do. A repo directory cost a whole-repo crawl and parse per
 * run: 77 s for one cold scan on a loaded CI runner, past the 60 s test timeout.
 */
const SCAN_ARGS = ['resources', 'scan', '.'] as const;

/** The private corpus {@link SCAN_ARGS} scans; created once for the file. */
let scanCorpus = '';

beforeAll(() => {
  scanCorpus = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-modload-corpus-'));
  writeFileSync(safePath.join(scanCorpus, 'one.md'), '# One\n\nSee [two](two.md).\n');
  writeFileSync(safePath.join(scanCorpus, 'two.md'), '# Two\n\nBack to [one](one.md).\n');
});

afterAll(() => {
  rmSync(scanCorpus, { recursive: true, force: true });
});

/**
 * The resources barrel — the module the parser hides BEHIND.
 *
 * Asserted absent for `--version` and present everywhere the parser's absence is
 * the claim: "the barrel loaded and the parser did not" is the whole property,
 * and without the first half it is satisfied by a run that loaded nothing.
 */
const BARREL_NEEDLE = 'resources/dist/index.js';

const COMMAND_NEEDLES = {
  audit: 'cli/dist/commands/audit.js',
  inventory: 'cli/dist/commands/inventory.js',
  rag: 'cli/dist/commands/rag/index.js',
} as const;

/**
 * Run the CLI and report every script URL Node loaded, across every process it started.
 *
 * @param args - Arguments to pass to the CLI
 * @param extraEnv - Environment overrides for the spawned process
 * @param cwd - Where the CLI runs: the repo, or {@link scanCorpus} for {@link SCAN_ARGS}
 * @returns The loaded script URLs, and the process result
 */
function loadedScripts(
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>>,
  cwd: string,
): { urls: readonly string[]; status: number | null } {
  const { urls, mainThreadUrls, status } = loadedScriptsOf(binPath, args, extraEnv, cwd);
  expectTypeScriptUnloaded(urls, mainThreadUrls);
  return { urls, status };
}

/**
 * VAT's vendored TypeScript.
 *
 * TypeScript loads only through `resources/src/vendored-typescript.ts`, and only for a relation
 * that needs it (module resolution on the main thread; a `ts` or tsconfig parse in a worker). Its
 * one caller today is the tsconfig parse job, in a parse worker, for a run naming a `tsconfig_*`
 * relation. Every run in this file through {@link loadedScripts} names none, so it must load it
 * nowhere; the `tsconfig_*` case below narrows that to the main thread, with its own positive
 * control (the worker that does load it).
 */
const VENDORED_TYPESCRIPT_NEEDLE = 'resources/dist/vendor/typescript.cjs';

/**
 * The npm `typescript` — the project's own, or the workspace's — which VAT never loads: its one
 * TypeScript is the vendored copy, so any run reaching this file has a second load path. Matched by
 * path ENDING so every install layout matches: `node_modules/typescript/lib/typescript.js`, and
 * bun's `node_modules/.bun/typescript@<v>/node_modules/typescript/lib/typescript.js`.
 */
const NPM_TYPESCRIPT_NEEDLE = '/typescript/lib/typescript.js';

/** Whether a loaded script URL ends with {@link NPM_TYPESCRIPT_NEEDLE}, compared forward-slashed. */
function isNpmTypeScript(url: string): boolean {
  return toForwardSlash(url).endsWith(NPM_TYPESCRIPT_NEEDLE);
}

/**
 * Assert no process or thread of the run loaded the vendored TypeScript, nor the npm one at all.
 * Applied to every run in this file.
 *
 * @param urls - What every process and thread of the run loaded
 * @param mainThreadUrls - What the spawned CLI's main thread loaded (for the positive control)
 */
function expectTypeScriptUnloaded(urls: readonly string[], mainThreadUrls: readonly string[]): void {
  // Positive control: the main thread's list is the CLI's own, not an empty or misread one.
  expect(mainThreadUrls.some(url => url.includes('cli/dist/bin.js'))).toBe(true);
  expect(urls.filter(url => url.includes(VENDORED_TYPESCRIPT_NEEDLE))).toEqual([]);
  expect(urls.filter(url => isNpmTypeScript(url))).toEqual([]);
}

/**
 * Run a throwaway ES module under plain `node` with `target` as its one argument, and report what
 * its main thread loaded: the positive control's way of making a REAL load for a needle to match.
 *
 * @param body - The module's source; it reads `target` from `process.argv[2]`
 * @param target - The absolute path the module loads
 * @returns What the probe's main thread loaded
 */
function probeMainThreadUrls(body: string, target: string): readonly string[] {
  const probeDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-modload-ts-'));
  try {
    const probe = safePath.join(probeDir, 'probe.mjs');
    writeFileSync(probe, "const { pathToFileURL } = await import('node:url');\n" + body);
    const { mainThreadUrls, status, stderr } = loadedScriptsOf(probe, [target], {}, probeDir);
    expect(status, stderr).toBe(0);
    return mainThreadUrls;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/**
 * Assert the markdown toolchain was NOT loaded.
 *
 * Shared by every case that pins an absence, so the needle list is applied one
 * way in one place. It deliberately asserts nothing about what WAS loaded:
 * every caller states its own positive control first, because an empty `urls`
 * would satisfy this function completely.
 *
 * @param urls - Every script URL the invocation loaded
 */
function expectParserAbsent(urls: readonly string[]): void {
  for (const needle of PARSER_NEEDLES) {
    expect(urls.filter(url => url.includes(needle))).toEqual([]);
  }
}

/**
 * Every `src/*.ts` under `packages/`, as absolute paths.
 *
 * Walks the packages directory rather than reading a hardcoded list: a list is
 * a second thing to keep in step with the tree, and the one failure mode that
 * matters here is a call appearing in a file nobody thought to enumerate.
 *
 * @returns Absolute paths of every TypeScript source file in every package
 */
function packageSourceFiles(): string[] {
  const packagesDir = safePath.join(repoRoot, 'packages');
  const files: string[] = [];
  for (const pkg of readdirSync(packagesDir)) {
    const srcDir = safePath.join(packagesDir, pkg, 'src');
    if (!existsSync(srcDir)) continue;
    for (const entry of readdirSync(srcDir, { recursive: true, encoding: 'utf-8' })) {
      if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
        files.push(safePath.join(srcDir, entry));
      }
    }
  }
  return files;
}

/**
 * Which package sources contain `needle` in CODE, reported repo-relative.
 *
 * Comment-only lines are dropped first: the call sites this pins carry long
 * comments explaining why they do NOT hoist a load, and several name the
 * function they are not calling. A scan that could not tell those apart from a
 * real call would fail on its own documentation.
 *
 * @param needle - The code fragment to look for
 * @returns Repo-relative paths, sorted, of every source file whose code has it
 */
function sourceFilesCalling(needle: string): string[] {
  const hits: string[] = [];
  for (const file of packageSourceFiles()) {
    const code = readFileSync(file, 'utf-8')
      .split('\n')
      .filter(line => {
        const trimmed = line.trimStart();
        return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
      })
      .join('\n');
    if (code.includes(needle)) hits.push(toForwardSlash(safePath.relative(repoRoot, file)));
  }
  return hits.sort((a, b) => a.localeCompare(b));
}

describe('module load budget (integration)', () => {
  it('`--version` loads neither the resources package nor the markdown parser', () => {
    const { urls, status } = loadedScripts(['--version'], {}, repoRoot);

    // Positive control FIRST. An unwritten or unparsed coverage file yields an
    // empty list, and every "is absent" assertion below would then pass by
    // absence — the failure mode this whole file exists to prevent elsewhere.
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some(url => url.includes('cli/dist/bin.js'))).toBe(true);
    expect(status).toBe(0);

    expectParserAbsent(urls);
    expect(urls.filter(url => url.includes(BARREL_NEEDLE))).toEqual([]);
  });

  it('a command that actually parses DOES load the parser, so the check can distinguish', () => {
    // The negative control for the assertions above: if `--version` passing
    // were an artifact of the needles never matching anything, this fails too.
    //
    // `VAT_CACHE=0` is load-bearing. With the cache warm every document is a
    // hit, nothing is parsed, and the parser is legitimately never imported —
    // which is the whole point of the deferral, and would make this control
    // pass for the wrong reason on a cold machine and fail on a warm one.
    const { urls } = loadedScripts(SCAN_ARGS, { VAT_CACHE: '0' }, scanCorpus);

    expect(urls.length).toBeGreaterThan(0);
    for (const needle of PARSER_NEEDLES) {
      expect(urls.some(url => url.includes(needle))).toBe(true);
    }
  });

  it('a SECOND scan of the same corpus loads no parser at all', () => {
    // THE case this file was missing, and the whole reason a regression shipped:
    // the properties above are all about invocations that parse nothing, and the
    // warm-run claim — "every document is a cache hit, so the parser is never
    // imported" — was stated in the prose of the case below and tested nowhere.
    // Two hoists of `loadParser` above the parse cache's hit-path return have
    // since made a fully warm scan load the parser again with every existing
    // test still green. Measured when this case was written: 1,235 scripts cold
    // against 1,049 warm, and ~1.0s of wall clock on a 184-document corpus.
    //
    // A PRIVATE temp dir, so the cache state under test belongs to this test.
    // `os.tmpdir()` reads TMPDIR on POSIX and TEMP/TMP on Windows, and VAT's
    // cache root is `<tmpdir>/.vat-cache` — so setting all three makes the first
    // run genuinely cold no matter what else has run on this machine, and leaves
    // the shared cache untouched. Without it the "cold" run below could be a
    // warm one, and its positive control would be the thing that failed.
    const cacheHome = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-warmscan-'));
    const privateTmp = { TMPDIR: cacheHome, TEMP: cacheHome, TMP: cacheHome };
    try {
      const cold = loadedScripts(SCAN_ARGS, privateTmp, scanCorpus);

      // Positive control, and it is doing two jobs: the run has to have
      // succeeded AND to have actually parsed, or "warm" below means nothing —
      // an empty cache directory and a fully warm one both produce zero parses
      // if the scan itself did no work.
      expect(cold.status).toBe(0);
      expect(cold.urls.length).toBeGreaterThan(0);
      for (const needle of PARSER_NEEDLES) {
        expect(cold.urls.some(url => url.includes(needle))).toBe(true);
      }

      const warm = loadedScripts(SCAN_ARGS, privateTmp, scanCorpus);

      // The second positive control: the warm run did the same work — same
      // command, same corpus, exit 0, the resources barrel loaded — so the
      // absence below is the parser being skipped and not the scan being skipped.
      expect(warm.status).toBe(0);
      expect(warm.urls.length).toBeGreaterThan(0);
      expect(warm.urls.some(url => url.includes(BARREL_NEEDLE))).toBe(true);

      expectParserAbsent(warm.urls);
    } finally {
      rmSync(cacheHome, { recursive: true, force: true });
    }
  });

  it('a command that DOES load the resources barrel still does not load the parser', () => {
    // The property `resources/src/index.ts` is actually about, pinned here for
    // the first time. Its ⚠️ block names THIS FILE as what fails if
    // `parseMarkdown` goes back to a plain value re-export — and that was false:
    // the `--version` cases never load `resources/dist/index.js` at all, so what
    // the barrel statically imports cannot affect them either way. Only an
    // invocation that loads the barrel can see the difference.
    //
    // `resources --help` is the cheapest such invocation. Commander renders the
    // subcommand list and parses no document, so unlike the case above no
    // `VAT_CACHE` setting is needed — there is no cache state that could decide
    // whether the parser loads.
    const { urls, status } = loadedScripts(['resources', '--help'], {}, repoRoot);

    // Positive control FIRST, and here it carries the whole case: assert the
    // barrel WAS loaded before asserting the parser behind it was not.
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some(url => url.includes(BARREL_NEEDLE))).toBe(true);
    expect(status).toBe(0);

    expectParserAbsent(urls);
  });

  it('a validate that checks no external link loads no TLS: Node loads its root certificates with it', () => {
    // A built-in is in no coverage file, so each thread says whether it loaded one. The probe reaches
    // the checks child and every parse worker too, through `NODE_OPTIONS`. A process says on exit; a
    // parse worker is ended without one, so it says before each answer it posts.
    const dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-modload-tls-'));
    try {
      const said = mkdtempSync(safePath.join(dir, 'said-'));
      const project = writeCorpus(safePath.join(dir, 'project'), {
        'vibe-agent-toolkit.config.yaml': 'resources:\n  collections:\n    docs:\n      include: ["**/*.md"]\n',
        'one.md': '# One\n\nSee [a site](https://example.com/) and [two](two.md).\n',
        'two.md': '# Two\n',
      });
      const probe = safePath.join(dir, 'probe.mjs');
      writeFileSync(probe, [
        "import { writeFileSync } from 'node:fs';",
        "import { isMainThread, parentPort, threadId } from 'node:worker_threads';",
        `const say = () => writeFileSync(\`${said}/\${process.pid}-\${threadId}\`, \`\${isMainThread ? 'process' : 'worker'} \${process.moduleLoadList.includes('NativeModule tls')}\`);`,
        "if (isMainThread) process.on('exit', say);",
        "else { const post = parentPort.postMessage; parentPort.postMessage = function (...args) { say(); return post.apply(this, args); }; }",
      ].join('\n'));
      const ran = (args: readonly string[]): { status: number | null; loadedTls: string[] } => {
        const { status } = spawnSync(NODE_EXECUTABLE, args, {
          cwd: project,
          env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(probe).href}`, VAT_CACHE_DIR: safePath.join(dir, 'cache'), VAT_PARSE_POOL_SIZE: '2' },
        });
        const files = readdirSync(said);
        const loadedTls = files.map((file) => readFileSync(safePath.join(said, file), 'utf-8'));
        for (const file of files) rmSync(safePath.join(said, file));
        return { status, loadedTls };
      };
      expect(ran(['--input-type=module', '-e', "await import('node:https')"]), 'the probe sees a load').toEqual({ status: 0, loadedTls: ['process true'] });

      const { status, loadedTls } = ran([binPath, 'validate']);
      expect(status).toBe(0);
      expect(loadedTls.filter((one) => one.startsWith('process')).length, 'the run and its checks child both said').toBeGreaterThan(1);
      expect(new Set(loadedTls), 'and a parse worker, none having loaded it').toEqual(new Set(['process false', 'worker false']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a known verb loads ONLY its own command module', () => {
    // The headline claim of the per-command dispatch, and nothing pinned it
    // before this case: both `--version` cases short-circuit at `versionOnly`
    // BEFORE reaching the `Object.hasOwn(COMMAND_LOADERS, ...)` branch, so
    // replacing that whole branch with the load-everything loop left every other
    // case in this file green while the saving silently reverted.
    //
    // `inventory` is the subject because it is an ordinary table entry — not the
    // `doctor` special case — and `--help` exercises the dispatch without
    // running a scan.
    const { urls, status } = loadedScripts(['inventory', '--help'], {}, repoRoot);

    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some(url => url.includes(COMMAND_NEEDLES.inventory))).toBe(true);
    expect(status).toBe(0);

    // The other thirteen table entries must not have loaded. Two stand in for
    // the rest: one plain module, one whose loader pulls in a whole subtree.
    expect(urls.filter(url => url.includes(COMMAND_NEEDLES.audit))).toEqual([]);
    expect(urls.filter(url => url.includes(COMMAND_NEEDLES.rag))).toEqual([]);
  });

  it('root `--help` DOES load the whole tree, so the case above can distinguish', () => {
    // The negative control for the case above, and the guard on the needles
    // themselves. Root help has to list every command, so it registers all of
    // them; if `COMMAND_NEEDLES` ever names a path that no longer exists — a
    // renamed module, a command moved into a directory of its own — this case
    // goes red, rather than the absence assertions above passing because nothing
    // could ever have matched them.
    const { urls, status } = loadedScripts(['--help'], {}, repoRoot);

    expect(urls.length).toBeGreaterThan(0);
    expect(status).toBe(0);
    for (const needle of Object.values(COMMAND_NEEDLES)) {
      expect(urls.some(url => url.includes(needle))).toBe(true);
    }
  });

  it('nothing but the parse worker calls `loadParser`', () => {
    // The warm-scan case above can only see the lane it drives — the resource
    // registry. The regression it exists to catch appeared at FIVE call sites
    // across four packages at once, and the four others (blob derivation, skill
    // link traversal, the parse-fact oracle, rag indexing) are reached by
    // commands this suite does not run. So the same property is also pinned
    // structurally: the ONLY place allowed to ask for a parser is the parse
    // worker.
    //
    // A source scan rather than a behavioural one, deliberately. Driving four
    // more lanes would be four more slow spawns and would still miss the fifth
    // the day it is added, whereas "who may call this function" is decidable by
    // reading, and a new caller is exactly the diff that regressed twice.
    const callers = sourceFilesCalling('loadParser(');

    // Positive control FIRST, and it does two jobs: a walk that found nothing
    // (a moved `src/`, a broken glob) would otherwise report a clean tree, and
    // a needle that matches nothing would too.
    expect(callers.length).toBeGreaterThan(0);
    expect(callers).toEqual([
      // The parse pool's WORKER: the one caller. What this rule protects is a
      // WARM run paying ~730ms to load a parser for a parse that never happens.
      // A worker thread cannot do that, because it does not exist on a warm run:
      // a dispatcher builds its pool only past the parse cache's hit-path
      // return, so a thread exists only where a document is already being
      // parsed. And it is a DIFFERENT THREAD, so even were it eager it could not
      // add to the parent's startup. No in-process caller is admitted at all.
      'packages/resources/src/parse-worker.ts',
      // The definition site (`export function loadParser(`), not a call. It is
      // imported by the worker alone — the parser-import boundary test in
      // dev-tools holds that.
      'packages/resources/src/parser-loader.ts',
    ]);
  });

  it('the always-on cache-control registration stays off the heavy path', () => {
    // `registerCacheControl` runs on EVERY invocation before parsing. It lived
    // in `commands/cache/index.ts`, which imports `./clear.js` and the
    // resources package behind it — ~1.2s paid even by `--version`.
    const { urls } = loadedScripts(['--version'], {}, repoRoot);

    expect(urls.some(url => url.includes('cache/cache-control.js'))).toBe(true);
    expect(urls.filter(url => url.includes('cache/clear.js'))).toEqual([]);
  });

  it('a real load of the vendored TypeScript matches its needle, so the absence check can distinguish', () => {
    // The positive control for `expectTypeScriptUnloaded`: plain `node` imports the BUILT loader
    // and calls it, and the same coverage reader must see the same needle. A needle that matched no
    // real load would make every absence assertion in this file vacuous.
    const urls = probeMainThreadUrls(
      'const { loadVendoredTypeScript } = await import(pathToFileURL(process.argv[2]).href);\n' +
        'process.stdout.write((await loadVendoredTypeScript()).version);\n',
      vendoredTypeScriptLoader,
    );
    expect(urls.some(url => url.includes(VENDORED_TYPESCRIPT_NEEDLE))).toBe(true);
  });

  it('a real load of the npm typescript matches its needle, so the absence check can distinguish', () => {
    // The same control for `NPM_TYPESCRIPT_NEEDLE`, against this workspace's real install (bun's
    // `.bun/typescript@<v>/…` layout locally): the path-ending match must see it.
    const urls = probeMainThreadUrls(
      'const ts = await import(pathToFileURL(process.argv[2]).href);\n' +
        'process.stdout.write(ts.default.version);\n',
      npmTypeScript,
    );
    expect(urls.some(url => isNpmTypeScript(url))).toBe(true);
  });
});

/**
 * A committed tree in its own scratch directory, with a private temp and cache, so each case's
 * cold run is cold.
 *
 * @param prefix - The scratch directory's prefix
 * @param files - The tree's files, committed
 * @returns The scratch directory (the caller removes it), the tree, and the run's environment
 */
function committedTree(prefix: string, files: Readonly<Record<string, string>>): { scratch: string; tree: string; env: Record<string, string> } {
  const scratch = mkdtempSync(safePath.join(normalizedTmpdir(), prefix));
  const tree = writeCorpus(safePath.join(scratch, 'tree'), files);
  commitTestFixture(tree);
  const tmp = safePath.join(scratch, 'tmp');
  writeCorpus(tmp, { '.keep': '' });
  return { scratch, tree, env: { TMPDIR: tmp, TEMP: tmp, TMP: tmp, VAT_CACHE_DIR: safePath.join(scratch, 'cache') } };
}

/**
 * A config nested to the data instance's accepted `outputDepth` (read from `DEFAULT_PARSE_LIMITS`,
 * never a literal) as nested objects, and the same as nested arrays: TypeScript's JSON reader
 * recurses, so its parse must run in a parse worker, at the worker's stack.
 */
function deepConfig(wrap: (inner: unknown) => unknown): string {
  let nested: unknown = 'x';
  for (let level = 0; level < DEFAULT_PARSE_LIMITS.outputDepth - 1; level += 1) nested = wrap(nested);
  return JSON.stringify({ files: ['a.ts'], deep: nested });
}

const CONTRACT_PACKAGES = ['schema', 'utils'];
const RESOURCES_PACKAGES = ['resources', ...CONTRACT_PACKAGES];
const STORE_PACKAGES = ['projection-sqlite', ...RESOURCES_PACKAGES];
/** A package a command only touches, through a subpath: every file of it the command may load. */
const REPORT_SHAPES = { 'agent-skills': ['report-shapes.js', 'inventory/serialize.js', 'skill-test/friction-schema.js'] };

/** What a run loaded of each VAT package but the CLI's own: package name to its files under `dist/`. */
function packageFiles(urls: readonly string[]): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const url of urls) {
    const match = /\/packages\/(?<name>[^/]+)\/dist\/(?<file>[^?]+)/.exec(url)?.groups;
    if (match?.['name'] === undefined || match['file'] === undefined || match['name'] === 'cli') continue;
    files.set(match['name'], (files.get(match['name']) ?? new Set()).add(match['file']));
  }
  return files;
}

describe('module load budget: the VAT packages a command loads (integration)', () => {
  let fixture: ReturnType<typeof committedTree>;

  beforeAll(() => {
    fixture = committedTree('vat-modload-packages-', {
      'vibe-agent-toolkit.config.yaml': 'resources:\n  include:\n    - "**/*.md"\n',
      'README.md': '# One\n',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Use when testing which packages a command loads.\n---\n\n# Demo\n',
    });
  });

  afterAll(() => {
    rmSync(fixture.scratch, { recursive: true, force: true });
  });

  // Exact, both ways, over every built file loaded and not only a package's entry: a package more is
  // code the command does not use, one fewer is an expectation to shrink, and of a package it only
  // touches the files are pinned by name, so a subpath that starts to load the rest of it shows too.
  it.each([
    { args: ['--version'], packages: CONTRACT_PACKAGES, touches: {}, status: 0 },
    { args: ['resources', '--help'], packages: RESOURCES_PACKAGES, touches: REPORT_SHAPES, status: 0 },
    { args: ['resources', 'query', 'SELECT path FROM resource_realizations'], packages: STORE_PACKAGES, touches: REPORT_SHAPES, status: 0 },
    { args: ['resources', 'check', '--budget', '0'], packages: STORE_PACKAGES, touches: REPORT_SHAPES, status: 0 },
    { args: ['resources', 'scan'], packages: STORE_PACKAGES, touches: REPORT_SHAPES, status: 0 },
    // It judges the files a skill's packaging declares, so it reads skills.
    { args: ['resources', 'validate'], packages: ['agent-skills', ...STORE_PACKAGES], touches: {}, status: 0 },
    { args: ['audit', '.'], packages: ['agent-skills', 'claude-marketplace', 'discovery', ...RESOURCES_PACKAGES], touches: {}, status: 0 },
  ])('vat $args loads $packages', ({ args, packages, touches, status }) => {
    const run = loadedScriptsOf(binPath, args, fixture.env, fixture.tree);

    expect(run.status, run.stderr).toBe(status);
    const loaded = packageFiles(run.mainThreadUrls);
    const touched = new Map([...loaded].filter(([name]) => !packages.includes(name)));
    expect(touched).toEqual(new Map(Object.entries(touches).map(([name, files]) => [name, new Set(files)])));
    expect(new Set(loaded.keys())).toEqual(new Set([...packages, ...Object.keys(touches)]));
    // A package listed as used is used whole, not touched: its entry module loaded.
    expect(packages.filter((name) => loaded.get(name)?.has('index.js') !== true)).toEqual([]);
  });
});

/** The npm packages a run loaded, by name: the directory after the last `node_modules/` of each URL. */
function npmPackages(urls: readonly string[]): string[] {
  const names = urls.filter((url) => url.includes('/node_modules/')).map((url) => {
    const [first = '', second = ''] = toForwardSlash(url.split('/node_modules/').at(-1) ?? '').split('/');
    return first.startsWith('@') ? `${first}/${second}` : first;
  });
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

describe('module load budget: the `vat` wrapper, which runs before every command (integration)', () => {
  it.each([
    ['the cli', wrapperPath],
    ['the umbrella', umbrellaWrapperPath],
  ])('of %s loads the exit codes and the I/O module, and none of Zod, YAML or git', (_name, wrapper) => {
    const run = loadedScriptsOf(wrapper, ['--version'], {}, repoRoot);
    expect(run.status, run.stderr).toBe(0);

    // The CLI it starts is a process of its own, and loads the packages the wrapper must not: the pattern matches real ones.
    expect(run.processes).toHaveLength(2);
    expect(npmPackages(run.urls)).toEqual(expect.arrayContaining(['commander', 'yaml', 'zod']));

    expect(npmPackages(run.mainThreadUrls)).toEqual(['isexe', 'which']);
    const loaded = packageFiles(run.mainThreadUrls);
    expect([...loaded.keys()].sort((a, b) => a.localeCompare(b))).toEqual(['schema', 'utils']);
    expect([...(loaded.get('schema') ?? [])]).toEqual(['exit-code.js']);
  });
});

/** The parse worker's own module: present in the list of any isolate that is one, so it says whether a pool started. */
const PARSE_WORKER_NEEDLE = 'resources/dist/parse-worker.js';

describe('module load budget: a run naming only tsconfig_* relations (integration)', () => {
  it('parses a config nested to outputDepth in a parse worker cold, and a fully served warm run loads TypeScript nowhere and starts no parse worker', () => {
    const { scratch, tree, env } = committedTree('vat-modload-tsconfig-', {
      'vibe-agent-toolkit.config.yaml': 'resources:\n  include:\n    - "**/*.md"\n',
      'README.md': '# Deep\n',
      'package.json': `${JSON.stringify({ private: true, scripts: { build: 'tsc -p tsconfig.json && tsc -p tsconfig.arrays.json' } })}\n`,
      'tsconfig.json': deepConfig((inner) => ({ a: inner })),
      'tsconfig.arrays.json': deepConfig((inner) => [inner]),
      'a.ts': 'export const a = 1;\n',
    });
    try {
      const args = ['resources', 'query', '--format', 'json', 'SELECT config, path FROM tsconfig_files ORDER BY config'];
      for (const arm of ['cold', 'warm'] as const) {
        const run = loadedScriptsOf(binPath, args, env, tree);
        const document = JSON.parse(run.stdout) as { status: string; findings: unknown[]; data: { rows: unknown[]; population: string } };
        expect({ arm, status: document.status, findings: document.findings }, run.stderr).toEqual({ arm, status: 'ok', findings: [] });
        expect(document.data.rows).toEqual([{ config: 'tsconfig.arrays.json', path: 'a.ts' }, { config: 'tsconfig.json', path: 'a.ts' }]);
        expect(document.data.population, arm).toBe(arm === 'cold' ? 'derived' : 'store');
        // Positive control: the main thread's list is the CLI's own.
        expect(run.mainThreadUrls.some(url => url.includes('cli/dist/bin.js')), arm).toBe(true);
        expect(run.urls.filter(url => isNpmTypeScript(url)), arm).toEqual([]);
        if (arm === 'cold') {
          // A worker of the cold run loaded the vendored file, so the needle matches a real load in this very run.
          // The main thread may load it too: the write scan that files the answers runs there.
          expect(run.urls.some(url => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'cold: the parse worker loads it').toBe(true);
        } else {
          // Every subject is served: nothing is parsed, so no TypeScript loads in any isolate and no pool starts.
          expect(run.urls.filter(url => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'warm: TypeScript loaded').toEqual([]);
          expect(run.urls.filter(url => url.includes(PARSE_WORKER_NEEDLE)), 'warm: a parse worker started').toEqual([]);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/** The statements of the `ts` arm: each names the relations of one case and nothing else. */
const TS_STATEMENTS = {
  routes: 'SELECT path, state FROM ts__routes ORDER BY path',
  imports: 'SELECT blob, ordinal, specifier FROM ts__imports ORDER BY blob, ordinal',
  derived: 'SELECT path, specifier FROM ts_imports ORDER BY path, ordinal',
  noTs: 'SELECT count(*) AS n FROM resource_realizations',
} as const;

/** Run one statement over the shared tree and cache; the document's rows are checked non-empty so the run did the work. */
function queryLoads(sql: string, tree: string, env: Readonly<Record<string, string>>): ReturnType<typeof loadedScriptsOf> {
  const run = loadedScriptsOf(binPath, ['resources', 'query', '--format', 'json', sql], env, tree);
  const document = JSON.parse(run.stdout) as { status: string; data: { rows: unknown[] } };
  expect({ status: document.status, rows: (document.data?.rows.length ?? 0) > 0 }, run.stdout + run.stderr).toEqual({ status: 'ok', rows: true });
  // Positive control: the main thread's list is the CLI's own, not an empty or misread one.
  expect(run.mainThreadUrls.some((url) => url.includes('cli/dist/bin.js'))).toBe(true);
  expect(run.urls.filter((url) => isNpmTypeScript(url))).toEqual([]);
  return run;
}


describe('module load budget: where the ts instance loads TypeScript (integration)', () => {
  let scratch = '';
  let tree = '';
  let env: Record<string, string> = {};

  beforeAll(() => {
    scratch = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-modload-ts-rows-'));
    tree = safePath.join(scratch, 'tree');
    writeTsCorpus(tree, { config: DATA_CONFIG });
    const tmp = safePath.join(scratch, 'tmp');
    writeCorpus(tmp, { '.keep': '' });
    env = { TMPDIR: tmp, TEMP: tmp, TMP: tmp, VAT_CACHE_DIR: safePath.join(scratch, 'cache') };
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('a cold run naming ts__imports loads TypeScript in a parse worker and never on the main thread; warm runs naming ts relations load it nowhere', () => {
    // The cold run is the positive control for every absence below: the same needles match a real
    // load in a real worker list, read here before it is relied on.
    const cold = queryLoads(TS_STATEMENTS.imports, tree, env);
    expect(cold.urls.some((url) => url.includes(PARSE_WORKER_NEEDLE)), 'a parse worker started').toBe(true);
    expect(cold.urls.some((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'the worker list holds the load').toBe(true);
    expect(cold.mainThreadUrls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE))).toEqual([]);
    expect(cold.mainThreadUrls.filter((url) => url.includes(PARSE_WORKER_NEEDLE))).toEqual([]);
    expect(cold.urls.filter((url) => url.includes(CLOSED_TYPESCRIPT_NEEDLE)), 'the second TypeScript, which maps alone need').toEqual([]);

    // The rows are now stored: each statement names only warm rows, so no worker and no load.
    for (const [name, sql] of Object.entries({ routes: TS_STATEMENTS.routes, imports: TS_STATEMENTS.imports, derived: TS_STATEMENTS.derived })) {
      const warm = queryLoads(sql, tree, env);
      expect(warm.urls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), `${name}: TypeScript loaded`).toEqual([]);
      expect(warm.urls.filter((url) => url.includes(PARSE_WORKER_NEEDLE)), `${name}: a parse worker started`).toEqual([]);
    }
  });

  it('a cold run naming no ts relation loads TypeScript nowhere, so extracts no ts rows', () => {
    // Its own cache, so the run is cold: a store holding every ts row set (the test above filled
    // the shared one) would serve a regression that demanded the ts instance without extracting.
    // A parse worker may start (markdown parses in one); only a ts extraction loads TypeScript
    // there, in any process, so no load is no extraction.
    const coldEnv = { ...env, VAT_CACHE_DIR: safePath.join(scratch, 'cache-no-ts') };
    const run = queryLoads(TS_STATEMENTS.noTs, tree, coldEnv);
    expect(run.urls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'TypeScript loaded').toEqual([]);
  });
});

/** The `ts` extractor's module: loaded only by a run that extracts `ts` rows, so its absence says a run was fully warm. */
const TS_EXTRACTOR_NEEDLE = 'resources/dist/projection/ts-extractor.js';

/** How many isolates of a run other than the CLI's main thread loaded a needle: a worker's load, told apart from the main thread's. */
function loadsOffMainThread(run: ReturnType<typeof loadedScriptsOf>, needle: string): number {
  return run.urls.filter((url) => url.includes(needle)).length - run.mainThreadUrls.filter((url) => url.includes(needle)).length;
}

describe('module load budget: where the resolved import graph loads TypeScript (integration)', () => {
  it('a fully served run naming ts_import_targets or tsconfig_* loads TypeScript nowhere and starts no parse worker; the cold run loads it', () => {
    const { scratch, tree, env } = committedTree('vat-modload-ts-resolve-', TS_RESOLVE_FILES);
    try {
      const resolved = 'SELECT config, path, ordinal, targetKind FROM ts_import_targets ORDER BY config, path, ordinal';

      // The cold run stores the ts rows, so the next is fully warm: no ts extraction is left to load TypeScript.
      const cold = queryLoads(resolved, tree, env);
      expect(loadsOffMainThread(cold, TS_EXTRACTOR_NEEDLE), 'the cold run extracts ts rows').toBeGreaterThan(0);
      const warm = queryLoads(resolved, tree, env);
      expect(warm.urls.filter((url) => url.includes(TS_EXTRACTOR_NEEDLE)), 'the warm run extracts nothing').toEqual([]);
      // Every subject is served: no isolate loads TypeScript, so no parse worker started either.
      expect(warm.urls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'the warm run loads TypeScript').toEqual([]);
      expect(warm.urls.filter((url) => url.includes(PARSE_WORKER_NEEDLE)), 'the warm run started a parse worker').toEqual([]);
      // Positive controls: the cold run, which parses and resolves, loaded it on the main thread and in a worker.
      expect(cold.mainThreadUrls.some((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'cold: the main thread loads it').toBe(true);
      expect(loadsOffMainThread(cold, VENDORED_TYPESCRIPT_NEEDLE), 'cold: the parse worker loads it').toBeGreaterThan(0);

      const tsconfigOnly = queryLoads('SELECT config, path FROM tsconfig_files ORDER BY config, path', tree, env);
      expect(tsconfigOnly.urls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'a served tsconfig_* run loads TypeScript').toEqual([]);
      expect(tsconfigOnly.urls.filter((url) => url.includes(PARSE_WORKER_NEEDLE)), 'a served tsconfig_* run started a parse worker').toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('a cold run naming no ts_* or tsconfig_* relation loads TypeScript nowhere, over a tree with both', () => {
    // Its own cache, so the run is cold: a store holding the answers would hide a run that demanded the steps.
    // A pool may start (the population parses markdown in one); only a graph step loads TypeScript, so no load is no step.
    const { scratch, tree, env } = committedTree('vat-modload-no-graph-', TS_RESOLVE_FILES);
    try {
      const run = queryLoads('SELECT count(*) AS n FROM resource_realizations', tree, env);
      expect(run.urls.filter((url) => url.includes(VENDORED_TYPESCRIPT_NEEDLE)), 'TypeScript loaded').toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/** The context a map of scripts gets TypeScript in. It reads the vendored file as text, so that file is on no list of loaded modules. */
const CLOSED_TYPESCRIPT_NEEDLE = 'resources/dist/modules/closed-typescript.js';
/** What that context calls the file it runs: listed once it has opened its TypeScript. */
const CLOSED_TYPESCRIPT_NAME = 'typescript';
/** The Markdown parser, which VAT's own reading of a file loads too, and the reader of maps. */
const MARKDOWN_NEEDLES = ['remark-parse', 'resources/dist/modules/markdown-tree.js'] as const;

describe('module load budget: where a map of scripts loads TypeScript (integration)', () => {
  it('is in a parse worker, for a file it has no rows of; a run whose rows are stored, or that maps text and data alone, loads it nowhere, and a stored map of Markdown no parser', () => {
    const moduleOf = (kind: string, value: string): string => `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['${kind}'] }, tables: { sizes: { size: { type: 'integer' } } }, map: (file) => ({ sizes: [{ size: ${value} }] }) });\n`;
    const { scratch, tree, env } = committedTree('vat-modload-ts-map-', {
      'vibe-agent-toolkit.config.yaml': 'resources:\n  maps:\n    script_sizes: { module: ./tools/script.ts, include: ["src/**"] }\n    text_sizes: { module: ./tools/text.ts, include: ["src/**"] }\n    data_sizes: { module: ./tools/data.ts, include: ["src/**"] }\n    fence_sizes: { module: ./tools/fence.ts, include: ["src/**"] }\n',
      'tools/script.ts': moduleOf('ts', 'file.tree.statements.length'),
      'tools/text.ts': moduleOf('raw', 'file.text.length'),
      'tools/data.ts': moduleOf('json', 'file.tree.documents.length'),
      'tools/fence.ts': moduleOf('markdown', "file.fences[0].parse('json').tree.documents.length"),
      'src/a.ts': 'export const a = 1;\n',
      'src/b.json': '{}\n',
      'src/c.md': '```json\n[]\n```\n',
    });
    try {
      const others = queryLoads('SELECT size FROM text_sizes__sizes UNION ALL SELECT size FROM data_sizes__sizes', tree, env);
      expect([CLOSED_TYPESCRIPT_NEEDLE, PARSE_WORKER_NEEDLE, MARKDOWN_NEEDLES[1]].map((needle) => loadsOffMainThread(others, needle) > 0)).toEqual([false, true, false]);
      const fences = 'SELECT size FROM fence_sizes__sizes';
      const [first, stored] = [queryLoads(fences, tree, env), queryLoads(fences, tree, env)];
      expect(MARKDOWN_NEEDLES.map((needle) => [loadsOffMainThread(first, needle) > 0, stored.urls.some((url) => url.includes(needle))])).toEqual(MARKDOWN_NEEDLES.map(() => [true, false]));
      expect(stored.urls.filter((url) => url.includes(PARSE_WORKER_NEEDLE))).toEqual([]);
      expect(first.urls.includes(CLOSED_TYPESCRIPT_NAME), 'a map whose fence asks for data opens TypeScript').toBe(false);
      const scripts = 'SELECT size FROM script_sizes__sizes';
      const opening = queryLoads(scripts, tree, env);
      expect([loadsOffMainThread(opening, CLOSED_TYPESCRIPT_NEEDLE) > 0, opening.urls.includes(CLOSED_TYPESCRIPT_NAME), opening.mainThreadUrls.some((url) => url.includes(CLOSED_TYPESCRIPT_NEEDLE))]).toEqual([true, true, false]);
      const again = queryLoads(scripts, tree, env);
      expect(again.urls.filter((url) => url.includes(CLOSED_TYPESCRIPT_NEEDLE) || url.includes(PARSE_WORKER_NEEDLE))).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
