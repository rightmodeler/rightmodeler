import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FsStore, readLedger } from "@rightmodeler/core";
import type { JudgeChatRequest } from "@rightmodeler/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createBudget,
  recordedAnswerText,
  replayModeA,
  toWireMessages,
  type ChatRequest,
  type ChatResponse,
  type ModelCatalogEntry,
  type ProviderClient,
  type RecordedCase,
  type ReplayModeAInput,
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
