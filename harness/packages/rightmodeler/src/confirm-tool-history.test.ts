import type { StepRecord } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import {
  approvedRecords,
  familyNeedsConfirmation,
  type ApprovedSwapSet,
} from "./pipeline.js";

type Plan = Parameters<typeof familyNeedsConfirmation>[1];
type Messages = Plan["cases"][number]["messages"];

function record(overrides: Partial<StepRecord> = {}): StepRecord {
  return {
    stepId: "step-agent",
    callSite: {
      path: "src/app/api/chat/route.ts",
      line: 10,
      matcherSlug: "js-ai-sdk-stream-text",
    },
    family: "chat-agent",
    replayMode: "single_shot",
    prefixProvenance: "external",
    riskTier: "standard",
    capabilityRequirements: ["tools"],
    evaluatorLadder: [],
    currentModel: "acme/large-1",
    observedCostUsd: 0,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "pending",
    contentHash: "hash",
    ...overrides,
  };
}

const lookupOrder = {
  type: "function" as const,
  function: {
    name: "lookup_order",
    parameters: { type: "object", properties: {} },
  },
};

// Every record is external with no downstream step, so only the cases'
// messages decide.
function plan(messages: Messages[]): Plan {
  return {
    top: 1,
    includeFreeModels: false,
    includeNewer: false,
    allowModels: [],
    denyModels: [],
    releasedSince: null,
    releasedUntil: null,
    namedCandidates: [],
    sampleSizes: { "chat-agent": messages.length },
    familyPlans: [],
    steps: [
      {
        family: "chat-agent",
        stepId: "step-agent",
        evidenceQuestionId: "eq-chat-agent",
        currentModel: "acme/large-1",
        needsTools: true,
        needsStructuredOutput: false,
        observedContextTokens: 10,
      },
    ],
    cases: messages.map((caseMessages, index) => ({
      family: "chat-agent",
      caseId: `case-${index}`,
      stepId: "step-agent",
      trajectoryId: `t-${index}`,
      corpusSplit: "holdout" as const,
      task: "task",
      messages: caseMessages,
      contextTokens: 10,
      maxOutputTokens: 256,
      tools: [lookupOrder],
      referenceOutput: "Order ORD-1 has shipped.",
    })),
  };
}

const firstStep: Messages = [
  { role: "user", content: "Where is order ORD-1?" },
];
const openAiHistory: Messages = [
  ...firstStep,
  {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "lookup_order", arguments: '{"orderId":"ORD-1"}' },
      },
    ],
  },
  { role: "tool", tool_call_id: "call_1", content: '{"status":"shipped"}' },
];
const partsHistory: Messages = [
  ...firstStep,
  {
    role: "assistant",
    parts: [
      {
        type: "tool_call",
        id: "call_1",
        name: "lookup_order",
        arguments: { orderId: "ORD-1" },
      },
    ],
  },
  {
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: "call_1",
        response: { status: "shipped" },
      },
    ],
  },
];

describe("familyNeedsConfirmation with tool history", () => {
  it("needs no confirmation when every case is a first step", () => {
    expect(
      familyNeedsConfirmation("chat-agent", plan([firstStep, firstStep]), [
        record(),
      ]),
    ).toBe(false);
  });

  it("needs confirmation when a case holds the model's own tool call, in either shape", () => {
    for (const history of [openAiHistory, partsHistory]) {
      expect(
        familyNeedsConfirmation("chat-agent", plan([firstStep, history]), [
          record(),
        ]),
      ).toBe(true);
    }
  });

  it("looks only at the family's own cases", () => {
    const withHistory = plan([openAiHistory]);
    expect(
      familyNeedsConfirmation(
        "other",
        {
          ...withHistory,
          steps: [{ ...withHistory.steps[0]!, family: "other" }],
          cases: [],
        },
        [record()],
      ),
    ).toBe(false);
  });

  it("keeps the record rule: a step with a downstream step needs confirmation", () => {
    expect(
      familyNeedsConfirmation("chat-agent", plan([firstStep]), [
        record({ downstreamStepIds: ["step-next"] }),
      ]),
    ).toBe(true);
  });
});

describe("approvedRecords", () => {
  const text = record({
    stepId: "step-text-new",
    callSite: {
      path: "src/lib/support.ts",
      line: 5,
      matcherSlug: "js-ai-sdk-generate-text",
    },
    family: "support",
    capabilityRequirements: [],
    currentModel: "acme/small-1",
  });
  const tools = record({
    stepId: "step-tools",
    callSite: {
      path: "src/lib/support.ts",
      line: 20,
      matcherSlug: "js-ai-sdk-generate-text",
    },
    family: "support",
    capabilityRequirements: ["tools"],
    currentModel: "acme/small-1",
  });
  // The swap's step id no longer exists after the swap was applied.
  const approved: ApprovedSwapSet = {
    runSpecDigest: "run-1",
    prNumber: 1,
    familyIds: ["support"],
    swaps: [
      {
        familyId: "support",
        stepId: "step-text-old",
        path: "src/lib/support.ts",
        fromModel: "acme/large-1",
        toModel: "acme/small-1",
      },
    ],
  };

  it("resolves a swap whose step id is gone to the text call site, beside a tools call site running the same model", () => {
    expect(approvedRecords(approved, "support", [text, tools])).toEqual([text]);
  });

  it("falls back to every call site in the file when no text call site matches", () => {
    expect(approvedRecords(approved, "support", [tools])).toEqual([tools]);
  });

  it("still refuses two matching text call sites, as 0.7.0 does", () => {
    const second = { ...text, stepId: "step-text-second" };
    expect(() =>
      approvedRecords(approved, "support", [text, second, tools]),
    ).toThrow("does not resolve to one installed call site");
  });

  it("keeps the match by step id", () => {
    expect(
      approvedRecords(
        {
          ...approved,
          swaps: [{ ...approved.swaps[0]!, stepId: "step-tools" }],
        },
        "support",
        [text, tools],
      ),
    ).toEqual([tools]);
  });
});
