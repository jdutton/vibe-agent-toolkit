/**
 * The globals a module sees, and every member of each: what the language gives on the oldest Node that VAT
 * supports, less what reads a clock, the host's locale, memory or timing, schedules work or compiles text,
 * with `console` added. The context drops whatever is not here, so a new Node adds nothing.
 */

/** Some globals with the same members. `@@` stands for a well-known symbol. */
interface Listed {
  readonly names: string;
  /** The members of the global itself. */
  readonly own: string;
  /** The members of its prototype. */
  readonly proto?: string;
}

/** The members a global or an intrinsic may keep. */
export interface ListedMembers {
  readonly own: ReadonlySet<string>;
  readonly proto: ReadonlySet<string>;
}

function byName(listed: readonly Listed[]): ReadonlyMap<string, ListedMembers> {
  const words = (text: string): string[] => text.split(' ').filter((word) => word !== '');
  return new Map(listed.flatMap(({ names, own, proto = '' }) => words(names).map((name) => [name, { own: new Set(words(own)), proto: new Set(words(proto)) }])));
}

/** How the lists spell a property's key. */
export function spelled(key: string | symbol): string {
  return typeof key === 'string' ? key : `@@${String(key.description).replace('Symbol.', '')}`;
}

/** The members that every constructor has. */
const JUST_A_FUNCTION = 'length name prototype';

export const LISTED_GLOBALS: ReadonlyMap<string, ListedMembers> = byName([
  { names: 'Infinity NaN globalThis undefined', own: '' },
  {
    names: 'AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError',
    own: JUST_A_FUNCTION,
    proto: 'constructor message name',
  },
  {
    names: 'Array',
    own: '@@species from isArray length name of prototype',
    proto: '@@iterator @@unscopables at concat constructor copyWithin entries every fill filter find findIndex findLast findLastIndex '
      + 'flat flatMap forEach includes indexOf join keys lastIndexOf length map pop push reduce reduceRight reverse shift slice some '
      + 'sort splice toReversed toSorted toSpliced toString unshift values with',
  },
  {
    names: 'ArrayBuffer',
    own: '@@species isView length name prototype',
    proto: '@@toStringTag byteLength constructor detached maxByteLength resizable resize slice transfer transferToFixedLength',
  },
  {
    names: 'BigInt',
    own: 'asIntN asUintN length name prototype',
    proto: '@@toStringTag constructor toString valueOf',
  },
  {
    names: 'BigInt64Array BigUint64Array Float32Array Float64Array Int16Array Int32Array Int8Array Uint16Array Uint32Array Uint8Array '
      + 'Uint8ClampedArray',
    own: 'BYTES_PER_ELEMENT length name prototype',
    proto: 'BYTES_PER_ELEMENT constructor',
  },
  {
    names: 'Boolean',
    own: JUST_A_FUNCTION,
    proto: 'constructor toString valueOf',
  },
  {
    names: 'DataView',
    own: JUST_A_FUNCTION,
    proto: '@@toStringTag buffer byteLength byteOffset constructor getBigInt64 getBigUint64 getFloat32 getFloat64 getInt16 getInt32 '
      + 'getInt8 getUint16 getUint32 getUint8 setBigInt64 setBigUint64 setFloat32 setFloat64 setInt16 setInt32 setInt8 setUint16 '
      + 'setUint32 setUint8',
  },
  {
    names: 'Error',
    own: 'length name prepareStackTrace prototype stackTraceLimit',
    proto: 'constructor message name toString',
  },
  {
    names: 'Iterator',
    own: 'from length name prototype',
    proto: '@@iterator @@toStringTag constructor drop every filter find flatMap forEach map reduce some take toArray',
  },
  {
    names: 'JSON',
    own: '@@toStringTag isRawJSON parse rawJSON stringify',
  },
  {
    names: 'Map',
    own: '@@species groupBy length name prototype',
    proto: '@@iterator @@toStringTag clear constructor delete entries forEach get has keys set size values',
  },
  {
    names: 'Math',
    own: '@@toStringTag E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2 abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh '
      + 'exp expm1 floor fround hypot imul log log10 log1p log2 max min pow round sign sin sinh sqrt tan tanh trunc',
  },
  {
    names: 'Number',
    own: 'EPSILON MAX_SAFE_INTEGER MAX_VALUE MIN_SAFE_INTEGER MIN_VALUE NEGATIVE_INFINITY NaN POSITIVE_INFINITY isFinite isInteger '
      + 'isNaN isSafeInteger length name parseFloat parseInt prototype',
    proto: 'constructor toExponential toFixed toPrecision toString valueOf',
  },
  {
    names: 'Object',
    own: 'assign create defineProperties defineProperty entries freeze fromEntries getOwnPropertyDescriptor getOwnPropertyDescriptors '
      + 'getOwnPropertyNames getOwnPropertySymbols getPrototypeOf groupBy hasOwn is isExtensible isFrozen isSealed keys length name '
      + 'preventExtensions prototype seal setPrototypeOf values',
    proto: '__defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ __proto__ constructor hasOwnProperty isPrototypeOf '
      + 'propertyIsEnumerable toString valueOf',
  },
  {
    names: 'Proxy',
    own: 'length name revocable',
  },
  {
    names: 'Reflect',
    own: '@@toStringTag apply construct defineProperty deleteProperty get getOwnPropertyDescriptor getPrototypeOf has isExtensible '
      + 'ownKeys preventExtensions set setPrototypeOf',
  },
  {
    names: 'RegExp',
    own: '@@species length name prototype',
    proto: '@@match @@matchAll @@replace @@search @@split compile constructor dotAll exec flags global hasIndices ignoreCase multiline '
      + 'source sticky test toString unicode unicodeSets',
  },
  {
    names: 'Set',
    own: '@@species length name prototype',
    proto: '@@iterator @@toStringTag add clear constructor delete difference entries forEach has intersection isDisjointFrom isSubsetOf '
      + 'isSupersetOf keys size symmetricDifference union values',
  },
  {
    names: 'String',
    own: 'fromCharCode fromCodePoint length name prototype raw',
    proto: '@@iterator anchor at big blink bold charAt charCodeAt codePointAt concat constructor endsWith fixed fontcolor fontsize '
      + 'includes indexOf isWellFormed italics lastIndexOf length link match matchAll normalize padEnd padStart repeat replace '
      + 'replaceAll search slice small split startsWith strike sub substr substring sup toLowerCase toString toUpperCase toWellFormed '
      + 'trim trimEnd trimLeft trimRight trimStart valueOf',
  },
  {
    names: 'Symbol',
    own: 'asyncIterator for hasInstance isConcatSpreadable iterator keyFor length match matchAll name prototype replace search species '
      + 'split toPrimitive toStringTag unscopables',
    proto: '@@toPrimitive @@toStringTag constructor description toString valueOf',
  },
  {
    names: 'WeakMap',
    own: JUST_A_FUNCTION,
    proto: '@@toStringTag constructor delete get has set',
  },
  {
    names: 'WeakSet',
    own: JUST_A_FUNCTION,
    proto: '@@toStringTag add constructor delete has',
  },
  {
    names: 'decodeURI decodeURIComponent encodeURI encodeURIComponent isFinite isNaN parseFloat parseInt',
    own: 'length name',
  },
  { names: 'console', own: 'debug error info log warn' },
]);

const AN_ITERATOR = '@@toStringTag next';

/** The constructor of the error that `using` throws. An engine with no `using` cannot parse it. */
const SUPPRESSED = "(() => { try { using a = { [Symbol.dispose]() { throw 1; } }; void a; throw 2; } catch (error) { return error.constructor; } })()";

/** What code reaches by syntax alone, as an expression that reaches it, with the members it may keep. */
export const LISTED_BY_SYNTAX: ReadonlyMap<string, ReadonlySet<string>> = new Map(([
  ['Object.getPrototypeOf(Uint8Array)', '@@species from length name of prototype'],
  ['Object.getPrototypeOf(Uint8Array).prototype', '@@iterator @@toStringTag at buffer byteLength byteOffset constructor copyWithin entries every fill filter find '
    + 'findIndex findLast findLastIndex forEach includes indexOf join keys lastIndexOf length map reduce reduceRight reverse set slice some '
    + 'sort subarray toReversed toSorted toString values with'],
  ['(() => {}).constructor', JUST_A_FUNCTION],
  ['(() => {}).constructor.prototype', '@@hasInstance apply arguments bind call caller constructor length name toString'],
  ['(async () => {})().constructor', '@@species all allSettled any length name prototype race reject resolve withResolvers'],
  ['(async () => {})().constructor.prototype', '@@toStringTag catch constructor finally then'],
  ['Object.getPrototypeOf(async () => {})', '@@toStringTag constructor'],
  ['Object.getPrototypeOf(function* () {})', '@@toStringTag constructor prototype'],
  ['Object.getPrototypeOf(function* () {}).prototype', '@@toStringTag constructor next return throw'],
  ['Object.getPrototypeOf(async function* () {})', '@@toStringTag constructor prototype'],
  ['Object.getPrototypeOf(async function* () {}).prototype', '@@toStringTag constructor next return throw'],
  ['Object.getPrototypeOf(Object.getPrototypeOf(async function* () {}).prototype)', '@@asyncIterator'],
  ['Object.getPrototypeOf([].values())', AN_ITERATOR],
  ['Object.getPrototypeOf(new Map().values())', AN_ITERATOR],
  ['Object.getPrototypeOf(new Set().values())', AN_ITERATOR],
  ["Object.getPrototypeOf(''[Symbol.iterator]())", AN_ITERATOR],
  ["Object.getPrototypeOf(''.matchAll(/a/g))", AN_ITERATOR],
  ['Object.getPrototypeOf([].values().map((x) => x))', '@@toStringTag next return'],
  ['Object.getPrototypeOf(Iterator.from({ next() {} }))', 'next return'],
  [SUPPRESSED, JUST_A_FUNCTION],
  [`${SUPPRESSED}.prototype`, 'constructor message name'],
] satisfies [string, string][]).map(([expression, members]) => [expression, new Set(members.split(' '))]));
