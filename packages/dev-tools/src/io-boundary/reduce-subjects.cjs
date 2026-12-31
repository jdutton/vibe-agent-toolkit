/**
 * Each stored reduce, the step that runs it, and the one function the step records.
 *
 * CommonJS so `eslint.config.js` can import it with nothing built: it generates one
 * `local/sole-recording-handle` block per row. `zones.ts` holds the rows to the code, both ways.
 */

'use strict';

const REDUCE_SUBJECTS = [
  {
    reduce: 'tsconfig',
    step: 'packages/resources/src/projection/tsconfig-parse.ts',
    subject: 'packages/resources/src/projection/tsconfig-subject.ts',
    fn: 'parseTsconfigSubject',
  },
  {
    reduce: 'tsResolve',
    step: 'packages/resources/src/projection/ts-resolve-step.ts',
    subject: 'packages/resources/src/projection/ts-resolve-subject.ts',
    fn: 'resolveConfigSubject',
  },
  {
    reduce: 'mapDeclaration',
    step: 'packages/resources/src/projection/map-declarations.ts',
    subject: 'packages/resources/src/projection/map-declaration-subject.ts',
    fn: 'declareMap',
  },
];

module.exports = { REDUCE_SUBJECTS };
