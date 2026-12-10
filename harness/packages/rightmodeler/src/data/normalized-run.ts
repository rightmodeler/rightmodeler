import { z } from "zod";

const normalizedUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

// What a step was sent with besides its messages, in the OpenAI Chat Completions request shape. A
// reader keeps each one only when the trace records it in full.
const jsonSchemaObject = z.record(z.string(), z.json());
const toolDefinitionSchema = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: jsonSchemaObject,
    strict: z.boolean().optional(),
  }),
});
const toolChoiceSchema = z.union([
  z.enum(["auto", "none", "required"]),
  z.strictObject({
    type: z.literal("function"),
    function: z.strictObject({ name: z.string().min(1) }),
  }),
]);
const responseFormatSchema = z.union([
  z.strictObject({
    type: z.literal("json_schema"),
    json_schema: z.strictObject({
      name: z.string().min(1),
      schema: jsonSchemaObject,
      strict: z.boolean().optional(),
      description: z.string().optional(),
    }),
  }),
  z.strictObject({ type: z.literal("json_object") }),
]);

const normalizedStepSchema = z.strictObject({
  stepIndex: z.number().int().nonnegative(),
  model: z.string().min(1),
  systemPrompt: z.string().optional(),
  messages: z.array(z.json()),
  output: z.json(),
  usage: normalizedUsageSchema.optional(),
  family: z.string().min(1).optional(),
  trajectoryId: z.string().min(1),
  timestamp: z.string().min(1).optional(),
  costUsd: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  evaluator: z.json().optional(),
  evaluatorVersion: z.json().optional(),
  retryCount: z.number().int().nonnegative().optional(),
  tools: z.array(toolDefinitionSchema).min(1).optional(),
  toolChoice: toolChoiceSchema.optional(),
  responseFormat: responseFormatSchema.optional(),
});

export const normalizedRunSchema = z.strictObject({
  version: z.literal("2"),
  traceId: z.string().min(1),
  sourceFormat: z.string().min(1),
  steps: z.array(normalizedStepSchema),
});

export type NormalizedUsage = z.infer<typeof normalizedUsageSchema>;
export type NormalizedStep = z.infer<typeof normalizedStepSchema>;
export type NormalizedRun = z.infer<typeof normalizedRunSchema>;
