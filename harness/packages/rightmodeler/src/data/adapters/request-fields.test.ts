import { readFile } from "node:fs/promises";

import normalizedRunContract from "@repo/contracts/schemas/normalized-run.v2.schema.json" with { type: "json" };
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import {
  bifrostAdapter,
  braintrustAdapter,
  detectFormat,
  heliconeAdapter,
  langfuseAdapter,
  langsmithAdapter,
  openAiJsonlAdapter,
  openInferenceAdapter,
  otelGenAiAdapter,
  parseTraceRecords,
  requestFields,
  traceAdapters,
  weaveAdapter,
} from "../adapters.js";
import { normalizedRunSchema, type NormalizedStep } from "../normalized-run.js";
import { scrubRuns } from "../scrub.js";

// The tool definitions, tool choice and response format each reader keeps from the request data
// its records already hold, in the OpenAI Chat Completions shape.

async function fixtureSteps(filename: string): Promise<NormalizedStep[]> {
  const text = await readFile(
    new URL(`../../../../../fixtures/traces/${filename}`, import.meta.url),
    "utf8",
  );
  const adapter = detectFormat(text, traceAdapters);
  const records = parseTraceRecords(text);
  const result =
    adapter.adaptFiles?.([records]) ?? adapter.adaptWithReport(records);
  return result.runs.flatMap(({ steps }) => steps);
}

// Each distinct set of request fields the file's steps carry, with how many steps carry it.
async function fieldsOf(filename: string) {
  const counts = new Map<string, number>();
  for (const { tools, toolChoice, responseFormat } of await fixtureSteps(
    filename,
  )) {
    const key = JSON.stringify({ tools, toolChoice, responseFormat });
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, steps]) => ({ steps, ...JSON.parse(key) }))
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
}

function sorted(entries: readonly object[]) {
  return [...entries].sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );
}

const aiSdkLookupOrder = {
  type: "function",
  function: {
    name: "lookup_order",
    description: "Look up the shipping status of an order.",
    parameters: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
      additionalProperties: false,
    },
  },
};
const aiSdkTicketFormat = {
  type: "json_schema",
  json_schema: {
    name: "response",
    schema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        customer: { type: "string" },
        orderId: { type: "string" },
        urgency: { type: "string", enum: ["low", "normal", "high"] },
      },
      required: ["customer", "orderId", "urgency"],
      additionalProperties: false,
    },
  },
};
const gatewayLookupOrder = {
  type: "function",
  function: {
    name: "lookup_order",
    description: "Look up the shipping status of an order by its id.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
};
const envoyLookupOrder = {
  type: "function",
  function: {
    name: "lookup_order",
    description: "Look up an order's shipping status by its id.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
    },
  },
};

describe("trace readers keep the request fields from their fixtures", () => {
  it.each([
    {
      file: "openai.jsonl",
      expected: [
        { steps: 4 },
        {
          steps: 4,
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_order",
                description: "Look up the current state of an order.",
                parameters: {
                  type: "object",
                  properties: { order_id: { type: "string" } },
                  required: ["order_id"],
                },
              },
            },
          ],
        },
      ],
    },
    {
      // The default GenAI integration records the definitions only.
      file: "ai-sdk-v7-genai.jsonl",
      expected: [{ steps: 138 }, { steps: 12, tools: [aiSdkLookupOrder] }],
    },
    {
      // Every v7 legacy span records a tool choice of auto; only a step with tools keeps it.
      file: "ai-sdk-v7-legacy.jsonl",
      expected: [
        { steps: 128 },
        { steps: 12, tools: [aiSdkLookupOrder], toolChoice: "auto" },
        { steps: 10, responseFormat: aiSdkTicketFormat },
      ],
    },
    {
      file: "ai-sdk-v6.jsonl",
      expected: [
        { steps: 20 },
        { steps: 2, tools: [aiSdkLookupOrder], toolChoice: "auto" },
        { steps: 2, responseFormat: aiSdkTicketFormat },
      ],
    },
    {
      file: "bifrost.jsonl",
      expected: [
        { steps: 3 },
        {
          steps: 1,
          responseFormat: {
            type: "json_schema",
            json_schema: {
              name: "shipping_city",
              schema: {
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
                additionalProperties: false,
              },
              strict: true,
            },
          },
        },
        { steps: 1, tools: [gatewayLookupOrder] },
        { steps: 1, tools: [gatewayLookupOrder], toolChoice: "required" },
      ],
    },
    {
      file: "envoy-openinference.jsonl",
      expected: [
        { steps: 4 },
        { steps: 1, tools: [envoyLookupOrder] },
        { steps: 1, tools: [envoyLookupOrder], toolChoice: "required" },
        {
          steps: 1,
          responseFormat: {
            type: "json_schema",
            json_schema: {
              name: "event",
              schema: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  day: { type: "string" },
                },
                required: ["city", "day"],
                additionalProperties: false,
              },
              strict: true,
            },
          },
        },
      ],
    },
    {
      file: "crucible.jsonl",
      expected: [
        { steps: 2 },
        {
          steps: 2,
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_order",
                description: "Look up an order by id.",
                parameters: {
                  type: "object",
                  properties: { order_id: { type: "string" } },
                  required: ["order_id"],
                },
              },
            },
          ],
        },
      ],
    },
    {
      file: "helicone.jsonl",
      expected: [
        { steps: 1 },
        {
          steps: 1,
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_order",
                parameters: { type: "object" },
              },
            },
          ],
        },
      ],
    },
    {
      // Read from the name-keyed tool_definitions.
      file: "langfuse.jsonl",
      expected: [
        { steps: 1 },
        {
          steps: 1,
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_order",
                description: "Look up an order",
                parameters: { type: "object" },
              },
            },
          ],
        },
      ],
    },
  ])("$file", async ({ file, expected }) => {
    expect(await fieldsOf(file)).toEqual(sorted(expected));
  });

  it.each([
    "braintrust.jsonl",
    "langsmith.jsonl",
    "weave.jsonl",
    "openinference.jsonl",
  ])(
    "%s offers definitions by name only, which give no tools",
    async (file) => {
      const steps = await fixtureSteps(file);
      expect(JSON.stringify(steps)).toContain("lookup_order");
      expect(await fieldsOf(file)).toEqual([{ steps: steps.length }]);
    },
  );

  it.each(["codex.jsonl", "claude-code.jsonl"])(
    "%s never carries request fields",
    async (file) => {
      for (const step of await fixtureSteps(file)) {
        expect(Object.keys(step)).not.toContain("tools");
        expect(Object.keys(step)).not.toContain("toolChoice");
        expect(Object.keys(step)).not.toContain("responseFormat");
      }
    },
  );

  it("leaves messages and output as they were, markers included", async () => {
    const [step] = await fixtureSteps("langfuse.jsonl");
    expect(step?.tools).toBeDefined();
    expect(step?.messages.at(-1)).toHaveProperty("tool_definitions");
  });
});

const parameters = {
  type: "object",
  properties: { order_id: { type: "string" } },
  required: ["order_id"],
};
const openAiTool = {
  type: "function",
  function: { name: "lookup_order", parameters },
};
const canonicalTool = {
  type: "function",
  function: { name: "lookup_order", parameters },
};
const openAiFormat = {
  type: "json_schema",
  json_schema: { name: "event", schema: parameters },
};

describe("requestFields", () => {
  it.each([
    {
      name: "OpenAI tools with every optional key",
      source: {
        tools: [
          {
            type: "function",
            function: {
              name: "lookup_order",
              description: "Look up an order.",
              parameters,
              strict: true,
            },
          },
        ],
      },
      expected: {
        tools: [
          {
            type: "function",
            function: {
              name: "lookup_order",
              description: "Look up an order.",
              parameters,
              strict: true,
            },
          },
        ],
      },
    },
    {
      name: "AI SDK tools recorded as JSON strings",
      source: {
        tools: [
          JSON.stringify({
            type: "function",
            name: "lookup_order",
            inputSchema: parameters,
            providerOptions: { acme: { cache: true } },
          }),
        ],
      },
      expected: { tools: [canonicalTool] },
    },
    {
      name: "OTel tools with parameters",
      source: {
        tools: JSON.stringify([
          { type: "function", name: "lookup_order", parameters },
        ]),
      },
      expected: { tools: [canonicalTool] },
    },
    {
      name: "tools keyed by name",
      source: { tools: { lookup_order: { parameters } } },
      expected: { tools: [canonicalTool] },
    },
    {
      name: "a definition without a schema",
      source: {
        tools: [openAiTool, { type: "function", function: { name: "x" } }],
      },
      expected: {},
    },
    {
      name: "a provider tool",
      source: {
        tools: [openAiTool, { type: "provider", name: "web", id: "a.web" }],
      },
      expected: {},
    },
    { name: "an empty tool list", source: { tools: [] }, expected: {} },
    { name: "an empty tool object", source: { tools: {} }, expected: {} },
    {
      name: "a recorded auto tool choice with tools",
      source: { tools: [openAiTool], toolChoice: "auto" },
      expected: { tools: [canonicalTool], toolChoice: "auto" },
    },
    {
      name: "a tool choice without tools",
      source: { toolChoice: "required" },
      expected: {},
    },
    {
      name: "an AI SDK auto tool choice without tools",
      source: { toolChoice: '{"type":"auto"}' },
      expected: {},
    },
    {
      name: "an AI SDK none tool choice",
      source: { tools: [openAiTool], toolChoice: '{"type":"none"}' },
      expected: { tools: [canonicalTool], toolChoice: "none" },
    },
    {
      name: "an AI SDK named tool choice",
      source: {
        tools: [openAiTool],
        toolChoice: { type: "tool", toolName: "lookup_order" },
      },
      expected: {
        tools: [canonicalTool],
        toolChoice: { type: "function", function: { name: "lookup_order" } },
      },
    },
    {
      name: "an OpenAI named tool choice",
      source: {
        tools: [openAiTool],
        toolChoice: { type: "function", function: { name: "lookup_order" } },
      },
      expected: {
        tools: [canonicalTool],
        toolChoice: { type: "function", function: { name: "lookup_order" } },
      },
    },
    {
      name: "a tool choice it does not know",
      source: { tools: [openAiTool], toolChoice: "any" },
      expected: { tools: [canonicalTool] },
    },
    {
      name: "an OpenAI JSON schema format",
      source: { responseFormat: openAiFormat },
      expected: { responseFormat: openAiFormat },
    },
    {
      name: "an OpenAI JSON schema format without a name",
      source: {
        responseFormat: { type: "json_schema", json_schema: { schema: {} } },
      },
      expected: {},
    },
    {
      name: "a JSON object format",
      source: { responseFormat: { type: "json_object" } },
      expected: { responseFormat: { type: "json_object" } },
    },
    {
      name: "a text format",
      source: { responseFormat: { type: "text" } },
      expected: {},
    },
    {
      name: "an AI SDK JSON format with a schema",
      source: {
        responseFormat: {
          type: "json",
          schema: parameters,
          description: "An event.",
        },
      },
      expected: {
        responseFormat: {
          type: "json_schema",
          json_schema: {
            name: "response",
            schema: parameters,
            description: "An event.",
          },
        },
      },
    },
    {
      name: "an AI SDK JSON format with a name and a schema as JSON text",
      source: {
        responseFormat: {
          type: "json",
          name: "event",
          schema: JSON.stringify(parameters),
        },
      },
      expected: { responseFormat: openAiFormat },
    },
    {
      name: "an AI SDK JSON format without a schema",
      source: { responseFormat: { type: "json" } },
      expected: { responseFormat: { type: "json_object" } },
    },
  ])("reads $name", ({ source, expected }) => {
    expect(requestFields({ ...source, tools: [source.tools] })).toEqual(
      expected,
    );
  });

  it("takes the first place that holds readable tool definitions", () => {
    const namesOnly = [{ name: "lookup_order" }];
    expect(
      requestFields({
        tools: [undefined, {}, namesOnly, [openAiTool], [{ ...openAiTool }]],
        toolChoice: "required",
      }),
    ).toEqual({ tools: [canonicalTool], toolChoice: "required" });
    expect(requestFields({ tools: [] })).toEqual({});
  });

  it("never throws on values it does not understand", () => {
    const odd = [
      undefined,
      null,
      0,
      Number.NaN,
      "",
      "{",
      "auto",
      [],
      [null],
      [[]],
      {},
      { type: "function" },
      { type: "function", function: null },
      { type: "function", name: 3, parameters },
      { type: "function", name: "x", parameters: [] },
      { type: "function", name: "x", parameters: { bad: Number.NaN } },
      { type: "json_schema", json_schema: "x" },
      { type: "tool" },
      { lookup_order: "x" },
    ];
    for (const tools of odd) {
      for (const value of odd) {
        const fields = requestFields({
          tools: [tools],
          toolChoice: value,
          responseFormat: value,
        });
        expect(fields.tools).toBeUndefined();
        expect(fields.toolChoice).toBeUndefined();
      }
    }
  });
});

describe("readers fill the request fields from full records", () => {
  it("openai-jsonl keeps tool_choice and response_format", () => {
    const [run] = openAiJsonlAdapter.adapt([
      {
        case_id: "case-1",
        model: "acme/large-1",
        messages: [{ role: "user", content: "Where is ORD-1?" }],
        tools: [openAiTool],
        tool_choice: "auto",
        response_format: openAiFormat,
        response: {
          choices: [{ message: { role: "assistant", content: "" } }],
        },
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "auto",
      responseFormat: openAiFormat,
    });
  });

  it("weave reads inputs", () => {
    const [run] = weaveAdapter.adapt([
      {
        id: "call-1",
        trace_id: "trace-1",
        op_name: "openai.chat.completions.create",
        started_at: "2026-08-12T12:00:00Z",
        parent_id: null,
        inputs: {
          model: "acme/large-1",
          messages: [{ role: "user", content: "Where is ORD-1?" }],
          tools: [openAiTool],
          tool_choice: "required",
          response_format: { type: "json_object" },
        },
        output: { choices: [] },
      },
    ]);
    const step = run!.steps[0]!;
    expect(step.messages.at(-1)).toEqual({ tools: [openAiTool] });
    expect(step).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "required",
      responseFormat: { type: "json_object" },
    });
  });

  it("braintrust reads metadata.params", () => {
    const [run] = braintrustAdapter.adapt([
      {
        root_span_id: "root-1",
        span_attributes: { type: "llm", name: "Chat Completion" },
        metadata: {
          model: "acme/large-1",
          params: { tools: [openAiTool], tool_choice: "none" },
        },
        input: [{ role: "user", content: "Where is ORD-1?" }],
        output: { role: "assistant", content: "Let me check." },
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "none",
    });
  });

  it("langsmith reads inputs and invocation params", () => {
    const [run] = langsmithAdapter.adapt([
      {
        run_type: "llm",
        trace_id: "trace-1",
        name: "ChatOpenAI",
        inputs: { messages: [{ role: "user", content: "Where is ORD-1?" }] },
        outputs: { choices: [] },
        extra: {
          invocation_params: {
            model: "acme/large-1",
            tools: [openAiTool],
            response_format: openAiFormat,
          },
        },
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      responseFormat: openAiFormat,
    });
  });

  it("langsmith reads the invocation params when inputs offer names only", () => {
    const [run] = langsmithAdapter.adapt([
      {
        run_type: "llm",
        trace_id: "trace-1",
        name: "ChatOpenAI",
        inputs: {
          messages: [{ role: "user", content: "Where is ORD-1?" }],
          tools: [{ name: "lookup_order" }],
        },
        outputs: { choices: [] },
        extra: {
          invocation_params: { model: "acme/large-1", tools: [openAiTool] },
        },
      },
    ]);
    expect(run?.steps[0]?.tools).toEqual([canonicalTool]);
  });

  it("helicone reads request_body", () => {
    const [run] = heliconeAdapter.adapt([
      {
        request_id: "req-1",
        response_id: "res-1",
        request_created_at: "2026-08-12T12:00:00Z",
        prompt_tokens: 3,
        request_body: {
          model: "acme/large-1",
          messages: [{ role: "user", content: "Where is ORD-1?" }],
          tools: [openAiTool],
          tool_choice: { type: "function", function: { name: "lookup_order" } },
          response_format: openAiFormat,
        },
        response_body: { choices: [] },
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: { type: "function", function: { name: "lookup_order" } },
      responseFormat: openAiFormat,
    });
  });

  it("langfuse reads the request input when there is no tool_definitions", () => {
    const [run] = langfuseAdapter.adapt([
      {
        trace_id: "trace-1",
        parent_observation_id: null,
        type: "GENERATION",
        provided_model_name: "acme/large-1",
        input: JSON.stringify({
          messages: [{ role: "user", content: "Where is ORD-1?" }],
          tools: [openAiTool],
          tool_choice: "required",
        }),
        output: "Let me check.",
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "required",
    });
  });

  it("langfuse reads the request input when tool_definitions is empty", () => {
    const [run] = langfuseAdapter.adapt([
      {
        trace_id: "trace-1",
        parent_observation_id: null,
        type: "GENERATION",
        provided_model_name: "acme/large-1",
        input: JSON.stringify({
          messages: [{ role: "user", content: "Where is ORD-1?" }],
          tools: [openAiTool],
        }),
        output: "Let me check.",
        tool_definitions: {},
      },
    ]);
    expect(run?.steps[0]?.tools).toEqual([canonicalTool]);
  });

  it("bifrost reads the top-level tools when params has none", () => {
    const [run] = bifrostAdapter.adapt([
      {
        id: "log-1",
        object: "chat_completion",
        provider: "acme",
        model: "large-1",
        status: "success",
        fallback_index: 0,
        number_of_retries: 0,
        input_history: [{ role: "user", content: "Where is ORD-1?" }],
        output_message: { role: "assistant", content: "Let me check." },
        params: { tool_choice: "required" },
        tools: [openAiTool],
      },
    ]);
    expect(run?.steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "required",
    });
  });

  it("openinference path A reads llm.invocation_parameters", () => {
    const attributes = {
      "openinference.span.kind": "LLM",
      "llm.model_name": "acme/large-1",
      "llm.input_messages.0.message.role": "user",
      "llm.input_messages.0.message.content": "Where is ORD-1?",
      "llm.output_messages.0.message.role": "assistant",
      "llm.output_messages.0.message.content": "Let me check.",
      "llm.tools.0.tool.json_schema": JSON.stringify(openAiTool),
      "llm.invocation_parameters": JSON.stringify({
        tool_choice: "required",
      }),
    };
    const [run] = openInferenceAdapter.adapt([
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "trace-1",
                    spanId: "span-1",
                    name: "ChatCompletion",
                    attributes: Object.entries(attributes).map(
                      ([key, value]) => ({
                        key,
                        value: { stringValue: value },
                      }),
                    ),
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
    const step = run!.steps[0]!;
    expect(step.messages.at(-1)).toEqual({ tools: [openAiTool] });
    expect(step).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "required",
    });
  });

  it("otel-genai reads the tool choice and schema of its own call only", () => {
    const span = (
      spanId: string,
      parentSpanId: string | undefined,
      attributes: Record<string, unknown>,
    ) => ({
      traceId: "trace-1",
      spanId,
      ...(parentSpanId === undefined ? {} : { parentSpanId }),
      startTimeUnixNano: spanId,
      attributes,
    });
    const chat = {
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "acme/large-1",
      "gen_ai.input.messages": JSON.stringify([
        { role: "user", parts: [{ type: "text", content: "Hello" }] },
      ]),
      "gen_ai.output.messages": JSON.stringify([
        { role: "assistant", parts: [{ type: "text", content: "Hi" }] },
      ]),
    };
    const runs = otelGenAiAdapter.adapt([
      span("1", undefined, {
        "gen_ai.operation.name": "invoke_agent",
        "ai.schema": JSON.stringify(parameters),
        "ai.schema.name": "event",
      }),
      span("2", "1", {
        "gen_ai.operation.name": "agent_step",
        "ai.prompt.toolChoice": JSON.stringify({ type: "required" }),
      }),
      span("3", "2", {
        ...chat,
        "gen_ai.tool.definitions": JSON.stringify([
          { type: "function", name: "lookup_order", inputSchema: parameters },
        ]),
      }),
      // A nested call stops at its own invoke_agent.
      span("4", "3", { "gen_ai.operation.name": "invoke_agent" }),
      span("5", "4", chat),
    ]);
    const steps = runs.flatMap(({ steps: runSteps }) => runSteps);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      tools: [canonicalTool],
      toolChoice: "required",
      responseFormat: openAiFormat,
    });
    expect(Object.keys(steps[1]!)).not.toContain("responseFormat");
    expect(Object.keys(steps[1]!)).not.toContain("tools");
  });
});

const stepWithFields = {
  stepIndex: 0,
  model: "acme/large-1",
  messages: [{ role: "user", content: "Mail help@example.com about ORD-1" }],
  output: { role: "assistant", content: "Done." },
  trajectoryId: "trace-1",
  tools: [
    {
      type: "function",
      function: {
        name: "send_mail",
        description:
          "Mail an address such as help@example.com or 555-010-0199.",
        parameters,
        strict: true,
      },
    },
  ],
  toolChoice: { type: "function", function: { name: "send_mail" } },
  responseFormat: {
    type: "json_schema",
    json_schema: {
      name: "receipt",
      schema: { type: "object", description: "Sent to help@example.com" },
      strict: true,
      description: "A receipt.",
    },
  },
} as const;
const runWithFields = {
  version: "2",
  traceId: "trace-1",
  sourceFormat: "openai-jsonl",
  steps: [stepWithFields],
} as const;

describe("the request fields downstream of the readers", () => {
  it("scrub passes the three fields through unchanged", () => {
    const run = normalizedRunSchema.parse(runWithFields);
    const scrubbed = scrubRuns([run]).runs[0]!.steps[0]!;
    expect(scrubbed.messages).not.toEqual(run.steps[0]!.messages);
    expect(scrubbed.tools).toEqual(stepWithFields.tools);
    expect(scrubbed.toolChoice).toEqual(stepWithFields.toolChoice);
    expect(scrubbed.responseFormat).toEqual(stepWithFields.responseFormat);
  });

  it("the run schema and the contract accept a step with the fields", () => {
    expect(normalizedRunSchema.parse(runWithFields)).toEqual(runWithFields);
    const validate = new Ajv2020({ strict: false }).compile(
      normalizedRunContract,
    );
    expect(validate(runWithFields), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    { name: "an empty tool list", fields: { tools: [] } },
    {
      name: "a tool without parameters",
      fields: {
        tools: [{ type: "function", function: { name: "send_mail" } }],
      },
    },
    { name: "an unknown tool choice", fields: { toolChoice: "any" } },
    { name: "a text format", fields: { responseFormat: { type: "text" } } },
  ])("the run schema and the contract refuse $name", ({ fields }) => {
    const run = {
      ...runWithFields,
      steps: [{ ...stepWithFields, ...fields }],
    };
    expect(normalizedRunSchema.safeParse(run).success).toBe(false);
    const validate = new Ajv2020({ strict: false }).compile(
      normalizedRunContract,
    );
    expect(validate(run)).toBe(false);
  });
});
