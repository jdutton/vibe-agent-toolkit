/**
 * Test helpers for system tests
 *
 * Barrel re-export from focused modules.
 * All test files import from './test-helpers/index.js'.
 */

export {
  assertValidationFailureWithError,
  executeAndParseYaml,
  executeCli,
  executeCliAndParseYaml,
  executeCommandAndParse,
  executeScanAndParse,
  executeValidateAndParse,
  parseYamlOutput,
  testConfigError,
} from './cli-runner.js';
export type { CliResult } from './cli-runner.js';

export { reportData, reportFindings } from '../../report-envelope.js';

export { createTestTempDir } from '../test-common.js';
export {
  createTempProject,
  setupTestProject,
} from './project-setup.js';
export type { TestProjectOptions } from './project-setup.js';

export {
  executeRagCommandInEmptyProject,
  executeRagQueryAndExpectSuccess,
  FINDER_DS_STORE,
  setupIndexedRagTest,
  setupRagTestProject,
  setupRagTestSuite,
} from './rag-setup.js';

export {
  createInstalledSkillDir,
  executeSkillsCommandAndExpectYaml,
  setupInstallTestSuite,
} from './skills-setup.js';

export {
  createMarkdownWithFrontmatter,
  createSchemaFile,
  executeResourcesValidateWithSchema,
  setupSchemaAndValidate,
} from './frontmatter-setup.js';

export { createMarkdownGitFixture } from './projection-fixture.js';

export { expectSecsWithinRun } from './duration-bound.js';
