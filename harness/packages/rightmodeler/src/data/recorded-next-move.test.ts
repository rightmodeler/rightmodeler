import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { JsonValue } from "@rightmodeler/core";
import {
  candidateNextMove,
  recordedNextMove,
  renderNextMove,
  toolJudgeTask,
  validateNextMove,
} from "@rightmodeler/kernel";
import { recordedAnswerText, type ChatResponse } from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import {
  decodeText,
  detectFormat,
  parseTraceRecords,
  readTraceFile,
  traceAdapters,
  type NormalizedRun,
} from "./index.js";

// The recorded answer of every step in the fixture trace and case files, read as a next move.
// The kernel cannot read traces, so this check lives beside the readers.

const fixturesDir = fileURLToPath(
  new URL("../../../../fixtures", import.meta.url),
);
const files = ["traces", "reference-cases"].flatMap((folder) =>
  readdirSync(join(fixturesDir, folder))
    .filter((name) => /\.(json|jsonl)$/u.test(name))
    .sort()
    .map((name) => `${folder}/${name}`),
);

// Per file: answers read as text alone, answers with tool calls, and answers not read. Not read
// are Claude Code content blocks, Codex Responses items and flattened OpenInference keys.
const expected: Record<
  string,
  { text: number; calls: number; unread: number }
> = {
  "traces/ai-sdk-v6.jsonl": { text: 23, calls: 1, unread: 0 },
  "traces/ai-sdk-v7-genai.jsonl": { text: 144, calls: 6, unread: 0 },
  "traces/ai-sdk-v7-legacy-split.jsonl": { text: 7, calls: 1, unread: 0 },
  "traces/ai-sdk-v7-legacy.jsonl": { text: 144, calls: 6, unread: 0 },
  "traces/ai-sdk-v7-tool-loop.jsonl": { text: 60, calls: 60, unread: 0 },
  "traces/bifrost.jsonl": { text: 5, calls: 1, unread: 0 },
  "traces/braintrust.jsonl": { text: 1, calls: 1, unread: 0 },
  "traces/claude-code.jsonl": { text: 0, calls: 0, unread: 2 },
  "traces/codex.jsonl": { text: 1, calls: 0, unread: 1 },
  "traces/crucible.jsonl": { text: 3, calls: 1, unread: 0 },
  "traces/envoy-openinference.jsonl": { text: 6, calls: 1, unread: 0 },
  "traces/helicone.jsonl": { text: 1, calls: 1, unread: 0 },
  "traces/langfuse.jsonl": { text: 1, calls: 1, unread: 0 },
  "traces/langgraph-otel.json": { text: 37, calls: 0, unread: 0 },
  "traces/langsmith.jsonl": { text: 1, calls: 1, unread: 0 },
  "traces/openai.jsonl": { text: 4, calls: 4, unread: 0 },
  "traces/openinference.jsonl": { text: 1, calls: 0, unread: 1 },
  "traces/otel-genai-otlp.jsonl": { text: 1, calls: 1, unread: 0 },
  "traces/otel-genai.json": { text: 70, calls: 7, unread: 0 },
  "traces/weave.jsonl": { text: 1, calls: 1, unread: 0 },
  "reference-cases/lookup-table-app.jsonl": { text: 260, calls: 0, unread: 0 },
  "reference-cases/lookup-table-app-tools.jsonl": {
    text: 126,
    calls: 126,
    unread: 0,
  },
};

async function readSteps(file: string) {
  const text = decodeText(await readTraceFile(join(fixturesDir, file)));
  const adapter = detectFormat(text, traceAdapters);
  const records = parseTraceRecords(text);
  const result =
    adapter.adaptFiles?.([records]) ?? adapter.adaptWithReport(records);
  const runs = JSON.parse(JSON.stringify(result.runs)) as NormalizedRun[];
  return runs.flatMap(({ steps }) => steps);
}

async function readOutputs(file: string): Promise<JsonValue[]> {
  return (await readSteps(file)).map(({ output }) => output);
}

describe("recordedNextMove on the fixture traces", () => {
  it("has an expectation for every fixture trace and case file", () => {
    expect(Object.keys(expected).sort()).toEqual([...files].sort());
  });

  it.each(files)("reads the recorded answers of %s", async (file) => {
    const counts = { text: 0, calls: 0, unread: 0 };
    for (const output of await readOutputs(file)) {
      const move = recordedNextMove(output);
      if (move === undefined) {
        counts.unread += 1;
        continue;
      }
      if (move.toolCalls.length === 0) {
        counts.text += 1;
        // A text answer is shown to the judge as a text case shows it today. LangChain's
        // generations wrapper is the one shape today's reader shows as JSON instead.
        if (!JSON.stringify(output).startsWith('{"generations"')) {
          expect(renderNextMove(move)).toBe(recordedAnswerText(output));
        }
        continue;
      }
      counts.calls += 1;
      for (const call of move.toolCalls) {
        expect(Object.keys(call.arguments as object)).toHaveLength(1);
        const [value] = Object.values(call.arguments as object);
        if (call.name === "routeTicket") {
          expect(value).toMatch(/^(billing|shipping|account|other)$/u);
        } else {
          expect(["lookup_order", "lookupOrder"]).toContain(call.name);
          expect(value).toMatch(/^ORD-/u);
        }
      }
    }
    expect(counts).toEqual(expected[file]);
  });

  it("finds every recorded answer of a tool or JSON step valid under the request fields the readers stored", async () => {
    let checked = 0;
    for (const file of files) {
      for (const step of await readSteps(file)) {
        const move = recordedNextMove(step.output);
        if (step.tools === undefined && step.responseFormat === undefined) {
          continue;
        }
        if (move === undefined) continue;
        expect(
          validateNextMove({
            move,
            tools: step.tools,
            responseFormat: step.responseFormat,
            validate: () => undefined,
          }),
          file,
        ).toEqual({ valid: true });
        if (step.tools !== undefined) {
          const task = toolJudgeTask("Evaluate the response.", step.tools);
          for (const tool of step.tools) {
            expect(task).toContain(
              `"name":${JSON.stringify(tool.function.name)}`,
            );
          }
        }
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
    const response: ChatResponse = {
      content: "",
      toolCalls: [{ name: "lookup_order", arguments: '{"order_id":"ORD-1"}' }],
      usage: { inputTokens: 1, outputTokens: 1 },
      costUsd: 0,
      costIsEstimate: false,
    };
    expect(candidateNextMove(response)).toEqual({
      text: null,
      toolCalls: [{ name: "lookup_order", arguments: { order_id: "ORD-1" } }],
    });
  });
});
