/**
 * Tests for link-validator.ts
 *
 * Validates link validation logic for all link types:
 * - local_file (with and without anchors)
 * - anchor (in same file)
 * - external URLs
 * - email links
 * - unknown link types
 */


import { writeFile } from 'node:fs/promises';


import { type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal, normalizePath } from '@vibe-agent-toolkit/utils/io';
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

import { fragmentIndex, validateLink, type FragmentIndex } from '../../src/link-validator.js';
import { ResourceRegistry } from '../../src/resource-registry.js';
import { crawlInRun } from '../helpers/population-run.js';
import { assertValidation, createGitRepo, createLink, linkOptions, setupSubdirTestSuite, type ValidateLinkOptions } from '../test-helpers.js';

/**
 * Helper to test that a non-ignored file linking to a gitignored file returns an error.
 *
 * Returns the issue it asserted on so the caller can add a case-specific
 * assertion in its own body — the shared expectations here are invisible both to
 * a human reader of the test and to static analysis.
 */
async function assertGitignoreError(
  gitRoot: string,
  linkHref: string,
  linkText: string,
): Promise<ValidationIssue | null> {
  const sourceFile = safePath.join(gitRoot, 'source.md');
  const link = createLink('local_file', linkHref, linkText, 1);
  const headingsMap = fragmentIndex();

  return assertValidation(
    {
      sourceFile,
      link,
      headingsMap,
      expected: {
        code: 'LINK_TO_GITIGNORED',
        messageContains: 'gitignored',
        hasSuggestion: false,
      },
      validationOptions: {
        projectRoot: gitRoot,
        skipGitIgnoreCheck: false,
      },
    },
    expect
  );
}

// Test fixtures directory
const FIXTURES_DIR = safePath.resolve(import.meta.dirname, '../../test-fixtures');

// Common test file paths
const VALID_MD = 'valid.md';
const BROKEN_FILE_MD = 'broken-file.md';
const TARGET_MD = 'target.md';

// Common heading data
const VALID_ANCHOR_HEADING = { text: 'Valid Anchor', slug: 'valid-anchor' };
const HEADING_ANCHOR_HEADING = { text: 'Heading Anchor', slug: 'heading-anchor' };

// Common test links
const NONEXISTENT_FILE_LINK = './nonexistent.md';
const NONEXISTENT_ANCHOR = '#nonexistent';
const TARGET_FILE_LINK = './target.md';

/**
 * Build the standard headings map used in anchor-validation tests:
 * a single entry mapping `sourceFile` to the slug of HEADING_ANCHOR_HEADING.
 */
function makeAnchorHeadingsMap(sourceFile: string): FragmentIndex {
  return fragmentIndex([
    [sourceFile, new Set([HEADING_ANCHOR_HEADING.slug.toLowerCase()])],
  ]);
}

/**
 * Crawl a directory into a fresh ResourceRegistry and run validation.
 * Extracted to eliminate the repeated 3-line setup in cross-format anchor tests.
 */
async function crawlAndValidate(
  dir: string,
  validateOptions?: { checkHtmlAnchors?: boolean },
): Promise<Awaited<ReturnType<ResourceRegistry['validate']>>> {
  const reg = new ResourceRegistry({ baseDir: dir });
  await crawlInRun(reg, { ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], baseDir: dir });
  return reg.validate({ skipGitIgnoreCheck: true, ...validateOptions });
}

/**
 * Assert a directory-target link validates as `expected` against a temp projectRoot.
 * Collapses the repeated assertValidation scaffold shared by the directory-link tests.
 *
 * Returns the issue (or null) so each caller can restate its own contract in its
 * own body rather than leaving it hidden behind this helper.
 */
async function assertDirLink(
  sourceFile: string,
  projectRoot: string,
  link: ReturnType<typeof createLink>,
  expected: ValidateLinkOptions['expected'],
): Promise<ValidationIssue | null> {
  return assertValidation(
    {
      sourceFile,
      link,
      headingsMap: fragmentIndex(),
      expected,
      validationOptions: { projectRoot, skipGitIgnoreCheck: true },
    },
    expect,
  );
}

describe('validateLink', () => {
  describe('local_file links', () => {
    it('should validate valid relative path', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('local_file', TARGET_FILE_LINK, 'Link to target', 3);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should validate valid relative path with ../', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, 'subdir', 'nested.md');
      const link = createLink('local_file', '../target.md', 'Link to parent', 1);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should detect broken file link', async () => {
      const issue = await assertValidation(
        {
          sourceFile: safePath.join(FIXTURES_DIR, BROKEN_FILE_MD),
          link: createLink('local_file', NONEXISTENT_FILE_LINK, 'Broken link', 3),
          headingsMap: fragmentIndex(),
          expected: {
            code: 'LINK_BROKEN_FILE',
            messageContains: ['File not found', 'nonexistent.md'],
            hasSuggestion: false,
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_BROKEN_FILE');
    });

    it('should detect case mismatch in filename', async () => {
      // Create a temporary file with specific case
      const fs = await import('node:fs');
      const tempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'case-test-'));
      const actualFileName = 'TestFile.md';
      const targetFile = safePath.join(tempDir, actualFileName);
      const sourceFile = safePath.join(tempDir, 'source.md');

      try {
        fs.writeFileSync(targetFile, '# Test\n');
        fs.writeFileSync(sourceFile, '');

        // Try to validate link with wrong case
        const issue = await assertValidation(
          {
            sourceFile,
            link: createLink('local_file', './testfile.md', 'Wrong case link', 3),
            headingsMap: fragmentIndex(),
            expected: {
              code: 'LINK_BROKEN_FILE',
              messageContains: ['case mismatch', 'TestFile.md', 'testfile.md'],
              hasSuggestion: true,
            },
          },
          expect,
        );
        // Positive control on the helper: the caller asserts the outcome itself.
        expect(issue?.code).toBe('LINK_BROKEN_FILE');
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should validate local file with valid anchor', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const targetFile = safePath.join(FIXTURES_DIR, TARGET_MD);
      const link = createLink('local_file', './target.md#valid-anchor', 'Link with anchor', 5);

      const headingsMap = fragmentIndex([
        [targetFile, new Set([VALID_ANCHOR_HEADING.slug.toLowerCase()])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should detect broken anchor in local file', async () => {
      const targetFile = safePath.join(FIXTURES_DIR, TARGET_MD);
      const issue = await assertValidation(
        {
          sourceFile: safePath.join(FIXTURES_DIR, 'broken-anchor.md'),
          link: createLink('local_file', './target.md#nonexistent-heading', 'Broken anchor', 3),
          headingsMap: fragmentIndex([
            [targetFile, new Set([VALID_ANCHOR_HEADING.slug.toLowerCase()])],
          ]),
          expected: {
            code: 'LINK_BROKEN_ANCHOR',
            messageContains: ['Anchor not found', 'nonexistent-heading'],
            hasSuggestion: false,
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_BROKEN_ANCHOR');
    });

    it('treats leading-/ filesystem path with no projectRoot as absolute_no_root', async () => {
      // Per RFC 3986 §4.2, leading-/ is an absolute-path reference. Without a
      // configured projectRoot we surface broken_file with the absolute_no_root
      // message. Use a literal leading-/ href so the test is meaningful on
      // Windows too (where safePath.join would produce C:/... and miss the
      // leading-/ branch entirely).
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('local_file', '/does/not/exist.md', 'Absolute path');
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).not.toBeNull();
      expect(result?.code).toBe('LINK_BROKEN_FILE');
      expect(result?.message).toContain('requires a configured projectRoot');
    });

    it('should resolve percent-encoded paths to existing files', async () => {
      const fs = await import('node:fs');
      const tempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'encoded-path-'));
      const filesDir = safePath.join(tempDir, 'files');
      mkdirSyncReal(filesDir, { recursive: true });
      const targetFile = safePath.join(filesDir, 'My Document Name.pdf');
      const sourceFile = safePath.join(tempDir, 'index.md');

      try {
        fs.writeFileSync(targetFile, 'fake pdf content');
        fs.writeFileSync(sourceFile, '');

        const link = createLink('local_file', 'files/My%20Document%20Name.pdf', 'PDF link', 3);
        const headingsMap = fragmentIndex();

        const result = await validateLink(link, sourceFile, headingsMap);

        expect(result).toBeNull();
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('anchor links', () => {
    it('should validate valid anchor in current file', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const issue = await assertValidation(
        {
          sourceFile,
          link: createLink('anchor', '#heading-anchor', 'Anchor link', 5),
          headingsMap: makeAnchorHeadingsMap(sourceFile),
          expected: null,
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue).toBeNull();
    });

    it('should detect broken anchor in current file', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const issue = await assertValidation(
        {
          sourceFile,
          link: createLink('anchor', NONEXISTENT_ANCHOR, 'Broken anchor', 10),
          headingsMap: makeAnchorHeadingsMap(sourceFile),
          expected: {
            code: 'LINK_BROKEN_ANCHOR',
            messageContains: ['Anchor not found', NONEXISTENT_ANCHOR],
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_BROKEN_ANCHOR');
    });

    it('should perform case-insensitive anchor matching', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const issue = await assertValidation(
        {
          sourceFile,
          link: createLink('anchor', '#HEADING-ANCHOR', 'Case mismatch', 5),
          headingsMap: makeAnchorHeadingsMap(sourceFile),
          expected: null,
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue).toBeNull();
    });

    it('should validate anchors in nested headings', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, 'complex.md');
      const link = createLink('anchor', '#nested-child', 'Nested heading', 10);

      const headingsMap = fragmentIndex([
        [sourceFile, new Set(['parent-heading', 'nested-child'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should return error when file has no headings', async () => {
      const issue = await assertValidation(
        {
          sourceFile: safePath.join(FIXTURES_DIR, VALID_MD),
          link: createLink('anchor', '#any-heading', 'No headings', 5),
          headingsMap: fragmentIndex([[safePath.join(FIXTURES_DIR, VALID_MD), new Set<string>()]]),
          expected: {
            code: 'LINK_BROKEN_ANCHOR',
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_BROKEN_ANCHOR');
    });
  });

  describe('external links', () => {
    it('should return null for HTTP URL (external links not validated)', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('external', 'http://example.com', 'HTTP link', 6);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should return null for HTTPS URL (external links not validated)', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('external', 'https://example.com/path', 'HTTPS link', 7);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });
  });

  describe('email links', () => {
    it('should return null for valid email', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('email', 'mailto:test@example.com', 'Email link', 8);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should return null for email without mailto:', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('email', 'test@example.com', 'Plain email', 9);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });
  });

  describe('unknown link types', () => {
    it('should return warning for unknown protocol', async () => {
      const issue = await assertValidation(
        {
          sourceFile: safePath.join(FIXTURES_DIR, VALID_MD),
          link: createLink('unknown', 'ftp://example.com/file', 'FTP link', 10),
          headingsMap: fragmentIndex(),
          expected: {
            code: 'LINK_UNKNOWN',
            messageContains: 'Unknown link type',
            link: 'ftp://example.com/file',
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_UNKNOWN');
    });

    it('should return warning for other unknown link', async () => {
      const issue = await assertValidation(
        {
          sourceFile: safePath.join(FIXTURES_DIR, VALID_MD),
          link: createLink('unknown', 'tel:+1234567890', 'Tel link', 11),
          headingsMap: fragmentIndex(),
          expected: {
            code: 'LINK_UNKNOWN',
          },
        },
        expect,
      );
      // Positive control on the helper: the caller asserts the outcome itself.
      expect(issue?.code).toBe('LINK_UNKNOWN');
    });
  });

  describe('cross-platform path handling', () => {
    it('should handle Unix-style paths', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('local_file', TARGET_FILE_LINK, 'Unix path');
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should handle paths with mixed separators', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      // Node's path.resolve will normalize this correctly on all platforms
      const link = createLink('local_file', './subdir/nested.md', 'Mixed path');
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });
  });

  describe('edge cases', () => {
    it('should handle link without line number', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('anchor', '#heading-anchor', 'No line number');
      delete link.line;

      const headingsMap = fragmentIndex([
        [sourceFile, new Set(['heading-anchor'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should handle empty anchor after #', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('anchor', '#', 'Empty anchor', 5);

      const headingsMap = fragmentIndex([
        [sourceFile, new Set(['heading'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).not.toBeNull();
      expect(result?.code).toBe('LINK_BROKEN_ANCHOR');
    });

    it('should handle file path with anchor where file does not exist', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('local_file', './nonexistent.md#heading', 'Broken file with anchor', 5);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      // Should fail on file check, not anchor check
      expect(result).not.toBeNull();
      expect(result?.code).toBe('LINK_BROKEN_FILE');
    });

    it('should handle file with only anchor (empty file path)', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      // The parser classifies anchor-only hrefs as 'anchor', not 'local_file'.
      // If a synthetic ResourceLink slips through with type='local_file' and an
      // anchor-only href, validateLocalFileLink returns null (treats it as
      // valid no-op) instead of synthesizing a broken_file against cwd.
      const link = createLink('local_file', '#heading', 'Anchor as file', 5);

      const targetFile = safePath.join(FIXTURES_DIR, 'target.md');
      const headingsMap = fragmentIndex([
        [targetFile, new Set(['heading'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });

    it('should handle multiple nested levels', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, 'complex.md');
      const link = createLink('anchor', '#deeply-nested', 'Deep nesting', 20);

      const headingsMap = fragmentIndex([
        [sourceFile, new Set(['level-1', 'level-2', 'level-3', 'deeply-nested'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).toBeNull();
    });
  });

  describe('validation issue structure', () => {
    it('should include all required fields in error issue', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, BROKEN_FILE_MD);
      const link = createLink('local_file', NONEXISTENT_FILE_LINK, 'Broken', 3);
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result).not.toBeNull();
      expect(result).toHaveProperty('location');
      expect(result).toHaveProperty('line');
      expect(result).toHaveProperty('code');
      expect(result).toHaveProperty('link');
      expect(result).toHaveProperty('message');
      // The remedy is the registry's `fix`; a per-issue `suggestion` is present only
      // when the builder has something specific to say (e.g. a case-mismatch spelling).
      expect(result).toHaveProperty('fix');
      expect(result).not.toHaveProperty('suggestion');

      // `location` is contractually relative, never absolute. With no
      // projectRoot supplied, the library entry point falls back to the process
      // CWD (see `locationRoot`) rather than emitting the absolute path.
      expect(result?.location).toBe(issueLocation(sourceFile, process.cwd()));
      expect(result?.line).toBe(3);
      expect(result?.link).toBe(NONEXISTENT_FILE_LINK);
    });

    // These two used to pin `suggestion: ''` — a field that said nothing, copied
    // from one builder to the next. A builder with no specific remedy now omits
    // the field; the registry's `fix` is the remedy every issue carries.
    it('carries the registry remedy and no empty suggestion on a broken file issue', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, BROKEN_FILE_MD);
      const link = createLink('local_file', NONEXISTENT_FILE_LINK, 'Broken');
      const headingsMap = fragmentIndex();

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result?.fix).toBeTruthy();
      expect(result).not.toHaveProperty('suggestion');
    });

    it('carries the registry remedy and no empty suggestion on a broken anchor issue', async () => {
      const sourceFile = safePath.join(FIXTURES_DIR, VALID_MD);
      const link = createLink('anchor', NONEXISTENT_ANCHOR, 'Broken');
      const headingsMap = fragmentIndex([
        [sourceFile, new Set(['valid'])],
      ]);

      const result = await validateLink(link, sourceFile, headingsMap);

      expect(result?.fix).toBeTruthy();
      expect(result).not.toHaveProperty('suggestion');
    });
  });

  describe('gitignored files', () => {
    let tempDir: string;
    let gitRoot: string;
    const GITIGNORE_FILE = '.gitignore';

    beforeEach(async () => {
      const fs = await import('node:fs');

      // Create temp directory with git repo
      tempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'link-validator-gitignore-'));
      gitRoot = tempDir;

      // Initialize git repo properly (git check-ignore needs a real repo)
      createGitRepo(gitRoot);
    });

    afterEach(async () => {
      const fs = await import('node:fs');
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('should return error for links to gitignored files', async () => {
      const fs = await import('node:fs');

      // Create .gitignore file
      const gitignorePath = safePath.join(gitRoot, GITIGNORE_FILE);
      fs.writeFileSync(gitignorePath, 'ignored.md\n');

      // Create gitignored file
      const ignoredFile = safePath.join(gitRoot, 'ignored.md');
      fs.writeFileSync(ignoredFile, '# Ignored');

      // Create source file
      const sourceFile = safePath.join(gitRoot, 'source.md');
      fs.writeFileSync(sourceFile, '# Source');

      const issue = await assertGitignoreError(gitRoot, './ignored.md', 'Link to ignored');

      // The issue must be attributed to the offending href, not to the source file.
      expect(issue?.link).toBe('./ignored.md');
    });

    it('should pass for links to non-gitignored files in git repo', async () => {
      const fs = await import('node:fs');

      // Create .gitignore file (ignoring other files)
      const gitignorePath = safePath.join(gitRoot, GITIGNORE_FILE);
      fs.writeFileSync(gitignorePath, 'other.md\n');

      // Create non-gitignored file
      const targetFile = safePath.join(gitRoot, 'target.md');
      fs.writeFileSync(targetFile, '# Target');

      // Create source file
      const sourceFile = safePath.join(gitRoot, 'source.md');
      fs.writeFileSync(sourceFile, '# Source');

      const link = createLink('local_file', TARGET_FILE_LINK, 'Link to target', 1);
      const headingsMap = fragmentIndex();

      const issue = await assertValidation(
        {
          sourceFile,
          link,
          headingsMap,
          expected: null,
          validationOptions: {
            projectRoot: gitRoot,
            skipGitIgnoreCheck: false,
          },
        },
        expect
      );

      // .gitignore lists only other.md, so target.md must survive the enabled
      // gitignore check (skipGitIgnoreCheck: false) with no issue at all.
      expect(issue).toBeNull();
    });

    it('should return error for links to gitignored directories', async () => {
      const fs = await import('node:fs');

      // Create .gitignore file
      const gitignorePath = safePath.join(gitRoot, GITIGNORE_FILE);
      fs.writeFileSync(gitignorePath, 'private/\n');

      // Create gitignored directory with file
      const privateDir = safePath.join(gitRoot, 'private');
      mkdirSyncReal(privateDir);
      const ignoredFile = safePath.join(privateDir, 'secret.md');
      fs.writeFileSync(ignoredFile, '# Secret');

      // Create source file
      const sourceFile = safePath.join(gitRoot, 'source.md');
      fs.writeFileSync(sourceFile, '# Source');

      const issue = await assertGitignoreError(gitRoot, './private/secret.md', 'Link to secret');

      // The gitignore rule is on the directory (`private/`), but the reported
      // target must be the file the author actually linked to.
      expect(issue?.message).toContain('secret.md');
    });
  });

  describe('cross-format anchor validation', () => {
    const suite = setupSubdirTestSuite('cross-format-suite-');

    beforeAll(suite.beforeAll);
    afterAll(suite.afterAll);
    beforeEach(suite.beforeEach);

    it('skips markdown → HTML anchors by default, flags missing ones only under checkHtmlAnchors', async () => {
      // guide.md links to page.html#intro (valid id) and page.html#nope (no such id)
      await writeFile(
        safePath.join(suite.tempDir, 'guide.md'),
        '[a](./page.html#intro)\n[b](./page.html#nope)\n',
        'utf-8',
      );
      await writeFile(
        safePath.join(suite.tempDir, 'page.html'),
        '<html><body><h2 id="intro">Intro</h2></body></html>',
        'utf-8',
      );

      // Default: HTML fragment sets are not statically authoritative (ids can be
      // runtime-defined by JS), so neither anchor is flagged.
      const byDefault = await crawlAndValidate(suite.tempDir);
      expect(byDefault.issues.filter((i) => i.code === 'LINK_BROKEN_ANCHOR')).toHaveLength(0);

      // Opt-in strict: #nope has no matching id and is flagged; #intro resolves.
      const strict = await crawlAndValidate(suite.tempDir, { checkHtmlAnchors: true });
      const brokenAnchors = strict.issues.filter((i) => i.code === 'LINK_BROKEN_ANCHOR');
      expect(brokenAnchors).toHaveLength(1);
      expect(brokenAnchors[0]?.message).toContain('nope');
    });

    it('validates HTML → markdown anchors (zero broken-anchor)', async () => {
      // page.html links to guide.md#my-heading — heading slug matches
      await writeFile(
        safePath.join(suite.tempDir, 'page.html'),
        '<html><body><a href="./guide.md#my-heading">x</a></body></html>',
        'utf-8',
      );
      await writeFile(
        safePath.join(suite.tempDir, 'guide.md'),
        '## My Heading\n',
        'utf-8',
      );

      const result = await crawlAndValidate(suite.tempDir);

      const brokenAnchors = result.issues.filter((i) => i.code === 'LINK_BROKEN_ANCHOR');
      expect(brokenAnchors).toHaveLength(0);
    });

    it('skips anchor check for a non-indexed target file', async () => {
      // doc.md links to external.md#whatever — external.md is NOT present/crawled
      await writeFile(
        safePath.join(suite.tempDir, 'doc.md'),
        '[x](./external.md#whatever)\n',
        'utf-8',
      );
      // external.md intentionally absent

      const result = await crawlAndValidate(suite.tempDir);

      const brokenFiles = result.issues.filter((i) => i.code === 'LINK_BROKEN_FILE');
      const brokenAnchors = result.issues.filter((i) => i.code === 'LINK_BROKEN_ANCHOR');

      // The file is missing → LINK_BROKEN_FILE emitted
      expect(brokenFiles.length).toBeGreaterThan(0);
      // But no LINK_BROKEN_ANCHOR — target is un-indexed so anchor check is skipped
      expect(brokenAnchors).toHaveLength(0);
    });

    it('does not flag inline data:/blob: resources as LINK_UNKNOWN', async () => {
      // Inline images (data: URIs) and object URLs (blob:) are self-contained —
      // there is nothing to fetch or resolve, so they must not surface as
      // "unknown link type" warnings. Common pattern: inline SVG/PNG/GIF logos.
      await writeFile(
        safePath.join(suite.tempDir, 'page.html'),
        '<html><body>' +
          '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="">' +
          '<img src="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E" alt="">' +
          '<img src="blob:https://example.com/550e8400-uuid" alt="">' +
          '</body></html>',
        'utf-8',
      );

      const result = await crawlAndValidate(suite.tempDir);

      expect(result.issues.filter((i) => i.code === 'LINK_UNKNOWN')).toHaveLength(0);
    });
  });

  describe('leading-/ links (RFC 3986 §4.2 absolute-path reference)', () => {
    let projectRoot: string;
    let sourceFile: string;

    beforeEach(async () => {
      const fs = await import('node:fs');
      projectRoot = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'leading-slash-'));
      // realpath to avoid macOS /private symlink mismatch with isWithinProject
      projectRoot = normalizePath(projectRoot, { within: projectRoot });
      const docsSub = safePath.join(projectRoot, 'docs', 'sub');
      mkdirSyncReal(docsSub, { recursive: true });
      const targetFile = safePath.join(projectRoot, 'docs', 'foo.md');
      sourceFile = safePath.join(docsSub, 'page.md');
      fs.writeFileSync(targetFile, '# Foo\n\n## Section A\n');
      fs.writeFileSync(sourceFile, '# Page\n');
    });

    afterEach(async () => {
      const fs = await import('node:fs');
      fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    it('resolves /docs/foo.md against projectRoot', async () => {
      const link = createLink('local_file', '/docs/foo.md', 'Leading slash', 1);
      const result = await validateLink(link, sourceFile, fragmentIndex(), linkOptions({
        projectRoot,
        skipGitIgnoreCheck: true,
      }));
      expect(result).toBeNull();
    });

    it('emits absolute_no_root broken_file when projectRoot is undefined', async () => {
      const link = createLink('local_file', '/docs/foo.md', 'Leading slash', 1);
      const result = await validateLink(link, sourceFile, fragmentIndex(), linkOptions({
        skipGitIgnoreCheck: true,
      }));
      expect(result).not.toBeNull();
      expect(result?.code).toBe('LINK_BROKEN_FILE');
      expect(result?.message).toContain('requires a configured projectRoot');
    });

    it('emits absolute_escapes_root broken_file when leading-/ escapes projectRoot', async () => {
      const link = createLink('local_file', '/../escape.md', 'Escape', 1);
      const result = await validateLink(link, sourceFile, fragmentIndex(), linkOptions({
        projectRoot,
        skipGitIgnoreCheck: true,
      }));
      expect(result).not.toBeNull();
      expect(result?.code).toBe('LINK_BROKEN_FILE');
      expect(result?.message).toContain('escapes the project root via path traversal');
    });

    it('resolves anchor on leading-/ link', async () => {
      const link = createLink('local_file', '/docs/foo.md#section-a', 'Leading slash anchor', 1);
      const headings = fragmentIndex([
        [
          safePath.join(projectRoot, 'docs', 'foo.md'),
          new Set(['foo', 'section-a']),
        ],
      ]);
      const result = await validateLink(link, sourceFile, headings, linkOptions({
        projectRoot,
        skipGitIgnoreCheck: true,
      }));
      expect(result).toBeNull();
    });

    it('passes when leading-/ target is an existing directory', async () => {
      // /docs/ resolves to projectRoot/docs (an existing directory) — must be valid.
      const issue = await assertDirLink(sourceFile, projectRoot, createLink('local_directory', '/docs/', 'Directory target', 1), null);

      expect(issue, 'leading-/ directory target /docs/ exists and must not be flagged').toBeNull();
    });

    it('passes when relative link target is an existing directory', async () => {
      // sourceFile is in projectRoot/docs/sub; ../  resolves to projectRoot/docs.
      const issue = await assertDirLink(sourceFile, projectRoot, createLink('local_directory', '../', 'Relative directory target', 1), null);

      expect(issue, 'relative directory target ../ resolves inside projectRoot and must not be flagged').toBeNull();
    });

    it('emits broken_file for a link to a missing/renamed directory', async () => {
      // /nonexistent/ resolves to a path that does not exist — must still be an error.
      const issue = await assertDirLink(
        sourceFile,
        projectRoot,
        createLink('local_directory', '/nonexistent/', 'Missing directory', 1),
        { code: 'LINK_BROKEN_FILE', messageContains: 'File not found' },
      );

      // The error must name the missing directory href, so the author can find it.
      expect(issue?.link).toBe('/nonexistent/');
    });

    it('passes for [/docs/](/docs/) where /docs/ resolves to an existing directory', async () => {
      // Absolute-path directory link: /docs/ resolves to projectRoot/docs (exists).
      const issue = await assertDirLink(sourceFile, projectRoot, createLink('local_directory', '/docs/', '[/docs/](/docs/)', 1), null);

      expect(issue, 'link text that mirrors the href must not change the verdict for /docs/').toBeNull();
    });

    it('passes for [/docs](/docs) where /docs resolves to an existing directory (local_file type)', async () => {
      // Absolute bare dir name without trailing slash — classified local_file; existing dir passes.
      const issue = await assertDirLink(sourceFile, projectRoot, createLink('local_file', '/docs', '[/docs](/docs)', 1), null);

      expect(issue, 'a local_file-classified link to an existing directory must not be flagged').toBeNull();
    });

    it('never triggers a directory error for external folder-shaped URL', async () => {
      // https://x.com/docs/ is classified as external — validateLink must return null.
      const link = createLink('external', 'https://x.com/docs/', 'External dir URL', 1);
      const result = await validateLink(link, sourceFile, fragmentIndex(), linkOptions({
        projectRoot,
        skipGitIgnoreCheck: true,
      }));
      expect(result).toBeNull();
    });
  });

  describe('HTML directory links', () => {
    let htmlProjectRoot: string;
    let htmlSourceFile: string;

    beforeAll(async () => {
      const fs = await import('node:fs');
      htmlProjectRoot = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'html-dir-'));
      htmlProjectRoot = normalizePath(htmlProjectRoot, { within: htmlProjectRoot });
      const dirTarget = safePath.join(htmlProjectRoot, 'dir');
      mkdirSyncReal(dirTarget, { recursive: true });
      htmlSourceFile = safePath.join(htmlProjectRoot, 'page.html');
      fs.writeFileSync(htmlSourceFile, '<a href="dir/">Dir link</a>');
    });

    afterAll(async () => {
      const fs = await import('node:fs');
      fs.rmSync(htmlProjectRoot, { recursive: true, force: true });
    });

    it('passes for HTML href="dir/" where dir exists as a directory', async () => {
      const link = createLink('local_directory', 'dir/', 'Dir link', 1);
      const result = await validateLink(link, htmlSourceFile, fragmentIndex(), linkOptions({
        projectRoot: htmlProjectRoot,
        skipGitIgnoreCheck: true,
      }));
      expect(result).toBeNull();
      // Confirm no "directory" phrasing in result (result is null, so diagnostics contain none)
    });
  });
});

