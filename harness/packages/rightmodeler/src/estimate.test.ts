import {
  judgeExecution,
  judgeMessages,
  toolJudgeTask,
  type JudgeChatRequest,
} from "@rightmodeler/kernel";
import {
  estimateInputTokens,
  type ModelCatalogEntry,
  type StepShortlist,
} from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import { estimateReplayCost } from "./estimate.js";

const first = model("provider/first", 0.001, 0.002);
const second = model("provider/second", 0.002, 0.003);
const judge = {
  modelId: "provider/judge",
  pricing: { input: 0.0001, output: 0.0002 },
  maxOutputTokens: 100,
};
const candidates: StepShortlist[] = [
  {
    stepId: "step-1",
    candidates: [first, second],
    droppedByTop: 0,
    droppedFreeModels: 0,
    droppedByOutputCeiling: 0,
    droppedByReleaseWindow: 0,
  },
  {
    stepId: "step-2",
    candidates: [first, second],
    droppedByTop: 0,
    droppedFreeModels: 0,
    droppedByOutputCeiling: 0,
    droppedByReleaseWindow: 0,
  },
];

describe("estimateReplayCost", () => {
  it("prices every shortlist cell and the most expensive possible holdout winner", () => {
    const estimate = estimateReplayCost({
      steps: [
        { family: "family", stepId: "step-1" },
        { family: "family", stepId: "step-2" },
      ],
      cases: [
        replayCase("shortlist", "step-1", 100, 10),
        replayCase("shortlist", "step-2", 50, 5),
        replayCase("holdout", "step-1", 200, 20),
        replayCase("holdout", "step-2", 100, 10),
      ],
      candidates,
      judge: () => judge,
      pricier: new Map(),
    });

    expect(estimate.shortlistCostUsd).toBeCloseTo(0.525);
    expect(estimate.holdoutCostUsd).toBeCloseTo(0.69);
    expect(estimate.projectedCostUsd).toBeCloseTo(
      1.215 + estimate.judgeCostUsd,
    );
    expect(estimate.candidateExecutions).toBe(6);
    expect(estimate.judgeCalls).toBe(12);
    expect(estimate).toMatchObject({
      corpusCases: 4,
      shortlistCases: 2,
      holdoutCases: 2,
      shortlist: [
        {
          stepId: "step-1",
          candidateIds: ["provider/first", "provider/second"],
        },
        {
          stepId: "step-2",
          candidateIds: ["provider/first", "provider/second"],
        },
      ],
    });
  });

  it("prices each cell's judge calls at that cell's own judge", () => {
    const otherJudge = {
      modelId: "other/judge",
      pricing: { input: 0.001, output: 0.002 },
      maxOutputTokens: 100,
    };
    const estimate = estimateReplayCost({
      steps: [
        { family: "family", stepId: "step-1" },
        { family: "family", stepId: "step-2" },
      ],
      cases: [
        replayCase("shortlist", "step-1", 100, 10),
        replayCase("shortlist", "step-2", 50, 5),
        replayCase("holdout", "step-1", 200, 20),
        replayCase("holdout", "step-2", 100, 10),
      ],
      candidates,
      judge: (stepId) => (stepId === "step-1" ? judge : otherJudge),
      pricier: new Map(),
    });

    // Two calls per shortlist cell at the cell's judge, and per held-out
    // case of the costliest winner.
    expect(estimate.judgeCostUsd).toBeCloseTo(
      2 * 2 * call(gate(10), judge) +
        2 * 2 * call(gate(5), otherJudge) +
        2 * call(gate(20), judge) +
        2 * call(gate(10), otherJudge),
    );
    expect(estimate.judgeCalls).toBe(12);
  });

  it("fails loudly when a case references an unknown step", () => {
    expect(() =>
      estimateReplayCost({
        steps: [],
        cases: [replayCase("shortlist", "missing", 1, 1)],
        candidates: [],
        judge: undefined,
        pricier: new Map(),
      }),
    ).toThrow("unknown step: missing");
  });

  it("fails loudly when a shortlisted candidate has no price", () => {
    expect(() =>
      estimateReplayCost({
        steps: [{ family: "family", stepId: "step-1" }],
        cases: [replayCase("shortlist", "step-1", 1, 1)],
        candidates: [
          {
            stepId: "step-1",
            candidates: [{ ...first, pricing: null }],
            droppedByTop: 0,
            droppedFreeModels: 0,
            droppedByOutputCeiling: 0,
            droppedByReleaseWindow: 0,
          },
        ],
        judge: undefined,
        pricier: new Map(),
      }),
    ).toThrow("Shortlisted candidate has no pricing: provider/first");
  });

  it("omits judge cost when an external evaluator is configured", () => {
    const estimate = estimateReplayCost({
      steps: [],
      cases: [],
      candidates: [],
      judge: undefined,
      pricier: new Map(),
    });

    expect(estimate.judgeCostUsd).toBe(0);
    expect(estimate.judgeCalls).toBe(0);
    expect(
      estimate.exclusions.some((exclusion) =>
        exclusion.includes("Built-in judge"),
      ),
    ).toBe(false);
  });

  describe("judge preference calls for candidates that cost more", () => {
    const steps = [
      { family: "family", stepId: "step-1" },
      { family: "family", stepId: "step-2" },
    ];
    const cases = [
      replayCase("shortlist", "step-1", 100, 10),
      replayCase("shortlist", "step-2", 50, 5),
      replayCase("holdout", "step-1", 200, 20),
      replayCase("holdout", "step-2", 100, 10),
    ];
    const basis =
      "Worst-case candidate reservation from corpus token bounds and current provider catalog pricing; holdout uses the most expensive possible family winner. Judge calls are priced at two calls per replayed cell, the most there can be: an answer identical to the accepted one is not sent to the judge.";
    const without = estimateReplayCost({
      steps,
      cases,
      candidates,
      judge: () => judge,
      pricier: new Map(),
    });

    it("leaves an estimate with no such candidate unchanged", () => {
      expect(without.basis).toBe(basis);
      expect(without).not.toHaveProperty("preferenceCostUsd");
      expect(without).not.toHaveProperty("preferenceCalls");
      for (const step of without.shortlist) {
        expect(step).not.toHaveProperty("costsMoreCandidateIds");
      }
    });

    it("prices two calls per shortlist case and the costliest held-out candidate, as if every answer differed", () => {
      // A preference call is sent the recorded request too, so it is priced
      // at the case's recorded input plus a gate call's input.
      const preference = (contextTokens: number, maxOutputTokens: number) =>
        call(contextTokens + gate(maxOutputTokens), judge);
      const shortlistPart = 2 * preference(100, 10) + 2 * preference(50, 5);
      const holdoutPart = 2 * preference(200, 20) + 2 * preference(100, 10);
      const one = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: () => judge,
        pricier: new Map([["family", new Set(["provider/second"])]]),
      });
      expect(one.preferenceCalls).toBe(8);
      expect(one.preferenceCostUsd).toBeCloseTo(shortlistPart + holdoutPart);
      expect(one.projectedCostUsd).toBeCloseTo(
        without.projectedCostUsd + shortlistPart + holdoutPart,
      );
      expect(one.judgeCostUsd).toBe(without.judgeCostUsd);
      expect(one.judgeCalls).toBe(without.judgeCalls);
      expect(one.basis).toBe(
        `${basis} Judge preference calls for candidates that cost more than the recorded model are priced at two calls per replayed case, as if every answer differed.`,
      );
      expect(one.shortlist.map((step) => step.costsMoreCandidateIds)).toEqual([
        ["provider/second"],
        ["provider/second"],
      ]);

      // Both cost more: every shortlist cell, and one held-out winner.
      const both = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: () => judge,
        pricier: new Map([
          ["family", new Set(["provider/first", "provider/second"])],
        ]),
      });
      expect(both.preferenceCalls).toBe(12);
      expect(both.preferenceCostUsd).toBeCloseTo(
        2 * shortlistPart + holdoutPart,
      );
    });

    it("makes no preference calls under an external evaluator", () => {
      const estimate = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: undefined,
        pricier: new Map([["family", new Set(["provider/second"])]]),
      });
      expect(estimate).not.toHaveProperty("preferenceCalls");
      expect(estimate.basis).toBe(basis);
      expect(
        estimate.shortlist.map((step) => step.costsMoreCandidateIds),
      ).toEqual([["provider/second"], ["provider/second"]]);
    });
  });

  describe("tool cases", () => {
    // A tool whose definition is large: about 9,000 bytes of schema.
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "file_ticket",
          description: "File a support ticket.",
          parameters: {
            type: "object",
            properties: Object.fromEntries(
              Array.from({ length: 120 }, (_, index) => [
                `field_${index}`,
                {
                  type: "string",
                  description: `Ticket field number ${index}.`,
                },
              ]),
            ),
          },
        },
      },
    ];
    const task = toolJudgeTask(
      "Evaluate the support response for the recorded request.",
      tools,
    );
    const steps = [{ family: "family", stepId: "step-1" }];
    const single = [{ ...candidates[0]!, candidates: [first] }];
    const unitJudge = {
      modelId: "provider/judge",
      pricing: { input: 1, output: 0 },
      maxOutputTokens: 100,
    };

    it("reserves each case's own output cap for the candidate", () => {
      const estimate = estimateReplayCost({
        steps,
        cases: [
          replayCase("shortlist", "step-1", 100, 256),
          { ...replayCase("shortlist", "step-1", 100, 600), task, tools },
        ],
        candidates: single,
        judge: undefined,
        pricier: new Map(),
      });
      expect(estimate.shortlistCostUsd).toBeCloseTo(
        100 * 0.001 + 256 * 0.002 + 100 * 0.001 + 600 * 0.002,
      );
    });

    it("prices a tool case's judge calls for the definitions in the judge task, at least what the driver reserves", async () => {
      // The recorded input tokens include the definitions the request sent.
      const contextTokens = estimateInputTokens(tools) + 40;
      const judgeInput = (withTools: boolean) =>
        estimateReplayCost({
          steps,
          cases: [
            {
              ...replayCase("shortlist", "step-1", contextTokens, 300),
              ...(withTools ? { task, tools } : {}),
            },
          ],
          candidates: single,
          judge: () => unitJudge,
          pricier: new Map(),
        }).judgeCostUsd / 2;

      // The driver reserves the estimated tokens of each real judge request.
      const requests: JudgeChatRequest[] = [];
      await judgeExecution({
        chat: async (request) => {
          requests.push(request);
          return {
            content: JSON.stringify({
              verdict: "equivalent",
              score: 1,
              justification: "Same move.",
            }),
            costUsd: 0,
            costIsEstimate: true,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        judgeModel: "provider/judge",
        supportsStructuredOutput: true,
        task,
        reference: 'tool call: file_ticket {"field_0":"refund"}',
        candidate: 'tool call: file_ticket {"field_0":"refund"}',
      });
      expect(requests).toHaveLength(2);
      const reserved = Math.max(
        ...requests.map(({ messages }) => estimateInputTokens(messages)),
      );

      expect(judgeInput(true)).toBeGreaterThanOrEqual(reserved);
      // The estimate's candidate answer is the case's 300-token output cap,
      // and it adds the strict-JSON line a judge without structured output
      // is sent.
      expect(judgeInput(true)).toBeLessThanOrEqual(reserved + 300 + 50);
      // Without the definitions in the task, the figure would fall short.
      expect(judgeInput(false)).toBeLessThan(reserved);
    });
  });
});

function model(id: string, input: number, output: number): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 128_000,
    pricing: { input, output },
    supportsTools: true,
    supportsStructuredOutput: true,
  };
}

function replayCase(
  corpusSplit: "shortlist" | "holdout",
  stepId: string,
  contextTokens: number,
  maxOutputTokens: number,
) {
  return { corpusSplit, stepId, contextTokens, maxOutputTokens } as const;
}

// Exhaustive over four case shapes: each judge call is priced as the driver
// reserves it, on the task, the recorded answer and the candidate's answer at
// its output cap, never on the recorded conversation the judge is not sent.
describe("judge call pricing (exhaustive: case shape)", () => {
  const tools = [
    {
      type: "function" as const,
      function: {
        name: "file_ticket",
        description: "File a support ticket.",
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 120 }, (_, index) => [
              `field_${index}`,
              { type: "string", description: `Ticket field number ${index}.` },
            ]),
          ),
        },
      },
    },
  ];
  const shapes = {
    "short text": { contextTokens: 64, maxOutputTokens: 32, reference: "OK" },
    "4,000-token context text": {
      contextTokens: 4_000,
      maxOutputTokens: 256,
      reference: "A short accepted summary of a long request.",
    },
    "tool case with large definitions": {
      contextTokens: 2_600,
      maxOutputTokens: 300,
      reference: 'tool call: file_ticket {"field_0":"refund"}',
      task: toolJudgeTask("Evaluate the support response.", tools),
      tools,
    },
    "JSON case": {
      contextTokens: 900,
      maxOutputTokens: 400,
      reference: JSON.stringify({ answer: "refund", reasons: ["late"] }),
    },
  } as const;
  const unitJudge = {
    modelId: "provider/judge",
    pricing: { input: 1, output: 0 },
    maxOutputTokens: 100,
  };

  for (const [name, shape] of Object.entries(shapes)) {
    it(`prices a ${name} judge call as the driver reserves it`, async () => {
      const task =
        "task" in shape ? shape.task : "Evaluate the recorded response.";
      const estimated =
        estimateReplayCost({
          steps: [{ family: "family", stepId: "step-1" }],
          cases: [
            {
              ...replayCase(
                "shortlist",
                "step-1",
                shape.contextTokens,
                shape.maxOutputTokens,
              ),
              task,
              referenceOutput: shape.reference,
              ...("tools" in shape ? { tools: shape.tools } : {}),
            },
          ],
          candidates: [{ ...candidates[0]!, candidates: [first] }],
          judge: () => unitJudge,
          pricier: new Map(),
        }).judgeCostUsd / 2;

      // The driver reserves the tokens of each real judge request, here with
      // a candidate answer as long as the case's output cap.
      const requests: JudgeChatRequest[] = [];
      await judgeExecution({
        chat: async (request) => {
          requests.push(request);
          return {
            content: JSON.stringify({
              verdict: "equivalent",
              score: 1,
              justification: "Same.",
            }),
            costUsd: 0,
            costIsEstimate: true,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        judgeModel: "provider/judge",
        supportsStructuredOutput: false,
        task,
        reference: shape.reference,
        candidate: "abcd".repeat(shape.maxOutputTokens),
      });
      const reserved = Math.max(
        ...requests.map(({ messages }) => estimateInputTokens(messages)),
      );

      expect(estimated).toBeGreaterThanOrEqual(reserved);
      expect(estimated).toBeLessThanOrEqual(reserved * 1.1);
    });
  }
});

// The input tokens of a gate judge call on a case with no task and no
// recorded answer, with a candidate answer at the case's output cap.
function gate(maxOutputTokens: number): number {
  return (
    estimateInputTokens(
      judgeMessages("", '""', "", ["REFERENCE", "CANDIDATE"], false),
    ) + maxOutputTokens
  );
}

function call(
  inputTokens: number,
  judge: {
    readonly pricing: { readonly input: number; readonly output: number };
    readonly maxOutputTokens: number;
  },
): number {
  return (
    inputTokens * judge.pricing.input +
    judge.maxOutputTokens * judge.pricing.output
  );
}

describe("judge call pricing after a tool result", () => {
  it("counts the conversation the judge is shown since the last user message", () => {
    const messages = [
      { role: "user", content: "Where is ORD-2?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "lookup_order",
              arguments: '{"orderId":"ORD-2"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: JSON.stringify({ orderId: "ORD-2", notes: "n".repeat(4_000) }),
      },
    ];
    const base = {
      ...replayCase("shortlist", "step-1", 2_600, 300),
      task: "Evaluate the support response.",
      referenceOutput: "ORD-2 has shipped.",
      tools: [],
    };
    const priced = (cases: object) =>
      estimateReplayCost({
        steps: [{ family: "family", stepId: "step-1" }],
        cases: [cases as never],
        candidates: [{ ...candidates[0]!, candidates: [first] }],
        judge: () => ({
          modelId: "provider/judge",
          pricing: { input: 1, output: 0 },
          maxOutputTokens: 100,
        }),
        pricier: new Map(),
      }).judgeCostUsd / 2;

    // About a thousand tokens of tool result are now in the judge's task.
    expect(priced({ ...base, messages }) - priced(base)).toBeGreaterThan(1_000);
  });
});
