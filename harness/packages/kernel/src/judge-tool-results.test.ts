import { describe, expect, it } from "vitest";

import { judgeConversation } from "./next-move.js";

// The second pinned form of what the judge is sent: for a step whose input
// ends with tool results, the judge's task gains the conversation since the
// last user message, rendered as tool calls already are.

const lookup = (id: string, args: string) => ({
  role: "assistant" as const,
  content: null,
  tool_calls: [
    {
      id,
      type: "function" as const,
      function: { name: "lookupOrder", arguments: args },
    },
  ],
});

describe("the conversation a judge is shown after a tool result", () => {
  it("renders the last user message, the model's calls and the tool results", () => {
    expect(
      judgeConversation([
        { role: "system", content: "You are a support agent." },
        { role: "user", content: "Where was ORD-1?" },
        { role: "assistant", content: "Earlier answer." },
        { role: "user", content: "Where is ORD-420?" },
        lookup("call_1", '{ "orderId": "ORD-420" }'),
        {
          role: "tool",
          tool_call_id: "call_1",
          content: '{"orderId":"ORD-420","status":"shipped"}',
        },
      ]),
    ).toBe(
      [
        "Conversation since the last user message, with the tool results the answer can rely on:",
        "user: Where is ORD-420?",
        'tool call: lookupOrder {"orderId":"ORD-420"}',
        'tool result (lookupOrder): {"orderId":"ORD-420","status":"shipped"}',
      ].join("\n"),
    );
  });

  it("is absent when the input does not end with a tool result", () => {
    expect(
      judgeConversation([{ role: "user", content: "Where is ORD-420?" }]),
    ).toBeUndefined();
    expect(
      judgeConversation([
        { role: "user", content: "Where is ORD-420?" },
        lookup("call_1", "{}"),
        { role: "tool", tool_call_id: "call_1", content: "{}" },
        { role: "assistant", content: "It shipped." },
        { role: "user", content: "Thanks." },
      ]),
    ).toBeUndefined();
  });

  it("cuts the oldest part first when it is long, and says so", () => {
    const rendered = judgeConversation([
      { role: "user", content: `Question ${"q".repeat(9_000)}` },
      lookup("call_1", "{}"),
      { role: "tool", tool_call_id: "call_1", content: "r".repeat(9_000) },
    ])!;

    expect(rendered.length).toBeLessThanOrEqual(12_000 + 200);
    expect(rendered).toContain("[earlier part cut:");
    expect(rendered).not.toContain("user: Question");
    expect(rendered.endsWith("r".repeat(100))).toBe(true);
  });
});
