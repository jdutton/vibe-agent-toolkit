/**
 * `ship/judged-copies-only`: in the folders that build, package or publish, a file goes into what ships by a function that
 * asks whether it may (`whetherShips`), or as text the run composed. {@link SHIPPING_FILES} says which folders, and
 * {@link SHIPPING_FUNCTIONS} which functions.
 *
 * It reports every reference to a name of {@link WRITES} that an import, a destructuring or nothing in the file declares, and
 * each member of that name, outside those functions: a plain import alone is no use. It reads names, so it does not see:
 *
 * - whether a function of {@link SHIPPING_FUNCTIONS} asks: a test of each does;
 * - a function of another package or file that writes under a name not listed, or a whole module handed on;
 * - a member whose name is computed, a `link` of anything but a module (a document has links), or a tree plan whose
 *   `from: 'copy'` comes from a variable of another name.
 *
 * It is registered in `eslint.config.js` and not in the rule pack `utils` publishes: it knows this repository.
 *
 * CommonJS so `eslint.config.js` can load it with nothing built. Types: `judged-copies-only.d.cts`.
 */

'use strict';

/** Where a file VAT ships is copied. Not where one is installed, staged for a test, or sent to an organization. */
const SHIPPING_FILES = {
  files: ['packages/agent-skills/src/**/*.ts', 'packages/cli/src/commands/claude/**/*.ts', 'packages/cli/src/commands/skills/**/*.ts', 'packages/cli/src/commands/build.ts', 'packages/cli/src/utils/**/*.ts', 'packages/resource-compiler/src/**/*.ts'],
  ignores: ['packages/agent-skills/src/skill-test/**', 'packages/agent-skills/src/skill-source/**', 'packages/cli/src/commands/claude/org/**', 'packages/cli/src/commands/claude/plugin/install.ts'],
};

/**
 * The functions that may write: each package's judged copy and its one writer of composed text, the copy of a tree of VAT's
 * own, a report written to the file a user names, a skill or plugin unpacked or installed on the user's machine, and what
 * the resource compiler makes of a document it asked about, or copies of a build's own output.
 */
const SHIPPING_FUNCTIONS = {
  'packages/agent-skills/src/bundle-copy.ts': ['copyIntoBundle', 'writeComposed'],
  'packages/cli/src/utils/marketplace-io.ts': ['copyFileIntoMarketplace', 'writeComposed', 'copyTreeIntoMarketplace'],
  'packages/cli/src/utils/document-writer.ts': ['writeArtifactFile'],
  'packages/cli/src/utils/install-plan.ts': ['skillCopyChange', 'extractSkillZip'],
  'packages/cli/src/commands/claude/plugin/helpers.ts': ['downloadNpmPackage'],
  'packages/cli/src/commands/skills/source-resolvers.ts': ['extractTarballToTemp'],
  'packages/resource-compiler/src/compiler/markdown-compiler.ts': ['compileSingleFile'],
  'packages/resource-compiler/src/cli/generate-types-command.ts': ['processMarkdownFile'],
  'packages/resource-compiler/src/utils/copy-resources.ts': ['copyResources'],
};

/** What puts bytes, or a name for them, where they were not. */
const WRITES = [
  'appendFile', 'appendFileSync', 'copyFile', 'copyFileSync', 'copyRegularFile', 'copyTree', 'copyTreeIntoMarketplace', 'cp', 'cpSync', 'createSymlink', 'createSymlinkAsync',
  'createWriteStream', 'extractArchive', 'link', 'linkSync', 'rename', 'renameFileAtomic', 'renameFileAtomicAs', 'renameSync', 'replaceFile', 'symlink', 'symlinkSync', 'writeFile', 'writeFileSync', 'writeFileUnder',
  'zipOfArchive', 'zipOfDirectory',
];
const IN_MARKETPLACE = /[/\\]commands[/\\]claude[/\\]marketplace[/\\]/;

const nameOf = (node) => node.name ?? node.value;

/** Whether `node` is a module, or `outside`, by what it is written as: `await import(...)`, or a name an import gave. */
function isModule(node, variableOf) {
  if (node?.type === 'AwaitExpression') return node.argument.type === 'ImportExpression';
  return node?.type === 'Identifier' && variableOf(node)?.defs[0]?.type === 'ImportBinding';
}

/** Whether `node` is what a property or variable called `from` is given, on its own, typed, or as one of two. */
function isValueOfFrom({ parent }) {
  if (['TSAsExpression', 'TSSatisfiesExpression', 'ConditionalExpression', 'LogicalExpression'].includes(parent.type)) return isValueOfFrom(parent);
  return nameOf(parent.key ?? parent.id ?? parent.left ?? {}) === 'from';
}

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
    const banned = new Set(IN_MARKETPLACE.test(context.filename) ? [...WRITES, 'readInputFile'] : WRITES);
    const report = (node, messageId, name) => {
      if (!isIn(node, functions)) context.report({ node, messageId, data: { name } });
    };
    const use = (node, name) => {
      if (banned.has(name)) report(node, name === 'readInputFile' ? 'read' : 'write', name);
    };
    const variables = new Map();
    const variableOf = (node) => variables.get(node);
    /** A `link` is most often a document's: only a module's is the function. */
    const isFunction = (name, from) => name !== 'link' || isModule(from, variableOf);
    /** What a variable is taken from, where its name is that of a property it is taken by. */
    const isTaken = (variable, name) => {
      const [definition] = variable.defs;
      if (definition === undefined || definition.type === 'ImportBinding') return true;
      const { parent } = definition.name;
      const property = parent.type === 'AssignmentPattern' ? parent.parent : parent;
      return property.type === 'Property' && property.parent.type === 'ObjectPattern' && nameOf(property.key) === name && isFunction(name, definition.node.init);
    };
    const members = [];
    return {
      MemberExpression: (node) => { members.push(node); },
      ImportSpecifier({ imported, local }) {
        if (nameOf(imported) !== nameOf(local)) use(imported, nameOf(imported));
      },
      ExportNamedDeclaration({ source, specifiers }) {
        if (source !== null) for (const { local } of specifiers) use(local, nameOf(local));
      },
      'ObjectPattern > Property'({ key, value }) {
        if (nameOf(key) !== nameOf(value.type === 'AssignmentPattern' ? value.left : value) && nameOf(key) !== 'link') use(key, nameOf(key));
      },
      Literal(node) {
        if (node.value === 'copy' && isValueOfFrom(node)) report(node, 'plan', 'copy');
      },
      'Program:exit'() {
        const references = context.sourceCode.scopeManager.scopes.flatMap((scope) => scope.references);
        for (const { identifier, resolved } of references) variables.set(identifier, resolved);
        for (const { identifier, resolved, init } of references) {
          // The name a variable is declared by is no use of it.
          if (init !== true && (resolved === null || isTaken(resolved, identifier.name))) use(identifier, identifier.name);
        }
        for (const { object, property } of members) if (isFunction(nameOf(property), object)) use(property, nameOf(property));
      },
    };
  },
};

module.exports = { rule, WRITES, SHIPPING_FILES, SHIPPING_FUNCTIONS };
