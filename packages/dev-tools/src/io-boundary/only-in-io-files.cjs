/**
 * `io/only-in-io-files`: direct I/O belongs in the files `IO_FILES` lists, and each uses what its row
 * names. The rule judges the file ESLint is on; `io-boundary.integration.test.ts` judges the tree with
 * the same {@link ioFileFindings}.
 *
 * It is registered in `eslint.config.js` and not in the rule pack `utils` publishes: it knows this
 * repository.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `only-in-io-files.d.cts`.
 */

'use strict';

const { parse } = require('../typescript-ast.cjs');

const { NETWORK, TEST_SUPPORT_LOAD } = require('./io-set.cjs');
const { scanFile } = require('./scan-file.cjs');

const RULE = 'io/only-in-io-files';
const IN_IO_MODULE = /^packages\/utils\/src\/io\/./;
const IN_A_PACKAGE = /^packages\/[^/]+\/./;
const NETWORK_NAMES = Object.values(NETWORK).flat();
const NAMED = /^(?:builtin|package|global) (?:node:)?([^#]+)/;

/** A use within its file, as a row of `IO_FILES` spells it: `<kind> <member>`. */
function labelOf({ kind, member }) {
  return `${kind} ${member}`;
}

/** The name of `NETWORK` that `label` uses: `https` for `builtin node:https#get`. */
function networkNameIn(label) {
  const used = NAMED.exec(label)?.[1];
  return NETWORK_NAMES.find((name) => name === used);
}

/** Whether `file` (repo-relative, forward slashes) is one of the io module's own. */
function isInIoModule(file) {
  return IN_IO_MODULE.test(file);
}

/** What to do instead of `label` in `file`. */
function remedyFor(file, label) {
  if (label === labelOf({ kind: 'load', member: TEST_SUPPORT_LOAD })) {
    return 'does raw I/O and is for tests only; move what this file needs into src';
  }
  if (networkNameIn(label) !== undefined) {
    return 'reaches the network directly; make a request with fetch from @vibe-agent-toolkit/utils/net: the one path that is counted and bounded, uses the proxy, and keeps URLs and credentials out of its errors';
  }
  if (isInIoModule(file)) {
    return "is direct I/O, and in the io module only the files IO_FILES lists may use it; call it from the area's primitives.ts";
  }
  return 'is direct I/O; do it through @vibe-agent-toolkit/utils/io';
}

/**
 * Where one file and its row disagree: a use the row does not name, and a name the file does not use.
 *
 * @param file - Repo-relative, forward slashes
 * @param uses - What `scanFile` found in it
 * @param ioFiles - `IO_FILES`
 */
function ioFileFindings(file, uses, ioFiles) {
  const allowed = ioFiles.filter((row) => row.file === file).flatMap((row) => row.uses);
  const used = new Set(uses.map((use) => labelOf(use)));
  return [
    ...uses.filter((use) => !allowed.includes(labelOf(use)))
      .map((use) => ({ line: use.line, message: `\`${labelOf(use)}\` ${remedyFor(file, labelOf(use))}` })),
    ...allowed.filter((label) => !used.has(label))
      .map((label) => ({ line: 1, message: `\`${label}\` is in this file's row of IO_FILES (io-set.cjs) and the file does not use it; delete the name` })),
  ];
}

/** `path` with forward slashes, and a drive letter in one case: an editor may spell it in the other. */
function spelled(path) {
  // eslint-disable-next-line local/no-manual-path-normalize -- loaded with nothing built, so toForwardSlash cannot be imported
  return path.replaceAll('\\', '/').replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

const HERE = '/packages/dev-tools/src/io-boundary';
const ROOT = spelled(__dirname).slice(0, -HERE.length);

/** `filename` relative to the repository, or undefined when it is not in one of its packages. */
function placeOf(filename) {
  const path = spelled(filename);
  const place = path.slice(ROOT.length + 1);
  return path === `${ROOT}/${place}` && IN_A_PACKAGE.test(place) ? place : undefined;
}

const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Do I/O only in the files IO_FILES lists, each with its reason' },
    schema: [{
      type: 'object',
      properties: { files: { type: 'array', items: { type: 'object' } } },
      required: ['files'],
      additionalProperties: false,
    }],
  },
  create(context) {
    const [{ files }] = context.options;
    return {
      Program() {
        // Reported, never skipped: a file this cannot place would otherwise be let through.
        const file = placeOf(context.filename);
        if (file === undefined) {
          context.report({ loc: { line: 1, column: 0 }, message: `${RULE} cannot place ${spelled(context.filename)} under ${ROOT}/packages/` });
          return;
        }
        const { uses } = scanFile(file, parse(context.sourceCode.text, file));
        for (const { line, message } of ioFileFindings(file, uses, files)) context.report({ loc: { line, column: 0 }, message });
      },
    };
  },
};

module.exports = { ioFileFindings, isInIoModule, labelOf, networkNameIn, rule };
