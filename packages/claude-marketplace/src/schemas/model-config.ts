import { z } from 'zod';

export const ClaudeModelConfigSchema = z
  .looseObject({
    model: z.string().optional(),
    availableModels: z.array(z.string()).optional(),
  });

export type ClaudeModelConfig = z.infer<typeof ClaudeModelConfigSchema>;
