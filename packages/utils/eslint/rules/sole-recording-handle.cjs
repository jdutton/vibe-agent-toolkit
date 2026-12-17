/**
 * ESLint rule: sole-recording-handle
 *
 * A subject function is replayable only when everything its computation asked and was told went
 * through the one recording handle it is handed. This rule holds the named functions of a file to
 * that: each takes exactly one plain parameter, and neither it nor any module-level function it
 * reaches touches anything that is not the handle, a local, an import, a primitive constant or
 * another function that passes the same test.
 *
 * Reported, at the site that does it:
 * - a second parameter, none, or a default, rest or destructured one;
 * - a reference to module-level state: a `let` or `var`, a `const` holding anything but a primitive
 *   or a function (an object, a `Map`, a class instance, a regular expression), a class with a
 *   static field or static block (a class without one is a helper: it holds no state until the
 *   function makes an instance, and its methods are held to the same test);
 * - `globalThis`, `process`, `Date`, `Math.random`;
 * - `import()`, in the function or in a helper it reaches;
 * - a configured name the file does not define, so a rename cannot switch the rule off.
 *
 * The rule has no scope of its own: the config that enables it names, per file, the functions that
 * file must define (`functions`). An empty list checks nothing.
 *
 * Known limits: a helper is followed only by a direct reference to its module-level name (a
 * function handed on as a value and called elsewhere is followed where it is named); a member of an
 * imported object is not examined (the closure check holds the modules an import reaches).
 *
 * @example
 * // BAD — a memo the recording cannot see
 * const memo = new Map();
 * export function parseSubject(handle) { return memo.get(handle.subject); }
 *
 * // GOOD — everything asked goes through the handle
 * export function parseSubject(handle) { return handle.configText(handle.subject); }
 */

'use strict';

/** Globals a subject may not read: each is a source of an answer the recording never saw. */
const BANNED_GLOBALS = new Set(['globalThis', 'process', 'Date']);

/** Function node types a module-level binding can hold. */
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/** Whether `node` is a literal-valued expression: a number, string, boolean, bigint, null, or arithmetic over them. */
function isPrimitiveExpression(node) {
  switch (node?.type) {
    case 'Literal':
      return !('regex' in node);
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'UnaryExpression':
      return node.operator !== 'delete' && isPrimitiveExpression(node.argument);
    case 'BinaryExpression':
      return isPrimitiveExpression(node.left) && isPrimitiveExpression(node.right);
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return isPrimitiveExpression(node.expression);
    default:
      return false;
  }
}

/** The function node a variable definition holds, or null. */
function functionOf(definition) {
  if (definition.type === 'FunctionName') return definition.node;
  if (definition.type !== 'Variable' || definition.parent?.kind !== 'const') return null;
  const init = definition.node.init;
  return init && FUNCTION_TYPES.has(init.type) ? init : null;
}

/** Whether `identifier` is the `Math` of a `Math.random` access. */
function isMathRandom(identifier) {
  const parent = identifier.parent;
  if (identifier.name !== 'Math' || parent?.type !== 'MemberExpression' || parent.object !== identifier) return false;
  if (!parent.computed) return parent.property.type === 'Identifier' && parent.property.name === 'random';
  return parent.property.type === 'Literal' && parent.property.value === 'random';
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require the named subject functions to take one plain recording-handle parameter and to reach no module-level ' +
        'state, ambient global or dynamic import, directly or through a helper in the module',
      // Not recommended: which functions are subjects is a fact about this repository's layout.
      recommended: false,
    },
    schema: [
      {
        type: 'object',
        properties: { functions: { type: 'array', items: { type: 'string' }, uniqueItems: true } },
        additionalProperties: false,
      },
    ],
    messages: {
      secondParameter: "'{{name}}' takes more than the recording handle. A second parameter is an input the recording cannot see.",
      noHandle: "'{{name}}' takes no parameter. It must take the recording handle, the one way it asks anything.",
      plainParameter: "'{{name}}' must take the recording handle as one plain parameter: no default, rest or destructuring.",
      stateReference:
        "'{{name}}' is {{why}}. A subject reaches only its handle, its locals, imports, primitive constants and " +
        'functions that pass this same test.',
      bannedGlobal: "'{{name}}' is read here. It answers without the handle, so the recording cannot replay it.",
      dynamicImport: 'import() here loads code the recording cannot see. Import statically.',
      missingFunction:
        "This file defines no function named '{{name}}'. The rule is configured for it, so a rename would " +
        'switch the check off: rename it in the configuration too.',
    },
  },

  create(context) {
    const [{ functions = [] } = {}] = context.options;
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    const dynamicImports = [];
    /** Function nodes examined so far (the configured ones and each helper they reach). */
    const checked = new Set();

    /** The scope that holds the file's top-level bindings. */
    function topScope() {
      const { globalScope } = sourceCode.scopeManager;
      return globalScope.childScopes.find((scope) => scope.type === 'module') ?? globalScope;
    }

    /** Why a module-level definition is state, or null when it is allowed. Helpers come back as a function node. */
    function classify(definition) {
      if (definition.type === 'ImportBinding') return { allowed: true };
      const helper = functionOf(definition);
      if (helper !== null) return { helper };
      if (definition.type === 'ClassName') {
        const shared = definition.node.body.body.some((member) => (member.type === 'StaticBlock') || (member.static === true && member.type !== 'MethodDefinition'));
        return shared ? { why: 'a module-level class with static state' } : { helper: definition.node };
      }
      if (definition.type !== 'Variable') return { why: 'a module-level binding that is not a constant' };
      if (definition.parent?.kind !== 'const') return { why: 'a module-level variable that is reassignable' };
      if (definition.node.id.type === 'Identifier' && isPrimitiveExpression(definition.node.init)) return { allowed: true };
      return { why: 'module-level state: a constant that holds an object, not a primitive or a function' };
    }

    function examineReference(reference, top) {
      if (reference.isValueReference === false) return;
      const { identifier, resolved } = reference;
      const inScope = resolved !== null && resolved.scope === top && resolved.defs.length > 0;
      if (!inScope) {
        const bare = resolved === null || resolved.defs.length === 0;
        if (bare && (BANNED_GLOBALS.has(identifier.name) || isMathRandom(identifier))) {
          context.report({ node: identifier, messageId: 'bannedGlobal', data: { name: isMathRandom(identifier) ? 'Math.random' : identifier.name } });
        }
        return;
      }
      for (const definition of resolved.defs) {
        const verdict = classify(definition);
        if (verdict.helper) examine(verdict.helper);
        else if (!verdict.allowed) context.report({ node: identifier, messageId: 'stateReference', data: { name: identifier.name, why: verdict.why } });
      }
    }

    function examine(fn) {
      if (checked.has(fn)) return;
      checked.add(fn);
      const scope = sourceCode.scopeManager.acquire(fn);
      if (scope === null) return;
      const top = topScope();
      for (const reference of scope.through) examineReference(reference, top);
    }

    function checkParameters(fn, name) {
      if (fn.params.length === 0) context.report({ node: fn, messageId: 'noHandle', data: { name } });
      else if (fn.params.length > 1) context.report({ node: fn.params[1], messageId: 'secondParameter', data: { name } });
      else if (fn.params[0].type !== 'Identifier') context.report({ node: fn.params[0], messageId: 'plainParameter', data: { name } });
    }

    return {
      ImportExpression: (node) => { dynamicImports.push(node); },
      'Program:exit': (program) => {
        const top = topScope();
        for (const name of functions) {
          const definition = top.set.get(name)?.defs.map(functionOf).find((found) => found !== null);
          if (!definition) {
            context.report({ node: program, loc: { line: 1, column: 0 }, messageId: 'missingFunction', data: { name } });
            continue;
          }
          checkParameters(definition, name);
          examine(definition);
        }
        for (const node of dynamicImports) {
          const inside = [...checked].some((fn) => fn.range[0] <= node.range[0] && node.range[1] <= fn.range[1]);
          if (inside) context.report({ node, messageId: 'dynamicImport' });
        }
      },
    };
  },
};
