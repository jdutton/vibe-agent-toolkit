import { z } from 'zod';

export const McpServerPolicySchema = z
  .looseObject({
    name: z.string(),
  });

export type McpServerPolicy = z.infer<typeof McpServerPolicySchema>;
