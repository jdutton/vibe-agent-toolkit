/**
 * Zod schemas for the empirical compat harness.
 *
 * Strict per Postel's Law — VAT produces this data, so unknown fields are bugs.
 * Schemas mirror the design at docs/research/2026-MM-DD-runtime-compatibility-empirical.md.
 */

import { z } from 'zod';

export const TargetSchema = z.enum(['claude-chat', 'claude-cowork', 'claude-code']);
export type Target = z.infer<typeof TargetSchema>;

export const BucketSchema = z.enum(['own', 'official', 'community']);
export type Bucket = z.infer<typeof BucketSchema>;

export const DriverModeSchema = z.enum(['scripted', 'scripted-assisted', 'manual']);
export type DriverMode = z.infer<typeof DriverModeSchema>;

export const ExitStatusSchema = z.enum(['completed', 'timeout', 'error', 'user-aborted', 'skipped']);
export type ExitStatus = z.infer<typeof ExitStatusSchema>;

export const SkillSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local'), path: z.string() }),
  z.strictObject({ kind: z.literal('npm'), pkg: z.string(), version: z.string() }),
  z.strictObject({ kind: z.literal('git'), repo: z.url(), ref: z.string() }),
]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const ExpectedBehaviorSchema = z
  .strictObject({
    description: z.string(),
    invocationSignals: z.array(z.string()),
    artifacts: z.array(z.string()).optional(),
  });
export type ExpectedBehavior = z.infer<typeof ExpectedBehaviorSchema>;

export const TriggerPromptSchema = z
  .strictObject({
    id: z.string(),
    forSkillId: z.string(),
    prompt: z.string(),
    expectedBehavior: ExpectedBehaviorSchema,
    authoring: z.enum(['hand', 'llm-draft-human-edited']),
    kind: z.enum(['positive', 'paraphrase', 'edge', 'negative']),
    tag: z.string().optional(),
  });
export type TriggerPrompt = z.infer<typeof TriggerPromptSchema>;

export const CorpusEntrySchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    bucket: BucketSchema,
    source: SkillSourceSchema,
    skillRelPath: z.string(),
    declaredTargets: z.array(TargetSchema).optional(),
    expectedCapabilities: z.array(z.string()),
    triggerPromptRefs: z.array(z.string()).min(2),
    notes: z.string().optional(),
  });
export type CorpusEntry = z.infer<typeof CorpusEntrySchema>;

// No `version` field on either file: the `.strict()` schema is what decides
// whether a manifest can be read, and it moves with the shape for whoever
// edits it. An integer here only refused when a human remembered to bump it.
export const CorpusManifestSchema = z
  .strictObject({
    entries: z.array(CorpusEntrySchema),
    repeatN: z.int().positive().default(1),
  });
export type CorpusManifest = z.infer<typeof CorpusManifestSchema>;

export const TriggerPromptsFileSchema = z
  .strictObject({
    prompts: z.array(TriggerPromptSchema),
  });
export type TriggerPromptsFile = z.infer<typeof TriggerPromptsFileSchema>;

export const ObservationCodeSchema = z
  .strictObject({
    code: z.string(),
    description: z.string(),
    payload: z.record(z.string(), z.unknown()).optional(),
  });
export type ObservationCode = z.infer<typeof ObservationCodeSchema>;

export const VerdictCodeEntrySchema = z
  .strictObject({
    code: z.string(),
    observationCode: z.string(),
    description: z.string(),
  });

export const PerTargetPredictionSchema = z
  .strictObject({
    target: TargetSchema,
    verdicts: z.array(VerdictCodeEntrySchema),
    predictedOutcome: z.enum(['expected', 'needs-review', 'incompatible', 'undeclared']),
  });
export type PerTargetPrediction = z.infer<typeof PerTargetPredictionSchema>;

export const StaticPredictionSchema = z
  .strictObject({
    skillId: z.string(),
    observations: z.array(ObservationCodeSchema),
    verdictByTarget: z.array(PerTargetPredictionSchema),
    vatVersion: z.string(),
    predictionError: z.string().optional(),
  });
export type StaticPrediction = z.infer<typeof StaticPredictionSchema>;

export const ToolUseEventSchema = z
  .strictObject({
    name: z.string(),
    inputSummary: z.string(),
  });

export const InstallResultSchema = z
  .strictObject({
    ok: z.boolean(),
    notes: z.string(),
  });

export const RuntimeObservationSchema = z
  .strictObject({
    skillId: z.string(),
    target: TargetSchema,
    startedAt: z.iso.datetime(),
    durationMs: z.number().nonnegative(),
    exitStatus: ExitStatusSchema,
    invocationDetected: z.boolean(),
    outputText: z.string(),
    toolUseEvents: z.array(ToolUseEventSchema),
    errors: z.array(z.string()),
    installResult: InstallResultSchema,
    transcriptPath: z.string(),
    driverMode: DriverModeSchema,
    promptId: z.string(),
    attemptIdx: z.int().nonnegative(),
  });
export type RuntimeObservation = z.infer<typeof RuntimeObservationSchema>;

export const DeterministicClassSchema = z.enum([
  'invoked-output',
  'invoked-no-output',
  'not-invoked-engaged',
  'not-invoked-empty',
  'install-failed',
  'runtime-error',
  'refused',
  'timeout',
  'skipped',
]);
export type DeterministicClass = z.infer<typeof DeterministicClassSchema>;

export const JudgeVerdictSchema = z.enum(['completed', 'partial', 'failed', 'off-task', 'refused']);
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

export const JudgeResultSchema = z
  .strictObject({
    skillId: z.string(),
    target: TargetSchema,
    promptId: z.string(),
    attemptIdx: z.int().nonnegative(),
    verdict: JudgeVerdictSchema,
    rationale: z.string().max(240),
    confidence: z.enum(['high', 'medium', 'low']),
    judgeModel: z.string(),
    judgeCallRef: z.string().optional(),
  });
export type JudgeResult = z.infer<typeof JudgeResultSchema>;

/**
 * Verbatim record of a judge call — system prompt, user message, raw model
 * response blocks, usage, and identifying metadata. Persisted at
 * `judge-calls/<skillId>-<promptId>-<target>-<attemptIdx>.json` during the
 * judge phase so the `re-judge` subcommand can re-run the same user message
 * against a different model (or the same model with a freshly edited system
 * prompt) without re-spending operator hours on the run/install side.
 *
 * Strict (Postel's Law — VAT-emitted). The `responseContent` and
 * `responseUsage` fields hold opaque SDK shapes; z.unknown() preserves them
 * without claiming a fragile contract over the Anthropic response schema.
 */
export const JudgeCallArtifactSchema = z
  .strictObject({
    skillId: z.string(),
    target: TargetSchema,
    promptId: z.string(),
    attemptIdx: z.int().nonnegative(),
    judgeModel: z.string(),
    judgePromptSha: z.string(),
    systemPrompt: z.string(),
    userMessage: z.string(),
    responseContent: z.array(z.unknown()),
    responseUsage: z.unknown().optional(),
    requestId: z.string().optional(),
  });
export type JudgeCallArtifact = z.infer<typeof JudgeCallArtifactSchema>;

export const AgreementSchema = z.enum([
  'agree',
  'vat-pessimistic',
  'vat-optimistic',
  'ambiguous',
]);
export type Agreement = z.infer<typeof AgreementSchema>;

export const AttemptStatsSchema = z
  .strictObject({
    n: z.int().positive(),
    extendedFromN3: z.boolean(),
    byDeterministicClass: z.partialRecord(DeterministicClassSchema, z.int().nonnegative()),
    byJudgeVerdict: z.partialRecord(JudgeVerdictSchema, z.int().nonnegative()),
  });
export type AttemptStats = z.infer<typeof AttemptStatsSchema>;

export const JoinedMatrixRowSchema = z
  .strictObject({
    skillId: z.string(),
    bucket: BucketSchema,
    target: TargetSchema,
    promptId: z.string(),
    predicted: z.enum(['expected', 'needs-review', 'incompatible', 'undeclared']),
    observedDeterministic: DeterministicClassSchema,
    observedJudge: JudgeVerdictSchema.optional(),
    agreement: AgreementSchema,
    driverMode: DriverModeSchema,
    evidenceRefs: z.array(z.string()),
    attemptStats: AttemptStatsSchema,
    highVariance: z.boolean(),
  });
export type JoinedMatrixRow = z.infer<typeof JoinedMatrixRowSchema>;

export const RunMetadataSchema = z
  .strictObject({
    runId: z.string(),
    runDate: z.iso.datetime(),
    vatVersion: z.string(),
    nodeVersion: z.string(),
    bunVersion: z.string().optional(),
    judgeModel: z.string(),
    authMode: z.literal('subscription'),
    judgePromptSha: z.string(),
    triggerPromptsSha: z.string(),
    manifestSha: z.string(),
    claudeCodeVersion: z.string().optional(),
    runtimesCovered: z.array(TargetSchema),
    totalEntries: z.int().nonnegative(),
  });
export type RunMetadata = z.infer<typeof RunMetadataSchema>;
