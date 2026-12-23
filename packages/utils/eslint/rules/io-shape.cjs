/**
 * ESLint rule: io-shape
 *
 * Two arguments must be string literals, written in the call:
 *
 * - the purpose, first argument of every `outside.*` operation of `@vibe-agent-toolkit/utils/io` and
 *   of `fetch` of `@vibe-agent-toolkit/utils/net`;
 * - the module name given to `import()`, `require()` and `import.meta.resolve()`.
 *
 * Why: both say where a program reaches, and both are found by reading source. A purpose held in a
 * variable, or a module name put together at run time, is one no search and no static check can
 * list, so a new reach passes review unseen.
 *
 * Bindings are followed by `fs-binding-scan.cjs`: a renamed import, a namespace, a destructure. A
 * purpose-taking operation handed on as a value is reported too, because the call that states its
 * purpose is then out of sight.
 *
 * Not seen: values followed through data flow, such as a copy of the whole namespace
 * (`const o = outside`); either imported by any relative path but its primitives' own; and a
 * module resolved or loaded through `require.resolve()`, `createRequire(...)(name)` called in place,
 * or a `require` under another name.
 *
 * It takes no options and exempts no path. A module that forwards a purpose or loads a computed
 * path by design is left out by the config that enables the rule.
 *
 * No autofix: only the author knows which purpose or module was meant.
 */

'use strict';

const { memberName } = require('./callee-name.cjs');
const { FS_MODULES, NET_MODULE, PURPOSE_ARGUMENTS_FROM, fsBindingVisitors, nestedNamespace } = require('./fs-binding-scan.cjs');

const SCANNED_MODULES = new Set([...FS_MODULES, NET_MODULE]);

/** The one operation outside a purpose namespace that takes a purpose first; `node:fs` has none of that name. */
const REQUEST = 'fetch';

/** Every member of a scanned module except one that holds a namespace, which the scan steps into. */
const EVERY_OPERATION = { has: (name) => nestedNamespace(name, 0) === null };

/** What may stand between an operation and its call without changing which function is called. */
const TRANSPARENT = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'ChainExpression']);

/** Whether `node` is a string literal, a template with nothing to fill in included. */
function isStringLiteral(node) {
  return (node?.type === 'Literal' && typeof node.value === 'string') || (node?.type === 'TemplateLiteral' && node.expressions.length === 0);
}

/** The call `node` is the callee of, through a member of it (`realpathSync.native`), or null. */
function callOf(node) {
  let callee = node;
  while (TRANSPARENT.has(callee.parent.type) || (callee.parent.type === 'MemberExpression' && callee.parent.object === callee)) {
    callee = callee.parent;
  }
  const { parent } = callee;
  return parent.type === 'CallExpression' && parent.callee === callee ? parent : null;
}

/** How a call loads or resolves a module by name, or null when it does neither. */
function loaderOf({ callee }) {
  if (callee.type === 'Identifier') {
    return callee.name === 'require' ? 'require()' : null;
  }
  const isMetaMember = callee.type === 'MemberExpression' && callee.object.type === 'MetaProperty' && callee.object.meta.name === 'import';
  return isMetaMember && memberName(callee) === 'resolve' ? 'import.meta.resolve()' : null;
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require the purpose of an outside.* call or a fetch of utils/net, and the module named by import(), require() or import.meta.resolve(), to be a string literal',
      category: 'Correctness',
      bans: '`outside.stat(purpose, p)`, `fetch(purpose, url, request)`, either handed on as a value, `import(name)`, `require(name)`, `import.meta.resolve(name)`',
      useInstead: 'the purpose or module name spelled out in the call; `dynamicImportPath(path)` for a module whose path is only known at run time',
      subpath: '/io',
      // Not recommended: loading a module by a computed name is ordinary in a plugin host or a CLI
      // that reads a config file. It is worth refusing where the set of modules a program can load,
      // and of places it can reach, is meant to be closed.
      recommended: false,
      recommendedSeverity: 'error',
    },
    messages: {
      purposeNotLiteral:
        "The first argument of {{call}}() is its purpose: why the program reaches outside its root. Write it as a string literal in the call, not a variable or an expression, so that searching the source finds every reason. If the purpose varies, make one call per purpose.",
      purposeCallAsValue:
        '{{call}} is used as a value here, so the purpose it will be called with cannot be read off this code. Pass a function that calls it with its purpose written as a string literal.',
      moduleNotLiteral:
        'The module name given to {{loader}} must be a string literal, so that searching the source finds every module the program can load. Write one call per module and choose between them. For a module whose path is only known at run time, use dynamicImportPath(path) from @vibe-agent-toolkit/utils/io.',
    },
    schema: [],
  },
  create(context) {
    const requireLiteral = (argument, call, messageId, data) => {
      if (!isStringLiteral(argument)) {
        context.report({ node: argument ?? call, messageId, data });
      }
    };

    /** One use of an operation of a scanned module: judged when it takes a purpose. */
    const judgeOperation = (node, name, argsFrom) => {
      const isRequest = argsFrom === 0 && name === REQUEST;
      if ((argsFrom !== PURPOSE_ARGUMENTS_FROM && !isRequest) || node.parent.type === 'TSTypeQuery') {
        return;
      }
      const member = name === null ? '[...]' : `.${name}`;
      const data = { call: isRequest ? REQUEST : `outside${member}` };
      const call = callOf(node);
      if (call === null) {
        context.report({ node, messageId: 'purposeCallAsValue', data });
      } else {
        requireLiteral(call.arguments[0], call, 'purposeNotLiteral', data);
      }
    };

    return {
      ...fsBindingVisitors(context, { modules: SCANNED_MODULES, banned: EVERY_OPERATION, report: judgeOperation }),
      ImportExpression(node) {
        requireLiteral(node.source, node, 'moduleNotLiteral', { loader: 'import()' });
      },
      CallExpression(node) {
        const loader = loaderOf(node);
        if (loader !== null) {
          requireLiteral(node.arguments[0], node, 'moduleNotLiteral', { loader });
        }
      },
    };
  },
};
