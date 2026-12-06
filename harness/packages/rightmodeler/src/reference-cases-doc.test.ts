import { readFileSync } from "node:fs";

import { minimumTrialsForFloor } from "@rightmodeler/kernel";
import { IGNORED_DIRECTORIES } from "@rightmodeler/scanner";
import { describe, expect, it } from "vitest";

import { openAiJsonlAdapter } from "./data/adapters.js";

const doc = readFileSync(
  new URL("../docs/reference-cases.md", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

describe("reference cases doc", () => {
  it("lists the directory names the scanner ignores", () => {
    const line = doc
      .split("\n")
      .find((text) => text.startsWith("- Files under these directory names:"));
    expect(line).toBe(
      `- Files under these directory names: ${[...IGNORED_DIRECTORIES].map((name) => `\`${name}\``).join(", ")}.`,
    );
  });

  it("states the held-out case counts the kernel requires at the default floor", () => {
    expect(doc).toContain("At the default quality floor of 0.85");
    const rows = [...doc.matchAll(/^\| (\d+) +\| (\d+) +\|$/gmu)].map(
      (match) => [Number(match[1]), Number(match[2])],
    );
    expect(rows).toEqual(
      [1, 3, 6].map((candidates) => [
        candidates,
        minimumTrialsForFloor(0.85, candidates),
      ]),
    );
  });

  it("gives an example line the OpenAI log reader reads as one case", () => {
    const example = /```json\n([\s\S]*?)\n```/u.exec(doc)?.[1];
    expect(example).toBeDefined();
    const [run] = openAiJsonlAdapter.adapt([JSON.parse(example!)]);
    expect(run?.steps).toEqual([
      expect.objectContaining({
        family: "summarize",
        model: "acme/large-1",
        systemPrompt: "Summarize the article in two sentences.",
        usage: { inputTokens: 31, outputTokens: 14 },
        output: {
          role: "assistant",
          content:
            "The library extended its weekend hours. Visits rose 18 percent this spring.",
        },
      }),
    ]);
  });

  it("gives a tool case and a JSON case the OpenAI log reader reads with their request fields", () => {
    const [, tool, json] = [...doc.matchAll(/```json\n([\s\S]*?)\n```/gu)].map(
      (match) => openAiJsonlAdapter.adapt([JSON.parse(match[1]!)])[0]?.steps,
    );
    expect(tool).toEqual([
      expect.objectContaining({
        family: "triage-ticket",
        tools: [
          expect.objectContaining({
            type: "function",
            function: expect.objectContaining({ name: "routeTicket" }),
          }),
        ],
        toolChoice: "required",
      }),
    ]);
    expect(json).toEqual([
      expect.objectContaining({
        family: "extract-invoice",
        responseFormat: expect.objectContaining({ type: "json_schema" }),
      }),
    ]);
    expect(json?.[0]).not.toHaveProperty("tools");
  });

  it("reads two lines that share a case_id as the steps of one run", () => {
    const first = JSON.parse(
      [...doc.matchAll(/```json\n([\s\S]*?)\n```/gu)][1]![1]!,
    ) as {
      messages: unknown[];
      response: { choices: [{ message: { tool_calls: [{ id: string }] } }] };
    };
    const call = first.response.choices[0].message;
    const second = {
      ...first,
      messages: [
        ...first.messages,
        call,
        {
          role: "tool",
          tool_call_id: call.tool_calls[0].id,
          content: '{"queued":true}',
        },
      ],
      response: {
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Sent to billing." },
            finish_reason: "stop",
          },
        ],
      },
    };
    const runs = openAiJsonlAdapter.adapt([first, second]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.steps).toHaveLength(2);
    expect(runs[0]?.steps.every((step) => step.tools?.length === 1)).toBe(true);
    expect(runs[0]?.steps[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          tool_calls: expect.any(Array),
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call_1" }),
      ]),
    );
  });
});
