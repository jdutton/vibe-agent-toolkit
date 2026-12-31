/**
 * `ship/judged-copies-only`: in the folders that build, package or publish, a file goes into what ships by a function that
 * asks whether it may (`whetherShips`), or as text the run composed. {@link SHIPPING_FILES} says which folders, and
 * {@link SHIPPING_FUNCTIONS} which functions.
 *
 * It reads names: a call of one, one handed on, and one taken under another name. It is registered in `eslint.config.js`
 * and not in the rule pack `utils` publishes: it knows this repository.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `judged-copies-only.d.cts`.
 */

'use strict';

/** Where a file VAT ships is copied. Not where one is installed, staged for a test, or sent to an organization. */
const SHIPPING_FILES = {
  files: ['packages/agent-skills/src/**/*.ts', 'packages/cli/src/commands/claude/**/*.ts', 'packages/cli/src/commands/skills/**/*.ts', 'packages/cli/src/utils/marketplace-io.ts'],
  ignores: ['packages/agent-skills/src/skill-test/**', 'packages/agent-skills/src/skill-source/**', 'packages/cli/src/commands/claude/org/**', 'packages/cli/src/commands/claude/plugin/install.ts'],
};

/** The functions that may write: each package's judged copy and its one writer of composed text, and the copy of a tree of VAT's own. */
const SHIPPING_FUNCTIONS = {
  'packages/agent-skills/src/bundle-copy.ts': ['copyIntoBundle', 'writeComposed'],
  'packages/cli/src/utils/marketplace-io.ts': ['copyFileIntoMarketplace', 'writeComposed', 'copyTreeIntoMarketplace'],
};

const WRITES = new Set([
  'appendFile', 'appendFileSync', 'copyFile', 'copyFileSync', 'copyRegularFile', 'copyTree', 'copyTreeIntoMarketplace', 'cp', 'cpSync', 'createSymlink', 'createSymlinkAsync',
  'createWriteStream', 'replaceFile', 'symlink', 'symlinkSync', 'writeFile', 'writeFileSync', 'writeFileUnder', 'zipOfDirectory',
]);
const IN_MARKETPLACE = /[/\\]commands[/\\]claude[/\\]marketplace[/\\]/;

const nameOf = (node) => (node.type === 'MemberExpression' ? nameOf(node.property) : node.name ?? node.value);
const inner = (node) => (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression' ? inner(node.expression) : node);

/** Whether `node` is in the body of a function of one of these names. */
function isIn(node, names) {
  if (node === null) return false;
  return (node.type === 'FunctionDeclaration' && names.includes(node.id?.name)) || isIn(node.parent, names);
}

const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Copy a file into what ships only by a function that asks whether it may' },
    messages: {
      write: '`{{name}}` puts bytes into what ships without asking whether they may. Use copyIntoBundle or copyFileIntoMarketplace, or writeComposed for text this run composed.',
      read: '`{{name}}` reads a file to publish without asking whether it may ship. Use readShippedInput.',
      plan: "A tree plan that is filled by a copy ships whatever the tree's links lead to. Fill it with `from: 'write'` and a judged copy.",
    },
    schema: [{
      type: 'object',
      properties: { functions: { type: 'array', items: { type: 'string' } } },
      required: ['functions'],
      additionalProperties: false,
    }],
  },
  create(context) {
    const [{ functions }] = context.options;
    const report = (node, messageId, name) => {
      if (!isIn(node, functions)) context.report({ node, messageId, data: { name } });
    };
    const use = (node, name) => {
      if (WRITES.has(name)) report(node, 'write', name);
      if (name === 'readInputFile' && IN_MARKETPLACE.test(context.filename)) report(node, 'read', name);
    };
    /** One taken under another name, which no later use would show. */
    const taken = (node, from, as) => {
      if (nameOf(from) !== nameOf(as)) use(node, nameOf(from));
    };
    return {
      CallExpression({ callee, arguments: handed }) {
        for (const node of [callee, ...handed]) if (node.type === 'Identifier' || node.type === 'MemberExpression') use(node, nameOf(node));
      },
      ImportSpecifier: (node) => taken(node, node.imported, node.local),
      'ObjectPattern > Property': (node) => taken(node, node.key, node.value),
      Property(node) {
        if (nameOf(node.key) === 'from' && inner(node.value).value === 'copy') report(node, 'plan', 'from');
      },
    };
  },
};

module.exports = { rule, SHIPPING_FILES, SHIPPING_FUNCTIONS };
