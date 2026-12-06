import type { JsonValue } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import {
  candidateNextMove,
  hasModelToolHistory,
  recordedNextMove,
  renderJsonAnswer,
  renderNextMove,
  toolJudgeTask,
  validateNextMove,
  type NextMove,
  type NextMoveInvalidReason,
  type ResponseFormat,
  type ToolDefinition,
} from "./index.js";

type Call = NextMove["toolCalls"][number];

// A macrotask lets the vitest worker answer its own messages during a long
// synchronous loop; a resolved promise does not.
const turnEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

const pool: readonly Call[] = [
  { name: "lookup_order", arguments: { order_id: "ORD-1" } },
  { name: "lookup_order", arguments: { order_id: "ORD-2" } },
  { name: "list_orders", arguments: {} },
  { name: "refund", arguments: { reason: "late", amounts: [1, 2.5] } },
];

function sequences<T>(items: readonly T[], maxLength: number): T[][] {
  const found: T[][] = [[]];
  let last: T[][] = [[]];
  for (let length = 1; length <= maxLength; length += 1) {
    last = last.flatMap((sequence) => items.map((item) => [...sequence, item]));
    found.push(...last);
  }
  return found;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
      (rest) => [item, ...rest],
    ),
  );
}

// The same arguments with their keys written in the opposite order.
function reversedKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, entry]) => [key, reversedKeys(entry)]),
  );
}

describe("renderNextMove", () => {
  it("renders every ordering of up to three calls the same (exhaustive)", async () => {
    let checked = 0;
    for (const calls of sequences(pool, 3)) {
      for (const text of [null, "I will check."]) {
        const expected = renderNextMove({ text, toolCalls: calls });
        expect(expected === "" ? [] : expected.split("\n")).toHaveLength(
          calls.length + (text === null ? 0 : 1),
        );
        if (calls.length === 0) expect(expected).toBe(text ?? "");
        for (const ordering of permutations(calls)) {
          for (const toolCalls of [
            ordering,
            ordering.map((call) => ({
              ...call,
              arguments: reversedKeys(call.arguments),
            })),
          ]) {
            expect(renderNextMove({ text, toolCalls })).toBe(expected);
            checked += 1;
            if (checked % 500 === 0) await turnEventLoop();
          }
        }
      }
    }
    expect(checked).toBe(2 * 2 * (1 + 4 + 16 * 2 + 64 * 6));
  });

  it("writes one line per call and the text last", () => {
    expect(
      renderNextMove({
        text: "I will check both.",
        toolCalls: [
          { name: "lookup_order", arguments: { b: 2, a: [1, { d: 1, c: 2 }] } },
          { name: "list_orders", arguments: {} },
        ],
      }),
    ).toBe(
      [
        "tool call: list_orders {}",
        'tool call: lookup_order {"a":[1,{"c":2,"d":1}],"b":2}',
        "I will check both.",
      ].join("\n"),
    );
  });

  it("renders a move without calls as its text alone, byte for byte", () => {
    for (const text of ["", " padded \n", "tool call: x {}", "line\r\nline"]) {
      expect(renderNextMove({ text, toolCalls: [] })).toBe(text);
    }
    expect(renderNextMove({ text: null, toolCalls: [] })).toBe("");
  });
});

const ids = [
  ["call-a1", "call-b2", "call-c3"],
  ["call-c3", "call-b2", "call-a1"],
  [undefined, undefined, undefined],
  ["call-same", "call-same", "call-same"],
] as const;

// The recorded shapes of one assistant answer that holds `calls`, with the given call ids.
function recordedShapes(
  calls: readonly Call[],
  callIds: readonly (string | undefined)[],
  text: string | null,
): Record<string, JsonValue> {
  const openAi = {
    role: "assistant",
    content: text,
    tool_calls: calls.map((call, index) => ({
      ...(callIds[index] === undefined ? {} : { id: callIds[index] }),
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    })),
  };
  const flat = calls.map((call, index) => ({
    ...(callIds[index] === undefined ? {} : { id: callIds[index] }),
    name: call.name,
    arguments: call.arguments,
  }));
  return {
    "openai message": openAi,
    "one-item list": [openAi],
    "only choice": { id: "resp-1", choices: [{ index: 0, message: openAi }] },
    "only generation": { generations: [[{ message: openAi }]] },
    parts: [
      {
        role: "assistant",
        parts: [
          ...(text === null ? [] : [{ type: "text", content: text }]),
          ...flat.map((call) => ({ type: "tool_call", ...call })),
        ],
        finish_reason: "tool_call",
      },
    ],
    langfuse: {
      value: text === null ? null : { role: "assistant", content: text },
      toolCalls: flat,
    },
  };
}

describe("recordedNextMove", () => {
  it("never lets a call id change the rendering, in any recorded shape (exhaustive)", async () => {
    let checked = 0;
    for (const calls of sequences(pool, 3).filter(({ length }) => length > 0)) {
      for (const text of [null, "I will check."]) {
        const expected = renderNextMove(
          candidateNextMove({
            content: text ?? "",
            toolCalls: calls.map((call) => ({
              name: call.name,
              arguments: JSON.stringify(reversedKeys(call.arguments)),
            })),
          }),
        );
        for (const callIds of ids) {
          for (const [shape, output] of Object.entries(
            recordedShapes(calls, callIds, text),
          )) {
            const move = recordedNextMove(output);
            expect(move, shape).toBeDefined();
            const rendered = renderNextMove(move!);
            expect(rendered, shape).toBe(expected);
            expect(rendered, shape).not.toContain("call-");
            checked += 1;
            if (checked % 500 === 0) await turnEventLoop();
          }
        }
      }
    }
    expect(checked).toBe((4 + 16 + 64) * 2 * ids.length * 6);
  });

  it("reads text answers and drops reasoning", () => {
    const cases: [JsonValue, NextMove][] = [
      ["plain", { text: "plain", toolCalls: [] }],
      [
        { role: "assistant", content: "hi" },
        { text: "hi", toolCalls: [] },
      ],
      [
        { role: "assistant", content: "hi", tool_calls: [] },
        { text: "hi", toolCalls: [] },
      ],
      [
        { role: "assistant", content: "hi", tool_calls: null },
        { text: "hi", toolCalls: [] },
      ],
      [
        { role: "assistant", content: "" },
        { text: null, toolCalls: [] },
      ],
      [
        [
          {
            role: "assistant",
            parts: [
              { type: "reasoning", content: "think" },
              { type: "text", content: "a" },
              { type: "text", content: "b" },
            ],
            finish_reason: "stop",
          },
        ],
        { text: "a\nb", toolCalls: [] },
      ],
      [
        { choices: [{ message: { role: "assistant", content: "c" } }] },
        { text: "c", toolCalls: [] },
      ],
      [
        { generations: [[{ message: { role: "assistant", content: "g" } }]] },
        { text: "g", toolCalls: [] },
      ],
      [
        {
          value: "v",
          toolCalls: [{ id: "x", name: "f", arguments: '{"k":1}' }],
        },
        { text: "v", toolCalls: [{ name: "f", arguments: { k: 1 } }] },
      ],
    ];
    for (const [output, expected] of cases) {
      expect(recordedNextMove(output), JSON.stringify(output)).toEqual(
        expected,
      );
    }
  });

  it("gives undefined for a shape it does not read in full", () => {
    const call = {
      id: "c1",
      type: "function",
      function: { name: "f", arguments: "{}" },
    };
    const cases: Record<string, JsonValue> = {
      number: 3,
      null: null,
      "empty list": [],
      "two-item list": [
        { role: "assistant", content: "a" },
        { role: "assistant", content: "b" },
      ],
      "user message": { role: "user", content: "a" },
      "no content, no calls": { role: "assistant", content: null },
      "legacy function call": {
        role: "assistant",
        content: null,
        function_call: { name: "f", arguments: "{}" },
      },
      "flattened OpenInference keys": {
        role: "assistant",
        content: "a",
        "tool_calls.0.tool_call.function.name": "f",
      },
      "content blocks": {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "f", input: {} }],
      },
      "tool_calls not a list": { role: "assistant", tool_calls: call },
      "call without a name": {
        role: "assistant",
        tool_calls: [{ id: "c1", function: { arguments: "{}" } }],
      },
      "call without arguments": {
        role: "assistant",
        tool_calls: [{ id: "c1", function: { name: "f" } }],
      },
      "arguments that do not parse": {
        role: "assistant",
        tool_calls: [{ id: "c1", function: { name: "f", arguments: "{x" } }],
      },
      "redacted arguments": {
        role: "assistant",
        tool_calls: [
          { id: "c1", function: { name: "f", arguments: "[REDACTED]" } },
        ],
      },
      "image part": [
        { role: "assistant", parts: [{ type: "image", url: "u" }] },
      ],
      "tool result part": [
        {
          role: "assistant",
          parts: [{ type: "tool_call_response", id: "c1", response: "ok" }],
        },
      ],
      "two choices": {
        choices: [
          { message: { role: "assistant", content: "a" } },
          { message: { role: "assistant", content: "b" } },
        ],
      },
      "two generations": {
        generations: [
          [
            { message: { role: "assistant", content: "a" } },
            { message: { role: "assistant", content: "b" } },
          ],
        ],
      },
      "langfuse calls on both sides": {
        value: { role: "assistant", content: null, tool_calls: [call] },
        toolCalls: [{ id: "c2", name: "g", arguments: {} }],
      },
      "Responses items": [
        { type: "function_call", name: "f", arguments: "{}", call_id: "c1" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    };
    for (const [name, output] of Object.entries(cases)) {
      expect(recordedNextMove(output), name).toBeUndefined();
    }
  });
});

describe("candidateNextMove", () => {
  it("parses arguments, keeps those that do not parse as written, and reads empty content as no text", () => {
    expect(
      candidateNextMove({
        content: "",
        toolCalls: [
          { name: "f", arguments: '{"a":1}' },
          { name: "g", arguments: "{a:1" },
          { name: "h", arguments: "1e999" },
          { name: "i", arguments: '"text"' },
        ],
      }),
    ).toEqual({
      text: null,
      toolCalls: [
        { name: "f", arguments: { a: 1 } },
        { name: "g", arguments: "{a:1" },
        { name: "h", arguments: "1e999" },
        { name: "i", arguments: "text" },
      ],
    });
    expect(candidateNextMove({ content: "answer" })).toEqual({
      text: "answer",
      toolCalls: [],
    });
    expect(renderNextMove(candidateNextMove({ content: "" }))).toBe("");
  });
});

describe("renderJsonAnswer", () => {
  it("writes parsed JSON canonically and leaves other text as it is", () => {
    expect(renderJsonAnswer(' { "b": 1.0, "a": [ {"d":2,"c":1} ] }\n')).toBe(
      '{"a":[{"c":1,"d":2}],"b":1}',
    );
    for (const text of ["not json", "```json\n{}\n```", "1e999", ""]) {
      expect(renderJsonAnswer(text)).toBe(text);
    }
  });
});

const orderTool: ToolDefinition = {
  type: "function",
  function: {
    name: "lookup_order",
    description: "Look up an order.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
    },
    strict: true,
  },
};
const anyTool: ToolDefinition = {
  type: "function",
  function: { name: "list_orders", parameters: { type: "object" } },
};
const brokenTool: ToolDefinition = {
  type: "function",
  function: { name: "broken", parameters: { $ref: "#/nowhere" } },
};
const objectSchema = {
  type: "object",
  properties: { order_id: { type: "string" } },
  required: ["order_id"],
};
const formats: Record<string, ResponseFormat | undefined> = {
  none: undefined,
  json_object: { type: "json_object" },
  json_schema: {
    type: "json_schema",
    json_schema: { name: "order", schema: objectSchema },
  },
  "json_schema that does not compile": {
    type: "json_schema",
    json_schema: { name: "order", schema: { $ref: "#/nowhere" } },
  },
};

// A small stand-in for the validator the CLI passes in: a $ref never compiles, and otherwise
// an object schema checks its required keys and the string type of its properties.
function validate(schema: JsonValue, value: JsonValue) {
  const rule = schema as {
    $ref?: string;
    required?: string[];
    properties?: Record<string, { type: string }>;
  };
  if (rule.$ref !== undefined) return "skip" as const;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "must be object";
  }
  for (const key of rule.required ?? []) {
    if (!(key in value)) return `must have required property '${key}'`;
  }
  for (const [key, property] of Object.entries(rule.properties ?? {})) {
    if (key in value && typeof value[key] !== property.type) {
      return `/${key} must be ${property.type}`;
    }
  }
  return undefined;
}

type Expected = NextMoveInvalidReason | "valid";

describe("validateNextMove", () => {
  it("has a reason for each kind of invalid output and skips a schema that does not compile", () => {
    const table: [string, Parameters<typeof validateNextMove>[0], Expected][] =
      [
        [
          "a call to a tool that was not offered",
          {
            move: { text: null, toolCalls: [{ name: "nope", arguments: {} }] },
            tools: [orderTool],
            validate,
          },
          "unknown_tool",
        ],
        [
          "a call when no tool was offered",
          {
            move: {
              text: null,
              toolCalls: [
                { name: "lookup_order", arguments: { order_id: "1" } },
              ],
            },
            responseFormat: { type: "json_object" },
            validate,
          },
          "unknown_tool",
        ],
        [
          "arguments that did not parse",
          {
            move: {
              text: null,
              toolCalls: [{ name: "lookup_order", arguments: "{order" }],
            },
            tools: [orderTool],
            validate,
          },
          "arguments_not_object",
        ],
        [
          "arguments that are a list",
          {
            move: {
              text: null,
              toolCalls: [{ name: "lookup_order", arguments: ["1"] }],
            },
            tools: [orderTool],
            validate,
          },
          "arguments_not_object",
        ],
        [
          "arguments that break the tool's schema",
          {
            move: {
              text: null,
              toolCalls: [{ name: "lookup_order", arguments: { order_id: 1 } }],
            },
            tools: [orderTool],
            validate,
          },
          "arguments_schema",
        ],
        [
          "arguments under a tool schema that does not compile",
          {
            move: {
              text: null,
              toolCalls: [{ name: "broken", arguments: { anything: 1 } }],
            },
            tools: [brokenTool],
            validate,
          },
          "valid",
        ],
        [
          "text in place of a call",
          {
            move: { text: "I cannot look that up.", toolCalls: [] },
            tools: [orderTool],
            validate,
          },
          "valid",
        ],
        [
          "an answer that is not JSON",
          {
            move: { text: "Order 1", toolCalls: [] },
            responseFormat: formats.json_schema,
            validate,
          },
          "not_json",
        ],
        [
          "no text under a response format",
          {
            move: { text: null, toolCalls: [] },
            responseFormat: formats.json_object,
            validate,
          },
          "not_json",
        ],
        [
          "JSON that breaks the response schema",
          {
            move: { text: '{"order_id":1}', toolCalls: [] },
            responseFormat: formats.json_schema,
            validate,
          },
          "schema",
        ],
        [
          "JSON under a response schema that does not compile",
          {
            move: { text: '{"order_id":1}', toolCalls: [] },
            responseFormat: formats["json_schema that does not compile"],
            validate,
          },
          "valid",
        ],
        [
          "any JSON under json_object",
          {
            move: { text: "[1]", toolCalls: [] },
            responseFormat: formats.json_object,
            validate,
          },
          "valid",
        ],
        [
          "a valid call on a step that is both a tool and a JSON step",
          {
            move: {
              text: null,
              toolCalls: [
                { name: "lookup_order", arguments: { order_id: "1" } },
              ],
            },
            tools: [orderTool],
            responseFormat: formats.json_schema,
            validate,
          },
          "valid",
        ],
      ];
    for (const [name, input, expected] of table) {
      const result = validateNextMove(input);
      expect(result.valid ? "valid" : result.reason, name).toBe(expected);
      if (!result.valid) expect(result.detail.length, name).toBeGreaterThan(0);
    }
  });

  // Each kind of call, with what it is when its tool is offered.
  const callKinds: Record<string, { call: Call; offeredAs: Expected }> = {
    fits: {
      call: { name: "lookup_order", arguments: { order_id: "1" } },
      offeredAs: "valid",
    },
    "breaks the schema": {
      call: { name: "lookup_order", arguments: {} },
      offeredAs: "arguments_schema",
    },
    "did not parse": {
      call: { name: "lookup_order", arguments: '{"order_id":' },
      offeredAs: "arguments_not_object",
    },
    "a number": {
      call: { name: "lookup_order", arguments: 3 },
      offeredAs: "arguments_not_object",
    },
    "any object": {
      call: { name: "list_orders", arguments: { page: 2 } },
      offeredAs: "valid",
    },
    "schema does not compile": {
      call: { name: "broken", arguments: { q: 1 } },
      offeredAs: "valid",
    },
    "never offered": {
      call: { name: "cancel_order", arguments: {} },
      offeredAs: "unknown_tool",
    },
  };
  const toolSets: Record<string, readonly ToolDefinition[] | undefined> = {
    none: undefined,
    order: [orderTool],
    "order and list": [orderTool, anyTool],
    "order and broken": [orderTool, brokenTool],
  };
  // Each answer text, with what it is under each response format.
  const texts: [string | null, Record<string, Expected>][] = [
    [null, { json_object: "not_json", json_schema: "not_json" }],
    ['{"order_id":"1"}', { json_object: "valid", json_schema: "valid" }],
    ['{"order_id":1}', { json_object: "valid", json_schema: "schema" }],
    ["[1]", { json_object: "valid", json_schema: "schema" }],
    ["Order 1 shipped.", { json_object: "not_json", json_schema: "not_json" }],
  ];

  function expectedValidity(
    tools: readonly ToolDefinition[] | undefined,
    format: string,
    kinds: readonly string[],
    text: Record<string, Expected>,
  ): Expected {
    for (const kind of kinds) {
      const { call, offeredAs } = callKinds[kind]!;
      const offered = (tools ?? []).some(
        (tool) => tool.function.name === call.name,
      );
      const result = offered ? offeredAs : "unknown_tool";
      if (result !== "valid") return result;
    }
    if (kinds.length > 0) return "valid";
    if (format === "none") return "valid";
    if (format === "json_schema that does not compile") {
      return text.json_object!;
    }
    return text[format]!;
  }

  it.each(Object.keys(toolSets))(
    "decides every move of up to two calls and every answer text with tools %s, under every response format (exhaustive)",
    async (toolSet) => {
      const tools = toolSets[toolSet];
      let checked = 0;
      for (const kinds of sequences(Object.keys(callKinds), 2)) {
        for (const [format, responseFormat] of Object.entries(formats)) {
          for (const [text, byFormat] of texts) {
            const move: NextMove = {
              text: kinds.length > 0 ? null : text,
              toolCalls: kinds.map((kind) => callKinds[kind]!.call),
            };
            const result = validateNextMove({
              move,
              ...(tools === undefined ? {} : { tools }),
              ...(responseFormat === undefined ? {} : { responseFormat }),
              validate,
            });
            const name = `${toolSet} / ${format} / ${kinds.join(", ")} / ${text}`;
            expect(result.valid ? "valid" : result.reason, name).toBe(
              expectedValidity(tools, format, kinds, byFormat),
            );
            checked += 1;
            if (checked % 500 === 0) await turnEventLoop();
          }
        }
      }
      expect(checked).toBe((1 + 7 + 49) * 4 * 5);
    },
  );

  it("finds a candidate that repeats a valid recorded move valid", () => {
    const outputs: JsonValue[] = [
      {
        role: "assistant",
        content: "I will check the order.",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: {
              name: "lookup_order",
              arguments: '{"order_id":"ORD-1"}',
            },
          },
        ],
      },
      [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "c",
              name: "list_orders",
              arguments: { page: 1 },
            },
            {
              type: "tool_call",
              id: "d",
              name: "lookup_order",
              arguments: { order_id: "ORD-2" },
            },
          ],
          finish_reason: "tool_call",
        },
      ],
      {
        value: { role: "assistant", content: "Checking." },
        toolCalls: [
          { id: "e", name: "lookup_order", arguments: { order_id: "ORD-3" } },
        ],
      },
      { role: "assistant", content: '{"order_id":"ORD-4"}' },
    ];
    for (const output of outputs) {
      const recorded = recordedNextMove(output)!;
      const input = {
        tools: [orderTool, anyTool],
        responseFormat: formats.json_schema!,
        validate,
      };
      expect(validateNextMove({ move: recorded, ...input })).toEqual({
        valid: true,
      });
      const candidate = candidateNextMove({
        content: recorded.text ?? "",
        toolCalls: recorded.toolCalls.map((call) => ({
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        })),
      });
      expect(candidate).toEqual(recorded);
      expect(validateNextMove({ move: candidate, ...input })).toEqual({
        valid: true,
      });
    }
  });
});

describe("toolJudgeTask", () => {
  it("adds the offered definitions under a heading, as canonical JSON", () => {
    expect(
      toolJudgeTask(
        "Evaluate the chat-agent response for the recorded request.",
        [orderTool, anyTool],
      ),
    ).toBe(
      [
        "Evaluate the chat-agent response for the recorded request.",
        "",
        "Tools offered at this step:",
        '{"description":"Look up an order.","name":"lookup_order","parameters":{"properties":{"order_id":{"type":"string"}},"required":["order_id"],"type":"object"}}',
        '{"name":"list_orders","parameters":{"type":"object"}}',
      ].join("\n"),
    );
  });
});

describe("hasModelToolHistory", () => {
  it("is true only for an assistant entry that carries a tool call, in either shape", () => {
    const call = {
      id: "c1",
      type: "function",
      function: { name: "f", arguments: "{}" },
    };
    const cases: [string, JsonValue[], boolean][] = [
      ["no messages", [], false],
      ["text only", [{ role: "user", content: "a" }], false],
      [
        "OpenAI tool call",
        [
          { role: "user", content: "a" },
          { role: "assistant", content: null, tool_calls: [call] },
          { role: "tool", tool_call_id: "c1", content: "ok" },
        ],
        true,
      ],
      [
        "empty tool_calls",
        [{ role: "assistant", content: "a", tool_calls: [] }],
        false,
      ],
      [
        "parts tool call",
        [
          {
            role: "assistant",
            parts: [{ type: "tool_call", id: "c1", name: "f", arguments: {} }],
          },
        ],
        true,
      ],
      [
        "a tool result alone",
        [{ role: "tool", tool_call_id: "c1", content: "ok" }],
        false,
      ],
      [
        "a tool call part outside an assistant entry",
        [
          {
            role: "user",
            parts: [{ type: "tool_call", id: "c1", name: "f", arguments: {} }],
          },
        ],
        false,
      ],
      [
        "entries that are not messages",
        [null, "text", 3, [], { tools: [call] }, { tool_calls: [call] }],
        false,
      ],
    ];
    for (const [name, messages, expected] of cases) {
      expect(hasModelToolHistory(messages), name).toBe(expected);
    }
  });
});

// Swarm: each seeded run switches on a random subset of features (several tools, nested
// schemas, optional properties, a tool schema that does not compile, a response format, text
// beside the calls) and builds a random tool set and a move that fits it by construction.
// RIGHTMODELER_SWARM_RUNS raises the number of seeds for a long run.
const runs = Number(process.env.RIGHTMODELER_SWARM_RUNS ?? 500);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// The schemas the swarm writes, and a validator for exactly those. A schema with a $ref stands
// for one that does not compile.
type SwarmSchema =
  | { type: "string" | "number" | "boolean" }
  | { type: "array"; items: SwarmSchema }
  | {
      type: "object";
      properties: Record<string, SwarmSchema>;
      required: string[];
      $ref?: string;
    };

function swarmValidate(
  schema: JsonValue,
  value: JsonValue,
): string | undefined | "skip" {
  const rule = schema as SwarmSchema;
  if (rule.type === "object" && rule.$ref !== undefined) return "skip";
  const problem = (
    rule: SwarmSchema,
    value: JsonValue,
    at: string,
  ): string | undefined => {
    switch (rule.type) {
      case "string":
      case "number":
      case "boolean":
        return typeof value === rule.type
          ? undefined
          : `${at} must be ${rule.type}`;
      case "array":
        if (!Array.isArray(value)) return `${at} must be array`;
        for (const [index, item] of value.entries()) {
          const found = problem(rule.items, item, `${at}/${index}`);
          if (found !== undefined) return found;
        }
        return undefined;
      case "object": {
        if (
          typeof value !== "object" ||
          value === null ||
          Array.isArray(value)
        ) {
          return `${at} must be object`;
        }
        for (const key of rule.required) {
          if (!(key in value))
            return `${at} must have required property '${key}'`;
        }
        for (const [key, property] of Object.entries(rule.properties)) {
          if (!(key in value)) continue;
          const found = problem(property, value[key]!, `${at}/${key}`);
          if (found !== undefined) return found;
        }
        return undefined;
      }
    }
  };
  return problem(rule, value, "");
}

// A value of another type than the schema's, so it never fits it.
function wrongValue(rule: SwarmSchema): JsonValue {
  return { string: 1, number: "1", boolean: "true", array: {}, object: [] }[
    rule.type
  ];
}

describe("next move swarm", () => {
  function buildRun(seed: number) {
    const random = mulberry32(seed);
    const chance = (p: number) => random() < p;
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)]!;
    const shuffled = <T>(items: readonly T[]): T[] =>
      items
        .map((item) => ({ item, key: random() }))
        .sort((a, b) => a.key - b.key)
        .map(({ item }) => item);
    const features = {
      manyTools: chance(0.5),
      nested: chance(0.5),
      optional: chance(0.5),
      uncompiled: chance(0.3),
      format: chance(0.5),
      textBeside: chance(0.5),
    };
    const objectSchema = (depth: number): SwarmSchema & { type: "object" } => {
      const keys = shuffled([
        "order_id",
        "reason",
        "amount",
        "items",
        "note",
        "flag",
      ]).slice(0, 1 + Math.floor(random() * 3));
      const leaf = (): SwarmSchema =>
        pick([
          { type: "string" },
          { type: "number" },
          { type: "boolean" },
        ] as const);
      const properties = Object.fromEntries(
        keys.map((key): [string, SwarmSchema] => [
          key,
          features.nested && depth < 2 && chance(0.4)
            ? pick([
                () => objectSchema(depth + 1),
                () => ({ type: "array" as const, items: leaf() }),
              ])()
            : leaf(),
        ]),
      );
      return {
        type: "object",
        properties,
        required: keys.filter(() => !features.optional || chance(0.5)),
      };
    };
    const fitting = (rule: SwarmSchema): JsonValue => {
      switch (rule.type) {
        case "string":
          return pick(["ORD-1", "late", "", "two words"]);
        case "number":
          return pick([0, 1, 2.5, -3]);
        case "boolean":
          return chance(0.5);
        case "array":
          return Array.from({ length: Math.floor(random() * 3) }, () =>
            fitting(rule.items),
          );
        case "object":
          return Object.fromEntries(
            shuffled(Object.keys(rule.properties))
              .filter((key) => rule.required.includes(key) || chance(0.5))
              .map((key) => [key, fitting(rule.properties[key]!)]),
          );
      }
    };
    const names = shuffled([
      "lookup_order",
      "list_orders",
      "refund",
      "cancel",
      "search",
    ]).slice(0, features.manyTools ? 2 + Math.floor(random() * 3) : 1);
    const schemas = new Map(
      names.map((name) => {
        const schema = objectSchema(0);
        return [
          name,
          features.uncompiled && chance(0.5)
            ? { ...schema, $ref: "#/nowhere" }
            : schema,
        ];
      }),
    );
    const tools: ToolDefinition[] = names.map((name) => ({
      type: "function",
      function: {
        name,
        ...(chance(0.5) ? { description: `Run ${name}.` } : {}),
        parameters: schemas.get(name)! as Record<string, JsonValue>,
      },
    }));
    const answerSchema = objectSchema(0);
    const responseFormat: ResponseFormat | undefined = features.format
      ? pick([
          { type: "json_object" },
          {
            type: "json_schema",
            json_schema: {
              name: "answer",
              schema: answerSchema as Record<string, JsonValue>,
            },
          },
        ] as const)
      : undefined;
    const callsMove = chance(0.6);
    const move: NextMove = callsMove
      ? {
          text: features.textBeside && chance(0.5) ? "I will check." : null,
          toolCalls: Array.from(
            { length: 1 + Math.floor(random() * 3) },
            () => {
              const name = pick(names);
              return { name, arguments: fitting(schemas.get(name)!) };
            },
          ),
        }
      : {
          text:
            responseFormat === undefined
              ? pick(["Order 1 shipped.", "{}", "[1]"])
              : JSON.stringify(
                  fitting(answerSchema),
                  null,
                  chance(0.5) ? 2 : 0,
                ),
          toolCalls: [],
        };
    return {
      random,
      chance,
      pick,
      shuffled,
      tools,
      schemas,
      answerSchema,
      responseFormat,
      move,
    };
  }

  it(`swarm: ${runs} seeded random moves render the same whatever the call order, call ids and key order, in every recorded shape`, async () => {
    let checked = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      if (seed % 500 === 0) await turnEventLoop();
      const { random, chance, pick, shuffled, move } = buildRun(seed);
      const expected = renderNextMove(move);
      const label = `seed ${seed}: ${JSON.stringify(move)}`;
      const calls = shuffled(move.toolCalls).map((call) => ({
        ...call,
        arguments: chance(0.5) ? reversedKeys(call.arguments) : call.arguments,
      }));
      expect(renderNextMove({ text: move.text, toolCalls: calls }), label).toBe(
        expected,
      );
      expect(
        renderNextMove(
          candidateNextMove({
            content: move.text ?? "",
            toolCalls: calls.map((call) => ({
              name: call.name,
              arguments: JSON.stringify(
                call.arguments,
                null,
                chance(0.5) ? 1 : 0,
              ),
            })),
          }),
        ),
        label,
      ).toBe(expected);
      // Ids that occur nowhere else, so one in the rendering would be a leak.
      const callIds = calls.map(() =>
        chance(0.3) ? undefined : `zzid-${Math.floor(random() * 1_000)}`,
      );
      for (const [shape, output] of Object.entries(
        recordedShapes(calls, callIds, move.text),
      )) {
        const recorded = recordedNextMove(output);
        expect(recorded, `${label} / ${shape}`).toBeDefined();
        const rendered = renderNextMove(recorded!);
        expect(rendered, `${label} / ${shape}`).toBe(expected);
        expect(rendered, `${label} / ${shape}`).not.toContain("zzid-");
        checked += 1;
      }
    }
    expect(checked).toBe(runs * 6);
  });

  it(`swarm: ${runs} seeded random moves that fit their schemas are valid, and one mutation that breaks a schema is invalid for the right reason`, async () => {
    const reasons = new Map<Expected, number>();
    for (let seed = 1; seed <= runs; seed += 1) {
      if (seed % 500 === 0) await turnEventLoop();
      const run = buildRun(seed);
      const {
        chance,
        pick,
        tools,
        schemas,
        answerSchema,
        responseFormat,
        move,
      } = run;
      const label = `seed ${seed}: ${JSON.stringify({ tools, responseFormat, move })}`;
      const validity = (candidate: NextMove) =>
        validateNextMove({
          move: candidate,
          tools,
          ...(responseFormat === undefined ? {} : { responseFormat }),
          validate: swarmValidate,
        });
      for (const call of move.toolCalls) {
        expect([undefined, "skip"], label).toContain(
          swarmValidate(schemas.get(call.name)!, call.arguments),
        );
      }
      expect(validity(move), label).toEqual({ valid: true });
      expect(
        validity({ text: move.text, toolCalls: run.shuffled(move.toolCalls) }),
        label,
      ).toEqual({ valid: true });

      // One mutation, and what it must give, from how it was made.
      let mutated: NextMove;
      let expected: Expected;
      let names: string | undefined;
      if (move.toolCalls.length > 0) {
        const index = Math.floor(run.random() * move.toolCalls.length);
        const call = move.toolCalls[index]!;
        const schema = schemas.get(call.name)!;
        const kind = pick([
          "unknown_tool",
          "arguments_not_object",
          "arguments_schema",
        ] as const);
        let replacement: NextMove["toolCalls"][number];
        if (kind === "unknown_tool") {
          replacement = { name: "not_offered", arguments: call.arguments };
          expected = "unknown_tool";
          names = "not_offered";
        } else if (kind === "arguments_not_object") {
          replacement = {
            name: call.name,
            arguments: pick([
              [],
              [call.arguments],
              3,
              "text",
              null,
              '{"order_id":',
            ]),
          };
          expected = "arguments_not_object";
          names = call.name;
        } else {
          if (schema.type !== "object")
            throw new Error("tool schemas are objects");
          const key = pick(Object.keys(schema.properties));
          replacement = {
            name: call.name,
            arguments: {
              ...(call.arguments as Record<string, JsonValue>),
              [key]: wrongValue(schema.properties[key]!),
            },
          };
          // A tool schema that does not compile accepts any object.
          expected = schema.$ref === undefined ? "arguments_schema" : "valid";
          names = call.name;
        }
        mutated = {
          text: move.text,
          toolCalls: move.toolCalls.map((other, at) =>
            at === index ? replacement : other,
          ),
        };
      } else if (responseFormat !== undefined && chance(0.5)) {
        mutated = {
          text: pick([null, "Order 1 shipped.", "{order"]),
          toolCalls: [],
        };
        expected = "not_json";
      } else if (responseFormat !== undefined) {
        if (answerSchema.type !== "object")
          throw new Error("answer schemas are objects");
        const key = pick(Object.keys(answerSchema.properties));
        mutated = {
          text: JSON.stringify({
            ...(JSON.parse(move.text!) as Record<string, JsonValue>),
            [key]: wrongValue(answerSchema.properties[key]!),
          }),
          toolCalls: [],
        };
        // json_object asks only for JSON.
        expected = responseFormat.type === "json_schema" ? "schema" : "valid";
      } else {
        // Without a response format any text is an answer for the judge.
        mutated = { text: pick(["Order 1 shipped.", "{order"]), toolCalls: [] };
        expected = "valid";
      }
      const result = validity(mutated);
      expect(result.valid ? "valid" : result.reason, label).toBe(expected);
      if (!result.valid && names !== undefined) {
        expect(result.detail.startsWith(names), label).toBe(true);
      }
      reasons.set(expected, (reasons.get(expected) ?? 0) + 1);
    }
    expect([...reasons.values()].reduce((total, count) => total + count)).toBe(
      runs,
    );
    // Each outcome was reached, so the checks above were not vacuous.
    expect([...reasons.keys()].sort()).toEqual([
      "arguments_not_object",
      "arguments_schema",
      "not_json",
      "schema",
      "unknown_tool",
      "valid",
    ]);
  });
});
