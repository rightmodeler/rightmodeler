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

// A macrotask lets the vitest worker answer its own messages during a long
// synchronous loop; a resolved promise does not.
const turnEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));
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
    async (first) => {
      let sent = 0;
      let checked = 0;
      for (const sequence of sequencesFrom(first)) {
        for (const shape of ["openai", "parts"] as const) {
          checked += 1;
          if (checked % 500 === 0) await turnEventLoop();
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
      // Every sequence of up to four entries after the first, in both shapes.
      expect(checked).toBe(2 * (1 + 9 + 9 ** 2 + 9 ** 3));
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

// Swarm: each seeded run switches on a random subset of features (calls that lose their id,
// results that lose theirs, ids reused across messages, results out of order, dropped, repeated
// or stray, the definitions marker, reasoning and image entries, and the shape chosen per entry)
// and builds a random conversation from them. RIGHTMODELER_SWARM_RUNS raises the number of
// seeds for a long run.
const runs = Number(process.env.RIGHTMODELER_SWARM_RUNS ?? 2000);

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

// An id as recorded: a value, or missing in one of the ways traces leave it out.
type RecordedId = string | "absent" | "null" | "empty";
const missingIds = ["absent", "null", "empty"] as const;
const isMissing = (id: RecordedId) =>
  (missingIds as readonly string[]).includes(id);
// An id reused across messages, and the positional ids that calls without one in recorded
// message `number` would take.
const reusedIds = (number: number) => [
  "c1",
  `call_${number}_1`,
  `call_${number}_2`,
  `call_${number}_3`,
];

type Entry =
  | { kind: "user" | "assistant" | "reasoning" | "image" | "definitions" }
  | {
      kind: "calls";
      text: string | null;
      calls: { id: RecordedId; name: string; args: JsonValue }[];
    }
  | {
      kind: "results";
      results: {
        id: RecordedId;
        content: JsonValue;
        key: "response" | "result";
      }[];
    };
type ShapedEntry = Entry & { shape: Shape };

function withId(key: string, id: RecordedId) {
  if (id === "absent") return {};
  if (id === "null") return { [key]: null };
  if (id === "empty") return { [key]: "" };
  return { [key]: id };
}

function recordedEntry(entry: ShapedEntry): JsonValue {
  if (entry.kind === "calls") {
    return entry.shape === "openai"
      ? {
          role: "assistant",
          content: entry.text,
          tool_calls: entry.calls.map((call) => ({
            ...withId("id", call.id),
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        }
      : {
          role: "assistant",
          parts: [
            ...(entry.text === null
              ? []
              : [{ type: "text", content: entry.text }]),
            ...entry.calls.map((call) => ({
              type: "tool_call",
              ...withId("id", call.id),
              name: call.name,
              arguments: call.args,
            })),
          ],
        };
  }
  if (entry.kind === "results") {
    // The OpenAI shape holds one result per message, as text.
    return entry.shape === "openai"
      ? {
          role: "tool",
          ...withId("tool_call_id", entry.results[0]!.id),
          content: entry.results[0]!.content as string,
        }
      : {
          role: "tool",
          parts: entry.results.map((result) => ({
            type: "tool_call_response",
            ...withId("id", result.id),
            [result.key]: result.content,
          })),
        };
  }
  return entries[entry.shape][entry.kind];
}

function buildConversation(seed: number): {
  conversation: ShapedEntry[];
  system: string | undefined;
} {
  const random = mulberry32(seed);
  const chance = (p: number) => random() < p;
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)]!;
  const features = {
    missingCallIds: chance(0.5),
    missingResultIds: chance(0.5),
    reuseIds: chance(0.5),
    shuffleResults: chance(0.5),
    dropResults: chance(0.3),
    repeatResults: chance(0.3),
    strayResults: chance(0.3),
    noise: chance(0.4),
    mixShapes: chance(0.5),
  };
  const conversationShape: Shape = pick(["openai", "parts"]);
  const shape = () =>
    features.mixShapes ? pick(["openai", "parts"] as const) : conversationShape;
  const shuffled = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => ({ item, key: random() }))
      .sort((a, b) => a.key - b.key)
      .map(({ item }) => item);
  let nextId = 1;
  const freshIds = (count: number) =>
    features.reuseIds
      ? shuffled(reusedIds(conversation.length + 1)).slice(0, count)
      : Array.from({ length: count }, () => `id-${nextId++}`);
  const content = (s: Shape): JsonValue => {
    const value = chance(0.5) ? `result ${nextId++}` : { status: nextId++ };
    return s === "openai" && typeof value !== "string"
      ? JSON.stringify(value)
      : value;
  };
  const conversation: ShapedEntry[] = [];
  const pushResults = (ids: RecordedId[]) => {
    let index = 0;
    while (index < ids.length) {
      const s = shape();
      const size = s === "openai" ? 1 : 1 + Math.floor(random() * 2);
      conversation.push({
        kind: "results",
        shape: s,
        results: ids.slice(index, index + size).map((id) => ({
          id,
          content: content(s),
          key: chance(0.5) ? "response" : "result",
        })),
      });
      index += size;
    }
  };
  const turns = 1 + Math.floor(random() * 6);
  for (let turn = 0; turn < turns; turn += 1) {
    const roll = random();
    if (roll < 0.25) {
      conversation.push({ kind: "user", shape: shape() });
    } else if (roll < 0.35) {
      conversation.push({ kind: "assistant", shape: shape() });
    } else if (roll < 0.45 && features.noise) {
      conversation.push({
        kind: pick(["reasoning", "image", "definitions"] as const),
        shape: shape(),
      });
    } else if (roll < 0.5 && features.strayResults) {
      pushResults([
        features.missingResultIds && chance(0.5)
          ? pick(missingIds)
          : pick([...reusedIds(conversation.length), "id-1"]),
      ]);
    } else {
      const count = 1 + Math.floor(random() * 3);
      const ids: RecordedId[] = freshIds(count).map((id) =>
        features.missingCallIds && chance(0.4) ? pick(missingIds) : id,
      );
      conversation.push({
        kind: "calls",
        shape: shape(),
        text: chance(0.5) ? null : "Checking.",
        calls: ids.map((id, index) => ({
          id,
          name: pick(["lookup", "search"]),
          args: { order: `A-${index}` },
        })),
      });
      let answers: RecordedId[] = ids.map((id) =>
        features.missingResultIds && chance(0.4)
          ? pick(missingIds)
          : isMissing(id)
            ? chance(0.7)
              ? pick(missingIds)
              : pick([...reusedIds(conversation.length), "id-1"])
            : id,
      );
      if (features.shuffleResults) answers = shuffled(answers);
      if (features.dropResults && chance(0.5)) {
        answers = answers.filter((_, index) => index !== 0);
      }
      if (features.repeatResults && chance(0.5))
        answers.push(pick(answers) ?? "c1");
      pushResults(answers);
    }
  }
  return {
    conversation,
    system: chance(0.5) ? "Be brief." : undefined,
  };
}

interface Pairing {
  entry: number;
  result: number;
  callEntry: number;
  call: number;
}

// The rule written out on its own: a result with an id answers the open call that recorded
// the same id, a result without one answers the earliest open call that has no result yet, and
// an OpenAI tool message must hold its id as text, even an empty one.
function expectedPairings(
  conversation: readonly ShapedEntry[],
): Pairing[] | undefined {
  type OpenCall = {
    id: string | undefined;
    answered: boolean;
    entry: number;
    call: number;
  };
  let open: OpenCall[] = [];
  const pairings: Pairing[] = [];
  for (const [index, entry] of conversation.entries()) {
    if (entry.kind === "definitions") continue;
    if (entry.kind === "image") return undefined;
    if (entry.kind === "results") {
      for (const [resultIndex, result] of entry.results.entries()) {
        if (
          entry.shape === "openai" &&
          (result.id === "absent" || result.id === "null")
        ) {
          return undefined;
        }
        const id = isMissing(result.id) ? undefined : result.id;
        const call = open.find(
          (candidate) =>
            !candidate.answered && (id === undefined || candidate.id === id),
        );
        if (call === undefined) return undefined;
        call.answered = true;
        pairings.push({
          entry: index,
          result: resultIndex,
          callEntry: call.entry,
          call: call.call,
        });
      }
      continue;
    }
    if (open.some(({ answered }) => !answered)) return undefined;
    open =
      entry.kind === "calls"
        ? entry.calls.map((call, callIndex) => ({
            id: isMissing(call.id) ? undefined : call.id,
            answered: false,
            entry: index,
            call: callIndex,
          }))
        : [];
  }
  return open.some(({ answered }) => !answered) ? undefined : pairings;
}

const swarmRefusals = [
  ...refusals,
  /^Recorded message \d+\.tool_call_id must be a string$/u,
];

describe("toToolWireMessages swarm", () => {
  it("the swarm's rule agrees with the exhaustive test's rule on every conversation it covers", async () => {
    const asEntry: Record<Kind, Entry> = {
      user: { kind: "user" },
      assistant: { kind: "assistant" },
      oneCall: {
        kind: "calls",
        text: null,
        calls: [{ id: "c1", name: "lookup", args: {} }],
      },
      twoCalls: {
        kind: "calls",
        text: null,
        calls: [
          { id: "c1", name: "lookup", args: {} },
          { id: "c2", name: "search", args: {} },
        ],
      },
      firstResult: {
        kind: "results",
        results: [{ id: "c1", content: "", key: "response" }],
      },
      secondResult: {
        kind: "results",
        results: [{ id: "c2", content: "", key: "response" }],
      },
      definitions: { kind: "definitions" },
      reasoning: { kind: "reasoning" },
      image: { kind: "image" },
    };
    let checked = 0;
    for (const first of kinds) {
      for (const sequence of sequencesFrom(first)) {
        checked += 1;
        if (checked % 500 === 0) await turnEventLoop();
        const conversation = sequence.map((kind) => ({
          ...asEntry[kind],
          shape: "parts" as const,
        }));
        expect(
          expectedPairings(conversation) !== undefined,
          sequence.join(),
        ).toBe(sendable(sequence));
      }
    }
    expect(checked).toBe(9 + 9 ** 2 + 9 ** 3 + 9 ** 4);
  });

  it(`swarm: ${runs} seeded random conversations with missing ids are refused by name or sent well formed, each result answering the call the rule picks`, async () => {
    const seen = {
      sent: 0,
      refused: 0,
      pairedWithoutId: 0,
      positional: 0,
      collisions: 0,
    };
    const refusalsSeen = new Set<number>();
    for (let seed = 1; seed <= runs; seed += 1) {
      if (seed % 500 === 0) await turnEventLoop();
      const { conversation, system } = buildConversation(seed);
      const messages = conversation.map(recordedEntry);
      const label = `seed ${seed}: ${JSON.stringify(messages)}`;
      const pairings = expectedPairings(conversation);
      let wire: ChatMessage[] | undefined;
      let refusal: string | undefined;
      try {
        wire = toToolWireMessages(messages, system);
      } catch (error) {
        refusal = (error as Error).message;
      }
      expect(wire !== undefined, label).toBe(pairings !== undefined);
      if (wire === undefined) {
        const matched = swarmRefusals.findIndex((pattern) =>
          pattern.test(refusal!),
        );
        expect(matched, `${label}: ${refusal}`).toBeGreaterThanOrEqual(0);
        refusalsSeen.add(matched);
        seen.refused += 1;
        continue;
      }
      seen.sent += 1;
      expectWellFormed(wire);
      // Where each recorded entry starts in the output.
      const starts: number[] = [];
      let position = system === undefined ? 0 : 1;
      for (const entry of conversation) {
        starts.push(position);
        position +=
          entry.kind === "definitions"
            ? 0
            : entry.kind === "results"
              ? entry.results.length
              : 1;
      }
      expect(wire, label).toHaveLength(position);
      const recordedIds = new Set(
        conversation.flatMap((entry) =>
          entry.kind === "calls"
            ? entry.calls.map(({ id }) => id)
            : entry.kind === "results"
              ? entry.results.map(({ id }) => id)
              : [],
        ),
      );
      for (const [index, entry] of conversation.entries()) {
        if (entry.kind !== "calls") continue;
        const message = wire[starts[index]!]!;
        expect("tool_calls" in message && message.content, label).toBe(
          entry.text,
        );
        const sent = "tool_calls" in message ? message.tool_calls : [];
        expect(new Set(sent.map(({ id }) => id)).size, label).toBe(sent.length);
        for (const [callIndex, call] of entry.calls.entries()) {
          const out = sent[callIndex]!;
          expect(out.function.name, label).toBe(call.name);
          expect(JSON.parse(out.function.arguments), label).toEqual(call.args);
          if (isMissing(call.id)) {
            // A positional id never collides with an id the trace recorded.
            expect(recordedIds.has(out.id), label).toBe(false);
            seen.positional += 1;
            if (recordedIds.has(`call_${index + 1}_${callIndex + 1}`)) {
              seen.collisions += 1;
            }
          } else {
            expect(out.id, label).toBe(call.id);
          }
        }
      }
      for (const pairing of pairings!) {
        const entry = conversation[pairing.entry]!;
        if (entry.kind !== "results") throw new Error("not a result entry");
        const result = entry.results[pairing.result]!;
        const call = wire[starts[pairing.callEntry]!]!;
        expect(wire[starts[pairing.entry]! + pairing.result], label).toEqual({
          role: "tool",
          content:
            typeof result.content === "string"
              ? result.content
              : JSON.stringify(result.content),
          tool_call_id:
            "tool_calls" in call
              ? call.tool_calls[pairing.call]!.id
              : undefined,
        });
        if (isMissing(result.id)) seen.pairedWithoutId += 1;
      }
      if (
        conversation.every(
          ({ kind }) => kind === "user" || kind === "assistant",
        )
      ) {
        expect(wire, label).toEqual(toWireMessages(messages, system));
      }
    }
    expect(seen.sent + seen.refused).toBe(runs);
    // Every outcome was reached, so the checks above were not vacuous.
    expect(seen.sent).toBeGreaterThan(runs / 10);
    expect(seen.refused).toBeGreaterThan(runs / 10);
    expect(seen.pairedWithoutId).toBeGreaterThan(0);
    expect(seen.positional).toBeGreaterThan(0);
    expect(seen.collisions).toBeGreaterThan(0);
    expect([...refusalsSeen].sort()).toEqual(swarmRefusals.map((_, i) => i));
  });
});
