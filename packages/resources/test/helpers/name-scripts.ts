/**
 * Plain JavaScript for each branch that TypeScript's binder takes for that alone, by the function of the binder's that
 * takes it. `U` is a use of the name, and what stands after `at(9)` may itself reach the global.
 */

const REQUIRED = [
  '{ const fetch = require("x"); U } U', '{ const { fetch } = require("x"); U } U', '{ let { a: fetch } = require("x").b; U } U', '{ const [fetch] = require("x"); } U',
  'function f() { if (at) { const fetch = require("x"); U } return U } f();', 'function f() { if (!at) { const fetch = require("x"); } return U } f();', 'function f() { if (at) { var fetch = require("x"); } return U } f();',
  'switch (2) { case 1: let fetch = require("x"); } U', 'for (const fetch = require("x").b; !at;) {} U', 'try { throw 1 } catch { const fetch = require("x"); U } U', 'class C { static { { const fetch = require("x"); U } U } }',
  '{ const fetch = require("a"); U } { const fetch = require("b"); U }', 'function f(fetch) { { const fetch = require("x"); U } return U } f(1);', '(() => { { const fetch = require("x"); U } U })();',
  'const fetch = 1; { const fetch = require("x"); U } U', '(function fetch() { { const fetch = require("x"); } U })();', '{ function g() { return U } const fetch = require("x"); g(); } U', 'const fetch = require("x"); U', 'var fetch = require("x"); U',
];

/** What it takes for a mark of CommonJS, and binds as an export. */
const EXPORTED = [
  'exports.fetch = 1; U', 'exports.fetch = exports.a = 1; U', 'module.exports.fetch = 1; U', 'module.exports = { fetch: 1 }; U', 'module.exports = {}; const fetch = 1; U', 'const fetch = 1; module.exports = { fetch }; U', 'exports.a = 1; var fetch = 1; U',
  'module.exports = function fetch() { U }; module.exports(); U', 'module.exports = class fetch {}; U', '{ const fetch = 1; exports.fetch = fetch; } U', 'function f() { exports.fetch = 1; U } f(); U', '{ const module = { exports: {} }; module.exports.fetch = 1; } U',
  'Object.defineProperty(exports, "fetch", { value: 1 }); U', 'Object.defineProperty(module.exports, "fetch", { get: () => 1 }); U', 'require("x"); { const fetch = 1; } U',
];

/** `this.x =`, and an assignment to what a name holds or to its prototype. */
const ASSIGNED = [
  'at(9); this.fetch = 1; U', 'at(9); this.fetch = 1; const fetch = 2; U', 'at(9); this.fetch; let fetch = 2; U', 'at(9); { this.fetch = 1; } U', 'function F() { this.fetch = 1; U } new F();', 'const F = function () { this.fetch = 1; U }; new F();', 'class C { constructor() { this.fetch = 1; U } } new C();',
  'class C { static fetch = 1; static { this.fetch = 1; U } }', 'const that = this; at(9); that.fetch = 1; U', 'function f() { const that = this; that.fetch = 1; U } new f();', '(() => { at(9); this.fetch = 1; U })();',
  'const N = {}; N.fetch = 1; U', 'const N = {}; N.fetch = {}; N.fetch.a = 1; U', 'const N = {}; N.fetch = function () { return U }; N.fetch();', 'const N = {}; N.fetch = class { static { U } };', 'function F() {} F.fetch = 1; U', 'class F {} F.fetch = 1; U',
  'function F() {} F.prototype.fetch = function () { return U }; new F().fetch();', 'function F() {} F.prototype = { fetch() { return U } }; new F().fetch();', 'function F() {} Object.defineProperty(F.prototype, "fetch", { value: () => U }); new F().fetch();',
  'const N = {}; Object.defineProperty(N, "fetch", { value: 1 }); U', 'at(9); fetch.a = 1; U', 'at(9); fetch.a = {}; fetch.a.b = 1; U', '{ const fetch = {}; fetch.a = 1; U } U', 'const fetch = {}; fetch.a = 1; U', 'function f() { function fetch() {} fetch.a = 1; U } f(); U', 'function f() { var fetch = fetch || {}; fetch.a = 1; U } f(); U',
  '{ class fetch {} fetch.prototype.a = 1; U } U', 'let M; const N = M = {}; N.fetch = 1; U',
];

/** A comment, which declares nothing when the program runs. */
const COMMENTED = [
  '/** @typedef {number} fetch */ U', '/** @typedef {number} fetch */ const fetch = 1; U', '/** @typedef {number} a.fetch */ U', '/** @callback fetch */ U', '/** @enum {number} */ const E = { fetch: 1 }; U', '{ /** @enum {number} */ const fetch = { a: 1 }; } U',
  '/** @enum {number} */ exports.fetch = { a: 1 }; U', '/** @typedef {number} */ exports.fetch; U', "/** @import { fetch } from 'x' */ U", "/** @import { fetch } from 'x' */ const fetch = 1; U", "/** @import fetch from 'x' */ U", "/** @import * as fetch from 'x' */ U",
  '/** @template fetch */ function f(a) { return U } f();', '/** @template fetch */ class C { static { U } }', '/** @param {number} fetch */ function f(a) { return U } f();', '/** @class */ function f(fetch) { return U } f(1);', '/** @constructor */ function f() { { const fetch = 1; } return U } f();',
  '/** @overload @param {number} fetch */ function f(a) { return U } f();', '/** @type {typeof fetch} */ const a = 1; U', '/** @namespace fetch */ U', '/** @this {fetch} */ function f() { return U } f();',
];

/** What it binds by whether the code is strict. */
const IN_BLOCKS = [
  '{ function fetch() {} U } U', '"use strict"; { function fetch() {} U } U', 'function f() { if (at) { function fetch() {} } return U } f();', 'function f() { "use strict"; if (at) { function fetch() {} } return U } f();', '{ async function fetch() {} } U', '{ function* fetch() {} } U',
  'function f() { let g; { function fetch() {} g = fetch; } return U } f();', 'switch (1) { case 1: function fetch() {} } U', 'function f(fetch) { { function fetch() {} } return U } f(1);',
];

export const SCRIPTS = {
  'bindVariableDeclarationOrBindingElement': REQUIRED,
  'setCommonJsModuleIndicator and the exports': EXPORTED,
  'bindThisPropertyAssignment and bindSpecialPropertyAssignment': ASSIGNED,
  'bindJSDoc': COMMENTED,
  'bindFunctionDeclaration': IN_BLOCKS,
} as const;

/** Each with its uses numbered, as a script and with the syntax of a module. */
export const scriptsOf = (templates: readonly string[]): { readonly text: string; readonly isModule: boolean; readonly kind: 'js' }[] => templates.flatMap((template) => {
  let use = -1;
  const text = template.replaceAll(/\bU\b/g, () => {
    use += 1;
    return `(at(${String(use)}), see(/*U*/fetch))`;
  });
  return [false, true].map((isModule) => ({ text: (isModule ? 'export {}; ' : '') + text, isModule, kind: 'js' as const }));
});
