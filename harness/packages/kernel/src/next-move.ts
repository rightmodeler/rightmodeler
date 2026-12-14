import { canonicalJson, compareText, type JsonValue } from "@rightmodeler/core";

// A step's answer as the next thing the agent would do: text, tool calls, or both. Call ids are
// left out, since they are minted per request and say nothing about the move.
export interface NextMove {
  readonly text: string | null;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly arguments: JsonValue;
  }[];
}

// The OpenAI Chat Completions request shapes the trace readers store on a step.
export interface ToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description?: string;
    readonly parameters: Readonly<Record<string, JsonValue>>;
    readonly strict?: boolean;
  };
}

export type ResponseFormat =
  | {
      readonly type: "json_schema";
      readonly json_schema: {
        readonly name: string;
        readonly schema: Readonly<Record<string, JsonValue>>;
        readonly strict?: boolean;
        readonly description?: string;
      };
    }
  | { readonly type: "json_object" };

export type NextMoveInvalidReason =
  | "unknown_tool"
  | "arguments_not_object"
  | "arguments_schema"
  | "not_json"
  | "schema";

function objectOf(value: JsonValue | undefined) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;
}

// JSON text as a value, or undefined when it does not parse or cannot be written back as
// canonical JSON (a number too large for a double, for example).
function parsedJson(text: string): JsonValue | undefined {
  try {
    const value = JSON.parse(text) as JsonValue;
    canonicalJson(value);
    return value;
  } catch {
    return undefined;
  }
}

type Call = NextMove["toolCalls"][number];

// One recorded call, from an OpenAI tool call (`function` holds the name and the JSON text of
// the arguments) or a flat call with the arguments as a value or as JSON text.
function recordedCall(value: JsonValue): Call | undefined {
  const entry = objectOf(value);
  const call = objectOf(entry?.function) ?? entry;
  if (typeof call?.name !== "string" || call.name.length === 0) {
    return undefined;
  }
  const args =
    typeof call.arguments === "string"
      ? parsedJson(call.arguments)
      : call.arguments;
  return args === undefined ? undefined : { name: call.name, arguments: args };
}

function recordedCalls(value: JsonValue | undefined): Call[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const calls = value.map(recordedCall);
  return calls.every((call) => call !== undefined)
    ? (calls as Call[])
    : undefined;
}

function moveOf(texts: readonly string[], toolCalls: readonly Call[]) {
  const text = texts.join("\n");
  return { text: text.length === 0 ? null : text, toolCalls };
}

// One assistant message, in the OpenAI shape or the parts shape. Anything this does not read in
// full (a legacy function call, flattened OpenInference keys, content blocks, a part that is not
// text, reasoning or a tool call) gives undefined rather than a partial move.
function assistantMove(value: JsonValue | undefined): NextMove | undefined {
  const message = objectOf(value);
  if (
    message?.role !== "assistant" ||
    (message.function_call !== undefined && message.function_call !== null) ||
    Object.keys(message).some((key) => key.startsWith("tool_calls."))
  ) {
    return undefined;
  }
  const calls = recordedCalls(message.tool_calls);
  if (calls === undefined) return undefined;
  if (typeof message.content === "string") {
    return moveOf([message.content], calls);
  }
  if (message.content !== undefined && message.content !== null) {
    return undefined;
  }
  if (!Array.isArray(message.parts)) {
    return calls.length > 0 ? moveOf([], calls) : undefined;
  }
  const texts: string[] = [];
  for (const value of message.parts) {
    const part = objectOf(value);
    if (part?.type === "text" && typeof part.content === "string") {
      texts.push(part.content);
    } else if (part?.type === "reasoning") {
      // The model's reasoning is not part of its answer.
    } else if (part?.type === "tool_call") {
      const call = recordedCall(part);
      if (call === undefined) return undefined;
      calls.push(call);
    } else {
      return undefined;
    }
  }
  return moveOf(texts, calls);
}

// The recorded answer of a step. It reads an assistant message alone, in a one-item list, or as
// the only choice or generation of a response, and Langfuse's { value, toolCalls }. Undefined
// means the answer cannot be compared as a next move.
export function recordedNextMove(output: JsonValue): NextMove | undefined {
  if (typeof output === "string") return moveOf([output], []);
  if (Array.isArray(output)) {
    return output.length === 1 ? recordedNextMove(output[0]!) : undefined;
  }
  const wrapper = objectOf(output);
  if (wrapper === undefined) return undefined;
  if (wrapper.role !== undefined) return assistantMove(wrapper);
  if (Array.isArray(wrapper.choices)) {
    return wrapper.choices.length === 1
      ? assistantMove(objectOf(wrapper.choices[0])?.message)
      : undefined;
  }
  if (Array.isArray(wrapper.generations)) {
    const generations = wrapper.generations;
    const first = generations.length === 1 ? generations[0] : undefined;
    return Array.isArray(first) && first.length === 1
      ? assistantMove(objectOf(first[0])?.message)
      : undefined;
  }
  if (Array.isArray(wrapper.toolCalls) && "value" in wrapper) {
    const calls = recordedCalls(wrapper.toolCalls);
    const value = wrapper.value;
    const base = value === null ? moveOf([], []) : recordedNextMove(value!);
    if (calls === undefined || base === undefined) return undefined;
    // A message that holds calls of its own as well would count them twice.
    if (base.toolCalls.length > 0 && calls.length > 0) return undefined;
    return moveOf(base.text === null ? [] : [base.text], [
      ...base.toolCalls,
      ...calls,
    ]);
  }
  return undefined;
}

// The provider's answer. Arguments that do not parse stay as the text the model wrote, so the
// validity check can fail them. The provider gives empty content when the model sent none, and
// empty text counts as no text on both sides.
export function candidateNextMove(response: {
  readonly content: string;
  readonly toolCalls?: readonly {
    readonly name: string;
    readonly arguments: string;
  }[];
}): NextMove {
  const toolCalls = (response.toolCalls ?? []).map(
    ({ name, arguments: text }) => ({
      name,
      arguments: parsedJson(text) ?? text,
    }),
  );
  return moveOf([response.content], toolCalls);
}

// What the judge is shown. Calls are sorted so the order of parallel calls never matters, and a
// move without calls is its text alone, exactly as a text answer is shown today.
export function renderNextMove(move: NextMove): string {
  const calls = move.toolCalls
    .map((call) => `tool call: ${call.name} ${canonicalJson(call.arguments)}`)
    .sort(compareText);
  if (calls.length === 0) return move.text ?? "";
  return move.text === null
    ? calls.join("\n")
    : [...calls, move.text].join("\n");
}

export function renderJsonAnswer(text: string): string {
  const value = parsedJson(text);
  return value === undefined ? text : canonicalJson(value);
}

type Validity =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason: NextMoveInvalidReason;
      readonly detail: string;
    };

// Only output that cannot be valid fails here; everything else goes to the judge. `validate`
// returns undefined when the value fits the schema, a short message when it does not, and
// "skip" when the schema cannot be compiled, which counts as fitting.
export function validateNextMove(input: {
  readonly move: NextMove;
  readonly tools?: readonly ToolDefinition[];
  readonly responseFormat?: ResponseFormat;
  readonly validate: (
    schema: JsonValue,
    value: JsonValue,
  ) => string | undefined | "skip";
}): Validity {
  const offered = new Map(
    (input.tools ?? []).map((tool) => [tool.function.name, tool.function]),
  );
  for (const call of input.move.toolCalls) {
    const tool = offered.get(call.name);
    if (tool === undefined) {
      return {
        valid: false,
        reason: "unknown_tool",
        detail: `${call.name} was not offered`,
      };
    }
    if (objectOf(call.arguments) === undefined) {
      return {
        valid: false,
        reason: "arguments_not_object",
        detail: `${call.name} arguments are not a JSON object`,
      };
    }
    const problem = input.validate(tool.parameters, call.arguments);
    if (problem !== undefined && problem !== "skip") {
      return {
        valid: false,
        reason: "arguments_schema",
        detail: `${call.name}: ${problem}`,
      };
    }
  }
  // The response format applies to a final answer, not to a move that calls a tool.
  const format = input.responseFormat;
  if (format === undefined || input.move.toolCalls.length > 0) {
    return { valid: true };
  }
  const value =
    input.move.text === null ? undefined : parsedJson(input.move.text);
  if (value === undefined) {
    return {
      valid: false,
      reason: "not_json",
      detail: "the answer is not JSON",
    };
  }
  if (format.type === "json_schema") {
    const problem = input.validate(format.json_schema.schema, value);
    if (problem !== undefined && problem !== "skip") {
      return { valid: false, reason: "schema", detail: problem };
    }
  }
  return { valid: true };
}

export function toolJudgeTask(
  task: string,
  tools: readonly ToolDefinition[],
): string {
  const definitions = tools.map(({ function: tool }) =>
    canonicalJson({
      name: tool.name,
      ...(tool.description === undefined
        ? {}
        : { description: tool.description }),
      parameters: tool.parameters,
    }),
  );
  return [task, "", "Tools offered at this step:", ...definitions].join("\n");
}

type WireMessage = {
  readonly role: string;
  readonly content: string | null;
  readonly tool_calls?: readonly {
    readonly id: string;
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
  readonly tool_call_id?: string;
};

const JUDGE_CONVERSATION_CHARACTER_CAP = 12_000;

// For a step whose input ends with tool results, the conversation since the
// last user message, so the judge can check an answer against what the tools
// returned. Tool calls are rendered as the judge sees them in answers. The
// oldest part is cut first when it is long. Undefined for any other step, whose
// judge task stays as it was.
export function judgeConversation(
  messages: readonly WireMessage[],
): string | undefined {
  if (messages.at(-1)?.role !== "tool") return undefined;
  let lastUser = messages.length - 1;
  while (lastUser > 0 && messages[lastUser]!.role !== "user") lastUser -= 1;
  const names = new Map(
    messages.flatMap(({ tool_calls }) =>
      (tool_calls ?? []).map(({ id, function: call }) => [id, call.name]),
    ),
  );
  const lines = messages.slice(lastUser).flatMap((message) => {
    if (message.role === "tool") {
      const name = names.get(message.tool_call_id ?? "");
      return [
        `tool result${name === undefined ? "" : ` (${name})`}: ${message.content ?? ""}`,
      ];
    }
    const calls = (message.tool_calls ?? [])
      .map(({ function: call }) => {
        const parsed = parsedJson(call.arguments);
        return `tool call: ${call.name} ${parsed === undefined ? call.arguments : canonicalJson(parsed)}`;
      })
      .sort(compareText);
    return [
      ...(message.content === null || message.content === ""
        ? []
        : [`${message.role}: ${message.content}`]),
      ...calls,
    ];
  });
  let body = lines.join("\n");
  if (body.length > JUDGE_CONVERSATION_CHARACTER_CAP) {
    const cut = body.length - JUDGE_CONVERSATION_CHARACTER_CAP;
    body = `[earlier part cut: ${cut} characters]\n${body.slice(cut)}`;
  }
  return `Conversation since the last user message, with the tool results the answer can rely on:\n${body}`;
}

// True when the recorded conversation holds a tool call the model made earlier, in the OpenAI
// shape or the parts shape.
export function hasModelToolHistory(messages: readonly JsonValue[]): boolean {
  return messages.some((value) => {
    const message = objectOf(value);
    if (message?.role !== "assistant") return false;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      return true;
    }
    return (
      Array.isArray(message.parts) &&
      message.parts.some((part) => objectOf(part)?.type === "tool_call")
    );
  });
}
