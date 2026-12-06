import type { JsonValue } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import { toToolWireMessages, toWireMessages } from "./driver.js";
import type { ChatMessage } from "./provider.js";

// The entry kinds of a recorded conversation, each written in the OpenAI shape and in the
// parts shape the OTel and AI SDK readers produce.
const kinds = [
  "user",
  "assistant",
  "oneCall",
  "twoCalls",
  "firstResult",
  "secondResult",
  "definitions",
  "reasoning",
  "image",
] as const;
type Kind = (typeof kinds)[number];
type Shape = "openai" | "parts";

const definition = {
  name: "lookup",
  description: "Look up an order.",
  parameters: { type: "object", properties: { order: { type: "string" } } },
};

const entries: Record<Shape, Record<Kind, JsonValue>> = {
  openai: {
    user: { role: "user", content: "Where is my order?" },
    assistant: { role: "assistant", content: "It shipped." },
    oneCall: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "lookup", arguments: '{"order":"A-1"}' },
        },
      ],
    },
    twoCalls: {
      role: "assistant",
      content: "Checking both.",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "lookup", arguments: '{"order":"A-1"}' },
        },
        {
          id: "c2",
          type: "function",
          function: { name: "search", arguments: '{"query":"A"}' },
        },
      ],
    },
    firstResult: { role: "tool", tool_call_id: "c1", content: '{"status":1}' },
    secondResult: { role: "tool", tool_call_id: "c2", content: "none" },
    definitions: { tools: [{ type: "function", function: definition }] },
    reasoning: {
      role: "assistant",
      content: "It shipped.",
      reasoning_content: "SECRET-REASONING",
    },
    image: {
      role: "user",
      content: [
        { type: "text", text: "This one?" },
        { type: "image_url", image_url: { url: "https://example.test/a" } },
      ],
    },
  },
  parts: {
    user: { role: "user", parts: [{ type: "text", content: "Where?" }] },
    assistant: {
      role: "assistant",
      parts: [{ type: "text", content: "It shipped." }],
    },
    oneCall: {
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "c1",
          name: "lookup",
          arguments: { order: "A-1" },
        },
      ],
    },
    twoCalls: {
      role: "assistant",
      parts: [
        { type: "text", content: "Checking both." },
        {
          type: "tool_call",
          id: "c1",
          name: "lookup",
          arguments: { order: "A-1" },
        },
        {
          type: "tool_call",
          id: "c2",
          name: "search",
          arguments: { query: "A" },
        },
      ],
    },
    firstResult: {
      role: "tool",
      parts: [
        { type: "tool_call_response", id: "c1", response: { status: 1 } },
      ],
    },
    secondResult: {
      role: "tool",
      parts: [{ type: "tool_call_response", id: "c2", result: "none" }],
    },
    definitions: { tool_definitions: { lookup: definition } },
    reasoning: {
      role: "assistant",
      parts: [
        { type: "reasoning", content: "SECRET-REASONING" },
        { type: "text", content: "It shipped." },
      ],
    },
    image: {
      role: "user",
      parts: [
        { type: "text", content: "This one?" },
        { type: "blob", modality: "image", content: "aGVsbG8=" },
      ],
    },
  },
};

const callIds: Partial<Record<Kind, readonly string[]>> = {
  oneCall: ["c1"],
  twoCalls: ["c1", "c2"],
};
const resultIds: Partial<Record<Kind, string>> = {
  firstResult: "c1",
  secondResult: "c2",
};

// An independent statement of which conversations can be sent: no image, every result answers
// a call of the assistant message right before it, once, and every call is answered before the
// next message that is not a result.
function sendable(sequence: readonly Kind[]): boolean {
  if (sequence.includes("image")) return false;
  let open = new Map<string, boolean>();
  for (const kind of sequence) {
    if (kind === "definitions") continue;
    const resultId = resultIds[kind];
    if (resultId !== undefined) {
      if (open.get(resultId) !== false) return false;
      open.set(resultId, true);
      continue;
    }
    if ([...open.values()].includes(false)) return false;
    open = new Map((callIds[kind] ?? []).map((id) => [id, false]));
  }
  return ![...open.values()].includes(false);
}

const refusals = [
  /^Recorded message \d+ has a shape replay does not know \(.+\)$/u,
  /^Recorded message \d+\.parts\[\d+\] is neither text, reasoning nor a tool part$/u,
  /^Recorded message \d+ has a tool result whose call is not in an earlier assistant message$/u,
  /^Recorded message \d+ has a tool result that does not directly follow its call$/u,
  /^Recorded message \d+ has a second result for a tool call$/u,
  /^Recorded message \d+ has a tool call with no result after it$/u,
];

function expectWellFormed(wire: readonly ChatMessage[]) {
  let lastNonTool: ChatMessage | undefined;
  for (const message of wire) {
    expect(Object.keys(message).sort()).toEqual(
      message.role === "tool"
        ? ["content", "role", "tool_call_id"]
        : "tool_calls" in message
          ? ["content", "role", "tool_calls"]
          : ["content", "role"],
    );
    if (message.role === "tool") {
      expect(
        lastNonTool !== undefined &&
          "tool_calls" in lastNonTool &&
          lastNonTool.tool_calls.some(({ id }) => id === message.tool_call_id),
      ).toBe(true);
      expect(typeof message.content).toBe("string");
      continue;
    }
    if ("tool_calls" in message) {
      for (const call of message.tool_calls) {
        const args = JSON.parse(call.function.arguments) as unknown;
        expect(typeof args === "object" && !Array.isArray(args)).toBe(true);
      }
    }
    lastNonTool = message;
  }
  expect(JSON.stringify(wire)).not.toContain("SECRET-REASONING");
}

function sequencesFrom(first: Kind): Kind[][] {
  const sequences: Kind[][] = [[first]];
  for (let length = 2; length <= 4; length += 1) {
    for (const sequence of sequences.filter((s) => s.length === length - 1)) {
      for (const kind of kinds) sequences.push([...sequence, kind]);
    }
  }
  return sequences;
}

describe("toToolWireMessages exhaustive", () => {
  it("sends an empty conversation as the system prompt alone", () => {
    expect(toToolWireMessages([])).toEqual([]);
    expect(toToolWireMessages([], "Be brief.")).toEqual([
      { role: "system", content: "Be brief." },
    ]);
  });

  it.each(kinds)(
    "exhaustive: every conversation of up to four entries starting with %s, in both shapes, is refused by name or sent well formed",
    (first) => {
      let sent = 0;
      for (const sequence of sequencesFrom(first)) {
        for (const shape of ["openai", "parts"] as const) {
          const messages = sequence.map((kind) => entries[shape][kind]);
          const system = sequence.length % 2 === 0 ? "Be brief." : undefined;
          const label = `${shape} ${sequence.join(",")}`;
          let wire: ChatMessage[] | undefined;
          let refusal: string | undefined;
          try {
            wire = toToolWireMessages(messages, system);
          } catch (error) {
            refusal = (error as Error).message;
          }
          expect(wire !== undefined, label).toBe(sendable(sequence));
          if (wire === undefined) {
            expect(
              refusals.some((pattern) => pattern.test(refusal!)),
              `${label}: ${refusal}`,
            ).toBe(true);
            continue;
          }
          sent += 1;
          expectWellFormed(wire);
          if (
            sequence.every((kind) => kind === "user" || kind === "assistant")
          ) {
            expect(wire, label).toEqual(toWireMessages(messages, system));
          }
        }
      }
      // A conversation that opens with an image or a result is never sent.
      expect(sent > 0).toBe(
        !["image", "firstResult", "secondResult"].includes(first),
      );
    },
  );
});

describe("toToolWireMessages", () => {
  it("sends a tool loop in the OpenAI shape as recorded", () => {
    expect(
      toToolWireMessages(
        [
          entries.openai.user,
          entries.openai.twoCalls,
          entries.openai.firstResult,
          entries.openai.secondResult,
        ],
        "Be brief.",
      ),
    ).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Where is my order?" },
      {
        role: "assistant",
        content: "Checking both.",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "lookup", arguments: '{"order":"A-1"}' },
          },
          {
            id: "c2",
            type: "function",
            function: { name: "search", arguments: '{"query":"A"}' },
          },
        ],
      },
      { role: "tool", content: '{"status":1}', tool_call_id: "c1" },
      { role: "tool", content: "none", tool_call_id: "c2" },
    ]);
  });

  it("sends a tool loop in the parts shape, with JSON text for arguments and structured results", () => {
    expect(
      toToolWireMessages([
        entries.parts.definitions,
        entries.parts.user,
        entries.parts.oneCall,
        entries.parts.firstResult,
        entries.parts.reasoning,
      ]),
    ).toEqual([
      { role: "user", content: "Where?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "lookup", arguments: '{"order":"A-1"}' },
          },
        ],
      },
      { role: "tool", content: '{"status":1}', tool_call_id: "c1" },
      { role: "assistant", content: "It shipped." },
    ]);
  });

  it("sends one tool message per result of a tool entry that holds several", () => {
    expect(
      toToolWireMessages([
        entries.parts.twoCalls,
        {
          role: "tool",
          parts: [
            { type: "tool_call_response", id: "c2", response: "second" },
            { type: "tool_call_response", id: "c1", response: null },
          ],
        },
      ]).slice(1),
    ).toEqual([
      { role: "tool", content: "second", tool_call_id: "c2" },
      { role: "tool", content: "null", tool_call_id: "c1" },
    ]);
  });

  it("gives a call with no id a positional id and pairs a result with no id with the earliest open call", () => {
    const wire = toToolWireMessages([
      { role: "user", content: "Go." },
      {
        role: "assistant",
        parts: [
          { type: "tool_call", id: null, name: "a", arguments: {} },
          { type: "tool_call", name: "b", arguments: {} },
          { type: "tool_call", id: "", name: "c", arguments: {} },
        ],
      },
      {
        role: "tool",
        parts: [
          { type: "tool_call_response", id: null, response: "for a" },
          { type: "tool_call_response", response: "for b" },
        ],
      },
      { role: "tool", tool_call_id: "", content: "for c" },
    ]);

    expect(
      wire[1] !== undefined && "tool_calls" in wire[1]
        ? wire[1].tool_calls.map(({ id }) => id)
        : undefined,
    ).toEqual(["call_2_1", "call_2_2", "call_2_3"]);
    expect(wire.slice(2)).toEqual([
      { role: "tool", content: "for a", tool_call_id: "call_2_1" },
      { role: "tool", content: "for b", tool_call_id: "call_2_2" },
      { role: "tool", content: "for c", tool_call_id: "call_2_3" },
    ]);
  });

  it("pairs a result with no id with the earliest call still open after a result with an id", () => {
    const wire = toToolWireMessages([
      entries.openai.twoCalls,
      { role: "tool", tool_call_id: "c1", content: "first" },
      { role: "tool", parts: [{ type: "tool_call_response", response: "x" }] },
    ]);

    expect(wire.at(-1)).toEqual({
      role: "tool",
      content: "x",
      tool_call_id: "c2",
    });
  });

  it("keeps a positional id apart from every recorded id", () => {
    const wire = toToolWireMessages([
      {
        role: "assistant",
        parts: [{ type: "tool_call", name: "a", arguments: {} }],
      },
      { role: "tool", parts: [{ type: "tool_call_response", response: "r" }] },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1_1",
            type: "function",
            function: { name: "b", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1_1", content: "s" },
    ]);

    expect(wire.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(wire[1]).toMatchObject({ tool_call_id: "call_1_1_" });
    expect(wire[3]).toMatchObject({ tool_call_id: "call_1_1" });
  });

  it.each([
    ["text that is not JSON", "{order: A-1"],
    ["a redacted value", "[REDACTED]"],
    ["a JSON array", "[1,2]"],
    ["a JSON string", '"A-1"'],
  ])("refuses tool call arguments given as %s", (_, args) => {
    expect(() =>
      toToolWireMessages([
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "a", arguments: args },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ]),
    ).toThrow("Recorded message 1: tool call arguments are not valid JSON");
  });

  it.each([
    [
      "OpenInference flattened keys",
      {
        role: "assistant",
        "tool_calls.0.tool_call.id": "c1",
        "tool_calls.0.tool_call.function.name": "a",
      },
      "flattened tool call keys",
    ],
    [
      "Anthropic content blocks",
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "a", input: {} }],
      },
      "content",
    ],
    [
      "Responses items",
      {
        role: "assistant",
        tool_calls: [
          { type: "function_call", call_id: "c1", name: "a", arguments: "{}" },
        ],
      },
      "tool_calls",
    ],
    [
      "a legacy function call",
      {
        role: "assistant",
        content: null,
        function_call: { name: "a", arguments: "{}" },
      },
      "function_call",
    ],
    [
      "a tool result without a response",
      { role: "tool", parts: [{ type: "tool_call_response", id: "c1" }] },
      "tool result without a response",
    ],
    [
      "a tool call in a user message",
      {
        role: "user",
        parts: [{ type: "tool_call", id: "c1", name: "a", arguments: {} }],
      },
      "tool call outside an assistant message",
    ],
  ])("refuses %s as a shape replay does not know", (_, message, what) => {
    expect(() => toToolWireMessages([message as JsonValue])).toThrow(
      `Recorded message 1 has a shape replay does not know (${what})`,
    );
  });

  it("refuses a role-less entry that holds no tool definitions", () => {
    expect(() => toToolWireMessages([{ content: "x" }])).toThrow(
      "Recorded message 1.role is unsupported",
    );
  });

  it("names the message of a call left without a result", () => {
    expect(() =>
      toToolWireMessages([
        entries.openai.user,
        entries.openai.twoCalls,
        entries.openai.firstResult,
        entries.openai.user,
      ]),
    ).toThrow("Recorded message 2 has a tool call with no result after it");
  });

  it("names a result separated from its call", () => {
    expect(() =>
      toToolWireMessages([
        entries.openai.oneCall,
        entries.openai.firstResult,
        entries.openai.user,
        entries.openai.firstResult,
      ]),
    ).toThrow(
      "Recorded message 4 has a tool result that does not directly follow its call",
    );
  });
});
