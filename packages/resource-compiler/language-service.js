// The editor plugin as the TypeScript server finds it: by this file's name, since it knows nothing of `exports`, and
// with `require`, which must answer the function itself.
export { default, default as 'module.exports' } from './dist/language-service/index.js';
