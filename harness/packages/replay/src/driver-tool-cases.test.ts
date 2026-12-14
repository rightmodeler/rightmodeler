import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FsStore, readLedger, type JsonValue } from "@rightmodeler/core";
import { toolJudgeTask, type JudgeChatRequest } from "@rightmodeler/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createBudget,
  estimateInputTokens,
  recordedAnswerText,
  replayModeA,
  replayPreferences,
  toToolWireMessages,
  toWireMessages,
  type Budget,
  type ChatRequest,
  type ChatResponse,
  type ModelCatalogEntry,
  type ProviderClient,
  type RecordedCase,
  type ReplayModeAInput,
  type ReserveExecutionInput,
} from "./index.js";

const projectId = "tool-cases";
const candidate: ModelCatalogEntry = {
  id: "acme/small-1",
  family: "acme",
  contextLength: 100_000,
  pricing: { input: 0.000_001, output: 0.000_001 },
  supportsTools: true,
  supportsStructuredOutput: true,
};
const judgeModel = {
  judgeModel: "neutral/judge",
  supportsStructuredOutput: true,
  pricing: { input: 0, output: 0 },
  maxOutputTokens: 512,
};

let directory: string;
let store: FsStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rightmodeler-tool-cases-"));
  store = new FsStore(directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function textCase(overrides: Partial<RecordedCase> = {}): RecordedCase {
  return {
    caseId: "case-1",
    stepId: "step-1",
    trajectoryId: "trajectory-1",
    corpusSplit: "shortlist",
    task: "Evaluate the support response for the recorded request.",
    system: "Answer briefly.",
    messages: [{ role: "user", content: "Where is order ORD-1?" }],
    contextTokens: 40,
    maxOutputTokens: 256,
    referenceOutput: {
      role: "assistant",
      content: "Order ORD-1 has shipped.",
    },
    ...overrides,
  };
}

// A provider that answers every request with the same response and records
// what it was sent.
function fakeProvider(answer: Partial<ChatResponse>): ProviderClient & {
  readonly requests: ChatRequest[];
} {
  const requests: ChatRequest[] = [];
  return {
    providerId: "fake",
    requests,
    listModels: async () => [candidate],
    chat: async (request) => {
      requests.push(request);
      const response: ChatResponse = {
        content: "",
        usage: { inputTokens: 10, outputTokens: 5 },
        costUsd: 0.000_01,
        costIsEstimate: false,
        finishReason: "stop",
        ...answer,
      };
      await request.onAttempt?.({ outcome: "completed", ...response });
      return response;
    },
  };
}

// A judge that calls every pair equivalent and records each request.
function fakeJudge(): {
  readonly requests: JudgeChatRequest[];
  readonly chat: NonNullable<ReplayModeAInput["judge"]>["chat"];
} {
  const requests: JudgeChatRequest[] = [];
  return {
    requests,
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
  };
}

async function run(
  cases: readonly RecordedCase[],
  provider: ProviderClient,
  judge: ReturnType<typeof fakeJudge> | undefined,
  extra: Partial<ReplayModeAInput> = {},
) {
  return replayModeA({
    steps: [
      {
        stepId: "step-1",
        evidenceQuestionId: "question-1",
        currentModel: "acme/large-1",
        needsTools: false,
        needsStructuredOutput: false,
        observedContextTokens: 40,
        corpusSplit: "shortlist",
      },
    ],
    cases,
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
    ...(judge === undefined
      ? {}
      : { judge: { chat: judge.chat, rankedModels: [judgeModel] } }),
    store,
    budget: createBudget({
      store,
      projectId,
      runId: "run-1",
      authorizedTotalUsd: 1,
    }),
    concurrency: 1,
    ...extra,
  });
}

// The fenced block of one label in a judge request's user message.
function fenced(request: JudgeChatRequest, label: string): string {
  const user = request.messages.find(({ role }) => role === "user")!.content;
  const start = `<<<UNTRUSTED ${label}>>>\n`;
  const from = user.indexOf(start) + start.length;
  return user.slice(from, user.indexOf(`\n<<<END UNTRUSTED ${label}>>>`));
}

async function ledger() {
  return readLedger(store, projectId);
}

describe("Mode A replay of a text case (guard)", () => {
  it("sends today's text request, stores the answer as a string and judges it against the recorded text", async () => {
    const provider = fakeProvider({ content: "ORD-1 is on its way." });
    const judge = fakeJudge();
    const recorded = textCase();

    await run([recorded], provider, judge);

    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    expect(request.messages).toEqual(
      toWireMessages(recorded.messages, recorded.system),
    );
    expect(request.maxOutputTokens).toBe(256);
    expect(request.tools).toBeUndefined();
    expect(request.toolChoice).toBeUndefined();
    expect(request.responseFormat).toBeUndefined();
    const facts = await ledger();
    expect(facts.executions).toEqual([
      expect.objectContaining({
        terminalOutcome: "success",
        attribution: "ok",
        finalOutput: "ORD-1 is on its way.",
      }),
    ]);
    expect(judge.requests).toHaveLength(2);
    for (const judgeRequest of judge.requests) {
      expect(fenced(judgeRequest, "TASK")).toBe(recorded.task);
      expect(fenced(judgeRequest, "REFERENCE")).toBe(
        recordedAnswerText(recorded.referenceOutput),
      );
      expect(fenced(judgeRequest, "CANDIDATE")).toBe("ORD-1 is on its way.");
    }
    expect(facts.assessments).toEqual([
      expect.objectContaining({
        passed: true,
        rubricVersion: "position-swap-v1",
        evaluatorId: "neutral/judge",
      }),
    ]);
  });

  it("judges a text answer cut off at the output limit like any other text answer", async () => {
    const provider = fakeProvider({
      content: "ORD-1 is on",
      finishReason: "length",
    });
    const judge = fakeJudge();

    await run([textCase()], provider, judge);

    const facts = await ledger();
    expect(facts.executions).toEqual([
      expect.objectContaining({
        terminalOutcome: "success",
        attribution: "ok",
        finalOutput: "ORD-1 is on",
      }),
    ]);
    expect(judge.requests).toHaveLength(2);
  });

  it("writes an empty text answer with no output tokens as a silent failure and does not judge it", async () => {
    const provider = fakeProvider({
      content: "  ",
      usage: { inputTokens: 10, outputTokens: 0 },
    });
    const judge = fakeJudge();

    await run([textCase()], provider, judge);

    const facts = await ledger();
    expect(facts.executions).toEqual([
      expect.objectContaining({
        terminalOutcome: "failure",
        attribution: "silent-failure",
        finalOutput: "  ",
      }),
    ]);
    expect(judge.requests).toHaveLength(0);
  });
});

const lookupOrder = {
  type: "function",
  function: {
    name: "lookup_order",
    description: "Look up the shipping status of an order.",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
      additionalProperties: false,
    },
  },
};

// A small stand-in for the CLI's JSON Schema check: object schemas with typed
// properties, required keys and no extra keys. A schema marked as one that
// does not compile gives "skip".
function schemaCheck(
  schema: JsonValue,
  value: JsonValue,
): string | undefined | "skip" {
  const node = schema as {
    readonly type?: string;
    readonly properties?: Record<string, { readonly type: string }>;
    readonly required?: readonly string[];
    readonly additionalProperties?: boolean;
    readonly "x-does-not-compile"?: boolean;
  };
  if (node["x-does-not-compile"] === true) return "skip";
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "/ must be object";
  }
  for (const key of node.required ?? []) {
    if (!(key in value)) return `/ must have required property '${key}'`;
  }
  for (const [key, item] of Object.entries(value)) {
    const property = node.properties?.[key];
    if (property === undefined) {
      if (node.additionalProperties === false) {
        return "/ must NOT have additional properties";
      }
    } else if (typeof item !== property.type) {
      return `/${key} must be ${property.type}`;
    }
  }
  return undefined;
}

function toolCase(overrides: Partial<RecordedCase> = {}): RecordedCase {
  return textCase({
    tools: [lookupOrder],
    toolChoice: "auto",
    maxOutputTokens: 320,
    referenceOutput: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_recorded",
          type: "function",
          function: { name: "lookup_order", arguments: '{"orderId":"ORD-1"}' },
        },
      ],
    },
    ...overrides,
  });
}

const invoiceFormat = {
  type: "json_schema",
  json_schema: {
    name: "invoice",
    schema: {
      type: "object",
      properties: { total: { type: "number" } },
      required: ["total"],
      additionalProperties: false,
    },
  },
};

function jsonCase(overrides: Partial<RecordedCase> = {}): RecordedCase {
  return textCase({
    messages: [{ role: "user", content: "Extract the invoice total." }],
    responseFormat: invoiceFormat,
    referenceOutput: { role: "assistant", content: '{ "total": 12 }' },
    ...overrides,
  });
}

function calls(...entries: [string, string][]) {
  return entries.map(([name, args]) => ({ name, arguments: args }));
}

async function judgeSpend() {
  return (await ledger()).spendEvents.filter(({ actor }) => actor === "judge");
}

const RENDERED_CALL = 'tool call: lookup_order {"orderId":"ORD-1"}';

describe("Mode A replay of tool and JSON cases", () => {
  it("sends the tool history with the recorded tools and counts a call that renders as the accepted one as identical, with no judge call", async () => {
    const provider = fakeProvider({
      toolCalls: calls(["lookup_order", '{ "orderId": "ORD-1" }']),
    });
    const judge = fakeJudge();
    const recorded = toolCase({
      messages: [
        { role: "user", content: "Where are orders ORD-1 and ORD-2?" },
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
        { role: "tool", tool_call_id: "call_1", content: "ORD-2 shipped" },
      ],
    });

    await run([recorded], provider, judge, { validate: schemaCheck });

    const request = provider.requests[0]!;
    expect(request.messages).toEqual(
      toToolWireMessages(recorded.messages, recorded.system),
    );
    expect(request.tools).toEqual([lookupOrder]);
    expect(request.toolChoice).toBe("auto");
    expect(request.responseFormat).toBeUndefined();
    expect(request.maxOutputTokens).toBe(320);
    const facts = await ledger();
    expect(facts.executions).toEqual([
      expect.objectContaining({
        terminalOutcome: "success",
        attribution: "ok",
        finalOutput: {
          text: null,
          toolCalls: [
            { name: "lookup_order", arguments: { orderId: "ORD-1" } },
          ],
        },
      }),
    ]);
    // The candidate's arguments are spaced differently and its call id
    // differs, but the judge would be shown the same line: no judge call.
    expect(judge.requests).toHaveLength(0);
    expect(facts.assessments).toEqual([
      expect.objectContaining({
        passed: true,
        evaluatorId: "identical-answer",
        artifactRef: { identicalAnswer: true, verdict: "equivalent" },
      }),
    ]);
    expect(await judgeSpend()).toHaveLength(0);
  });

  it("shows the judge the conversation since the last user message when the step follows a tool result, and only then", async () => {
    const afterResult = toolCase({
      caseId: "after-result",
      trajectoryId: "t-after",
      messages: [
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
          content: '{"orderId":"ORD-2","status":"shipped"}',
        },
      ],
      referenceOutput: { role: "assistant", content: "ORD-2 has shipped." },
    });
    const judge = fakeJudge();

    await run(
      [afterResult],
      fakeProvider({ content: "ORD-2 shipped; no tracking number was given." }),
      judge,
      { validate: schemaCheck },
    );

    expect(judge.requests).toHaveLength(2);
    for (const judgeRequest of judge.requests) {
      expect(fenced(judgeRequest, "TASK")).toBe(
        [
          afterResult.task,
          "",
          "Conversation since the last user message, with the tool results the answer can rely on:",
          "user: Where is ORD-2?",
          'tool call: lookup_order {"orderId":"ORD-2"}',
          'tool result (lookup_order): {"orderId":"ORD-2","status":"shipped"}',
        ].join("\n"),
      );
    }

    // A first step, with no tool result yet, keeps its task as it was.
    const first = fakeJudge();
    await run(
      [toolCase({ caseId: "first", trajectoryId: "t-first" })],
      fakeProvider({
        toolCalls: calls(["lookup_order", '{"orderId":"ORD-3"}']),
      }),
      first,
      { validate: schemaCheck },
    );
    expect(first.requests).toHaveLength(2);
    for (const judgeRequest of first.requests) {
      expect(fenced(judgeRequest, "TASK")).toBe(toolCase().task);
    }
  });

  it("judges a call that differs from the accepted one in both orders", async () => {
    const judge = fakeJudge();

    await run(
      [toolCase()],
      fakeProvider({
        toolCalls: calls(["lookup_order", '{ "orderId": "ORD-2" }']),
      }),
      judge,
      { validate: schemaCheck },
    );

    expect(judge.requests).toHaveLength(2);
    // Both orders, which the judge sends in parallel.
    expect(
      judge.requests
        .map(
          (judgeRequest) =>
            judgeRequest.messages
              .find(({ role }) => role === "user")!
              .content.indexOf("<<<UNTRUSTED REFERENCE>>>") <
            judgeRequest.messages
              .find(({ role }) => role === "user")!
              .content.indexOf("<<<UNTRUSTED CANDIDATE>>>"),
        )
        .sort(),
    ).toEqual([false, true]);
    for (const judgeRequest of judge.requests) {
      expect(fenced(judgeRequest, "REFERENCE")).toBe(RENDERED_CALL);
      expect(fenced(judgeRequest, "CANDIDATE")).toBe(
        'tool call: lookup_order {"orderId":"ORD-2"}',
      );
    }
    expect((await ledger()).assessments).toEqual([
      expect.objectContaining({ evaluatorId: "neutral/judge" }),
    ]);
    expect(await judgeSpend()).toHaveLength(2);
  });

  it.each([
    [
      "a tool that was not offered",
      toolCase(),
      { toolCalls: calls(["cancel_order", '{"orderId":"ORD-1"}']) },
      "unknown_tool",
      "cancel_order was not offered",
    ],
    [
      "arguments that break the tool's schema",
      toolCase(),
      { toolCalls: calls(["lookup_order", '{"orderId":1}']) },
      "arguments_schema",
      "lookup_order: /orderId must be string",
    ],
    [
      "arguments that do not parse",
      toolCase(),
      { toolCalls: calls(["lookup_order", '{"orderId":']) },
      "arguments_not_object",
      "lookup_order arguments are not a JSON object",
    ],
    [
      "JSON that breaks the response schema",
      jsonCase(),
      { content: '{"total":"twelve"}' },
      "schema",
      "/total must be number",
    ],
    [
      "a JSON case answered with text that is not JSON",
      jsonCase(),
      { content: "The total is 12." },
      "not_json",
      "the answer is not JSON",
    ],
  ] as const)(
    "fails %s as invalid output with no judge call",
    async (_, recorded, answer, reason, detail) => {
      const judge = fakeJudge();

      await run([recorded], fakeProvider(answer), judge, {
        validate: schemaCheck,
      });

      const facts = await ledger();
      expect(facts.executions).toEqual([
        expect.objectContaining({
          terminalOutcome: "success",
          attribution: "ok",
        }),
      ]);
      expect(facts.assessments).toEqual([
        {
          assessmentId: expect.any(String),
          executionId: facts.executions[0]!.executionId,
          evaluatorId: "next-move-validity",
          metricName: "replacement-quality",
          score: 0,
          passed: false,
          rubricVersion: "next-move-v1",
          artifactRef: {
            deterministic: true,
            outcome: "invalid_output",
            reason,
            detail,
          },
        },
      ]);
      expect(judge.requests).toHaveLength(0);
      expect(await judgeSpend()).toEqual([]);
    },
  );

  it("judges JSON that fits the schema, with both answers as canonical JSON", async () => {
    const judge = fakeJudge();

    await run([jsonCase()], fakeProvider({ content: '{"total": 13}' }), judge, {
      validate: schemaCheck,
    });

    const facts = await ledger();
    expect(facts.executions[0]!.finalOutput).toBe('{"total": 13}');
    expect(judge.requests).toHaveLength(2);
    for (const judgeRequest of judge.requests) {
      expect(fenced(judgeRequest, "REFERENCE")).toBe('{"total":12}');
      expect(fenced(judgeRequest, "CANDIDATE")).toBe('{"total":13}');
    }

    // The same JSON in another spacing renders as the accepted one: no
    // judge call.
    const identical = fakeJudge();
    await run(
      [jsonCase({ caseId: "same", trajectoryId: "t-same" })],
      fakeProvider({ content: '{"total": 12}' }),
      identical,
      { validate: schemaCheck },
    );
    expect(identical.requests).toHaveLength(0);
  });

  it.each([
    [
      "tool",
      toolCase(),
      { toolCalls: calls(["lookup_order", '{"orderId":"OR']) },
    ],
    ["JSON", jsonCase(), { content: '{"total": 1' }],
  ] as const)(
    "writes a %s answer cut off at the output limit as a silent failure and does not judge it",
    async (_, recorded, answer) => {
      const judge = fakeJudge();

      await run(
        [recorded],
        fakeProvider({ ...answer, finishReason: "length" }),
        judge,
        { validate: schemaCheck },
      );

      const facts = await ledger();
      expect(facts.executions).toEqual([
        expect.objectContaining({
          terminalOutcome: "failure",
          attribution: "silent-failure",
        }),
      ]);
      expect(facts.assessments).toEqual([]);
      expect(judge.requests).toHaveLength(0);
      expect(await judgeSpend()).toEqual([]);
    },
  );

  it("judges text in place of a call, with the text exactly as the model wrote it", async () => {
    const judge = fakeJudge();

    await run(
      [toolCase()],
      fakeProvider({ content: "Let me check that order." }),
      judge,
      { validate: schemaCheck },
    );

    const facts = await ledger();
    expect(facts.executions[0]!.finalOutput).toBe("Let me check that order.");
    expect(judge.requests).toHaveLength(2);
    expect(fenced(judge.requests[0]!, "REFERENCE")).toBe(RENDERED_CALL);
    expect(fenced(judge.requests[0]!, "CANDIDATE")).toBe(
      "Let me check that order.",
    );
  });

  it("judges a call to another offered tool and shows the text beside the calls", async () => {
    const judge = fakeJudge();
    const track = {
      type: "function",
      function: {
        name: "track_parcel",
        parameters: { type: "object", properties: {} },
      },
    };

    await run(
      [toolCase({ tools: [lookupOrder, track] })],
      fakeProvider({
        content: "Checking.",
        toolCalls: calls(["track_parcel", "{}"]),
      }),
      judge,
      { validate: schemaCheck },
    );

    expect(judge.requests).toHaveLength(2);
    expect(fenced(judge.requests[0]!, "CANDIDATE")).toBe(
      "tool call: track_parcel {}\nChecking.",
    );
    expect((await ledger()).executions[0]!.finalOutput).toEqual({
      text: "Checking.",
      toolCalls: [{ name: "track_parcel", arguments: {} }],
    });
  });

  it("judges a candidate the check would fail when the recorded answer fails it too, and when the schema does not compile", async () => {
    const judge = fakeJudge();
    const cases = [
      toolCase({
        caseId: "recorded-unknown",
        trajectoryId: "t-1",
        referenceOutput: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "cancel_order",
                arguments: '{"orderId":"ORD-9"}',
              },
            },
          ],
        },
      }),
      toolCase({
        caseId: "uncompiled",
        trajectoryId: "t-2",
        tools: [
          {
            ...lookupOrder,
            function: {
              ...lookupOrder.function,
              parameters: { "x-does-not-compile": true },
            },
          },
        ],
      }),
    ];

    await run(
      cases,
      fakeProvider({ toolCalls: calls(["cancel_order", "{}"]) }),
      judge,
      { validate: schemaCheck },
    );

    // The first case is judged; in the second, cancel_order was not offered.
    expect(judge.requests).toHaveLength(2);
    const facts = await ledger();
    expect(
      facts.assessments.map(({ evaluatorId }) => evaluatorId).sort(),
    ).toEqual(["neutral/judge", "next-move-validity"]);
  });

  it("judges a call whose schema does not compile", async () => {
    const judge = fakeJudge();

    await run(
      [
        toolCase({
          tools: [
            {
              ...lookupOrder,
              function: {
                ...lookupOrder.function,
                parameters: { "x-does-not-compile": true },
              },
            },
          ],
        }),
      ],
      fakeProvider({ toolCalls: calls(["lookup_order", '{"orderId":1}']) }),
      judge,
      { validate: schemaCheck },
    );

    expect(judge.requests).toHaveLength(2);
  });

  it("resumes after a crash between the execution and its assessment: validity first, then the judge", async () => {
    const cases = [
      toolCase({
        caseId: "valid",
        trajectoryId: "t-1",
        messages: [{ role: "user", content: "Where is ORD-1?" }],
      }),
      toolCase({
        caseId: "invalid",
        trajectoryId: "t-2",
        messages: [{ role: "user", content: "Cancel ORD-1." }],
      }),
    ];
    // Each case gets its own answer: a valid call for one, a tool that was
    // not offered for the other.
    const provider: ProviderClient = {
      ...fakeProvider({}),
      chat: async (request) => {
        const asked = request.messages.at(-1)!.content;
        const response: ChatResponse = {
          content: "",
          toolCalls:
            asked === "Where is ORD-1?"
              ? calls(["lookup_order", '{"orderId":"ORD-2"}'])
              : calls(["cancel_order", '{"orderId":"ORD-1"}']),
          usage: { inputTokens: 10, outputTokens: 5 },
          costUsd: 0.000_01,
          costIsEstimate: false,
        };
        await request.onAttempt?.({ outcome: "completed", ...response });
        return response;
      },
    };

    // The first run stops after the executions, before any assessment.
    await run(cases, provider, undefined);
    const stored = await ledger();
    expect(stored.executions).toHaveLength(2);
    expect(stored.assessments).toEqual([]);
    const judge = fakeJudge();

    const resumed = await run(cases, provider, judge, {
      validate: schemaCheck,
    });

    expect(resumed).toMatchObject({ completed: 0, skipped: 2 });
    const facts = await ledger();
    expect(facts.executions).toHaveLength(2);
    const byCase = new Map(
      facts.executions.map(({ caseId, executionId }) => [caseId, executionId]),
    );
    expect(
      facts.assessments
        .map(({ executionId, evaluatorId }) => [executionId, evaluatorId])
        .sort(),
    ).toEqual(
      [
        [byCase.get("valid"), "neutral/judge"],
        [byCase.get("invalid"), "next-move-validity"],
      ].sort(),
    );
    expect(judge.requests).toHaveLength(2);
    expect(fenced(judge.requests[0]!, "CANDIDATE")).toBe(
      'tool call: lookup_order {"orderId":"ORD-2"}',
    );
  });

  it("without a judge, writes no assessment for invalid output and still counts a cut-off answer as no answer", async () => {
    await run(
      [
        toolCase({ caseId: "invalid", trajectoryId: "t-1" }),
        toolCase({ caseId: "cut", trajectoryId: "t-2", maxOutputTokens: 321 }),
      ],
      {
        ...fakeProvider({}),
        chat: async (request) => {
          const response: ChatResponse = {
            content: "",
            toolCalls: calls(["cancel_order", "{}"]),
            usage: { inputTokens: 10, outputTokens: 5 },
            costUsd: 0,
            costIsEstimate: false,
            finishReason:
              request.maxOutputTokens === 321 ? "length" : "tool_calls",
          };
          await request.onAttempt?.({ outcome: "completed", ...response });
          return response;
        },
      },
      undefined,
    );

    const facts = await ledger();
    expect(
      facts.executions
        .map(({ caseId, terminalOutcome, attribution }) => [
          caseId,
          terminalOutcome,
          attribution,
        ])
        .sort(),
    ).toEqual([
      ["cut", "failure", "silent-failure"],
      ["invalid", "success", "ok"],
    ]);
    expect(facts.assessments).toEqual([]);
  });

  it("reserves each judge call for its whole request, with the tool definitions the judge task carries", async () => {
    const fileTicket = {
      type: "function",
      function: {
        name: "file_ticket",
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 120 }, (_, index) => [
              `field_${index}`,
              { type: "string" },
            ]),
          ),
        },
      },
    } as const;
    const task = toolJudgeTask(
      "Evaluate the support response for the recorded request.",
      [fileTicket],
    );
    const real = createBudget({
      store,
      projectId,
      runId: "run-1",
      authorizedTotalUsd: 1,
    });
    const reserved: ReserveExecutionInput[] = [];
    const budget: Budget = {
      store: real.store,
      projectId: real.projectId,
      runId: real.runId,
      state: () => real.state(),
      reserveExecution: (input) => {
        reserved.push(input);
        return real.reserveExecution(input);
      },
    };
    const recorded = toolCase({
      task,
      tools: [fileTicket],
      referenceOutput: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_recorded",
            type: "function",
            function: {
              name: "file_ticket",
              arguments: '{"field_0":"refund"}',
            },
          },
        ],
      },
    });
    const judge = fakeJudge();

    await run(
      [recorded],
      fakeProvider({
        toolCalls: calls(["file_ticket", '{"field_0":"refund later"}']),
      }),
      judge,
      { validate: schemaCheck, budget },
    );

    expect(judge.requests).toHaveLength(2);
    expect(reserved[0]).toMatchObject({
      contextTokens: recorded.contextTokens,
      maxOutputTokens: recorded.maxOutputTokens,
    });
    const judgeReservations = reserved.slice(1);
    expect(judgeReservations).toHaveLength(2);
    for (const reservation of judgeReservations) {
      expect(reservation.maxOutputTokens).toBe(judgeModel.maxOutputTokens);
      expect(reservation.contextTokens).toBeGreaterThan(
        estimateInputTokens(task),
      );
    }
  });

  it("refuses to judge tool or JSON cases without a schema check", async () => {
    await expect(
      run([jsonCase()], fakeProvider({ content: "{}" }), fakeJudge()),
    ).rejects.toThrow("Judging tool or JSON cases requires a schema check");
  });
});

describe("judge preference on tool and JSON cases", () => {
  // Gate judging calls every pair divergent, so every execution is a
  // preference target unless the case is skipped.
  function divergentJudge(): ReturnType<typeof fakeJudge> {
    const requests: JudgeChatRequest[] = [];
    return {
      requests,
      chat: async (request) => {
        requests.push(request);
        return {
          content: JSON.stringify({
            verdict: "divergent",
            score: 0,
            justification: "Different move.",
          }),
          costUsd: 0,
          costIsEstimate: true,
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
  }

  async function askPreferences(
    recorded: RecordedCase,
    answer: Partial<ChatResponse>,
  ) {
    await run([recorded], fakeProvider(answer), divergentJudge(), {
      validate: schemaCheck,
    });
    const requests: JudgeChatRequest[] = [];
    const result = await replayPreferences({
      steps: [
        {
          stepId: "step-1",
          evidenceQuestionId: "question-1",
          currentModel: "acme/large-1",
          needsTools: false,
          needsStructuredOutput: false,
          observedContextTokens: 40,
          corpusSplit: "shortlist",
        },
      ],
      cases: [recorded],
      pricier: [{ stepIds: ["step-1"], candidateIds: [candidate.id] }],
      judge: {
        chat: async (request) => {
          requests.push(request);
          return {
            content: JSON.stringify({ reason: "Fixture.", choice: "1" }),
            costUsd: 0,
            costIsEstimate: true,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        rankedModels: [judgeModel],
        providerId: "fake",
      },
      store,
      budget: createBudget({
        store,
        projectId,
        runId: "run-2",
        authorizedTotalUsd: 1,
      }),
    });
    const spend = (await judgeSpend()).filter(
      ({ reconcilableTo }) =>
        typeof reconcilableTo === "object" &&
        reconcilableTo !== null &&
        !Array.isArray(reconcilableTo) &&
        reconcilableTo.purpose === "preference",
    );
    return { result, requests, spend };
  }

  it("is not asked on a tool case, even when the candidate answered with text", async () => {
    const asked = await askPreferences(toolCase(), {
      content: "Let me check that order.",
    });

    expect(asked.result).toEqual({ completed: 0, failed: 0 });
    expect(asked.requests).toEqual([]);
    expect(asked.spend).toEqual([]);
  });

  it("is asked as today on a JSON case whose conversation is text", async () => {
    const asked = await askPreferences(jsonCase(), { content: '{"total": 3}' });

    expect(asked.result).toEqual({ completed: 1, failed: 0 });
    expect(asked.requests).toHaveLength(2);
  });

  it("is not asked on a JSON case whose conversation holds tool calls, which its text request cannot show", async () => {
    const asked = await askPreferences(
      jsonCase({
        messages: [
          { role: "user", content: "Total for ORD-1?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "lookup_order",
                  arguments: '{"orderId":"ORD-1"}',
                },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "12" },
        ],
      }),
      { content: '{"total": 3}' },
    );

    expect(asked.result).toEqual({ completed: 0, failed: 0 });
    expect(asked.requests).toEqual([]);
    expect(asked.spend).toEqual([]);
  });
});
