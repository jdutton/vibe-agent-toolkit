/**
 * `@vibe-agent-toolkit/resources/testing`: contracts and fixtures shared by the
 * suites of more than one package, on a subpath so nothing here reaches the
 * runtime barrel.
 *
 * ⛔ Framework-free, as `@vibe-agent-toolkit/utils/testing` is: a published
 * subpath that imported a test framework would make it a runtime requirement
 * of every adopter importing it.
 */

export {
  BLOB_WRITER_CONTRACT,
  contractBlobRows,
  uncoveredBlobWrite,
  type BlobWriterContractCase,
  type BlobWriterContractFactory,
  type BlobWriterContractSubject,
} from './testing/blob-writer-contract.js';

// The extent tier's contract, run against the SQLite store and the store double alike.
export {
  EXTENT_WRITER_CONTRACT,
  type ExtentWriterContractCase,
  type ExtentWriterContractFactory,
  type ExtentWriterContractSubject,
} from './testing/extent-writer-contract.js';

// The row-set tier's writer contract, run against the SQLite store and the store double alike.
export {
  ROW_SET_WRITER_CONTRACT,
  contractRowSet,
  contractRowSetId,
  contractTsRowSet,
  contractTsRowSetId,
  uncoveredRowSetWrite,
  type RowSetWriterContractCase,
  type RowSetWriterContractFactory,
  type RowSetWriterContractSubject,
} from './testing/row-set-writer-contract.js';

// The reduce tier's writer contract, run against the SQLite store and the store double alike.
export {
  REDUCE_WRITER_CONTRACT,
  contractReduceRows,
  contractReduceSubject,
  contractReduceWrite,
  type ReduceWriterContractCase,
  type ReduceWriterContractFactory,
  type ReduceWriterContractSubject,
} from './testing/reduce-writer-contract.js';
export { EVICTION_LEAVES, budgetLeaving } from './testing/writer-contract-shared.js';

// The output caps a data-extractor job runs under where its caller names none, and a file past
// the byte cap, for suites seeding a data file past them. The caps stay off the package index.
export { DATA_OUTPUT_CAPS } from './parse-limits.js';
export { pastDataBytes } from './testing/data-cap-fixtures.js';

// A map's relations and stored rows, for a suite that writes them into a run database without running a map.
export { mapRoutesSpec, mapTableSpec } from './projection/map-relations.js';
export { encodedRows, MAP_INSTANCE } from './projection/map-row-sets.js';

// The one way a fixture writes a content key it did not compute from bytes, or a decision the router did not make.
export { testContentKey, testDecision, testKeyed } from './testing/test-content-key.js';

// The query lane's view of a projection, for suites that build one from fixture rows.
export { queryProjectionOf } from './projection/query-projection.js';
