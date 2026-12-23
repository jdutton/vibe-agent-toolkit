/**
 * Shared scanner: every read of a named function of a node module (`node:fs`, and through
 * `eslint-rule-factory.cjs` `node:os` and `node:child_process` too), however it is reached,
 * and from the io module that wraps it (`io/fs/primitives.js` and the published
 * `@vibe-agent-toolkit/utils/io` for `node:fs`, `io/process/primitives.js` for
 * `node:child_process`; {@link PRIMITIVE_MODULE_ALIASES}). The network module is there for its own
 * `fetch`, which has no Node name to stand for. A member of a purpose namespace
 * (`outside.statSync(purpose, path)`; {@link PURPOSE_NAMESPACES}) is the call of the same name,
 * its arguments read after the purpose.
 *
 * `no-existssync`, `no-link-following-fs` and every rule the factory builds ban functions of
 * a module, and all must see the same shapes — a named import (aliased too) that is called
 * or handed on as a value, a namespace, default, `require()` or `await import()`
 * binding read as `fs.name` (or `fs.promises.name`), the same reads straight off the
 * loading expression (`require('node:fs').name`, `(await import(m)).outside.name`), a
 * destructure of it out of any of those, and a re-export. One copy, so the rules cannot
 * drift apart on what counts as a use.
 *
 * It follows bindings through scope, not values through data flow: an fs namespace
 * copied first (`const f = fs`) or passed as an argument, `import('node:fs').then`,
 * and a `require` built by `createRequire` are not seen. A project module that
 * re-exports a banned function is caught at its own re-export.
 *
 * Also the one shape of such a rule ({@link productSourceFsBan}): its scope, its `allowFiles`
 * option and its report — each rule supplies only what it bans and why.
 *
 * Exports no `meta`, so the plugin entry point does not register it as a rule.
 */

'use strict';

const { createExemptPathMatcher, isTestFile, normalizeForMatch } = require('./exempt-path-matcher.cjs');

/** `packages/<pkg>/src/` anywhere in a forward-slashed path. */
const PACKAGE_SRC_DIR = /(?:^|\/)packages\/[^/]+\/src\//u;

/** Whether `filename` is product source: under a package's `src/`, and not a test file. */
function isProductSource(filename) {
  if (!filename) {
    return false;
  }
  const normalized = normalizeForMatch(filename);
  return PACKAGE_SRC_DIR.test(normalized) && !isTestFile(normalized);
}

/** The string a key spells: an identifier's name or a string literal's value, else null. */
function spelledName(node, computed) {
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  return !computed && node?.type === 'Identifier' ? node.name : null;
}

/** TypeScript wrappers that change a value's type, never the value: `x as T`, `x!`, `x satisfies T`. */
const TYPE_ONLY_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression']);

/** `node` with every type-only wrapper and one `await` peeled off. */
function unwrapped(node) {
  let expr = node;
  while (TYPE_ONLY_WRAPPERS.has(expr?.type)) {
    expr = expr.expression;
  }
  return expr?.type === 'AwaitExpression' ? unwrapped(expr.argument) : expr;
}

/**
 * The module a `require('x')`, `import('x')` or `await import('x')` initialiser
 * loads (a `require('x') as typeof X` too), or null for any other initialiser
 * (or a computed specifier).
 */
function loadedModuleOf(init) {
  const expr = unwrapped(init);
  if (expr?.type === 'ImportExpression') {
    return spelledName(expr.source, true);
  }
  const isRequire = expr?.type === 'CallExpression' && expr.callee.type === 'Identifier' && expr.callee.name === 'require';
  return isRequire ? spelledName(expr.arguments[0], true) : null;
}

/** A Windows drive segment (`C:`), which a `..` cannot climb above. */
const DRIVE = /^[A-Za-z]:$/u;

/**
 * `specifier` resolved against the directory of `filename`, forward-slashed.
 * Lexical only: `.` and `..` segments are folded, nothing is read from disk. A
 * `..` at the root stays there, as real resolution does, so a drive letter is
 * never popped and one path gives one answer on Windows and on POSIX.
 */
function resolveRelative(filename, specifier) {
  // Segments by match rather than by splitting: a rule module requires nothing
  // outside the rule pack, `node:path` included.
  const normalized = normalizeForMatch(filename);
  const segments = normalized.match(/[^/]+/gu) ?? [];
  const floor = DRIVE.test(segments[0] ?? '') ? 1 : 0;
  segments.pop();
  for (const segment of specifier.match(/[^/]+/gu) ?? []) {
    if (segment === '..') {
      if (segments.length > floor) segments.pop();
    } else if (segment !== '.') {
      segments.push(segment);
    }
  }
  return `${normalized.startsWith('/') ? '/' : ''}${segments.join('/')}`;
}

/** The specifiers of the node fs module, callback, sync and promise flavours. */
const FS_MODULES = ['node:fs', 'fs', 'node:fs/promises', 'fs/promises'];

/** The published network module: a rule asking about its `fetch` names it, and the table adds the primitives behind it. */
const NET_MODULE = '@vibe-agent-toolkit/utils/net';

/**
 * The one alias table: an io module stands for the node modules it wraps. Its functions mirror
 * Node's names (`statSync`, `rmSync`, `execSync`), so a rule banning a node module's function bans
 * the same name taken from the alias: moving a call to its primitive counts it, and must not also
 * take it out of every rule's sight. A `suffix` entry is matched on the specifier as resolved from
 * the linted file, so `./primitives.js` beside a git file is the git area's; a `specifier` entry is
 * a published subpath, matched by its spelling. `file` is the alias's own source, whose re-exports
 * of what it wraps are not judged: its importers are, at their calls.
 */
const PRIMITIVE_MODULE_ALIASES = [
  { suffix: '/io/fs/primitives.js', file: '/io/fs/primitives.ts', wraps: FS_MODULES },
  { suffix: '/io/process/primitives.js', file: '/io/process/primitives.ts', wraps: ['node:child_process', 'child_process'] },
  { specifier: '@vibe-agent-toolkit/utils/io', file: 'packages/utils/src/io.ts', wraps: FS_MODULES },
  { suffix: '/io/net/primitives.js', file: '/io/net/primitives.ts', wraps: [NET_MODULE] },
  { specifier: NET_MODULE, file: 'packages/utils/src/net.ts', wraps: [NET_MODULE] },
];

/**
 * The purpose namespaces: `outside.statSync(purpose, path)` is the fs call of the same member name
 * with a required first `purpose`, so each of its members is judged as that call, its arguments
 * read from the second on. Bound by a named import from one of `hosts`, or read off a namespace of
 * an alias as `io.outside`.
 */
const PURPOSE_NAMESPACES = {
  names: new Set(['outside']),
  hosts: [{ suffix: '/io/fs/primitives.js' }, { specifier: '@vibe-agent-toolkit/utils/io' }],
  wraps: FS_MODULES,
};

/** The argument a purpose call's operation arguments start at: the first is its purpose. */
const PURPOSE_ARGUMENTS_FROM = 1;

/** `specifier` as resolved from `filename`: a relative one against its directory, any other as spelled. */
function resolvedSpecifier(specifier, filename) {
  const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
  return isRelative && filename ? resolveRelative(filename, specifier) : specifier;
}

/** Whether the resolved `target` is the module a `{ suffix }` or `{ specifier }` entry names. */
function namesEntry(target, entry) {
  return entry.specifier === undefined ? target.endsWith(entry.suffix) : target === entry.specifier;
}

/** The node modules `specifier`, imported from `filename`, stands for through an alias: none for any other. */
function aliasedModulesOf(specifier, filename) {
  const target = resolvedSpecifier(specifier, filename);
  return PRIMITIVE_MODULE_ALIASES.find((entry) => namesEntry(target, entry))?.wraps ?? [];
}

/** Whether the linted `filename` is an alias's own source (`io.ts` for the published `./io`), wrapping one of `modules`. */
function isAliasSource(filename, modules) {
  const normalized = `/${normalizeForMatch(filename ?? '')}`;
  return PRIMITIVE_MODULE_ALIASES.some(
    (entry) => normalized.endsWith(`/${entry.file.replace(/^\//u, '')}`) && entry.wraps.some((wrapped) => modules.has(wrapped)),
  );
}

/**
 * Whether a specifier imported from `filename` loads one of `modules`: by its own spelling, or as
 * an io module that wraps one ({@link PRIMITIVE_MODULE_ALIASES}). Every rule that bans a node
 * module's functions decides "is this the module" here, so none can drift from the table.
 *
 * @param {ReadonlySet<string>} modules - The node module specifiers a rule bans functions of
 * @param {string} filename - The linted file, which relative specifiers resolve against
 * @returns {(specifier: unknown) => boolean}
 */
function moduleSpecifierMatcher(modules, filename) {
  return (specifier) =>
    typeof specifier === 'string' &&
    (modules.has(specifier) || aliasedModulesOf(specifier, filename).some((wrapped) => modules.has(wrapped)));
}

/**
 * Whether a re-export from a specifier is judged in `filename`: one that loads one of `modules`,
 * unless `filename` is an alias's own source re-exporting another alias (`io.ts` re-exporting the
 * fs primitives): that alias's importers are judged at their calls. A re-export of the node module
 * itself is judged everywhere.
 *
 * @returns {(specifier: unknown) => boolean}
 */
function reexportJudge(modules, filename) {
  const loads = moduleSpecifierMatcher(modules, filename);
  const isAlias = isAliasSource(filename, modules);
  return (specifier) => loads(specifier) && (!isAlias || modules.has(specifier));
}

/**
 * Whether `imported`, taken by a named import of `specifier` from `filename`, is a purpose
 * namespace whose members are functions of one of `modules` ({@link PURPOSE_NAMESPACES}).
 */
function isPurposeNamespaceImport(imported, specifier, filename, modules) {
  if (!PURPOSE_NAMESPACES.names.has(imported) || typeof specifier !== 'string') {
    return false;
  }
  const target = resolvedSpecifier(specifier, filename);
  return (
    PURPOSE_NAMESPACES.hosts.some((entry) => namesEntry(target, entry)) &&
    PURPOSE_NAMESPACES.wraps.some((wrapped) => modules.has(wrapped))
  );
}

/** The namespace of the fs module's promise API, read off the module: `fs.promises`. */
const PROMISES = 'promises';

/**
 * The namespace a member or key `name` of a namespace holds, as the index its members' operation
 * arguments start at: `promises` keeps `argsFrom`, a purpose namespace (`io.outside`) read off an
 * ordinary one starts after the purpose; null when `name` holds no namespace.
 */
function nestedNamespace(name, argsFrom) {
  if (name === PROMISES) {
    return argsFrom;
  }
  return argsFrom === 0 && PURPOSE_NAMESPACES.names.has(name) ? PURPOSE_ARGUMENTS_FROM : null;
}

/**
 * The visitors that report every use of a `banned` function of a `modules` module.
 *
 * @param {import('eslint').Rule.RuleContext} context - The rule's context
 * @param {{ modules: ReadonlySet<string>, banned: ReadonlySet<string>, report: (node: object, name: string) => void }} spec
 *   - `modules`: the specifiers that load the fs module (`node:fs`, `fs`, and any promise flavour)
 *   - `banned`: the function names to report
 *   - `report`: called once per use, with the node, the banned name it reaches, and the index of
 *     the first of the call's arguments the node function would take: 0, or
 *     {@link PURPOSE_ARGUMENTS_FROM} for a member of a purpose namespace, whose first is its purpose
 */
function fsBindingVisitors(context, { modules, banned, report }) {
  const sourceCode = context.sourceCode ?? context.getSourceCode();
  const filename = context.filename ?? context.getFilename();
  const loads = moduleSpecifierMatcher(modules, filename);
  const judgesReexportOf = reexportJudge(modules, filename);

  /** Every read of a binding that holds a banned function itself. */
  function reportReads(variable, name, argsFrom) {
    for (const ref of variable?.references ?? []) {
      if (ref.isRead()) {
        report(ref.identifier, name, argsFrom);
      }
    }
  }

  /** `const { name } = <fs>`: the bindings the pattern makes of a banned function, or of a nested namespace. */
  function reportDestructured(declarator, argsFrom) {
    if (declarator.id.type !== 'ObjectPattern') {
      return;
    }
    const variables = sourceCode.getDeclaredVariables(declarator);
    for (const prop of declarator.id.properties) {
      const key = prop.type === 'Property' ? spelledName(prop.key, prop.computed) : null;
      if (prop.type !== 'Property' || prop.value.type !== 'Identifier' || key === null) {
        continue;
      }
      const variable = variables.find((candidate) => candidate.name === prop.value.name);
      const nested = nestedNamespace(key, argsFrom);
      if (banned.has(key)) {
        reportReads(variable, key, argsFrom);
      } else if (nested !== null) {
        scanNamespace(variable, nested);
      }
    }
  }

  /**
   * One namespace expression, a binding's read or the load itself: a destructure of it, or
   * `<ns>.name`, `<ns>['name']`, `<ns>.promises.name` and `<ns>.outside.name` off it.
   */
  function scanNamespaceExpression(node, argsFrom) {
    const parent = node.parent;
    if (parent.type === 'VariableDeclarator' && parent.init === node) {
      reportDestructured(parent, argsFrom);
      return;
    }
    if (parent.type !== 'MemberExpression' || parent.object !== node) {
      return;
    }
    const name = spelledName(parent.property, parent.computed);
    const nested = nestedNamespace(name, argsFrom);
    if (banned.has(name)) {
      report(parent, name, argsFrom);
    } else if (nested !== null) {
      scanNamespaceExpression(parent, nested);
    }
  }

  /** A binding of the whole fs module (or a purpose namespace): every read of it is a namespace expression. */
  function scanNamespace(variable, argsFrom) {
    for (const ref of variable?.references ?? []) {
      if (ref.isRead()) {
        scanNamespaceExpression(ref.identifier, argsFrom);
      }
    }
  }

  /** One named import: a purpose namespace taken from its host, or a name of a loaded module. */
  function scanImportSpecifier(spec, source, loaded) {
    const [variable] = sourceCode.getDeclaredVariables(spec);
    const imported = spec.type === 'ImportSpecifier' ? spelledName(spec.imported, false) : null;
    if (spec.importKind === 'type') {
      return;
    }
    if (isPurposeNamespaceImport(imported, source, filename, modules)) {
      scanNamespace(variable, PURPOSE_ARGUMENTS_FROM);
    } else if (!loaded) {
      return;
    } else if (spec.type !== 'ImportSpecifier' || imported === PROMISES) {
      scanNamespace(variable, 0);
    } else if (banned.has(imported)) {
      reportReads(variable, imported, 0);
    }
  }

  return {
    ImportDeclaration(node) {
      if (node.importKind === 'type') {
        return;
      }
      const loaded = loads(node.source.value);
      for (const spec of node.specifiers) {
        scanImportSpecifier(spec, node.source.value, loaded);
      }
    },
    // `import fs = require('node:fs')`.
    TSImportEqualsDeclaration(node) {
      if (loads(importEqualsModuleOf(node))) {
        scanNamespace(sourceCode.getDeclaredVariables(node)[0], 0);
      }
    },
    VariableDeclarator(node) {
      if (!loads(loadedModuleOf(node.init))) {
        return;
      }
      if (node.id.type === 'Identifier') {
        scanNamespace(sourceCode.getDeclaredVariables(node)[0], 0);
      } else {
        reportDestructured(node, 0);
      }
    },
    // `require('node:fs').name`, `(await import('node:fs')).promises.name`: no binding to follow.
    MemberExpression(node) {
      if (loads(loadedModuleOf(node.object))) {
        scanNamespaceExpression(node.object, 0);
      }
    },
    ExportNamedDeclaration(node) {
      if (!judgesReexportOf(node.source?.value)) {
        return;
      }
      for (const spec of node.specifiers) {
        const name = spelledName(spec.local, false);
        if (banned.has(name)) {
          report(spec, name, 0);
        }
      }
    },
    ExportAllDeclaration(node) {
      if (judgesReexportOf(node.source.value)) {
        report(node, '*', 0);
      }
    },
  };
}

/** The module an `import x = require('m')` loads, or null. */
function importEqualsModuleOf(node) {
  const ref = node.moduleReference;
  return ref.type === 'TSExternalModuleReference' ? spelledName(ref.expression, true) : null;
}

/**
 * The visitors that hand `found` every DECLARATION binding a `modules` module, in source order:
 * an `ImportDeclaration`, a `VariableDeclarator` whose initialiser loads it (`require()`,
 * `import()`, `await import()`), and `import x = require()`. A module is matched as the scan
 * matches it ({@link moduleSpecifierMatcher}): by its spelling or through an io alias, so the
 * import a rewrite of a primitive call orphans is found too. What the dead-import leg may remove
 * of them is `dead-import.cjs`'s decision, not this scan's.
 *
 * @param {ReadonlySet<string>} modules - The specifiers that load the module.
 * @param {string} filename - The linted file, which relative specifiers resolve against.
 * @param {(node: object) => void} found - Called once per declaration.
 */
function moduleBindingVisitors(modules, filename, found) {
  const loads = moduleSpecifierMatcher(modules, filename);
  return {
    ImportDeclaration(node) {
      if (loads(node.source.value)) found(node);
    },
    TSImportEqualsDeclaration(node) {
      if (loads(importEqualsModuleOf(node))) found(node);
    },
    VariableDeclarator(node) {
      if (loads(loadedModuleOf(node.init))) found(node);
    },
  };
}

/** The syntax of a value that is a function, never a link type: `() => …`, `function () {}`. */
const FUNCTION_LITERALS = new Set(['ArrowFunctionExpression', 'FunctionExpression']);

/**
 * Whether the use at `node` is a CALL that passes a third operation argument (after a purpose call's
 * purpose: `argsFrom`) which can be a link type — not a function literal (a callback), not
 * `undefined`, not `null`. Syntax only: a callback passed by name in the third place
 * (`fs.symlink(t, p, done)`) reads as a type, as a variable holding one does.
 */
function passesThirdArgument(node, argsFrom) {
  const call = node.parent;
  if (call?.type !== 'CallExpression' || call.callee !== node) {
    return false;
  }
  const third = call.arguments[argsFrom + 2];
  if (third === undefined || FUNCTION_LITERALS.has(third.type)) {
    return false;
  }
  return !(third.type === 'Identifier' && third.name === 'undefined') && !(third.type === 'Literal' && third.value === null);
}

/**
 * A rule banning fs functions in product source (`packages/<pkg>/src/`, not a test file), with an
 * `allowFiles: string[]` option of repo-relative paths it skips. Not recommended: the scope is a
 * claim about this repo's layout, and an adopter's tree has its own.
 *
 * @param {object} spec
 * @param {{ description: string, bans: string, useInstead: string }} spec.docs - The rule's docs
 * @param {string} spec.messageId - The id of its message for a `banned` function
 * @param {string} spec.message - The message; `{{name}}` is the banned function's name
 * @param {Set<string>} spec.modules - The module specifiers whose functions are banned
 * @param {Set<string>} spec.banned - The function names banned in every use
 * @param {{ names: Set<string>, messageId: string, message: string } | null} spec.untyped - Functions
 *   banned in every use EXCEPT a call that passes a third (type) argument — `symlink`, whose type
 *   Node on Windows otherwise picks by following the target — and their message; `null` for none
 */
function productSourceFsBan({ docs, messageId, message, modules, banned, untyped }) {
  const untypedNames = untyped?.names ?? new Set();
  const scanned = new Set([...banned, ...untypedNames]);
  const messages = untyped === null ? { [messageId]: message } : { [messageId]: message, [untyped.messageId]: untyped.message };
  return {
    meta: {
      type: 'problem',
      docs: { ...docs, category: 'Filesystem and process', recommended: false, recommendedSeverity: 'error' },
      schema: [
        {
          type: 'object',
          properties: {
            allowFiles: { type: 'array', items: { type: 'string' }, uniqueItems: true },
          },
          additionalProperties: false,
        },
      ],
      messages,
    },

    create(context) {
      const filename = context.filename ?? context.getFilename();
      const isAllowed = createExemptPathMatcher(context.options?.[0]?.allowFiles ?? []);
      if (!isProductSource(filename) || isAllowed(filename)) {
        return {};
      }
      const report = (node, name, argsFrom) => {
        if (!untypedNames.has(name)) {
          context.report({ node, messageId, data: { name } });
        } else if (!passesThirdArgument(node, argsFrom)) {
          context.report({ node, messageId: untyped.messageId, data: { name } });
        }
      };
      return fsBindingVisitors(context, { modules, banned: scanned, report });
    },
  };
}

module.exports = {
  FS_MODULES,
  NET_MODULE,
  PURPOSE_ARGUMENTS_FROM,
  fsBindingVisitors,
  isPurposeNamespaceImport,
  isProductSource,
  loadedModuleOf,
  moduleBindingVisitors,
  moduleSpecifierMatcher,
  nestedNamespace,
  productSourceFsBan,
  reexportJudge,
  resolveRelative,
};
