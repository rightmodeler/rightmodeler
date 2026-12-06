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
  it("renders every ordering of up to three calls the same (exhaustive)", () => {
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
  it("never lets a call id change the rendering, in any recorded shape (exhaustive)", () => {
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
    (toolSet) => {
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
