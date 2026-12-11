import { readLedger, type FsStore } from "@rightmodeler/core";

import {
  createBudget,
  replayModeA,
  type ModelCatalogEntry,
  type ProviderClient,
  type ReplayModeAInput,
} from "../index.js";

// One judged text case through Mode A replay, for tests of the stored gate
// assessment.

const projectId = "assessment-shape";
const candidate: ModelCatalogEntry = {
  id: "acme/small-1",
  family: "acme",
  contextLength: 100_000,
  pricing: { input: 0.000_001, output: 0.000_001 },
  supportsTools: false,
  supportsStructuredOutput: false,
};

const provider: ProviderClient = {
  providerId: "fake",
  listModels: async () => [candidate],
  chat: async (request) => {
    const response = {
      content: "Order ORD-1 is on its way.",
      usage: { inputTokens: 10, outputTokens: 5 },
      costUsd: 0.000_01,
      costIsEstimate: false,
      finishReason: "stop",
    };
    await request.onAttempt?.({ outcome: "completed", ...response });
    return response;
  },
};

export function judgeInput(
  rankedModel: Partial<
    NonNullable<ReplayModeAInput["judge"]>["rankedModels"][number]
  > = {},
): NonNullable<ReplayModeAInput["judge"]> & { readonly calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    providerId: "codex-login",
    rankedModels: [
      {
        judgeModel: "openai/gpt-a",
        supportsStructuredOutput: true,
        pricing: { input: 0, output: 0 },
        maxOutputTokens: 512,
        ...rankedModel,
      },
    ],
    chat: async () => {
      calls.push(1);
      return {
        content: JSON.stringify({
          verdict: "equivalent",
          score: 1,
          justification: "Same answer.",
        }),
        costUsd: 0,
        costIsEstimate: true,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

export async function judgedLedger(
  store: FsStore,
  judge: NonNullable<ReplayModeAInput["judge"]>,
  evidenceQuestionId = "question-1",
) {
  await replayModeA({
    steps: [
      {
        stepId: "step-1",
        evidenceQuestionId,
        currentModel: "acme/large-1",
        needsTools: false,
        needsStructuredOutput: false,
        observedContextTokens: 40,
        corpusSplit: "shortlist",
      },
    ],
    cases: [
      {
        caseId: "case-1",
        stepId: "step-1",
        trajectoryId: "trajectory-1",
        corpusSplit: "shortlist",
        task: "Answer the order question.",
        messages: [{ role: "user", content: "Where is order ORD-1?" }],
        contextTokens: 40,
        maxOutputTokens: 256,
        referenceOutput: { role: "assistant", content: "ORD-1 has shipped." },
      },
    ],
    candidates: [
      {
        stepId: "step-1",
        candidates: [candidate],
        droppedByTop: 0,
        droppedFreeModels: 0,
        droppedByOutputCeiling: 0,
        droppedByReleaseWindow: 0,
      },
    ],
    provider,
    judge,
    store,
    budget: createBudget({
      store,
      projectId,
      runId: "run-1",
      authorizedTotalUsd: 1,
    }),
    concurrency: 1,
  });
  return readLedger(store, projectId);
}
