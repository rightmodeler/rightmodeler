import { compareText, type JsonValue } from "@rightmodeler/core";
import { judgeMessages } from "@rightmodeler/kernel";
import {
  estimateInputTokens,
  judgeTask,
  type ModelCatalogEntry,
  type ModelPricing,
  type StepShortlist,
} from "@rightmodeler/replay";

export interface ReplayCostStep {
  readonly family: string;
  readonly stepId: string;
}

export interface ReplayCostCase {
  readonly corpusSplit: "shortlist" | "holdout";
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
  readonly stepId: string;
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
    // Only on a step derived from a call that takes its functionId from the caller.
    readonly family?: string;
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

  for (const replayCase of input.cases) {
    requireStep(stepsById, replayCase.stepId);
    if (replayCase.corpusSplit !== "shortlist") continue;
    for (const candidate of candidatesByStep.get(replayCase.stepId) ?? []) {
      shortlistCostUsd += reservationCost(replayCase, candidate);
      shortlistExecutions += 1;
      if (input.judge !== undefined) {
        judgeCostUsd +=
          2 *
          judgeCallCost(
            judgeInputTokens(replayCase),
            input.judge(replayCase.stepId, candidate),
          );
      }
      if (asksPreference(replayCase.stepId, candidate.id)) {
        preferenceCostUsd +=
          2 *
          judgeCallCost(
            preferenceInputTokens(replayCase),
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
    ].sort(compareText);
    let maximumFamily:
      | {
          readonly cost: number;
          readonly executions: number;
          readonly judgeCost: number;
        }
      | undefined;
    let maximumPreference:
      { readonly cost: number; readonly calls: number } | undefined;
    for (const candidateId of candidateIds) {
      let candidateCost = 0;
      let candidateExecutions = 0;
      let candidateJudgeCost = 0;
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
        candidateCost += reservationCost(replayCase, candidate);
        candidateExecutions += 1;
        if (input.judge !== undefined) {
          candidateJudgeCost +=
            2 *
            judgeCallCost(
              judgeInputTokens(replayCase),
              input.judge(replayCase.stepId, candidate),
            );
        }
        if (asksPreference(replayCase.stepId, candidateId)) {
          candidatePreferenceCost +=
            2 *
            judgeCallCost(
              preferenceInputTokens(replayCase),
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
        };
      }
    }
    holdoutCostUsd += maximumFamily?.cost ?? 0;
    holdoutExecutions += maximumFamily?.executions ?? 0;
    judgeCostUsd += maximumFamily?.judgeCost ?? 0;
    preferenceCostUsd += maximumPreference?.cost ?? 0;
    preferenceCalls += maximumPreference?.calls ?? 0;
  }

  const judgeCalls =
    input.judge === undefined
      ? 0
      : 2 * (shortlistExecutions + holdoutExecutions);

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
    basis: `Worst-case candidate reservation from corpus token bounds and current provider catalog pricing; holdout uses the most expensive possible family winner. Judge calls are priced at two calls per replayed cell, the most there can be: an answer identical to the accepted one is not sent to the judge.${preferenceCalls === 0 ? "" : PREFERENCE_BASIS}`,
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
// reserves, with the candidate's answer at the case's output cap.
function judgeInputTokens(replayCase: ReplayCostCase): number {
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
    ) + Math.min(replayCase.maxOutputTokens, CANDIDATE_ANSWER_TOKEN_CAP)
  );
}

// The judge sees at most this many characters of an answer, about this many
// tokens.
const CANDIDATE_ANSWER_TOKEN_CAP = 6_100;

// A preference call is also sent the recorded request, so it adds the case's
// recorded input to a gate call's figure.
function preferenceInputTokens(replayCase: ReplayCostCase): number {
  return replayCase.contextTokens + judgeInputTokens(replayCase);
}

function reservationCost(
  replayCase: ReplayCostCase,
  candidate: ModelCatalogEntry,
): number {
  if (candidate.pricing === null) {
    throw new Error(`Shortlisted candidate has no pricing: ${candidate.id}`);
  }
  return (
    replayCase.contextTokens * candidate.pricing.input +
    replayCase.maxOutputTokens * candidate.pricing.output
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
