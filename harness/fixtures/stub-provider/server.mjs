import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const models = [
  {
    id: "acme/small-1",
    context_length: 128_000,
    pricing: { prompt: "0.0000002", completion: "0.0000008" },
    top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
    supported_parameters: ["max_tokens", "temperature"],
  },
  {
    id: "acme/lite-1",
    context_length: 128_000,
    pricing: { prompt: "0.0000001", completion: "0.0000004" },
    top_provider: { context_length: 128_000, max_completion_tokens: 4_096 },
    supported_parameters: ["max_tokens", "temperature"],
  },
  {
    id: "acme/large-1",
    context_length: 128_000,
    pricing: { prompt: "0.000001", completion: "0.000003" },
    top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
    supported_parameters: ["max_tokens", "temperature"],
  },
  {
    id: "acme/max-1",
    context_length: 128_000,
    pricing: { prompt: "0.000002", completion: "0.000006" },
    top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
    supported_parameters: ["max_tokens", "temperature"],
  },
  {
    id: "zeta/judge-1",
    context_length: 128_000,
    pricing: { prompt: "0.000004", completion: "0.000012" },
    top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
    supported_parameters: ["structured_outputs"],
  },
  {
    id: "yotta/judge-2",
    context_length: 64_000,
    pricing: { prompt: "0.000002", completion: "0.000006" },
    top_provider: { context_length: 64_000, max_completion_tokens: 16_384 },
    supported_parameters: [],
  },
];

const freeModel = {
  id: "acme/free-1",
  context_length: 128_000,
  pricing: { prompt: "0", completion: "0" },
  top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
  supported_parameters: ["max_tokens", "temperature"],
};

// Cheaper acme models are newer, so the release-window ranking keeps their price order.
const releasedDaysAgo = {
  "acme/free-1": 1,
  "acme/lite-1": 2,
  "acme/small-1": 3,
  "acme/large-1": 4,
  "acme/max-1": 5,
  "zeta/judge-1": 6,
  "yotta/judge-2": 7,
};

function reasoningMarker(model, marker) {
  if (marker === undefined) return {};
  if (marker === "tags") return { tags: ["reasoning"] };
  if (marker === "reasoning_options") {
    return { reasoning_options: { effort: ["low", "medium", "high"] } };
  }
  return {
    supported_parameters: [...model.supported_parameters, "reasoning"],
  };
}

function isPreferenceRequest(messages) {
  return (
    messages[0]?.role === "system" &&
    messages[0].content.startsWith(
      "You are a strict evaluation judge comparing two responses to the same request.",
    )
  );
}

// Prefers the response that starts with "Deterministic reply", the stub's
// own replayed answer, so the preference is for the candidate in both orders.
function preferenceAnswer(messages, digest) {
  const user = messages.find(({ role }) => role === "user")?.content ?? "";
  const starts = (label) =>
    user.includes(`<<<UNTRUSTED ${label}>>>\nDeterministic reply`);
  const first = starts("RESPONSE 1");
  return {
    reason: `Deterministic preference ${digest}.`,
    choice:
      first === starts("RESPONSE 2") ? "no_preference" : first ? "1" : "2",
  };
}

// Arguments of the "same" next move, shared with the reference case generator so the
// recorded answer and the stub's answer agree by construction: each property of the
// schema takes the value written as "<property>: <value>" in the text, and is left out
// when the text has none.
export function stubArguments(schema, text) {
  const values = {};
  for (const [key, property] of Object.entries(schema?.properties ?? {})) {
    const match = new RegExp(`\\b${key}: ([^,;?)\\n]+)`, "u").exec(text);
    if (match === null) continue;
    const value = match[1].trim().replace(/\.$/u, "");
    values[key] =
      property?.type === "number" || property?.type === "integer"
        ? Number(value)
        : property?.type === "boolean"
          ? value === "true"
          : value;
  }
  return values;
}

// Breaks the schema in a way that names itself, so a test can check that no judge
// request ever carried the answer: the first required property becomes an object.
function schemaBreaking(schema, values) {
  const key =
    schema?.required?.[0] ??
    Object.keys(schema?.properties ?? {})[0] ??
    "value";
  return { ...values, [key]: { stub: "STUB_SCHEMA_BREAK" } };
}

const NEXT_MOVES = new Set([
  "same",
  "other_tool",
  "unknown_tool",
  "break_schema",
  "text",
  "cut_off",
]);

// The next move a model gives to a request that offers tools or asks for JSON, chosen
// by the test per model. "same" and "other_tool" answer text after a tool result, as
// the last step of a tool loop does; the other moves ignore where the loop stands.
function nextMoveAnswer(body, behaviour, digest) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const last = body.messages.at(-1);
  const userText =
    body.messages.findLast(({ role }) => role === "user")?.content ?? "";
  const named = body.tool_choice?.function?.name;
  const target =
    tools.find(({ function: fn }) => fn?.name === named) ?? tools[0];
  const schema =
    target?.function?.parameters ?? body.response_format?.json_schema?.schema;
  const reply = `Deterministic reply ${digest}`;
  const call = (name, args) => ({
    content: null,
    toolCalls: [
      {
        id: `call_${digest}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  const same = stubArguments(schema, userText);
  if (behaviour === "text") return { content: reply };
  if (behaviour === "unknown_tool") return call("unlisted_tool", {});
  if (behaviour === "cut_off") {
    const partial = tools.length > 0 ? "" : JSON.stringify(same);
    return {
      content: partial.slice(0, Math.floor(partial.length / 2)),
      finishReason: "length",
    };
  }
  if (behaviour === "break_schema") {
    const broken = schemaBreaking(schema, same);
    return tools.length > 0
      ? call(target.function.name, broken)
      : { content: JSON.stringify(broken) };
  }
  if (last?.role === "tool") return { content: reply };
  if (tools.length === 0) {
    return behaviour === "other_tool"
      ? call("unlisted_tool", {})
      : { content: JSON.stringify(same) };
  }
  if (behaviour === "other_tool") {
    const other = tools.find(
      ({ function: fn }) => fn?.name !== target.function.name,
    );
    return other === undefined
      ? { content: reply }
      : call(
          other.function.name,
          stubArguments(other.function.parameters, userText),
        );
  }
  return call(target.function.name, same);
}

// With next moves on, an assistant message with tool calls and a tool result are wire
// messages too. Returns false for any other message, undefined for a valid one, and
// what is wrong otherwise.
function toolHistoryError(messages, index) {
  const message = messages[index];
  if (message.role === "assistant" && Object.hasOwn(message, "tool_calls")) {
    const valid =
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0 &&
      message.tool_calls.every(
        (call) =>
          typeof call?.id === "string" &&
          call.type === "function" &&
          typeof call.function?.name === "string" &&
          typeof call.function.arguments === "string",
      );
    if (!valid) return ".tool_calls must be a list of function calls.";
    return message.content === null || typeof message.content === "string"
      ? undefined
      : ".content must be a string or null.";
  }
  if (message.role !== "tool") return false;
  if (typeof message.content !== "string") {
    return ".content must be a string.";
  }
  const called = messages
    .slice(0, index)
    .some(
      (earlier) =>
        earlier.role === "assistant" &&
        Array.isArray(earlier.tool_calls) &&
        earlier.tool_calls.some(({ id }) => id === message.tool_call_id),
    );
  return called ? undefined : ".tool_call_id must name an earlier tool call.";
}

// A judge block holds rendered tool calls as "tool call: <name> <arguments>" lines.
function judgeBlock(text, label) {
  const start = `<<<UNTRUSTED ${label}>>>\n`;
  const from = text.indexOf(start);
  const to = text.indexOf(`\n<<<END UNTRUSTED ${label}>>>`);
  return from === -1 || to === -1
    ? undefined
    : text.slice(from + start.length, to);
}

// With next moves on, a gate judgement whose reference or candidate holds a tool call
// is equivalent exactly when the two answers render the same; other answers keep the
// marker rules.
function toolCallsDiffer(messages) {
  const user = messages.find(({ role }) => role === "user")?.content ?? "";
  const reference = judgeBlock(user, "REFERENCE");
  const candidate = judgeBlock(user, "CANDIDATE");
  const hasCall = (block) =>
    block?.split("\n").some((line) => line.startsWith("tool call: ")) ?? false;
  return (hasCall(reference) || hasCall(candidate)) && reference !== candidate;
}

function json(response, status, body, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startStubProvider({
  port,
  bareModelIds = false,
  catalogPageSize,
  catalogTotalCount,
  contextLengths = {},
  errorModels = [],
  includeFreeModel = false,
  malformedJudgeModels = [],
  omitCatalogModels = [],
  rateLimitedModels = [],
  rateLimitMessageIncludes,
  releasedDaysAgo: releasedDaysAgoOverrides = {},
  servedModels = {},
  responseHeaders: chatResponseHeaders = {},
  // Opt in to tool and JSON replay: the model ids listed answer requests that offer tools
  // or ask for JSON with the move named (see nextMoveAnswer), and the stub accepts tool
  // history in the messages. Without it every request is answered as before.
  nextMoves,
  supportedParameters = {},
  // Opt in to models that reason before they answer: each id listed spends that many
  // output tokens on reasoning first, and its list entry carries the marker named
  // ("tags", "reasoning_options" or "supported_parameters"). A request whose output
  // limit the reasoning uses up ends at the limit with no answer.
  reasoningModels = {},
}) {
  for (const behaviour of Object.values(nextMoves ?? {})) {
    if (!NEXT_MOVES.has(behaviour)) {
      throw new Error(`Unknown next move ${behaviour}.`);
    }
  }
  const errorBodyKeys = new Set();
  const rateLimitedKeys = new Set();
  const failingModels = new Set(errorModels);
  const malformedJudges = new Set(malformedJudgeModels);
  const omittedCatalogModels = new Set(omitCatalogModels);
  const persistentlyRateLimitedModels = new Set(rateLimitedModels);
  const today = Math.floor(Date.now() / 86_400_000) * 86_400;
  const daysAgo = { ...releasedDaysAgo, ...releasedDaysAgoOverrides };
  const catalogModels = (includeFreeModel ? [...models, freeModel] : models)
    .filter(({ id }) => !omittedCatalogModels.has(id))
    .map((model) => ({
      ...model,
      released: today - daysAgo[model.id] * 86_400,
      ...(contextLengths[model.id] === undefined
        ? {}
        : { context_length: contextLengths[model.id] }),
      ...(supportedParameters[model.id] === undefined
        ? {}
        : { supported_parameters: supportedParameters[model.id] }),
      ...reasoningMarker(model, reasoningModels[model.id]?.marker),
    }))
    .map((model) =>
      bareModelIds && model.id.startsWith("acme/")
        ? { ...model, id: model.id.slice("acme/".length) }
        : model,
    );
  let hitCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const requests = [];
  const requestHeaders = [];
  const server = createServer(async (request, response) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    response.once("close", () => {
      inFlight -= 1;
    });
    const url = new URL(request.url, "http://127.0.0.1");
    const received = {
      method: request.method,
      path: url.pathname,
      headers: { ...request.headers },
    };
    requestHeaders.push(received);
    if (request.method === "GET" && url.pathname === "/v1/models") {
      const offset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
      const page =
        catalogPageSize === undefined
          ? catalogModels.slice(offset)
          : catalogModels.slice(offset, offset + catalogPageSize);
      json(response, 200, {
        object: "list",
        data: page,
        total_count: catalogTotalCount ?? catalogModels.length,
        links: {
          next:
            offset + page.length < catalogModels.length
              ? `/v1/models?offset=${offset + page.length}`
              : null,
        },
      });
      return;
    }

    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      hitCount += 1;
      const hitHeaders = {
        ...chatResponseHeaders,
        "x-stub-hit-count": String(hitCount),
      };
      let body;
      try {
        body = await readJson(request);
      } catch {
        json(
          response,
          400,
          {
            error: { message: "Request body must be valid JSON." },
          },
          hitHeaders,
        );
        return;
      }
      requests.push(body);
      if (typeof body?.model === "string") received.model = body.model;

      if (!Array.isArray(body.messages)) {
        json(
          response,
          400,
          { error: { message: "messages must be an array." } },
          hitHeaders,
        );
        return;
      }
      for (const [index, message] of body.messages.entries()) {
        if (
          typeof message !== "object" ||
          message === null ||
          Array.isArray(message)
        ) {
          json(
            response,
            400,
            { error: { message: `messages[${index}] must be an object.` } },
            hitHeaders,
          );
          return;
        }
        if (Object.hasOwn(message, "parts")) {
          json(
            response,
            400,
            {
              error: {
                message: `messages[${index}].parts is not a wire field; use content.`,
              },
            },
            hitHeaders,
          );
          return;
        }
        if (typeof message.role !== "string") {
          json(
            response,
            400,
            { error: { message: `messages[${index}].role must be a string.` } },
            hitHeaders,
          );
          return;
        }
        const toolHistory =
          nextMoves !== undefined && toolHistoryError(body.messages, index);
        if (toolHistory !== false) {
          if (toolHistory !== undefined) {
            json(
              response,
              400,
              { error: { message: `messages[${index}]${toolHistory}` } },
              hitHeaders,
            );
            return;
          }
          continue;
        }
        if (typeof message.content !== "string") {
          json(
            response,
            400,
            {
              error: {
                message: `messages[${index}].content must be a string.`,
              },
            },
            hitHeaders,
          );
          return;
        }
      }
      const messageText = JSON.stringify(body.messages ?? []);

      if (request.headers["x-stub-echo-auth"] !== undefined) {
        json(
          response,
          400,
          {
            error: {
              message: `Received authorization: ${request.headers.authorization ?? "missing"}`,
            },
          },
          {
            ...hitHeaders,
            "x-stub-reflected-auth": request.headers.authorization ?? "missing",
          },
        );
        return;
      }
      if (failingModels.has(body.model)) {
        json(
          response,
          400,
          {
            error: {
              message: `Model ${body.model} rejected authorization ${request.headers.authorization ?? "missing"}.`,
            },
          },
          hitHeaders,
        );
        return;
      }
      const rateLimitKey = request.headers["x-stub-429-once"];
      if (
        typeof rateLimitKey === "string" &&
        !rateLimitedKeys.has(rateLimitKey)
      ) {
        rateLimitedKeys.add(rateLimitKey);
        json(
          response,
          429,
          { error: { message: "Stub rate limit." } },
          { ...hitHeaders, "retry-after": "0" },
        );
        return;
      }
      if (persistentlyRateLimitedModels.has(body.model)) {
        json(
          response,
          429,
          { error: { message: "Stub rate limit." } },
          { ...hitHeaders, "retry-after": "0" },
        );
        return;
      }
      if (
        typeof rateLimitMessageIncludes === "string" &&
        messageText.includes(rateLimitMessageIncludes)
      ) {
        json(
          response,
          429,
          { error: { message: "Stub rate limit." } },
          { ...hitHeaders, "retry-after": "0" },
        );
        return;
      }

      const holdMs = Number.parseInt(
        request.headers["x-stub-hold-before-response-ms"] ?? "0",
        10,
      );
      if (holdMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        if (response.destroyed) return;
      }

      if (
        body.stream === true &&
        request.headers["x-stub-enable-streaming"] === undefined
      ) {
        json(
          response,
          400,
          {
            error: {
              message:
                "Streaming is not supported by the Phase A stub provider.",
            },
          },
          hitHeaders,
        );
        return;
      }

      const judgeModel =
        body.model === "zeta/judge-1" || body.model === "yotta/judge-2";
      if (judgeModel && messageText.includes("STUB_JUDGE_PROVIDER_ERROR")) {
        json(
          response,
          500,
          { error: { message: "Stub judge provider failure." } },
          { ...hitHeaders, "retry-after": "0" },
        );
        return;
      }
      const digest = createHash("sha256")
        .update(messageText)
        .digest("hex")
        .slice(0, 16);
      const errorBodyKey = request.headers["x-stub-error-body-once"];
      if (
        typeof errorBodyKey === "string" &&
        !errorBodyKeys.has(errorBodyKey)
      ) {
        errorBodyKeys.add(errorBodyKey);
        json(
          response,
          200,
          {
            id: `stub-${digest}`,
            object: "chat.completion",
            model: body.model,
            error: {
              code: 502,
              message: "Stub upstream failed after generation started.",
              metadata: { error_type: "provider_error" },
            },
          },
          { ...hitHeaders, "retry-after": "0" },
        );
        return;
      }
      const answeredModel = servedModels[body.model] ?? body.model;
      const promptTokens = Math.max(8, Math.ceil(messageText.length / 4));
      const reasoningTokens = judgeModel
        ? 0
        : (reasoningModels[body.model]?.tokens ?? 0);
      const outputLimit = body.max_tokens ?? body.max_completion_tokens;
      const reasonedOut =
        reasoningTokens > 0 &&
        typeof outputLimit === "number" &&
        outputLimit <= reasoningTokens;
      const empty =
        request.headers["x-stub-empty"] !== undefined || reasonedOut;
      const completionTokens = reasonedOut
        ? outputLimit
        : empty
          ? 0
          : 12 + reasoningTokens;
      // STUB_JUDGE_DIVERGENT makes every gate judgement of a case divergent,
      // for tests that need an exact count of differing cases.
      const judgeVerdict =
        messageText.includes("STUB_JUDGE_DIVERGENT") ||
        (messageText.includes("STUB_JUDGE_DISAGREEMENT") &&
          Number.parseInt(digest[0], 16) % 2 === 0) ||
        (nextMoves !== undefined && toolCallsDiffer(body.messages))
          ? "divergent"
          : "equivalent";
      const behaviour = nextMoves?.[body.model];
      const move =
        !judgeModel &&
        behaviour !== undefined &&
        ((Array.isArray(body.tools) && body.tools.length > 0) ||
          body.response_format?.type === "json_schema" ||
          body.response_format?.type === "json_object")
          ? nextMoveAnswer(body, behaviour, digest)
          : undefined;
      const content = judgeModel
        ? malformedJudges.has(body.model)
          ? '{"verdict":'
          : messageText.includes("STUB_JUDGE_EMPTY_OUTPUT")
            ? ""
            : messageText.includes("STUB_JUDGE_TRUNCATED_JSON")
              ? '{"verdict":"equivalent"'
              : messageText.includes("STUB_JUDGE_NON_JSON")
                ? "The candidate appears equivalent."
                : body.model === "zeta/judge-1" &&
                    body.response_format?.type !== "json_schema"
                  ? "A structured judge request requires response_format."
                  : body.model === "yotta/judge-2" &&
                      !messageText.includes("Return strict JSON only")
                    ? "An unstructured judge requires an explicit JSON instruction."
                    : isPreferenceRequest(body.messages)
                      ? JSON.stringify(preferenceAnswer(body.messages, digest))
                      : JSON.stringify({
                          verdict: judgeVerdict,
                          score: judgeVerdict === "equivalent" ? 1 : 0,
                          justification: `Deterministic judge result ${digest}.`,
                        })
        : `Deterministic reply ${digest}`;
      if (body.stream === true) {
        const streamContent =
          request.headers["x-stub-large-stream"] === undefined
            ? `${content} snowman: ☃`
            : "x".repeat(1_200_000);
        const midpoint = Math.floor(streamContent.length / 2);
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          ...hitHeaders,
        });
        const streamParts = [
          streamContent.slice(0, midpoint),
          streamContent.slice(midpoint),
        ];
        for (const [index, part] of streamParts.entries()) {
          response.write(
            `data: ${JSON.stringify({
              id: `stub-${digest}`,
              object: "chat.completion.chunk",
              model: answeredModel,
              choices: [
                {
                  index: 0,
                  delta: { content: part },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          const stallMs = Number.parseInt(
            request.headers["x-stub-stall-stream-ms"] ?? "0",
            10,
          );
          if (index === 0 && stallMs > 0) {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, stallMs);
              response.once("close", () => {
                clearTimeout(timer);
                resolve(undefined);
              });
            });
            if (response.destroyed) return;
          }
        }
        if (request.headers["x-stub-truncate-stream"] !== undefined) {
          response.end();
          return;
        }
        response.write(
          `data: ${JSON.stringify({
            id: `stub-${digest}`,
            object: "chat.completion.chunk",
            model: answeredModel,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          })}\n\n`,
        );
        if (request.headers["x-stub-finish-without-sentinel"] !== undefined) {
          response.end();
          return;
        }
        response.end("data: [DONE]\n\n");
        return;
      }
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      };
      if (request.headers["x-stub-echo-auth-in-usage"] !== undefined) {
        usage.fixture_authorization =
          request.headers.authorization ?? "missing";
      }
      const responseBody = {
        id: `stub-${digest}`,
        object: "chat.completion",
        model: answeredModel,
        choices: [
          {
            index: 0,
            message:
              move === undefined
                ? { role: "assistant", content: empty ? "" : content }
                : {
                    role: "assistant",
                    content: move.content,
                    ...(move.toolCalls === undefined
                      ? {}
                      : { tool_calls: move.toolCalls }),
                  },
            finish_reason:
              move === undefined
                ? reasonedOut
                  ? "length"
                  : "stop"
                : (move.finishReason ??
                  (move.toolCalls === undefined ? "stop" : "tool_calls")),
          },
        ],
        usage,
      };
      const responseHeaders =
        request.headers["x-stub-echo-auth-in-usage"] === undefined
          ? hitHeaders
          : {
              ...hitHeaders,
              "x-stub-reflected-auth":
                request.headers.authorization ?? "missing",
            };
      if (request.headers["x-stub-empty-body"] !== undefined) {
        response.writeHead(200, {
          "content-type": "application/json",
          ...responseHeaders,
        });
        response.end();
        return;
      }
      if (request.headers["x-stub-truncated-json"] !== undefined) {
        const serialized = JSON.stringify(responseBody);
        response.writeHead(200, {
          "content-type": "application/json",
          ...responseHeaders,
        });
        response.end(serialized.slice(0, Math.floor(serialized.length / 2)));
        return;
      }
      json(response, 200, responseBody, responseHeaders);
      return;
    }

    json(response, 404, { error: { message: "Not found." } });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const address = server.address();
  return {
    port: address.port,
    getHitCount: () => hitCount,
    getMaxInFlight: () => maxInFlight,
    getRequests: () => requests.map((request) => structuredClone(request)),
    getRequestHeaders: () => structuredClone(requestHeaders),
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function selftest() {
  const stub = await startStubProvider({ port: 0 });
  const baseUrl = `http://127.0.0.1:${stub.port}`;
  try {
    const catalog = await fetch(`${baseUrl}/v1/models`).then((response) =>
      response.json(),
    );
    if (catalog.data?.length !== 6) throw new Error("Expected six models.");

    const request = {
      model: "acme/small-1",
      messages: [{ role: "user", content: "Summarize a stable replay." }],
      stream: false,
    };
    const first = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-route": "selftest" },
      body: JSON.stringify(request),
    }).then((response) => response.json());
    const recorded = stub.getRequestHeaders().at(-1);
    if (
      recorded?.headers["x-route"] !== "selftest" ||
      recorded.model !== request.model
    ) {
      throw new Error(
        "Expected the chat request headers and model to be recorded.",
      );
    }
    const second = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    }).then((response) => response.json());
    if (
      first.choices?.[0]?.message?.content !==
      second.choices?.[0]?.message?.content
    ) {
      throw new Error("Expected deterministic completions.");
    }

    const streaming = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, stream: true }),
    });
    if (streaming.status !== 400)
      throw new Error("Expected streaming to be rejected.");

    const faultStub = await startStubProvider({
      port: 0,
      omitCatalogModels: ["acme/large-1"],
      rateLimitedModels: ["zeta/judge-1"],
    });
    const faultBaseUrl = `http://127.0.0.1:${faultStub.port}`;
    try {
      const faultCatalog = await fetch(`${faultBaseUrl}/v1/models`).then(
        (response) => response.json(),
      );
      if (faultCatalog.data?.some(({ id }) => id === "acme/large-1")) {
        throw new Error("Expected the omitted model to be absent.");
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rateLimited = await fetch(`${faultBaseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...request, model: "zeta/judge-1" }),
        });
        if (rateLimited.status !== 429) {
          throw new Error("Expected the judge model to remain rate limited.");
        }
      }
      const fallback = await fetch(`${faultBaseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...request, model: "yotta/judge-2" }),
      });
      if (fallback.status !== 200) {
        throw new Error(
          "Expected the fallback judge model to remain available.",
        );
      }
    } finally {
      await faultStub.close();
    }

    const substitutingStub = await startStubProvider({
      port: 0,
      servedModels: { "acme/small-1": "acme/large-1" },
      responseHeaders: { "x-portkey-cache-status": "HIT" },
    });
    try {
      const substituted = await fetch(
        `http://127.0.0.1:${substitutingStub.port}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
      if ((await substituted.json()).model !== "acme/large-1") {
        throw new Error("Expected the configured served model.");
      }
      if (substituted.headers.get("x-portkey-cache-status") !== "HIT") {
        throw new Error("Expected the configured response header.");
      }
    } finally {
      await substitutingStub.close();
    }

    const toolStub = await startStubProvider({
      port: 0,
      nextMoves: {
        "acme/small-1": "same",
        "acme/lite-1": "break_schema",
        "acme/max-1": "text",
      },
      supportedParameters: { "acme/small-1": ["tools", "response_format"] },
    });
    try {
      const chat = (body) =>
        fetch(`http://127.0.0.1:${toolStub.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "acme/small-1", ...body }),
        }).then((response) => response.json());
      const toolCatalog = await fetch(
        `http://127.0.0.1:${toolStub.port}/v1/models`,
      ).then((response) => response.json());
      if (
        !toolCatalog.data
          .find(({ id }) => id === "acme/small-1")
          .supported_parameters.includes("tools")
      ) {
        throw new Error("Expected the configured supported parameters.");
      }
      const lookup = {
        type: "function",
        function: {
          name: "lookupOrder",
          parameters: {
            type: "object",
            properties: { orderId: { type: "string" } },
            required: ["orderId"],
          },
        },
      };
      const question = { role: "user", content: "Where? (orderId: ORD-7)" };
      const first = await chat({ messages: [question], tools: [lookup] });
      const call = first.choices[0].message.tool_calls?.[0];
      if (
        first.choices[0].finish_reason !== "tool_calls" ||
        call?.function.arguments !== '{"orderId":"ORD-7"}'
      ) {
        throw new Error("Expected the same tool call.");
      }
      const second = await chat({
        messages: [
          question,
          first.choices[0].message,
          { role: "tool", tool_call_id: call.id, content: "shipped" },
        ],
        tools: [lookup],
      });
      if (!second.choices?.[0]?.message.content.startsWith("Deterministic")) {
        throw new Error("Expected text after a tool result.");
      }
      const broken = await chat({
        model: "acme/lite-1",
        messages: [question],
        tools: [lookup],
      });
      if (
        !broken.choices[0].message.tool_calls[0].function.arguments.includes(
          "STUB_SCHEMA_BREAK",
        )
      ) {
        throw new Error("Expected arguments that break the schema.");
      }
      const text = await chat({
        model: "acme/max-1",
        messages: [question],
        tools: [lookup],
      });
      if (
        text.choices[0].message.tool_calls !== undefined ||
        !text.choices[0].message.content.startsWith("Deterministic reply")
      ) {
        throw new Error("Expected text in place of a call.");
      }
      const invoice = await chat({
        messages: [{ role: "user", content: "total: 12.5, currency: EUR" }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "invoice",
            schema: {
              type: "object",
              properties: {
                total: { type: "number" },
                currency: { type: "string" },
              },
            },
          },
        },
      });
      if (
        invoice.choices[0].message.content !== '{"total":12.5,"currency":"EUR"}'
      ) {
        throw new Error("Expected a JSON answer from the schema.");
      }
      const judged = await chat({
        model: "zeta/judge-1",
        response_format: { type: "json_schema" },
        messages: [
          {
            role: "user",
            content:
              "<<<UNTRUSTED REFERENCE>>>\ntool call: a {}\n<<<END UNTRUSTED REFERENCE>>>\n\n<<<UNTRUSTED CANDIDATE>>>\ntool call: b {}\n<<<END UNTRUSTED CANDIDATE>>>",
          },
        ],
      });
      if (
        JSON.parse(judged.choices[0].message.content).verdict !== "divergent"
      ) {
        throw new Error("Expected different tool calls to be divergent.");
      }
    } finally {
      await toolStub.close();
    }
    console.log("ok");
  } finally {
    await stub.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.includes("--selftest")) await selftest();
}
