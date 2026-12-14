import {
  GATE_IDS,
  type FamilyVerdict,
  type GateResult,
  type WinnerSelection,
} from "@rightmodeler/kernel";
import { describe, expect, it } from "vitest";

import {
  blockedFamilyDiagnosis,
  familyDecision,
  notReplayedAction,
  withConfirmation,
} from "./pipeline.js";

type Family = Parameters<typeof blockedFamilyDiagnosis>[0];
type Confirmation = NonNullable<Family["confirmation"]>;

const candidateId = "acme/lite-1";

function verdict(
  decision: FamilyVerdict["decision"],
  abstainReason?: { reason: string; observed: number; required: number },
): FamilyVerdict {
  const common = {
    evidenceQuestionId: "evidence-question-1",
    corpusSplit: "holdout",
    familyId: "f",
    candidateId,
    candidateFamily: "acme-lite",
    caseIds: ["a".repeat(64)],
    candidateCostUsd: 0.000_002,
    gatePolicyVersion: "gate-policy-7",
    referenceCeilingMultiplier: 1,
    evaluatorKinds: [],
    weakestEvaluatorKind: "judge",
    nExecutions: 20,
    nReviewTrials: 20,
    nTrajectories: 20,
    nDistinctSteps: 1,
    excludedExecutions: 0,
    excludedFraction: 0,
    assessmentAbsent: 0,
    assessmentAbsentReasons: [],
    worstCaseBound: 0.91,
    availability: {
      availableExecutions: 20,
      executions: 20,
      rate: 1,
      lowerBound: 0.9,
    },
    unsafeSubstitutions: 0,
    coveredEvidenceCases: 20,
    requiredAbstentions: 0,
    satisfiedRequiredAbstentions: 0,
  } as const;
  return decision === "abstain"
    ? ({ ...common, decision, abstainReason } as FamilyVerdict)
    : { ...common, decision };
}

const selected: WinnerSelection = {
  status: "selected",
  shortlistedCandidateIds: [candidateId],
  confirmedCandidateId: candidateId,
  selectedCandidateId: candidateId,
  selectionAdjustedEstimate: {
    point: 0.95,
    lower: 0.9,
    upper: 0.99,
    confidence: 0.95,
    comparisons: 1,
    evaluatorKind: "judge",
    method: "wilson",
  },
  holdoutRequired: false,
};

function gates(pass = true): GateResult[] {
  return GATE_IDS.map((id) => ({ id, pass, reason: `${id}` }));
}

function family(
  familyVerdict: FamilyVerdict,
  options: { gates?: GateResult[]; confirmation?: Confirmation } = {},
): Family {
  const familyGates = options.gates ?? gates();
  const outcome: Family = {
    familyId: "f",
    verdict: familyVerdict,
    referenceCeiling: {
      family: "f",
      multiplier: 1,
      baseMultiplier: 1,
      baseSource: "default",
      referenceCount: 0,
      verifiedCuratedReferences: 0,
    },
    selection: selected,
    gates: familyGates,
    ...familyDecision(familyVerdict, selected, familyGates, undefined),
  };
  return options.confirmation === undefined
    ? outcome
    : withConfirmation(outcome, options.confirmation);
}

function confirmation(
  status: Confirmation["status"],
  blocker?: string,
): Confirmation {
  return {
    status,
    runSetsUsed: 0,
    culprits: [],
    cascadeSeedStepId: null,
    ...(blocker === undefined ? {} : { blocker }),
  };
}

const missingConfig = "Missing --modeb-config for cascade confirmation.";
const callerKey =
  "Sandbox confirmation cannot target a call site that takes its functionId from the caller. Give each call its own literal functionId to confirm this family.";
const loginJudge =
  "Mode B confirmation runs only when candidates and the judge use the api route; measure this family with --base-url and pass --modeb-config to confirm it.";

describe("blocked families", () => {
  // Exhaustive over the confirmation outcomes of a family that cleared every
  // gate: only a blocked one is listed, as a confirmation issue whose action is
  // its blocker.
  it("exhaustive: lists a family whose only blocker is confirmation with its blocker as the action", () => {
    const cases: Array<[Confirmation | undefined, string | undefined]> = [
      [undefined, undefined],
      [confirmation("not_required"), undefined],
      [confirmation("confirmed"), undefined],
      [confirmation("blocked", missingConfig), missingConfig],
      [confirmation("blocked", callerKey), callerKey],
      [confirmation("blocked", loginJudge), loginJudge],
    ];
    for (const [status, action] of cases) {
      const blocked = blockedFamilyDiagnosis(
        family(verdict("recommend"), {
          ...(status === undefined ? {} : { confirmation: status }),
        }),
        [],
      );
      expect(blocked, String(action)).toEqual(
        action === undefined
          ? undefined
          : {
              familyId: "f",
              diagnosis: {
                issueClass: "confirmation",
                nextAction: action,
                triggerCaseIds: [],
              },
            },
      );
    }
  });

  // Exhaustive over the family outcomes {replayed recommend, replayed
  // abstain, empty shortlist, empty shortlist with a candidate left,
  // held-out half too small, no capable candidate}.
  it("exhaustive: names the action only for a family skipped before any replay", () => {
    const plan = { steps: [{ family: "f", stepId: "s" }] } as Parameters<
      typeof notReplayedAction
    >[1];
    const none = [{ stepId: "s", candidates: [] }];
    const one = [
      { stepId: "s", candidates: [{ id: candidateId }] },
    ] as unknown as typeof none;
    const notRun = (reason: string, observed: number, required: number) => ({
      ...verdict("abstain", { reason, observed, required }),
      nExecutions: 0,
    });
    const cases: Array<[FamilyVerdict, typeof none, string | undefined]> = [
      [verdict("recommend"), one, undefined],
      [
        verdict("abstain", {
          reason: "insufficient_availability",
          observed: 0.5,
          required: 0.7,
        }),
        one,
        undefined,
      ],
      [
        notRun("selection_missing_shortlist_verdicts", 0, 1),
        none,
        "No candidate was shortlisted: see the shortlist warnings, or name models with --candidate <id>.",
      ],
      [notRun("selection_missing_shortlist_verdicts", 0, 1), one, undefined],
      [
        notRun("holdout_below_floor_minimum", 20, 22),
        [],
        "Add traced cases: 20 held-out cases of the 22 needed (about 44 traced cases in all).",
      ],
      [
        notRun("holdout_below_floor_minimum", 1, 22),
        [],
        "Add traced cases: 1 held-out case of the 22 needed (about 44 traced cases in all).",
      ],
      [
        notRun("no_capable_candidates", 0, 1),
        none,
        "No catalog model serves every call site: see the shortlist warnings, or name a capable model with --candidate <id>.",
      ],
    ];
    for (const [familyVerdict, candidates, action] of cases) {
      expect(
        notReplayedAction(family(familyVerdict), plan, candidates),
        familyVerdict.abstainReason?.reason ?? familyVerdict.decision,
      ).toBe(action);
    }
  });

  it("names the abstain reason when no gate failed and no case names a cause", () => {
    const abstained = family(
      verdict("abstain", {
        reason: "insufficient_review_trials",
        observed: 3,
        required: 10,
      }),
    );
    expect(blockedFamilyDiagnosis(abstained, [])?.diagnosis).toEqual({
      issueClass: "insufficient-evidence",
      nextAction: "insufficient_review_trials (3 of 10)",
      triggerCaseIds: [],
    });
  });

  // Exhaustive over holdout cases {answered, cut off, missing for another
  // reason} in three-case combinations: answers-cut-off only when every case
  // without evidence was cut off, and at least one was.
  it("exhaustive: names cut-off answers only when they are all the missing evidence", () => {
    type Kind = "answered" | "cut" | "missing";
    type Fact = Parameters<typeof blockedFamilyDiagnosis>[1][number];
    const kinds: Kind[] = ["answered", "cut", "missing"];
    const abstained = family(
      verdict("abstain", {
        reason: "insufficient_review_trials",
        observed: 1,
        required: 10,
      }),
    );
    for (const first of kinds) {
      for (const second of kinds) {
        for (const third of kinds) {
          const row = [first, second, third];
          const facts = row.map(
            (kind, index) =>
              ({
                familyId: "f",
                execution: {
                  executionId: `execution-${index}`,
                  caseId: String(index).repeat(64),
                  candidateId,
                  corpusSplit: "holdout",
                  terminalOutcome: kind === "answered" ? "success" : "failure",
                  attribution: kind === "answered" ? null : "silent-failure",
                },
                // A case with no answer has no assessment and no recorded
                // reason, as in a replay (missing_evidence).
                ...(kind === "answered"
                  ? { assessment: { assessmentId: `a-${index}`, passed: true } }
                  : {}),
              }) as unknown as Fact,
          );
          const cutOff = new Set(
            row.flatMap((kind, index) =>
              kind === "cut" ? [`execution-${index}`] : [],
            ),
          );
          const diagnosis = blockedFamilyDiagnosis(
            abstained,
            facts,
            cutOff,
          )?.diagnosis;
          const cut = row.filter((kind) => kind === "cut").length;
          const named = cut > 0 && !row.includes("missing");
          expect(
            diagnosis?.issueClass === "answers-cut-off",
            row.join(" "),
          ).toBe(named);
          if (named) {
            expect(diagnosis, row.join(" ")).toEqual({
              issueClass: "answers-cut-off",
              nextAction: `${cut} of 3 answers of acme/lite-1 were cut off at the replay output limit, so more cases will not help; try another candidate with --candidate <id>, or, for a reasoning candidate, set reasoningOutputTokens in the --policy file and rerun with a fresh store.`,
              triggerCaseIds: row.flatMap((kind, index) =>
                kind === "cut" ? [String(index).repeat(64)] : [],
              ),
            });
          }
        }
      }
    }
    // A family that cleared its gates, or was rejected, is not blocked.
    expect(
      blockedFamilyDiagnosis(
        family(verdict("recommend")),
        [],
        new Set(["execution-0"]),
      ),
    ).toBeUndefined();
  });
});
