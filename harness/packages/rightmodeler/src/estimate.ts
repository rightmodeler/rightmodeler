import { compareText, type JsonValue } from "@rightmodeler/core";
import { judgeMessages } from "@rightmodeler/kernel";
import {
  estimateInputTokens,
  isPlanRouteKind,
  judgeTask,
  replayCorrelationKey,
  replayOutputLimit,
  type ModelCatalogEntry,
  type ModelPricing,
  type StepShortlist,
  type StoredReplayWork,
} from "@rightmodeler/replay";

export interface ReplayCostStep {
  readonly family: string;
  readonly stepId: string;
  readonly evidenceQuestionId?: string;
}

export interface ReplayCostCase {
  readonly corpusSplit: "shortlist" | "holdout";
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
  readonly stepId: string;
  readonly caseId?: string;
  readonly task?: string;
  readonly tools?: readonly unknown[];
  readonly referenceOutput?: unknown;
  readonly messages?: readonly JsonValue[];
  readonly system?: string;
  readonly responseFormat?: unknown;
}

export interface ReplayCostEstimate {
  readonly projectedCostUsd: number;
  readonly shortlistCostUsd: number;
  readonly holdoutCostUsd: number;
  readonly judgeCostUsd: number;
  readonly judgeCalls: number;
  readonly preferenceCostUsd?: number;
  readonly preferenceCalls?: number;
  readonly candidateExecutions: number;
  readonly corpusCases: number;
  readonly shortlistCases: number;
  readonly holdoutCases: number;
  readonly basis: string;
  readonly exclusions: readonly string[];
  readonly shortlist: readonly {
    readonly stepId: string;
    readonly family?: string;
    // The call site as path:line, when the step has one.
    readonly callSite?: string;
    readonly currentModel?: string | null;
    // Only on a step derived from a call that takes its functionId from the caller.
    readonly binding?: "caller_key";
    readonly candidateIds: readonly string[];
    readonly resolvedCurrentModelId?: string;
    readonly droppedByReleaseWindow: number;
    readonly namedCandidatesLeftOut?: StepShortlist["namedCandidatesLeftOut"];
    readonly costsMoreCandidateIds?: readonly string[];
  }[];
}

export const PREFERENCE_BASIS =
  " Judge preference calls for candidates that cost more than the recorded model are priced at two calls per replayed case, as if every answer differed.";

export const REUSED_BASIS =
  " Answers, grades and preferences already stored for this evidence are reused by the replay and left out.";

// What of an estimate is billed in dollars (calls through the API route) and what is
// plan usage priced at list price (calls through a plan login). Display only: the cap
// counts both, as projectedCostUsd does.
export function costSplit(
  estimate: Pick<
    ReplayCostEstimate,
    | "projectedCostUsd"
    | "shortlistCostUsd"
    | "holdoutCostUsd"
    | "judgeCostUsd"
    | "preferenceCostUsd"
  >,
  routes: { readonly candidates: string; readonly judge: string },
): { cashCostUsd: number; planEquivalentUsd: number; billing: string } {
  const candidateUsd = estimate.shortlistCostUsd + estimate.holdoutCostUsd;
  const judgeUsd = estimate.judgeCostUsd + (estimate.preferenceCostUsd ?? 0);
  // Each part summed from the calls on its own route, so a part with no calls is exactly 0.
  const planEquivalentUsd =
    (isPlanRouteKind(routes.candidates) ? candidateUsd : 0) +
    (isPlanRouteKind(routes.judge) ? judgeUsd : 0);
  const cashCostUsd =
    (isPlanRouteKind(routes.candidates) ? 0 : candidateUsd) +
    (isPlanRouteKind(routes.judge) ? 0 : judgeUsd);
  const total = usd(estimate.projectedCostUsd);
  return {
    cashCostUsd,
    planEquivalentUsd,
    billing:
      planEquivalentUsd === 0
        ? `All ${total} is billed in dollars through the API route.`
        : cashCostUsd === 0
          ? `None of the ${total} is billed: it is plan usage priced at list price, charged to your plan's usage allowance.`
          : `${usd(cashCostUsd)} of the ${total} is billed in dollars through the API route; ${usd(planEquivalentUsd)} is plan usage priced at list price, charged to your plan's usage allowance and not billed.`,
  };
}

function usd(value: number): string {
  return `$${value.toFixed(value === 0 || value >= 0.01 ? 2 : 6)}`;
}

export interface ReplayCostJudge {
  readonly modelId: string;
  readonly pricing: ModelPricing;
  readonly maxOutputTokens: number;
}

export function estimateReplayCost(input: {
  readonly steps: readonly ReplayCostStep[];
  readonly cases: readonly ReplayCostCase[];
  readonly candidates: readonly StepShortlist[];
  readonly judge:
    | ((stepId: string, candidate: ModelCatalogEntry) => ReplayCostJudge)
    | undefined;
  // Per family, the candidates that cost more than the recorded model.
  readonly pricier: ReadonlyMap<string, ReadonlySet<string>>;
  // Calls a replay of the stored evidence reuses, which the estimate leaves out.
  readonly stored?: StoredReplayWork;
  // Reasoning room above each case's output limit, as replay sends it.
  readonly reasoningOutputTokens?: number;
  // Per family whose stored shortlist results already choose the held-out winner,
  // that winner, or null when none is chosen: replay runs no other held-out cell.
  readonly holdoutWinners?: ReadonlyMap<string, string | null>;
}): ReplayCostEstimate {
  const stepsById = new Map(input.steps.map((step) => [step.stepId, step]));
  const candidatesByStep = new Map(
    input.candidates.map((assignment) => [
      assignment.stepId,
      assignment.candidates,
    ]),
  );
  let shortlistCostUsd = 0;
  let shortlistExecutions = 0;
  let judgeCostUsd = 0;
  let preferenceCostUsd = 0;
  let preferenceCalls = 0;
  const costsMore = (stepId: string, candidateId: string): boolean =>
    input.pricier.get(stepsById.get(stepId)?.family ?? "")?.has(candidateId) ??
    false;
  // The built-in judge is asked its preference only for candidates that cost
  // more; the worst case treats every answer as differing.
  const asksPreference = (stepId: string, candidateId: string): boolean =>
    input.judge !== undefined && costsMore(stepId, candidateId);
  // What the driver would still call for one cell, judged by the same stored facts it
  // skips on.
  let reused = 0;
  const pending = (replayCase: ReplayCostCase, candidateId: string) => {
    const evidenceQuestionId = stepsById.get(
      replayCase.stepId,
    )?.evidenceQuestionId;
    const key =
      input.stored === undefined ||
      evidenceQuestionId === undefined ||
      replayCase.caseId === undefined
        ? undefined
        : replayCorrelationKey(
            evidenceQuestionId,
            replayCase.caseId,
            candidateId,
          );
    const executed = key !== undefined && input.stored!.executed.has(key);
    const cell = {
      replay: !executed,
      grade: !executed || input.stored!.ungraded.has(key!),
      prefer: key === undefined || !input.stored!.preferenceAsked.has(key),
    };
    if (!cell.replay || !cell.grade || !cell.prefer) reused += 1;
    return cell;
  };
  let judgeCalls = 0;

  for (const replayCase of input.cases) {
    requireStep(stepsById, replayCase.stepId);
    if (replayCase.corpusSplit !== "shortlist") continue;
    for (const candidate of candidatesByStep.get(replayCase.stepId) ?? []) {
      const cell = pending(replayCase, candidate.id);
      if (cell.replay) {
        shortlistCostUsd += reservationCost(
          replayCase,
          candidate,
          input.reasoningOutputTokens,
        );
        shortlistExecutions += 1;
      }
      if (input.judge !== undefined && cell.grade) {
        judgeCostUsd +=
          2 *
          judgeCallCost(
            judgeInputTokens(
              replayCase,
              candidate,
              input.reasoningOutputTokens,
            ),
            input.judge(replayCase.stepId, candidate),
          );
        judgeCalls += 2;
      }
      if (cell.prefer && asksPreference(replayCase.stepId, candidate.id)) {
        preferenceCostUsd +=
          2 *
          judgeCallCost(
            preferenceInputTokens(
              replayCase,
              candidate,
              input.reasoningOutputTokens,
            ),
            input.judge!(replayCase.stepId, candidate),
          );
        preferenceCalls += 2;
      }
    }
  }

  let holdoutCostUsd = 0;
  let holdoutExecutions = 0;
  const families = [...new Set(input.steps.map(({ family }) => family))].sort(
    compareText,
  );
  for (const family of families) {
    const familyStepIds = new Set(
      input.steps
        .filter((step) => step.family === family)
        .map(({ stepId }) => stepId),
    );
    const candidateIds = [
      ...new Set(
        input.candidates
          .filter(({ stepId }) => familyStepIds.has(stepId))
          .flatMap(({ candidates }) => candidates.map(({ id }) => id)),
      ),
    ]
      .filter(
        (id) =>
          input.holdoutWinners?.has(family) !== true ||
          input.holdoutWinners.get(family) === id,
      )
      .sort(compareText);
    let maximumFamily:
      | {
          readonly cost: number;
          readonly executions: number;
          readonly judgeCost: number;
          readonly judgeCalls: number;
        }
      | undefined;
    let maximumPreference:
      { readonly cost: number; readonly calls: number } | undefined;
    for (const candidateId of candidateIds) {
      let candidateCost = 0;
      let candidateExecutions = 0;
      let candidateJudgeCost = 0;
      let candidateJudgeCalls = 0;
      let candidatePreferenceCost = 0;
      let candidatePreferenceCalls = 0;
      for (const replayCase of input.cases) {
        if (
          replayCase.corpusSplit !== "holdout" ||
          !familyStepIds.has(replayCase.stepId)
        ) {
          continue;
        }
        const candidate = (candidatesByStep.get(replayCase.stepId) ?? []).find(
          ({ id }) => id === candidateId,
        );
        if (candidate === undefined) continue;
        const cell = pending(replayCase, candidateId);
        if (cell.replay) {
          candidateCost += reservationCost(
            replayCase,
            candidate,
            input.reasoningOutputTokens,
          );
          candidateExecutions += 1;
        }
        if (input.judge !== undefined && cell.grade) {
          candidateJudgeCost +=
            2 *
            judgeCallCost(
              judgeInputTokens(
                replayCase,
                candidate,
                input.reasoningOutputTokens,
              ),
              input.judge(replayCase.stepId, candidate),
            );
          candidateJudgeCalls += 2;
        }
        if (cell.prefer && asksPreference(replayCase.stepId, candidateId)) {
          candidatePreferenceCost +=
            2 *
            judgeCallCost(
              preferenceInputTokens(
                replayCase,
                candidate,
                input.reasoningOutputTokens,
              ),
              input.judge!(replayCase.stepId, candidate),
            );
          candidatePreferenceCalls += 2;
        }
      }
      if (
        candidatePreferenceCalls > 0 &&
        (maximumPreference === undefined ||
          candidatePreferenceCost > maximumPreference.cost)
      ) {
        maximumPreference = {
          cost: candidatePreferenceCost,
          calls: candidatePreferenceCalls,
        };
      }
      if (maximumFamily === undefined || candidateCost > maximumFamily.cost) {
        maximumFamily = {
          cost: candidateCost,
          executions: candidateExecutions,
          judgeCost: candidateJudgeCost,
          judgeCalls: candidateJudgeCalls,
        };
      }
    }
    holdoutCostUsd += maximumFamily?.cost ?? 0;
    holdoutExecutions += maximumFamily?.executions ?? 0;
    judgeCostUsd += maximumFamily?.judgeCost ?? 0;
    judgeCalls += maximumFamily?.judgeCalls ?? 0;
    preferenceCostUsd += maximumPreference?.cost ?? 0;
    preferenceCalls += maximumPreference?.calls ?? 0;
  }

  return {
    projectedCostUsd:
      shortlistCostUsd + holdoutCostUsd + judgeCostUsd + preferenceCostUsd,
    shortlistCostUsd,
    holdoutCostUsd,
    judgeCostUsd,
    judgeCalls,
    // Left out when no candidate costs more, so such an estimate reads as
    // before.
    ...(preferenceCalls === 0 ? {} : { preferenceCostUsd, preferenceCalls }),
    candidateExecutions: shortlistExecutions + holdoutExecutions,
    corpusCases: input.cases.length,
    shortlistCases: input.cases.filter(
      ({ corpusSplit }) => corpusSplit === "shortlist",
    ).length,
    holdoutCases: input.cases.filter(
      ({ corpusSplit }) => corpusSplit === "holdout",
    ).length,
    basis: `Worst-case candidate reservation from corpus token bounds and current provider catalog pricing; holdout uses the most expensive possible family winner${(input.holdoutWinners?.size ?? 0) === 0 ? "" : ", except where the stored shortlist results already choose it"}. Judge calls are priced at two calls per replayed cell, the most there can be: an answer identical to the accepted one is not sent to the judge.${preferenceCalls === 0 ? "" : PREFERENCE_BASIS}${reused === 0 ? "" : REUSED_BASIS}`,
    exclusions: [
      "External evaluator charges, which are not present in the provider catalog.",
    ],
    shortlist: input.candidates.map(
      ({
        stepId,
        candidates,
        resolvedCurrentModelId,
        droppedByReleaseWindow,
        namedCandidatesLeftOut,
      }) => {
        const costsMoreCandidateIds = candidates
          .filter(({ id }) => costsMore(stepId, id))
          .map(({ id }) => id);
        return {
          stepId,
          candidateIds: candidates.map(({ id }) => id),
          ...(resolvedCurrentModelId === undefined
            ? {}
            : { resolvedCurrentModelId }),
          droppedByReleaseWindow,
          ...(namedCandidatesLeftOut === undefined
            ? {}
            : { namedCandidatesLeftOut }),
          ...(costsMoreCandidateIds.length === 0
            ? {}
            : { costsMoreCandidateIds }),
        };
      },
    ),
  };
}

function judgeCallCost(
  inputTokens: number,
  judge: {
    readonly pricing: ModelPricing;
    readonly maxOutputTokens: number;
  },
): number {
  return (
    inputTokens * judge.pricing.input +
    judge.maxOutputTokens * judge.pricing.output
  );
}

// A gate judge call is sent the task (which carries a tool step's
// definitions), the recorded answer and the candidate's answer, never the
// recorded conversation; it is priced on the same messages the driver
// reserves, with the candidate's answer at the output limit its replay is
// sent with.
function judgeInputTokens(
  replayCase: ReplayCostCase,
  candidate: ModelCatalogEntry,
  reasoningOutputTokens: number | undefined,
): number {
  const reference = replayCase.referenceOutput;
  return (
    estimateInputTokens(
      judgeMessages(
        replayCase.task === undefined || replayCase.messages === undefined
          ? (replayCase.task ?? "")
          : judgeTask({
              ...replayCase,
              task: replayCase.task,
              messages: replayCase.messages,
            }),
        typeof reference === "string"
          ? reference
          : JSON.stringify(reference ?? ""),
        "",
        ["REFERENCE", "CANDIDATE"],
        false,
      ),
    ) +
    Math.min(
      replayOutputLimit(
        replayCase.maxOutputTokens,
        candidate,
        reasoningOutputTokens,
      ),
      CANDIDATE_ANSWER_TOKEN_CAP,
    )
  );
}

// The judge sees at most this many characters of an answer, about this many
// tokens.
const CANDIDATE_ANSWER_TOKEN_CAP = 6_100;

// A preference call is also sent the recorded request, so it adds the case's
// recorded input to a gate call's figure.
function preferenceInputTokens(
  replayCase: ReplayCostCase,
  candidate: ModelCatalogEntry,
  reasoningOutputTokens: number | undefined,
): number {
  return (
    replayCase.contextTokens +
    judgeInputTokens(replayCase, candidate, reasoningOutputTokens)
  );
}

function reservationCost(
  replayCase: ReplayCostCase,
  candidate: ModelCatalogEntry,
  reasoningOutputTokens: number | undefined,
): number {
  if (candidate.pricing === null) {
    throw new Error(`Shortlisted candidate has no pricing: ${candidate.id}`);
  }
  return (
    replayCase.contextTokens * candidate.pricing.input +
    replayOutputLimit(
      replayCase.maxOutputTokens,
      candidate,
      reasoningOutputTokens,
    ) *
      candidate.pricing.output
  );
}

function requireStep(
  stepsById: ReadonlyMap<string, ReplayCostStep>,
  stepId: string,
): ReplayCostStep {
  const step = stepsById.get(stepId);
  if (step === undefined) {
    throw new Error(`Replay cost case references an unknown step: ${stepId}`);
  }
  return step;
}
