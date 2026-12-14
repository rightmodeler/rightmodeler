import { randomUUID } from "node:crypto";

import {
  assessmentSchema,
  executionSchema,
  factKey,
  factSchema,
  mintAssessmentId,
  mintAttemptId,
  mintExecutionId,
  readLedger,
  requestAttemptSchema,
  spendEventSchema,
  type Fact,
  type Execution,
  type JsonValue,
  type Store,
} from "@rightmodeler/core";
import {
  candidateNextMove,
  judgeConversation,
  judgeExecution,
  judgePreference,
  PREFERENCE_RUBRIC_VERSION,
  recordedNextMove,
  renderJsonAnswer,
  renderNextMove,
  validateNextMove,
  type CorpusSplit,
  type JudgeChat,
  type JudgeChatResult,
  type NextMove,
  type ResponseFormat,
  type ToolDefinition,
} from "@rightmodeler/kernel";

import {
  BudgetRefusalError,
  reserveWhenFree,
  type Budget,
  type BudgetReservation,
} from "./budget.js";
import {
  BlockedError,
  estimateInputTokens,
  isUsageLimit,
  type ChatMessage,
  type ChatResponse,
  type ModelCatalogEntry,
  type ModelPricing,
  ProviderConfigurationError,
  ProviderRequestError,
  ProviderResponseError,
  type ProviderAttempt,
  type ProviderClient,
  type TextChatMessage,
} from "./provider.js";
import type { SubstitutedResponse } from "./provenance.js";
import type { ReplayStep, StepShortlist } from "./shortlist.js";

const BUDGET_HEARTBEAT_INTERVAL_MS = 30_000;
const JUDGE_CONCURRENCY = 8;
const PREFERENCE_RAW_RESPONSE_CAP = 4_000;

export interface RecordedCase {
  caseId: string;
  stepId: string;
  trajectoryId: string;
  corpusSplit: CorpusSplit;
  task: string;
  system?: string;
  messages: readonly JsonValue[];
  temperature?: number;
  contextTokens: number;
  maxOutputTokens: number;
  tools?: JsonValue;
  toolChoice?: JsonValue;
  responseFormat?: JsonValue;
  headers?: Readonly<Record<string, string>>;
  referenceOutput: JsonValue;
}

// Every ranked judge is retired: the replay stops before more candidate calls.
export class NoUsableJudgeError extends Error {
  readonly retired: readonly {
    readonly judgeModel: string;
    readonly cause: string;
  }[];

  constructor(
    retired: readonly { readonly judgeModel: string; readonly cause: string }[],
  ) {
    super(
      `No judge is usable: ${retired
        .map(({ judgeModel, cause }) => `${judgeModel} (${cause})`)
        .join(", ")}.`,
    );
    this.name = "NoUsableJudgeError";
    this.retired = retired;
  }
}

export interface ReplayModeAInput {
  steps: readonly ReplayStep[];
  cases: readonly RecordedCase[];
  candidates: readonly StepShortlist[];
  provider: ProviderClient;
  judge?: {
    chat: JudgeChat;
    rankedModels: readonly {
      judgeModel: string;
      supportsStructuredOutput: boolean;
      pricing: ModelPricing;
      maxOutputTokens: number;
      // The sides of the comparison this judge shares a vendor with, allowed
      // by the user; absent for a judge from another vendor.
      sameVendorJudge?: readonly ("candidate" | "recorded")[];
    }[];
    warning?: (code: string, message: string) => void;
    providerId?: string;
  };
  // The JSON Schema check for the validity of a tool or JSON case's answer.
  // Required when such cases are judged.
  validate?: SchemaCheck;
  store: Store;
  budget: Budget;
  concurrency: number;
  // Reasoning room above each case's output limit; DEFAULT_REASONING_OUTPUT_TOKENS when
  // left out.
  reasoningOutputTokens?: number;
  // Called once per cell when it is done, made now or already stored.
  onCell?: () => void;
  // Called once per cell whose grade needs no judge call: graded before, no
  // answer, an invalid answer, or one identical to the accepted answer.
  onJudgeNotNeeded?: () => void;
}

type SchemaCheck = Parameters<typeof validateNextMove>[0]["validate"];

interface BlockedCellBase {
  stepId: string;
  caseId: string;
  candidateId: string;
  message: string;
}

export type BlockedCell =
  | (BlockedCellBase & { kind: "budget" })
  | (BlockedCellBase & { kind: "rate-limit"; observedCeiling: number });

export interface ReplayModeAResult {
  completed: number;
  skipped: number;
  blocked: BlockedCell[];
  substituted: SubstitutedResponse[];
  // Answers that ended at the output limit with nothing in them: the limit was used up
  // by reasoning. Each is recorded as no answer.
  outputLimitUsedUp: {
    stepId: string;
    caseId: string;
    candidateId: string;
  }[];
}

// Output tokens a candidate the list marks as reasoning gets on top of each case's
// limit, so its reasoning does not use up the room for the answer.
export const DEFAULT_REASONING_OUTPUT_TOKENS = 2_048;

// The output limit a candidate is sent and reserved for: the case's limit, plus the
// reasoning room for a reasoning candidate, within the candidate's own output ceiling.
export function replayOutputLimit(
  caseLimit: number,
  candidate: Pick<ModelCatalogEntry, "reasons" | "maxOutputTokens">,
  reasoningOutputTokens = DEFAULT_REASONING_OUTPUT_TOKENS,
): number {
  if (candidate.reasons !== true) return caseLimit;
  return Math.max(
    caseLimit,
    Math.min(
      caseLimit + reasoningOutputTokens,
      candidate.maxOutputTokens ?? Number.POSITIVE_INFINITY,
    ),
  );
}

interface ReplayCell {
  step: ReplayStep;
  recordedCase: RecordedCase;
  candidate: ModelCatalogEntry;
}

interface JudgeCell {
  readonly cell: ReplayCell;
  readonly executionId: string;
  readonly candidateOutput: JsonValue;
  readonly recordAttempt: (
    attempt: ProviderAttempt,
    logicalCallId?: ReturnType<typeof randomUUID>,
    providerId?: string,
  ) => Promise<void>;
}

export function replayCorrelationKey(
  evidenceQuestionId: string,
  caseId: string,
  candidateId: string,
): string {
  return JSON.stringify([evidenceQuestionId, caseId, candidateId]);
}

export async function writeReplayFact(
  store: Store,
  projectId: string,
  factId: string,
  value: unknown,
): Promise<Fact> {
  const fact = factSchema.parse(value);
  await store.putImmutable(
    factKey(projectId, factId),
    Buffer.from(JSON.stringify(fact), "utf8"),
  );
  return fact;
}

async function replayFactState(
  store: Store,
  projectId: string,
  runId?: string,
): Promise<{
  readonly completed: Set<string>;
  readonly unusableJudges: Set<string>;
  readonly unassessed: Map<
    string,
    { executionId: string; candidateOutput: JsonValue }
  >;
}> {
  const ledger = await readLedger(store, projectId);
  const completed = new Set<string>();
  const unusableJudges = new Set<string>();
  const executions: readonly Execution[] = ledger.executions;
  const assessed = new Set(
    ledger.assessments.map(({ executionId }) => executionId),
  );
  for (const execution of executions) {
    completed.add(
      replayCorrelationKey(
        execution.evidenceQuestionId,
        execution.caseId,
        execution.candidateId,
      ),
    );
  }
  for (const spend of ledger.spendEvents) {
    if (
      spend.actor === "judge" &&
      typeof spend.reconcilableTo === "object" &&
      spend.reconcilableTo !== null &&
      !Array.isArray(spend.reconcilableTo) &&
      spend.reconcilableTo.judgeStatus === "unusable" &&
      typeof spend.reconcilableTo.judgeModel === "string" &&
      // A retirement holds for the run that made it only, whatever caused it.
      spend.reconcilableTo.runId === runId
    ) {
      unusableJudges.add(
        JSON.stringify([spend.provider, spend.reconcilableTo.judgeModel]),
      );
    }
  }
  const unassessed = new Map<
    string,
    { executionId: string; candidateOutput: JsonValue }
  >();
  for (const execution of executions) {
    if (
      execution.attribution === "ok" &&
      execution.terminalOutcome === "success" &&
      (typeof execution.finalOutput === "string" ||
        storedToolMove(execution.finalOutput) !== undefined) &&
      !assessed.has(execution.executionId)
    ) {
      unassessed.set(
        replayCorrelationKey(
          execution.evidenceQuestionId,
          execution.caseId,
          execution.candidateId,
        ),
        {
          executionId: execution.executionId,
          candidateOutput: execution.finalOutput,
        },
      );
    }
  }
  return { completed, unusableJudges, unassessed };
}

// What a replay of the stored evidence would reuse, keyed by replayCorrelationKey: the
// cells the driver skips, those of them still to be graded, and those whose preference
// was already asked. An estimate leaves these calls out.
export interface StoredReplayWork {
  readonly executed: ReadonlySet<string>;
  readonly ungraded: ReadonlySet<string>;
  readonly preferenceAsked: ReadonlySet<string>;
}

export async function storedReplayWork(
  store: Store,
  projectId: string,
): Promise<StoredReplayWork> {
  const state = await replayFactState(store, projectId);
  const ledger = await readLedger(store, projectId);
  const asked = askedPreferences(ledger);
  return {
    executed: state.completed,
    ungraded: new Set(state.unassessed.keys()),
    preferenceAsked: new Set(
      ledger.executions
        .filter(({ executionId }) => asked.has(executionId))
        .map((execution) =>
          replayCorrelationKey(
            execution.evidenceQuestionId,
            execution.caseId,
            execution.candidateId,
          ),
        ),
    ),
  };
}

function askedPreferences(
  ledger: Awaited<ReturnType<typeof readLedger>>,
): Set<string> {
  return new Set(
    ledger.preferences
      .filter(
        ({ rubricVersion }) => rubricVersion === PREFERENCE_RUBRIC_VERSION,
      )
      .map(({ executionId }) => executionId),
  );
}

export async function terminalReplayCells(
  store: Store,
  projectId: string,
): Promise<Set<string>> {
  return (await replayFactState(store, projectId)).completed;
}

function cellsFor(input: ReplayModeAInput): ReplayCell[] {
  const casesByStep = new Map<string, RecordedCase[]>();
  for (const recordedCase of input.cases) {
    const cases = casesByStep.get(recordedCase.stepId) ?? [];
    cases.push(recordedCase);
    casesByStep.set(recordedCase.stepId, cases);
  }
  const candidatesByStep = new Map(
    input.candidates.map((assignment) => [
      assignment.stepId,
      assignment.candidates,
    ]),
  );
  const cells: ReplayCell[] = [];
  for (const step of input.steps) {
    for (const candidate of candidatesByStep.get(step.stepId) ?? []) {
      for (const recordedCase of casesByStep.get(step.stepId) ?? []) {
        if (recordedCase.corpusSplit !== step.corpusSplit) continue;
        cells.push({ step, recordedCase, candidate });
      }
    }
  }
  return cells;
}

export function toWireMessages(
  messages: readonly JsonValue[],
  system?: string,
): TextChatMessage[] {
  const wire = messages.map((message, index): TextChatMessage => {
    if (
      typeof message !== "object" ||
      message === null ||
      Array.isArray(message)
    ) {
      throw new Error(`Recorded message ${index + 1} must be an object`);
    }
    const role = message.role;
    if (
      role !== "system" &&
      role !== "developer" &&
      role !== "user" &&
      role !== "assistant" &&
      role !== "tool"
    ) {
      throw new Error(`Recorded message ${index + 1}.role is unsupported`);
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      throw new Error(
        `Recorded message ${index + 1} carries tool calls, which replay sends only with tool definitions or a response schema`,
      );
    }
    const content = (() => {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.parts)) {
        throw new Error(
          `Recorded message ${index + 1} must have string content or text parts`,
        );
      }
      return message.parts
        .map((part, partIndex) => {
          const type = jsonObjectOf(part)?.type;
          if (type === "tool_call" || type === "tool_call_response") {
            throw new Error(
              `Recorded message ${index + 1} carries ${type === "tool_call" ? "tool calls" : "a tool result"}, which replay sends only with tool definitions or a response schema`,
            );
          }
          if (
            typeof part !== "object" ||
            part === null ||
            Array.isArray(part) ||
            part.type !== "text" ||
            typeof part.content !== "string"
          ) {
            throw new Error(
              `Recorded message ${index + 1}.parts[${partIndex}] must be a text part`,
            );
          }
          return part.content;
        })
        .join("\n");
    })();
    if (role !== "tool") return { role, content };
    if (typeof message.tool_call_id !== "string") {
      throw new Error(
        `Recorded message ${index + 1}.tool_call_id must be a string`,
      );
    }
    return { role, content, tool_call_id: message.tool_call_id };
  });
  return system === undefined
    ? wire
    : [{ role: "system", content: system }, ...wire];
}

interface RecordedToolMessage {
  readonly number: number;
  readonly role: "system" | "developer" | "user" | "assistant" | "tool";
  readonly text: string;
  readonly hasText: boolean;
  readonly calls: readonly {
    id: string | undefined;
    name: string;
    arguments: string;
  }[];
  readonly results: readonly { id: string | undefined; content: string }[];
}

function jsonObjectOf(value: JsonValue | undefined) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;
}

function recordedCallId(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Arguments go out as the JSON text the provider expects. Text that does not parse as an
// object (a redacted trace can hold such text) cannot be sent.
function recordedArguments(value: JsonValue | undefined, number: number) {
  if (jsonObjectOf(value) !== undefined) return JSON.stringify(value);
  if (typeof value === "string") {
    try {
      if (jsonObjectOf(JSON.parse(value) as JsonValue) !== undefined) {
        return value;
      }
    } catch {
      // Not JSON: refused below.
    }
  }
  throw new Error(
    `Recorded message ${number}: tool call arguments are not valid JSON`,
  );
}

function readToolMessage(
  message: JsonValue,
  number: number,
): RecordedToolMessage | undefined {
  const entry = jsonObjectOf(message);
  if (entry === undefined) {
    throw new Error(`Recorded message ${number} must be an object`);
  }
  // Some readers keep the offered tool definitions as an entry with no role.
  if (
    entry.role === undefined &&
    (entry.tools !== undefined || entry.tool_definitions !== undefined)
  ) {
    return undefined;
  }
  const role = entry.role;
  if (
    role !== "system" &&
    role !== "developer" &&
    role !== "user" &&
    role !== "assistant" &&
    role !== "tool"
  ) {
    throw new Error(`Recorded message ${number}.role is unsupported`);
  }
  const unknownShape = (what: string) =>
    new Error(
      `Recorded message ${number} has a shape replay does not know (${what})`,
    );
  if (entry.function_call !== undefined && entry.function_call !== null) {
    throw unknownShape("function_call");
  }
  if (Object.keys(entry).some((key) => key.startsWith("tool_calls."))) {
    throw unknownShape("flattened tool call keys");
  }
  const calls: RecordedToolMessage["calls"][number][] = [];
  const results: RecordedToolMessage["results"][number][] = [];
  if (entry.tool_calls !== undefined && entry.tool_calls !== null) {
    if (!Array.isArray(entry.tool_calls)) throw unknownShape("tool_calls");
    for (const call of entry.tool_calls) {
      const fn = jsonObjectOf(jsonObjectOf(call)?.function);
      if (typeof fn?.name !== "string" || fn.name.length === 0) {
        throw unknownShape("tool_calls");
      }
      calls.push({
        id: recordedCallId(jsonObjectOf(call)!.id),
        name: fn.name,
        arguments: recordedArguments(fn.arguments, number),
      });
    }
  }
  const texts: string[] = [];
  if (typeof entry.content === "string") {
    texts.push(entry.content);
  } else if (entry.content !== undefined && entry.content !== null) {
    throw unknownShape("content");
  } else if (Array.isArray(entry.parts)) {
    for (const [partIndex, value] of entry.parts.entries()) {
      const part = jsonObjectOf(value);
      if (part?.type === "text" && typeof part.content === "string") {
        texts.push(part.content);
      } else if (part?.type === "reasoning") {
        // The model's reasoning is not part of the conversation it is sent.
      } else if (part?.type === "tool_call") {
        if (typeof part.name !== "string" || part.name.length === 0) {
          throw unknownShape("tool_call part");
        }
        calls.push({
          id: recordedCallId(part.id),
          name: part.name,
          arguments: recordedArguments(part.arguments, number),
        });
      } else if (part?.type === "tool_call_response") {
        const response =
          part.response !== undefined ? part.response : part.result;
        if (response === undefined) {
          throw unknownShape("tool result without a response");
        }
        results.push({
          id: recordedCallId(part.id),
          content:
            typeof response === "string" ? response : JSON.stringify(response),
        });
      } else {
        throw new Error(
          `Recorded message ${number}.parts[${partIndex}] is neither text, reasoning nor a tool part`,
        );
      }
    }
  } else if (calls.length === 0) {
    throw new Error(
      `Recorded message ${number} must have string content or text parts`,
    );
  }
  if (calls.length > 0 && role !== "assistant") {
    throw unknownShape("tool call outside an assistant message");
  }
  if (results.length > 0 && role !== "tool") {
    throw unknownShape("tool result outside a tool message");
  }
  if (role === "tool" && results.length > 0 && texts.length > 0) {
    throw unknownShape("text beside tool results");
  }
  if (role === "tool" && results.length === 0) {
    if (typeof entry.tool_call_id !== "string") {
      throw new Error(
        `Recorded message ${number}.tool_call_id must be a string`,
      );
    }
    results.push({
      id: recordedCallId(entry.tool_call_id),
      content: texts.join("\n"),
    });
  }
  return {
    number,
    role,
    text: texts.join("\n"),
    hasText: texts.length > 0,
    calls,
    results,
  };
}

// Tool and JSON cases send the conversation up to the step with its earlier tool calls and
// tool results, in the OpenAI Chat Completions shape. Such a provider refuses a tool message
// that does not answer the assistant message right before it, and an assistant tool call left
// without a result, so those conversations are refused here instead.
export function toToolWireMessages(
  messages: readonly JsonValue[],
  system?: string,
): ChatMessage[] {
  const recorded = messages.flatMap((message, index) => {
    const read = readToolMessage(message, index + 1);
    return read === undefined ? [] : [read];
  });
  const recordedIds = new Set(
    recorded.flatMap(({ calls, results }) =>
      [...calls, ...results].flatMap(({ id }) =>
        id === undefined ? [] : [id],
      ),
    ),
  );
  const earlierCallIds = new Set<string>();
  let open:
    | {
        number: number;
        calls: { id: string; recorded: boolean; answered: boolean }[];
      }
    | undefined;
  const closeOpenCalls = () => {
    if (open?.calls.some(({ answered }) => !answered)) {
      throw new Error(
        `Recorded message ${open.number} has a tool call with no result after it`,
      );
    }
    open = undefined;
  };
  const wire: ChatMessage[] = [];
  for (const message of recorded) {
    if (message.role === "tool") {
      for (const result of message.results) {
        const matching = (open?.calls ?? []).filter(
          (call) =>
            result.id === undefined || (call.recorded && call.id === result.id),
        );
        const call = matching.find(({ answered }) => !answered);
        if (call === undefined) {
          throw new Error(
            matching.length > 0
              ? `Recorded message ${message.number} has a second result for a tool call`
              : result.id !== undefined && earlierCallIds.has(result.id)
                ? `Recorded message ${message.number} has a tool result that does not directly follow its call`
                : `Recorded message ${message.number} has a tool result whose call is not in an earlier assistant message`,
          );
        }
        call.answered = true;
        wire.push({
          role: "tool",
          content: result.content,
          tool_call_id: call.id,
        });
      }
      continue;
    }
    closeOpenCalls();
    if (message.calls.length === 0) {
      wire.push({ role: message.role, content: message.text });
      continue;
    }
    const calls = message.calls.map((call, callIndex) => {
      let id = call.id ?? `call_${message.number}_${callIndex + 1}`;
      while (call.id === undefined && recordedIds.has(id)) id += "_";
      if (call.id !== undefined) earlierCallIds.add(call.id);
      return { ...call, id, recorded: call.id !== undefined };
    });
    open = {
      number: message.number,
      calls: calls.map(({ id, recorded }) => ({
        id,
        recorded,
        answered: false,
      })),
    };
    wire.push({
      role: "assistant",
      content: message.hasText ? message.text : null,
      tool_calls: calls.map(({ id, name, arguments: args }) => ({
        id,
        type: "function",
        function: { name, arguments: args },
      })),
    });
  }
  closeOpenCalls();
  return system === undefined
    ? wire
    : [{ role: "system", content: system }, ...wire];
}

// The judge compares the candidate's text with the recorded answer's text. A
// recorded output that is one assistant message of text (alone, as a
// response's only choice, or as a one-item list) is shown as that text.
export function recordedAnswerText(output: JsonValue): string {
  if (typeof output === "string") return output;
  const objectOf = (value: JsonValue | undefined) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? value
      : undefined;
  const choices = objectOf(output)?.choices;
  const answer = Array.isArray(choices)
    ? choices.length === 1
      ? objectOf(choices[0])?.message
      : undefined
    : output;
  const message = objectOf(
    Array.isArray(answer) && answer.length === 1 ? answer[0] : answer,
  );
  if (
    message?.role === "assistant" &&
    !Object.entries(message).some(
      ([key, value]) =>
        (key === "function_call" && value !== null) ||
        key.startsWith("tool_calls."),
    )
  ) {
    try {
      return toWireMessages([message])[0]!.content;
    } catch {
      // Tool calls or parts other than text: the recorded JSON below.
    }
  }
  return JSON.stringify(output);
}

// The preference request shows the conversation as text only, so it is never
// asked on a tool case, nor on a case whose conversation is not text.
export function preferenceAskable(
  recordedCase: Pick<RecordedCase, "tools" | "messages" | "system">,
): boolean {
  if (recordedCase.tools !== undefined) return false;
  try {
    toWireMessages(recordedCase.messages, recordedCase.system);
    return true;
  } catch {
    return false;
  }
}

// The judge's task: the recorded task, and for a step whose input ends with
// tool results, the conversation since the last user message, so the judge
// can check the answer against what the tools returned. Every other step's
// task is unchanged.
export function judgeTask(recordedCase: {
  readonly task: string;
  readonly messages: readonly JsonValue[];
  readonly system?: string;
  readonly tools?: unknown;
  readonly responseFormat?: unknown;
}): string {
  if (
    recordedCase.tools === undefined &&
    recordedCase.responseFormat === undefined
  ) {
    return recordedCase.task;
  }
  const conversation = judgeConversation(
    toToolWireMessages(recordedCase.messages, recordedCase.system),
  );
  return conversation === undefined
    ? recordedCase.task
    : `${recordedCase.task}\n\n${conversation}`;
}

// A tool case (the step recorded tool definitions) or a JSON case (it recorded
// a response format). Every other case takes the text path unchanged.
function hasRequestExtras(recordedCase: RecordedCase): boolean {
  return (
    recordedCase.tools !== undefined ||
    recordedCase.responseFormat !== undefined
  );
}

// An answer with tool calls is stored with its text and its calls; any other
// answer is stored as its text, as a text case's always is.
function storedAnswer(response: ChatResponse): JsonValue {
  if (response.toolCalls === undefined) return response.content;
  const move = candidateNextMove(response);
  return {
    text: move.text,
    toolCalls: move.toolCalls.map((call) => ({
      name: call.name,
      arguments: call.arguments,
    })),
  };
}

// The stored answer with tool calls, read back exactly as storedAnswer writes it.
function storedToolMove(value: JsonValue): NextMove | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { text, toolCalls } = value;
  if (
    Object.keys(value).length !== 2 ||
    (typeof text !== "string" && text !== null) ||
    !Array.isArray(toolCalls)
  ) {
    return undefined;
  }
  const calls = toolCalls.map((call) =>
    typeof call === "object" &&
    call !== null &&
    !Array.isArray(call) &&
    typeof call.name === "string" &&
    call.arguments !== undefined
      ? { name: call.name, arguments: call.arguments }
      : undefined,
  );
  return calls.every((call) => call !== undefined)
    ? { text: text ?? null, toolCalls: calls }
    : undefined;
}

function storedMove(value: JsonValue): NextMove {
  return typeof value === "string"
    ? candidateNextMove({ content: value })
    : storedToolMove(value)!;
}

// What the judge compares. A text case passes exactly what it always has, and
// so does a tool case whose two answers are both text. A move with tool calls
// is rendered without call ids, and a JSON case's text answer as canonical JSON.
function judgedAnswers(
  recordedCase: RecordedCase,
  candidateOutput: JsonValue,
): { readonly reference: string; readonly candidate: string } {
  const recordedText = recordedAnswerText(recordedCase.referenceOutput);
  if (!hasRequestExtras(recordedCase)) {
    return { reference: recordedText, candidate: candidateOutput as string };
  }
  const shown = (move: NextMove | undefined, text: string) =>
    move !== undefined && move.toolCalls.length > 0
      ? renderNextMove(move)
      : recordedCase.responseFormat === undefined
        ? text
        : renderJsonAnswer(text);
  return {
    reference: shown(
      recordedNextMove(recordedCase.referenceOutput),
      recordedText,
    ),
    candidate:
      typeof candidateOutput === "string"
        ? shown(undefined, candidateOutput)
        : renderNextMove(storedMove(candidateOutput)),
  };
}

// Output that cannot be valid for the step: a tool it was not offered,
// arguments that break the tool's schema, or JSON that breaks the response
// schema. The check is skipped when the recorded answer fails it too, or
// cannot be read, so a schema the recorded model did not meet fails no one.
function invalidOutput(
  recordedCase: RecordedCase,
  candidateOutput: JsonValue,
  validate: SchemaCheck,
): { readonly reason: string; readonly detail: string } | undefined {
  if (!hasRequestExtras(recordedCase)) return undefined;
  const check = (move: NextMove) =>
    validateNextMove({
      move,
      tools: recordedCase.tools as unknown as
        readonly ToolDefinition[] | undefined,
      responseFormat: recordedCase.responseFormat as unknown as
        ResponseFormat | undefined,
      validate,
    });
  const recorded = recordedNextMove(recordedCase.referenceOutput);
  if (recorded === undefined || !check(recorded).valid) return undefined;
  const result = check(storedMove(candidateOutput));
  return result.valid ? undefined : result;
}

export async function replayModeA(
  input: ReplayModeAInput,
): Promise<ReplayModeAResult> {
  if (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  if (input.store !== input.budget.store) {
    throw new Error("Replay store must match the budget store");
  }
  const replayState = await replayFactState(
    input.store,
    input.budget.projectId,
    input.budget.runId,
  );
  const existing = replayState.completed;
  const cells = cellsFor(input);
  const outputLimit = (cell: ReplayCell) =>
    replayOutputLimit(
      cell.recordedCase.maxOutputTokens,
      cell.candidate,
      input.reasoningOutputTokens,
    );
  const result: ReplayModeAResult = {
    completed: 0,
    skipped: 0,
    blocked: [],
    substituted: [],
    outputLimitUsedUp: [],
  };
  const activeRefunds = new Set<Promise<void>>();
  let nextCell = 0;
  let failure: unknown;
  const judges = input.judge?.rankedModels.slice(0, 4) ?? [];
  if (input.judge !== undefined && judges.length === 0) {
    throw new Error("At least one ranked judge model is required");
  }
  if (
    input.judge !== undefined &&
    input.validate === undefined &&
    input.cases.some(hasRequestExtras)
  ) {
    throw new Error("Judging tool or JSON cases requires a schema check");
  }
  const judgeProviderId = input.judge?.providerId ?? input.provider.providerId;
  const unusableJudges = replayState.unusableJudges;
  const firstUsableJudge = judges.findIndex(
    ({ judgeModel }) =>
      !unusableJudges.has(JSON.stringify([judgeProviderId, judgeModel])),
  );
  let activeJudgeIndex =
    firstUsableJudge === -1 ? judges.length : firstUsableJudge;
  // Why each ranked judge was retired, for the stop when none is left.
  const retiredBecause = new Map<string, string>(
    judges.flatMap(({ judgeModel }) =>
      unusableJudges.has(JSON.stringify([judgeProviderId, judgeModel]))
        ? [[judgeModel, "retired earlier in this run"] as const]
        : [],
    ),
  );
  // With no usable judge left, no more candidate calls are paid for: the
  // replay stops, and a rerun keeps every completed call.
  function stopWhenNoJudge(): boolean {
    if (input.judge === undefined || activeJudgeIndex < judges.length) {
      return false;
    }
    failure ??= new NoUsableJudgeError(
      judges.map(({ judgeModel }) => ({
        judgeModel,
        cause: retiredBecause.get(judgeModel) ?? "retired",
      })),
    );
    return true;
  }
  let consecutiveJudgeFailures = 0;
  let judgeStreakRateLimited = false;
  let judgeFailurePending: JudgeCell[] = [];
  const judgeQueue: JudgeCell[] = [];
  const judgeJobs = new Set<Promise<void>>();
  let judgeSwitchTrigger: {
    readonly job: JudgeCell;
    readonly substitution?: string;
    readonly rateLimited?: boolean;
  } | null = null;
  let judgeRetirement = new AbortController();

  async function completeWithAssessment(
    job: JudgeCell,
    judged: Awaited<ReturnType<typeof judgeExecution>>,
  ): Promise<void> {
    const assessmentId = mintAssessmentId();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      assessmentId,
      assessmentSchema.parse({
        assessmentId,
        executionId: job.executionId,
        evaluatorId: judged.evaluatorId,
        metricName: judged.metricName,
        score: judged.score,
        passed: judged.passed,
        rubricVersion: judged.rubricVersion,
        artifactRef: {
          evidence: judged.artifactRef,
          verdict: judged.verdict,
          justification: judged.justification,
          judgeModel: judged.judgeModel,
          judgeProvider: judgeProviderId,
          orderConsistent: judged.orderConsistent,
          ...sameVendorMarker(judged.judgeModel),
        },
      }),
    );
  }

  // Written only when the judge shares a vendor with the candidate or the
  // recorded model, so every other grade keeps its shape.
  function sameVendorMarker(judgeModel: string) {
    const sides = judges.find(
      (judge) => judge.judgeModel === judgeModel,
    )?.sameVendorJudge;
    return sides === undefined || sides.length === 0
      ? {}
      : { sameVendorJudge: [...sides] };
  }

  // Invalid output fails without a judge call, so it writes no judge spend.
  async function completeAsInvalid(
    job: JudgeCell,
    invalid: { readonly reason: string; readonly detail: string },
  ): Promise<void> {
    const assessmentId = mintAssessmentId();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      assessmentId,
      assessmentSchema.parse({
        assessmentId,
        executionId: job.executionId,
        evaluatorId: "next-move-validity",
        metricName: "replacement-quality",
        score: 0,
        passed: false,
        rubricVersion: "next-move-v1",
        artifactRef: {
          deterministic: true,
          outcome: "invalid_output",
          reason: invalid.reason,
          detail: invalid.detail,
        },
      }),
    );
  }

  // No judge call, so no judge spend and no order to disagree with.
  async function completeAsIdentical(job: JudgeCell): Promise<void> {
    const assessmentId = mintAssessmentId();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      assessmentId,
      assessmentSchema.parse({
        assessmentId,
        executionId: job.executionId,
        evaluatorId: "identical-answer",
        metricName: "replacement-quality",
        score: 1,
        passed: true,
        rubricVersion: "identical-answer-v1",
        artifactRef: { identicalAnswer: true, verdict: "equivalent" },
      }),
    );
  }

  // The validity check comes first; everything it does not fail goes to the
  // judge. It runs here rather than in the judge queue so that it never
  // depends on a usable judge.
  async function settle(job: JudgeCell): Promise<void> {
    const invalid = invalidOutput(
      job.cell.recordedCase,
      job.candidateOutput,
      input.validate!,
    );
    if (invalid !== undefined) {
      await completeAsInvalid(job, invalid);
      input.onJudgeNotNeeded?.();
      return;
    }
    // An answer the judge would be shown exactly as the accepted one counts
    // as equivalent without a judge call; its grade says it was not judged.
    // Two empty answers are not taken as the same answer: the judge sees them.
    const shown = judgedAnswers(job.cell.recordedCase, job.candidateOutput);
    if (shown.candidate.trim() !== "" && shown.reference === shown.candidate) {
      await completeAsIdentical(job);
      input.onJudgeNotNeeded?.();
      return;
    }
    judgeQueue.push(job);
    pumpJudges();
  }

  async function recordJudgeFailure(
    job: JudgeCell,
    judgeModel: string,
    judgeFailureKind: "response_malformed" | "provider_error",
    error: unknown,
  ): Promise<void> {
    const failureId = randomUUID();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      failureId,
      spendEventSchema.parse({
        actor: "judge",
        phase: job.cell.step.selectionStage ?? job.cell.step.corpusSplit,
        costUsd: 0,
        provider: judgeProviderId,
        reconcilableTo: {
          executionId: job.executionId,
          judgeModel,
          judgeFailureKind,
          errorDetail: {
            message: (error instanceof Error
              ? error.message
              : String(error)
            ).slice(0, 300),
            judgeModel,
          },
        },
      }),
    );
  }

  async function attemptJudge(
    job: JudgeCell,
    judge: (typeof judges)[number],
  ): Promise<
    | {
        readonly status: "success";
        readonly assessment: Awaited<ReturnType<typeof judgeExecution>>;
      }
    | { readonly status: "failure"; readonly rateLimited: boolean }
    | { readonly status: "blocked"; readonly message: string }
  > {
    const retirement = judgeRetirement.signal;
    let judgeInvocation = 0;
    let judgeFailureKind: "response_malformed" | "provider_error" =
      "response_malformed";
    let judgePersistenceFailure: unknown;
    try {
      const assessment = await judgeExecution({
        chat: async (request) => {
          let judgeResponse: JudgeChatResult | undefined;
          judgeInvocation += 1;
          const judgeLogicalCallId = randomUUID();
          const reservation = await reserveWhenFree(
            input.budget,
            {
              contextTokens: estimateInputTokens(request.messages),
              maxOutputTokens: judge.maxOutputTokens,
              pricing: judge.pricing,
              signal: retirement,
            },
            activeRefunds,
          );
          if (retirement.aborted) {
            await reservation.refund(0);
            throw retirement.reason;
          }
          let resolveRefund = (): void => undefined;
          const refundComplete = new Promise<void>((resolve) => {
            resolveRefund = resolve;
          });
          activeRefunds.add(refundComplete);
          try {
            judgeResponse = await input.judge!.chat(request);
            if (judgeResponse.substitution !== undefined) {
              const { kind, evidence } = judgeResponse.substitution;
              if (kind === "model") {
                judgeSwitchTrigger ??= { job, substitution: evidence };
                judgeRetirement.abort();
              }
              throw new ProviderResponseError(
                `Judge response was substituted (${kind}): ${evidence}`,
                { status: 200, bodyExcerpt: evidence },
              );
            }
            return judgeResponse;
          } catch (error) {
            if (error instanceof ProviderConfigurationError) throw error;
            judgeFailureKind = "provider_error";
            if (error instanceof ProviderResponseError) {
              try {
                await job.recordAttempt(
                  {
                    outcome: "provider_error",
                    content: "",
                    usage: { inputTokens: 0, outputTokens: 0 },
                    costUsd: 0,
                    costIsEstimate: true,
                    errorDetail: {
                      status: error.status,
                      bodyExcerpt: error.bodyExcerpt,
                    },
                  },
                  judgeLogicalCallId,
                  judgeProviderId,
                );
              } catch (persistenceError) {
                judgePersistenceFailure = persistenceError;
                throw persistenceError;
              }
            }
            throw error;
          } finally {
            const spendId = randomUUID();
            try {
              await writeReplayFact(
                input.store,
                input.budget.projectId,
                spendId,
                spendEventSchema.parse({
                  actor: "judge",
                  phase:
                    job.cell.step.selectionStage ?? job.cell.step.corpusSplit,
                  costUsd: judgeResponse?.costUsd ?? 0,
                  provider: judgeProviderId,
                  reconcilableTo: {
                    executionId: job.executionId,
                    judgeModel: judge.judgeModel,
                    invocation: judgeInvocation,
                    costUnavailable: judgeResponse === undefined,
                    costIsEstimate: judgeResponse?.costIsEstimate ?? true,
                    usage: judgeResponse?.usage ?? null,
                  },
                }),
              );
              await reservation.refund(judgeResponse?.costUsd ?? 0);
            } catch (persistenceError) {
              judgePersistenceFailure = persistenceError;
              throw persistenceError;
            } finally {
              activeRefunds.delete(refundComplete);
              resolveRefund();
            }
          }
        },
        judgeModel: judge.judgeModel,
        supportsStructuredOutput: judge.supportsStructuredOutput,
        task: judgeTask(job.cell.recordedCase),
        ...judgedAnswers(job.cell.recordedCase, job.candidateOutput),
      });
      return { status: "success", assessment };
    } catch (error) {
      if (
        error instanceof ProviderConfigurationError ||
        isUsageLimit(error) ||
        judgePersistenceFailure !== undefined
      ) {
        throw error;
      }
      if (error instanceof BudgetRefusalError) {
        return { status: "blocked", message: error.message };
      }
      if (retirement.aborted && error === retirement.reason) {
        return { status: "failure", rateLimited: false };
      }
      await recordJudgeFailure(job, judge.judgeModel, judgeFailureKind, error);
      input.judge!.warning?.(
        "judge_call_failed",
        `Judge ${judge.judgeModel} failed a call: ${(error instanceof Error
          ? error.message
          : String(error)
        )
          .split("\n")[0]!
          .slice(0, 200)}`,
      );
      return {
        status: "failure",
        rateLimited:
          error instanceof BlockedError && error.kind === "rate-limit",
      };
    }
  }

  async function recordUnusableJudge(
    judge: (typeof judges)[number],
    nextJudge: (typeof judges)[number] | undefined,
    trigger: JudgeCell,
    consecutiveAssessments: number,
    substitution: string | undefined,
    rateLimited: boolean,
  ): Promise<void> {
    const cause =
      substitution !== undefined
        ? `: it answered as another model (${substitution})`
        : rateLimited
          ? " after three rate-limited calls"
          : " after three consecutive terminal failures";
    input.judge!.warning?.(
      "judge_unusable",
      nextJudge === undefined
        ? `Judge ${judge.judgeModel} is unusable${cause}; no eligible fallback judge remains.`
        : `Judge ${judge.judgeModel} is unusable${cause}; switching to ${nextJudge.judgeModel}.`,
    );
    const noteId = randomUUID();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      noteId,
      spendEventSchema.parse({
        actor: "judge",
        phase:
          trigger.cell.step.selectionStage ?? trigger.cell.step.corpusSplit,
        costUsd: 0,
        provider: judgeProviderId,
        reconcilableTo: {
          judgeModel: judge.judgeModel,
          judgeStatus: "unusable",
          ...(substitution === undefined
            ? rateLimited
              ? {
                  note: "rate_limited",
                  runId: input.budget.runId,
                  consecutiveAssessments,
                }
              : {
                  note: "three_consecutive_terminal_failures",
                  runId: input.budget.runId,
                  consecutiveAssessments,
                }
            : {
                note: "model_substituted",
                runId: input.budget.runId,
                substitution,
              }),
        },
      }),
    );
  }

  async function processJudgeCell(job: JudgeCell): Promise<void> {
    const judge = judges[activeJudgeIndex];
    if (judge === undefined) return;
    let outcome = await attemptJudge(job, judge);
    // A failure that is not a rate limit is asked once more of the same judge
    // before it counts toward retiring it.
    if (
      outcome.status === "failure" &&
      !outcome.rateLimited &&
      judgeSwitchTrigger === null &&
      judges[activeJudgeIndex] === judge
    ) {
      outcome = await attemptJudge(job, judge);
    }
    if (outcome.status === "success") {
      if (judgeSwitchTrigger === null) {
        judgeFailurePending = [];
        consecutiveJudgeFailures = 0;
        judgeStreakRateLimited = false;
      }
      await completeWithAssessment(job, outcome.assessment);
      return;
    }
    if (outcome.status === "blocked") {
      result.blocked.push({
        stepId: job.cell.step.stepId,
        caseId: job.cell.recordedCase.caseId,
        candidateId: job.cell.candidate.id,
        kind: "budget",
        message: outcome.message,
      });
      return;
    }
    judgeFailurePending.push(job);
    if (judgeSwitchTrigger !== null) return;
    consecutiveJudgeFailures += 1;
    if (outcome.rateLimited) judgeStreakRateLimited = true;
    if (consecutiveJudgeFailures >= 3)
      judgeSwitchTrigger = { job, rateLimited: judgeStreakRateLimited };
  }

  function startJudgeJob(work: () => Promise<void>): void {
    const job: Promise<void> = work()
      .catch((error: unknown) => {
        failure ??= error;
      })
      .then(() => {
        judgeJobs.delete(job);
        pumpJudges();
      });
    judgeJobs.add(job);
  }

  function pumpJudges(): void {
    if (failure !== undefined) return;
    if (judgeSwitchTrigger !== null) {
      if (judgeJobs.size > 0) return;
      const {
        job: trigger,
        substitution,
        rateLimited = false,
      } = judgeSwitchTrigger;
      const judge = judges[activeJudgeIndex]!;
      const nextJudge = judges[activeJudgeIndex + 1];
      const consecutiveAssessments = consecutiveJudgeFailures;
      retiredBecause.set(
        judge.judgeModel,
        substitution !== undefined
          ? "answered as another model"
          : rateLimited
            ? "rate limited"
            : "three failed calls",
      );
      judgeSwitchTrigger = null;
      activeJudgeIndex += 1;
      judgeRetirement = new AbortController();
      judgeQueue.unshift(...judgeFailurePending);
      judgeFailurePending = [];
      consecutiveJudgeFailures = 0;
      judgeStreakRateLimited = false;
      startJudgeJob(() =>
        recordUnusableJudge(
          judge,
          nextJudge,
          trigger,
          consecutiveAssessments,
          substitution,
          rateLimited,
        ),
      );
      stopWhenNoJudge();
      return;
    }
    while (judgeJobs.size < JUDGE_CONCURRENCY) {
      const job = judgeQueue.shift();
      if (job === undefined) return;
      startJudgeJob(() => processJudgeCell(job));
    }
  }

  function attemptRecorder(cell: ReplayCell, executionId: string) {
    const logicalCallId = randomUUID();
    let actualCostUsd = 0;
    async function recordAttempt(
      attempt: ProviderAttempt,
      attemptLogicalCallId = logicalCallId,
      providerId = input.provider.providerId,
    ): Promise<void> {
      actualCostUsd += attempt.costUsd;
      const attemptId = mintAttemptId();
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        attemptId,
        requestAttemptSchema.parse({
          attemptId,
          logicalCallId: attemptLogicalCallId,
          executionId,
          streamOutcome: attempt.outcome,
          usage: attempt.usage,
          costUsd: attempt.costUsd,
          costIsEstimate: attempt.costIsEstimate,
          ...(attempt.errorDetail === undefined
            ? {}
            : { errorDetail: attempt.errorDetail }),
          ...(attempt.providerResponseId === undefined
            ? {}
            : { providerResponseId: attempt.providerResponseId }),
          ...(attempt.finishReason === undefined
            ? {}
            : { finishReason: attempt.finishReason }),
          ...(attempt.latencyMs === undefined
            ? {}
            : { latencyMs: attempt.latencyMs }),
          ...(attempt.servedModel === undefined
            ? {}
            : { servedModel: attempt.servedModel }),
          ...(attempt.substitution === undefined
            ? {}
            : { substitution: attempt.substitution }),
        }),
      );
      const spendId = randomUUID();
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        spendId,
        spendEventSchema.parse({
          actor: "replay-driver",
          phase: cell.step.selectionStage ?? cell.step.corpusSplit,
          costUsd: attempt.costUsd,
          provider: providerId,
          reconcilableTo: {
            attemptId,
            logicalCallId: attemptLogicalCallId,
            executionId,
            candidateId: cell.candidate.id,
            costIsEstimate: attempt.costIsEstimate,
          },
        }),
      );
    }
    return { recordAttempt, actualCost: () => actualCostUsd };
  }

  async function runCell(cell: ReplayCell): Promise<void> {
    const key = replayCorrelationKey(
      cell.step.evidenceQuestionId,
      cell.recordedCase.caseId,
      cell.candidate.id,
    );
    if (existing.has(key)) {
      result.skipped += 1;
      const pending = replayState.unassessed.get(key);
      if (pending === undefined && input.judge !== undefined) {
        input.onJudgeNotNeeded?.();
      }
      if (pending !== undefined && input.judge !== undefined) {
        if (stopWhenNoJudge()) return;
        await settle({
          cell,
          executionId: pending.executionId,
          candidateOutput: pending.candidateOutput,
          recordAttempt: attemptRecorder(cell, pending.executionId)
            .recordAttempt,
        });
      }
      return;
    }

    if (cell.candidate.pricing === null) {
      throw new ProviderConfigurationError(
        `Candidate has no pricing: ${cell.candidate.id}`,
      );
    }
    if (stopWhenNoJudge()) return;
    let reservation: BudgetReservation;
    try {
      reservation = await reserveWhenFree(
        input.budget,
        {
          contextTokens: cell.recordedCase.contextTokens,
          maxOutputTokens: outputLimit(cell),
          pricing: cell.candidate.pricing,
        },
        activeRefunds,
      );
    } catch (error) {
      if (error instanceof BudgetRefusalError) {
        result.blocked.push({
          stepId: cell.step.stepId,
          caseId: cell.recordedCase.caseId,
          candidateId: cell.candidate.id,
          kind: "budget",
          message: error.message,
        });
        return;
      }
      throw error;
    }

    let resolveRefund = (): void => undefined;
    const refundComplete = new Promise<void>((resolve) => {
      resolveRefund = resolve;
    });
    activeRefunds.add(refundComplete);
    let heartbeatFailure: unknown;
    let heartbeatWork: Promise<void> = Promise.resolve();
    const heartbeatTimer = setInterval(() => {
      heartbeatWork = heartbeatWork
        .then(() => reservation.heartbeat())
        .catch((error: unknown) => {
          heartbeatFailure ??= error;
        });
    }, BUDGET_HEARTBEAT_INTERVAL_MS);

    const executionId = mintExecutionId();
    const recorder = attemptRecorder(cell, executionId);
    const extras = hasRequestExtras(cell.recordedCase);
    try {
      let response;
      try {
        response = await input.provider.chat({
          model: cell.candidate.id,
          messages: (extras ? toToolWireMessages : toWireMessages)(
            cell.recordedCase.messages,
            cell.recordedCase.system,
          ),
          temperature: cell.recordedCase.temperature,
          maxOutputTokens: outputLimit(cell),
          estimatedInputTokens: cell.recordedCase.contextTokens,
          tools: cell.recordedCase.tools,
          toolChoice: cell.recordedCase.toolChoice,
          responseFormat: cell.recordedCase.responseFormat,
          headers: cell.recordedCase.headers,
          onAttempt: recorder.recordAttempt,
        });
      } catch (error) {
        if (error instanceof ProviderConfigurationError) throw error;
        if (error instanceof BlockedError) {
          if (error.kind !== "rate-limit" || error.observedCeiling === null) {
            throw error;
          }
          result.blocked.push({
            stepId: cell.step.stepId,
            caseId: cell.recordedCase.caseId,
            candidateId: cell.candidate.id,
            kind: error.kind,
            message: error.message,
            observedCeiling: error.observedCeiling,
          });
          return;
        }
        if (error instanceof ProviderRequestError) {
          await writeReplayFact(
            input.store,
            input.budget.projectId,
            executionId,
            executionSchema.parse({
              executionId,
              evidenceQuestionId: cell.step.evidenceQuestionId,
              caseId: cell.recordedCase.caseId,
              stepId: cell.step.stepId,
              candidateId: cell.candidate.id,
              trajectoryId: cell.recordedCase.trajectoryId,
              corpusSplit: cell.recordedCase.corpusSplit,
              selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
              terminalOutcome: "failure",
              finalOutput: null,
              attribution: "lost",
            }),
          );
          result.completed += 1;
          return;
        }
        throw error;
      }
      if (heartbeatFailure !== undefined) throw heartbeatFailure;

      const { substitution } = response;
      if (substitution !== undefined) {
        await writeReplayFact(
          input.store,
          input.budget.projectId,
          executionId,
          executionSchema.parse({
            executionId,
            evidenceQuestionId: cell.step.evidenceQuestionId,
            caseId: cell.recordedCase.caseId,
            stepId: cell.step.stepId,
            candidateId: cell.candidate.id,
            trajectoryId: cell.recordedCase.trajectoryId,
            corpusSplit: cell.recordedCase.corpusSplit,
            selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
            terminalOutcome: "abstain",
            finalOutput: extras ? storedAnswer(response) : response.content,
            attribution: "substituted",
          }),
        );
        result.substituted.push({
          candidateId: cell.candidate.id,
          substitution,
        });
        result.completed += 1;
        return;
      }
      // An answer that ended at the output limit with nothing in it is no answer: the
      // limit was used up by reasoning. It is not judged or sent to an evaluator.
      const usedUp =
        response.finishReason === "length" &&
        response.content.trim().length === 0 &&
        response.toolCalls === undefined;
      if (usedUp) {
        result.outputLimitUsedUp.push({
          stepId: cell.step.stepId,
          caseId: cell.recordedCase.caseId,
          candidateId: cell.candidate.id,
        });
      }
      // A tool or JSON answer cut off at the output limit is no answer: its
      // arguments or object are incomplete, so it is not judged.
      const silentFailure =
        usedUp ||
        (extras && response.finishReason === "length") ||
        (response.content.trim().length === 0 &&
          response.toolCalls === undefined &&
          response.usage.outputTokens === 0);
      const finalOutput = extras ? storedAnswer(response) : response.content;
      const execution = executionSchema.parse({
        executionId,
        evidenceQuestionId: cell.step.evidenceQuestionId,
        caseId: cell.recordedCase.caseId,
        stepId: cell.step.stepId,
        candidateId: cell.candidate.id,
        trajectoryId: cell.recordedCase.trajectoryId,
        corpusSplit: cell.recordedCase.corpusSplit,
        selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
        terminalOutcome: silentFailure ? "failure" : "success",
        finalOutput,
        attribution: silentFailure ? "silent-failure" : "ok",
      });
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        executionId,
        execution,
      );
      result.completed += 1;
      if (input.judge === undefined) return;
      if (silentFailure) {
        input.onJudgeNotNeeded?.();
        return;
      }
      await settle({
        cell,
        executionId,
        candidateOutput: finalOutput,
        recordAttempt: recorder.recordAttempt,
      });
    } finally {
      try {
        clearInterval(heartbeatTimer);
        await heartbeatWork;
        await reservation.refund(recorder.actualCost());
      } finally {
        activeRefunds.delete(refundComplete);
        resolveRefund();
      }
    }
  }

  async function worker(): Promise<void> {
    while (failure === undefined) {
      const index = nextCell;
      nextCell += 1;
      const cell = cells[index];
      if (cell === undefined) return;
      try {
        await runCell(cell);
        input.onCell?.();
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(input.concurrency, Math.max(1, cells.length)) },
      () => worker(),
    ),
  );
  while (judgeJobs.size > 0) await Promise.all(judgeJobs);
  if (failure !== undefined) throw failure;
  return result;
}

export interface ReplayPreferencesInput {
  steps: readonly ReplayStep[];
  cases: readonly RecordedCase[];
  // One entry per family: its call sites and the candidates whose list price
  // is above the recorded model's at any of them.
  pricier: readonly {
    readonly stepIds: readonly string[];
    readonly candidateIds: readonly string[];
  }[];
  judge: Omit<NonNullable<ReplayModeAInput["judge"]>, "warning"> & {
    providerId: string;
  };
  store: Store;
  budget: Budget;
}

export interface ReplayPreferencesResult {
  completed: number;
  failed: number;
}

// The judge's preference between a pricier candidate's answer and the
// accepted one, asked only where the gate judge did not find them equivalent.
// It writes preference facts and judge spend only: nothing here feeds a
// verdict, a gate, judge failover or the blocked cells.
export async function replayPreferences(
  input: ReplayPreferencesInput,
): Promise<ReplayPreferencesResult> {
  if (input.store !== input.budget.store) {
    throw new Error("Replay store must match the budget store");
  }
  const ledger = await readLedger(input.store, input.budget.projectId);
  const { unusableJudges } = await replayFactState(
    input.store,
    input.budget.projectId,
    input.budget.runId,
  );
  const judgeProviderId = input.judge.providerId;
  const judges = input.judge.rankedModels
    .slice(0, 4)
    .filter(
      ({ judgeModel }) =>
        !unusableJudges.has(JSON.stringify([judgeProviderId, judgeModel])),
    );
  const evidenceQuestionByStep = new Map(
    input.steps.map(({ stepId, evidenceQuestionId }) => [
      stepId,
      evidenceQuestionId,
    ]),
  );
  const pricierByStep = new Map<string, Set<string>>();
  for (const { stepIds, candidateIds } of input.pricier) {
    for (const stepId of stepIds) {
      const candidates = pricierByStep.get(stepId) ?? new Set<string>();
      for (const candidateId of candidateIds) candidates.add(candidateId);
      pricierByStep.set(stepId, candidates);
    }
  }
  const casesByKey = new Map(
    input.cases.map((recordedCase) => [
      JSON.stringify([recordedCase.stepId, recordedCase.caseId]),
      recordedCase,
    ]),
  );
  const asked = askedPreferences(ledger);
  const gateByExecution = new Map(
    ledger.assessments
      .filter(
        ({ metricName, evaluatorIdentity }) =>
          metricName === "replacement-quality" &&
          evaluatorIdentity === undefined,
      )
      .map((assessment) => [assessment.executionId, assessment]),
  );
  const targets = ledger.executions
    .flatMap((execution) => {
      const gate = gateByExecution.get(execution.executionId);
      const recordedCase = casesByKey.get(
        JSON.stringify([execution.stepId, execution.caseId]),
      );
      if (
        (execution.selectionStage !== "shortlist" &&
          execution.selectionStage !== "holdout") ||
        evidenceQuestionByStep.get(execution.stepId) !==
          execution.evidenceQuestionId ||
        pricierByStep.get(execution.stepId)?.has(execution.candidateId) !==
          true ||
        execution.terminalOutcome !== "success" ||
        execution.attribution !== "ok" ||
        typeof execution.finalOutput !== "string" ||
        gate?.passed !== false ||
        asked.has(execution.executionId) ||
        recordedCase === undefined ||
        !preferenceAskable(recordedCase)
      ) {
        return [];
      }
      const artifact = gate.artifactRef;
      const gateJudge =
        typeof artifact === "object" &&
        artifact !== null &&
        !Array.isArray(artifact)
          ? artifact.judgeModel
          : undefined;
      // The judge that graded the gate when it is still usable, otherwise
      // the first usable judge of the same ranking.
      const judge =
        judges.find(({ judgeModel }) => judgeModel === gateJudge) ?? judges[0];
      if (judge === undefined) return [];
      return [
        {
          execution,
          candidateOutput: execution.finalOutput,
          recordedCase,
          judge,
        },
      ];
    })
    .sort((left, right) =>
      left.execution.executionId < right.execution.executionId ? -1 : 1,
    );

  const result: ReplayPreferencesResult = { completed: 0, failed: 0 };
  const activeRefunds = new Set<Promise<void>>();
  let failure: unknown;

  async function ask(target: (typeof targets)[number]): Promise<void> {
    const { execution, recordedCase, judge } = target;
    const phase = execution.selectionStage;
    const rawResponses: string[] = [];
    let invocation = 0;
    let judgeFailureKind: "response_malformed" | "provider_error" =
      "response_malformed";
    // judgePreference reports only the first rejected order, so an error
    // that must stop the run is kept here in case the other order hid it.
    let fatal: unknown;
    let preference: Awaited<ReturnType<typeof judgePreference>>;
    try {
      preference = await judgePreference({
        chat: async (request) => {
          // Counted before any await: judgePreference sends the
          // accepted-first order first, so the index names the order.
          invocation += 1;
          const callIndex = invocation;
          let judgeResponse: JudgeChatResult | undefined;
          let reservation: BudgetReservation;
          try {
            reservation = await reserveWhenFree(
              input.budget,
              {
                contextTokens: estimateInputTokens(request.messages),
                maxOutputTokens: judge.maxOutputTokens,
                pricing: judge.pricing,
              },
              activeRefunds,
            );
          } catch (error) {
            fatal ??= error;
            throw error;
          }
          let resolveRefund = (): void => undefined;
          const refundComplete = new Promise<void>((resolve) => {
            resolveRefund = resolve;
          });
          activeRefunds.add(refundComplete);
          try {
            judgeResponse = await input.judge.chat(request);
            rawResponses[callIndex - 1] = judgeResponse.content.slice(
              0,
              PREFERENCE_RAW_RESPONSE_CAP,
            );
            if (judgeResponse.substitution !== undefined) {
              const { kind, evidence } = judgeResponse.substitution;
              throw new ProviderResponseError(
                `Judge response was substituted (${kind}): ${evidence}`,
                { status: 200, bodyExcerpt: evidence },
              );
            }
            return judgeResponse;
          } catch (error) {
            if (
              error instanceof ProviderConfigurationError ||
              isUsageLimit(error)
            ) {
              fatal ??= error;
            }
            judgeFailureKind = "provider_error";
            throw error;
          } finally {
            try {
              await writeReplayFact(
                input.store,
                input.budget.projectId,
                randomUUID(),
                spendEventSchema.parse({
                  actor: "judge",
                  phase,
                  costUsd: judgeResponse?.costUsd ?? 0,
                  provider: judgeProviderId,
                  reconcilableTo: {
                    executionId: execution.executionId,
                    judgeModel: judge.judgeModel,
                    invocation: callIndex,
                    purpose: "preference",
                    costUnavailable: judgeResponse === undefined,
                    costIsEstimate: judgeResponse?.costIsEstimate ?? true,
                    usage: judgeResponse?.usage ?? null,
                  },
                }),
              );
              await reservation.refund(judgeResponse?.costUsd ?? 0);
            } catch (persistenceError) {
              fatal ??= persistenceError;
              throw persistenceError;
            } finally {
              activeRefunds.delete(refundComplete);
              resolveRefund();
            }
          }
        },
        judgeModel: judge.judgeModel,
        supportsStructuredOutput: judge.supportsStructuredOutput,
        request: toWireMessages(recordedCase.messages, recordedCase.system)
          .map(({ role, content }) => `${role}: ${content}`)
          .join("\n\n"),
        accepted: recordedAnswerText(recordedCase.referenceOutput),
        candidate: target.candidateOutput,
      });
    } catch (error) {
      if (fatal !== undefined) throw fatal;
      // A failed call writes no fact, so a rerun asks again. It never
      // retires a judge or counts toward judge failover.
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        randomUUID(),
        spendEventSchema.parse({
          actor: "judge",
          phase,
          costUsd: 0,
          provider: judgeProviderId,
          reconcilableTo: {
            executionId: execution.executionId,
            judgeModel: judge.judgeModel,
            purpose: "preference",
            judgeFailureKind,
            errorDetail: {
              message: (error instanceof Error
                ? error.message
                : String(error)
              ).slice(0, 300),
              judgeModel: judge.judgeModel,
            },
          },
        }),
      );
      result.failed += 1;
      return;
    }
    const preferenceId = randomUUID();
    await writeReplayFact(input.store, input.budget.projectId, preferenceId, {
      preferenceId,
      executionId: execution.executionId,
      judgeModel: preference.judgeModel,
      judgeProvider: judgeProviderId,
      rubricVersion: preference.rubricVersion,
      outcome: preference.outcome,
      artifactRef: {
        orders: preference.orders.map((order, index) => ({
          order: order.order,
          labels:
            order.order === "accepted_first"
              ? { "1": "accepted", "2": "candidate" }
              : { "1": "candidate", "2": "accepted" },
          choice: order.choice,
          mapped: order.mapped,
          reason: order.reason,
          rawResponse: rawResponses[index] ?? "",
        })),
      },
    });
    result.completed += 1;
  }

  let nextTarget = 0;
  async function worker(): Promise<void> {
    while (failure === undefined) {
      const target = targets[nextTarget];
      nextTarget += 1;
      if (target === undefined) return;
      try {
        await ask(target);
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(JUDGE_CONCURRENCY, Math.max(1, targets.length)) },
      () => worker(),
    ),
  );
  // A budget refusal is thrown like any other stop, so the pipeline reports
  // the required cap and exits 3, as it does for gate judging.
  if (failure !== undefined) throw failure;
  return result;
}
