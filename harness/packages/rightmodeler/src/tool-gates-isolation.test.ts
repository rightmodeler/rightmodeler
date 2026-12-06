import type { Assessment, Execution, Ledger } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import {
  candidateSections,
  evaluatorCase,
  familyOutcomesFromLedger,
  materializeAggregationFacts,
  releasePolicy,
  reportCandidates,
  toolStepRows,
  toolStepSection,
} from "./pipeline.js";

type Plan = Parameters<typeof familyOutcomesFromLedger>[1];
type Replay = Parameters<typeof familyOutcomesFromLedger>[2];

const policy = releasePolicy(undefined).gate;
const candidateId = "delta/cheap";
// Long enough to clear the default 0.85 floor on the held-out half.
const SHORTLIST_CASES = 12;
const HOLDOUT_CASES = 24;
const lookupOrder = {
  type: "function" as const,
  function: {
    name: "lookup_order",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
    },
  },
};

const families = [
  { familyId: "text", prefix: "t", steps: ["text-a", "text-b"], tools: false },
  { familyId: "tool", prefix: "o", steps: ["tool-a", "tool-b"], tools: true },
] as const;

const cases = families.flatMap(({ familyId, prefix, steps, tools }) =>
  [
    ...Array.from({ length: SHORTLIST_CASES }, (_, index) => ({
      caseId: `${prefix}s${String(index).padStart(2, "0")}`,
      split: "shortlist" as const,
    })),
    ...Array.from({ length: HOLDOUT_CASES }, (_, index) => ({
      caseId: `${prefix}h${String(index).padStart(2, "0")}`,
      split: "holdout" as const,
    })),
  ].map((item, index) => ({
    ...item,
    familyId,
    tools,
    stepId: steps[index % steps.length]!,
  })),
);

const plan: Plan = {
  top: 1,
  includeFreeModels: false,
  includeNewer: false,
  allowModels: [],
  denyModels: [],
  releasedSince: null,
  releasedUntil: null,
  namedCandidates: [],
  sampleSizes: { text: SHORTLIST_CASES + HOLDOUT_CASES, tool: 36 },
  familyPlans: [],
  steps: families.flatMap(({ familyId, steps, tools }) =>
    steps.map((stepId) => ({
      family: familyId,
      stepId,
      evidenceQuestionId: `eq-${familyId}`,
      currentModel: "acme/large-1",
      needsTools: tools,
      needsStructuredOutput: false,
      observedContextTokens: 10,
    })),
  ),
  cases: cases.map(({ caseId, split, stepId, familyId, tools }) => ({
    family: familyId,
    caseId,
    stepId,
    trajectoryId: `t-${caseId}`,
    corpusSplit: split,
    task: "task",
    messages: [{ role: "user", content: "question" }],
    contextTokens: 10,
    maxOutputTokens: tools ? 320 : 256,
    ...(tools ? { tools: [lookupOrder] } : {}),
    referenceOutput: tools
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "lookup_order",
                arguments: '{"orderId":"ORD-1"}',
              },
            },
          ],
        }
      : "accepted answer",
  })),
};

const replay: Replay = {
  completed: cases.length,
  skipped: 0,
  candidates: families.flatMap(({ steps }) =>
    steps.map((stepId) => ({
      stepId,
      candidates: [
        {
          id: candidateId,
          family: "delta",
          contextLength: 100_000,
          pricing: { input: 0.000_000_5, output: 0.000_000_5 },
          supportsTools: true,
          supportsStructuredOutput: true,
        },
      ],
      droppedByTop: 0,
      droppedFreeModels: 0,
      droppedByOutputCeiling: 0,
      droppedByReleaseWindow: 0,
      currentPricing: { input: 0.000_001, output: 0.000_001 },
    })),
  ),
  evaluation: {
    evaluatorKind: "judge",
    gateMetric: "replacement-quality",
    assessmentAbsences: [],
  },
  familyBlocks: [],
};

const ceilings = families.map(({ familyId }) => ({
  family: familyId,
  multiplier: 1,
  baseMultiplier: 1,
  baseSource: "default" as const,
  referenceCount: 0,
  verifiedCuratedReferences: 0,
}));

type ToolOutcome = "equivalent" | "not_equivalent" | "invalid" | "no_answer";
const TOOL_OUTCOMES: readonly ToolOutcome[] = [
  "equivalent",
  "not_equivalent",
  "invalid",
  "no_answer",
];
const TOOL_ANSWER = {
  text: null,
  toolCalls: [{ name: "lookup_order", arguments: { orderId: "ORD-1" } }],
};

function execution(
  caseId: string,
  outcome: "answered" | "no_answer" = "answered",
): Execution {
  const item = cases.find((entry) => entry.caseId === caseId)!;
  return {
    executionId: `x-${caseId}`,
    evidenceQuestionId: `eq-${item.familyId}`,
    caseId,
    stepId: item.stepId,
    candidateId,
    trajectoryId: `t-${caseId}`,
    corpusSplit: item.split,
    selectionStage: item.split,
    terminalOutcome: outcome === "no_answer" ? "failure" : "success",
    finalOutput: item.tools ? TOOL_ANSWER : "candidate answer",
    attribution: outcome === "no_answer" ? "silent-failure" : "ok",
  };
}

// The gate assessment exactly as the driver writes it: from the judge, or
// without a judge call for invalid output.
function judged(executionId: string, passed: boolean): Assessment {
  return {
    assessmentId: `a-${executionId}`,
    executionId,
    evaluatorId: "gamma/judge",
    metricName: "replacement-quality",
    score: passed ? 1 : 0,
    passed,
    rubricVersion: "position-swap-v1",
    artifactRef: {
      evidence: {
        judgeModel: "gamma/judge",
        positionSwapVerdicts: [],
      },
      verdict: passed ? "equivalent" : "divergent",
      justification: "fixture",
      judgeModel: "gamma/judge",
      judgeProvider: "stub",
      orderConsistent: true,
    },
  };
}

function invalid(executionId: string): Assessment {
  return {
    assessmentId: `a-${executionId}`,
    executionId,
    evaluatorId: "next-move-validity",
    metricName: "replacement-quality",
    score: 0,
    passed: false,
    rubricVersion: "next-move-v1",
    artifactRef: {
      deterministic: true,
      outcome: "invalid_output",
      reason: "unknown_tool",
      detail: "cancel_order was not offered",
    },
  };
}

function ledger(
  executions: readonly Execution[],
  assessments: readonly Assessment[],
): Ledger {
  return {
    executions,
    requestAttempts: [],
    assessments,
    preferences: [],
    spendEvents: [],
    cascadeFindings: [],
    lifecycleEvents: [],
    droppedRows: 0,
  };
}

// The executions whose outcome the test varies, in each family: two on the
// shortlist half and two on the held-out half.
const VARIABLE = ["s00", "s01", "h00", "h01"];

function textFacts(failedMask: number) {
  const executions = cases
    .filter(({ familyId }) => familyId === "text")
    .map(({ caseId }) => execution(caseId));
  const failed = new Set(
    VARIABLE.filter((_, index) => (failedMask >> index) & 1).map(
      (id) => `t${id}`,
    ),
  );
  return {
    executions,
    assessments: executions.map(({ executionId, caseId }) =>
      judged(executionId, !failed.has(caseId)),
    ),
  };
}

function toolFacts(outcomes: readonly ToolOutcome[]) {
  const executions: Execution[] = [];
  const assessments: Assessment[] = [];
  for (const { caseId } of cases.filter(
    ({ familyId }) => familyId === "tool",
  )) {
    const index = VARIABLE.indexOf(caseId.slice(1));
    const outcome = index === -1 ? "equivalent" : outcomes[index]!;
    const fact = execution(
      caseId,
      outcome === "no_answer" ? "no_answer" : "answered",
    );
    executions.push(fact);
    if (outcome === "invalid") assessments.push(invalid(fact.executionId));
    if (outcome === "equivalent" || outcome === "not_equivalent") {
      assessments.push(judged(fact.executionId, outcome === "equivalent"));
    }
  }
  return { executions, assessments };
}

function textView(
  outcome: Awaited<ReturnType<typeof familyOutcomesFromLedger>>,
) {
  return {
    families: outcome.families
      .filter(({ familyId }) => familyId === "text")
      .map((family) => ({
        familyId: family.familyId,
        verdict: family.verdict,
        gates: family.gates,
        selection: family.selection,
        decisionDisplay: family.decisionDisplay,
        effectiveRecommendation: family.effectiveRecommendation,
        reportOnly: family.reportOnly,
      })),
    verdicts: outcome.allVerdicts.filter(({ familyId }) => familyId === "text"),
  };
}

describe("tool family isolation", () => {
  // Domain: the text family's gate outcome {pass, fail} on each of 4
  // executions x the tool family's outcome {judged equivalent, judged not
  // equivalent, invalid output, no answer} on each of 4 executions, with the
  // tool family's facts present or absent. One test per group of four text
  // masks keeps each well inside the timeout on a slow runner.
  const displays = new Set<string>();
  const groupsRun = new Set<number>();

  async function exhaustiveGroup(group: number): Promise<void> {
    let checked = 0;
    for (let mask = group * 4; mask < group * 4 + 4; mask += 1) {
      const text = textFacts(mask);
      const without = textView(
        await familyOutcomesFromLedger(
          ledger(text.executions, text.assessments),
          plan,
          replay,
          ceilings,
          policy,
        ),
      );
      displays.add(without.families[0]!.decisionDisplay);
      for (let combo = 0; combo < 4 ** VARIABLE.length; combo += 1) {
        const outcomes = VARIABLE.map(
          (_, index) => TOOL_OUTCOMES[Math.floor(combo / 4 ** index) % 4]!,
        );
        const tool = toolFacts(outcomes);
        const withTool = await familyOutcomesFromLedger(
          ledger(
            [...text.executions, ...tool.executions],
            [...text.assessments, ...tool.assessments],
          ),
          plan,
          replay,
          ceilings,
          policy,
        );
        expect(textView(withTool)).toEqual(without);
        checked += 1;
      }
      // The loop awaits only resolved promises, so yield to the event loop
      // now and then to keep the test runner's worker responsive.
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(checked).toBe(4 * 4 ** VARIABLE.length);
    groupsRun.add(group);
  }

  for (const group of [0, 1, 2, 3]) {
    it(`exhaustive (text masks ${group * 4} to ${group * 4 + 3}): the text family's verdict, gates, selection and display never change with the tool family's outcomes`, async () => {
      await exhaustiveGroup(group);
    });
  }

  it("exhaustive: the four groups together reach several text decisions", () => {
    // Reads what the four tests above filled (tests in a file run in order),
    // so it fails unless all four ran.
    expect([...groupsRun].sort()).toEqual([0, 1, 2, 3]);
    expect(displays.size).toBeGreaterThan(1);
  });

  it("counts each tool outcome in the tool family's own verdict: invalid output as a failed case, no answer against availability", async () => {
    // Every outcome on the two variable held-out cases.
    for (const first of TOOL_OUTCOMES) {
      for (const second of TOOL_OUTCOMES) {
        const tool = toolFacts(["equivalent", "equivalent", first, second]);
        const { allVerdicts } = await familyOutcomesFromLedger(
          ledger(tool.executions, tool.assessments),
          plan,
          replay,
          ceilings,
          policy,
        );
        const holdout = allVerdicts.find(
          ({ familyId, corpusSplit }) =>
            familyId === "tool" && corpusSplit === "holdout",
        )!;
        const pair = [first, second];
        const count = (outcome: ToolOutcome) =>
          pair.filter((item) => item === outcome).length;
        const kind = holdout.evaluatorKinds[0]!;
        expect(kind.trials).toBe(HOLDOUT_CASES - count("no_answer"));
        expect(kind.passes).toBe(HOLDOUT_CASES - 2 + count("equivalent"));
        expect(kind.excludedExecutions).toBe(0);
        expect(kind.assessmentAbsentReasons).toEqual([]);
        // The order consistency figure counts judge calls only.
        expect(kind.orderConsistencyRate).toBe(1);
        expect(holdout.availability).toMatchObject({
          executions: HOLDOUT_CASES,
          availableExecutions: HOLDOUT_CASES - count("no_answer"),
        });
      }
    }
  });
});

describe("judge preference and evaluators on tool cases", () => {
  const pricier: Replay = {
    ...replay,
    candidates: replay.candidates.map((assignment) => ({
      ...assignment,
      candidates: assignment.candidates.map((model) => ({
        ...model,
        pricing: { input: 0.000_002, output: 0.000_002 },
      })),
    })),
  };
  // Two differing held-out cases in each family.
  const differing = () => {
    const text = textFacts(0b1100);
    const tool = toolFacts([
      "equivalent",
      "equivalent",
      "not_equivalent",
      "invalid",
    ]);
    return ledger(
      [...text.executions, ...tool.executions],
      [...text.assessments, ...tool.assessments],
    );
  };
  const sentence = "The judge's preference is not asked on tool-call answers.";

  it("never counts a tool case as asked, and says so under the preference", async () => {
    const { families: outcomes } = await familyOutcomesFromLedger(
      differing(),
      plan,
      pricier,
      ceilings,
      policy,
    );
    const preference = (familyId: string) =>
      outcomes.find((family) => family.familyId === familyId)!.preference;
    expect(preference("text")).toMatchObject({ status: "measured", asked: 2 });
    expect(preference("text")).not.toHaveProperty("toolCasesNotAsked");
    // The two differing held-out tool cases: one judged not equivalent, one
    // invalid output.
    expect(preference("tool")).toMatchObject({
      status: "measured",
      asked: 0,
      toolCasesNotAsked: 2,
      cases: [],
    });
    const data = reportCandidates(
      outcomes,
      plan,
      pricier.candidates,
      [],
      [],
      policy.passFraction,
    )!;
    expect(data.costsMore.map(({ familyId }) => familyId)).toEqual([
      "text",
      "tool",
    ]);
    const sections = candidateSections(outcomes, data);
    expect(sections.slice(-2)).toEqual([sentence, ""]);
    // A family whose differing cases are all tool cases is not shown as one
    // with no differing cases.
    expect(
      sections.filter((line) => line.startsWith("| tool | delta/cheap |")),
    ).toEqual([
      `| tool | delta/cheap | acme/large-1 (1) | ${outcomes[1]!.decisionDisplay} | 2 | n/a vs n/a | none | ${sentence} |`,
    ]);
    expect(sections).toContain(
      `- tool, delta/cheap (held-out half): ${sentence}`,
    );
    expect(
      sections.filter((line) => line.startsWith("| text | delta/cheap |")),
    ).toEqual([
      expect.stringMatching(
        /| prefers candidate 0 of 2 (accepted 0, no preference 0, changed with order 0), unanswered 2; /u,
      ),
    ]);
  });

  it("leaves the sentence out when no family has tool cases", async () => {
    const textOnly: Plan = {
      ...plan,
      cases: plan.cases.map(({ tools: _tools, ...item }) => item),
    };
    const { families: outcomes } = await familyOutcomesFromLedger(
      differing(),
      textOnly,
      pricier,
      ceilings,
      policy,
    );
    const data = reportCandidates(
      outcomes,
      textOnly,
      pricier.candidates,
      [],
      [],
      policy.passFraction,
    )!;
    expect(candidateSections(outcomes, data)).not.toContain(sentence);
    expect(data.costsMore.every((row) => !("toolCases" in row))).toBe(true);
  });

  it("gives an external evaluator the tool definitions, tool choice and response format the candidate saw, and the answer with its calls", () => {
    const recordedCase = {
      ...plan.cases.find(({ caseId }) => caseId === "oh00")!,
      system: "Answer briefly.",
      toolChoice: "required" as const,
      responseFormat: { type: "json_object" as const },
    };
    const answered = execution("oh00");
    expect(evaluatorCase(answered, recordedCase)).toEqual({
      caseId: answered.executionId,
      input: {
        task: "task",
        system: "Answer briefly.",
        messages: [{ role: "user", content: "question" }],
        tools: [lookupOrder],
        toolChoice: "required",
        responseFormat: { type: "json_object" },
      },
      expected: recordedCase.referenceOutput,
      output: TOOL_ANSWER,
    });
    const textCase = plan.cases.find(({ caseId }) => caseId === "th00")!;
    expect(evaluatorCase(execution("th00"), textCase)).toEqual({
      caseId: "x-th00",
      input: {
        task: "task",
        messages: [{ role: "user", content: "question" }],
      },
      expected: "accepted answer",
      output: "candidate answer",
    });
  });
});

describe("report table for tool and JSON steps", () => {
  // The held-out half of the tool family: one answer per outcome, one that
  // ended on a provider error, one with no grade yet, the rest equivalent.
  function heldOutFacts(candidate: string) {
    return cases
      .filter(({ familyId }) => familyId === "tool")
      .map(({ caseId }) => {
        const base = { ...execution(caseId), candidateId: candidate };
        const fact = (
          overrides: Partial<Execution>,
          assessment: Assessment | undefined,
        ) => ({
          execution: { ...base, ...overrides },
          assessment,
          familyId: "tool",
        });
        if (caseId === "oh00") return fact({}, invalid(base.executionId));
        if (caseId === "oh01") {
          return fact(
            { terminalOutcome: "failure", attribution: "silent-failure" },
            undefined,
          );
        }
        if (caseId === "oh02") {
          return fact({}, judged(base.executionId, false));
        }
        if (caseId === "oh03") {
          return fact(
            { terminalOutcome: "failure", attribution: "lost" },
            undefined,
          );
        }
        if (caseId === "oh04") return fact({}, undefined);
        return fact({}, judged(base.executionId, true));
      });
  }
  const textFamilyFacts = () => {
    const text = textFacts(0b0101);
    return text.executions.map((item, index) => ({
      execution: item,
      assessment: text.assessments[index],
      familyId: "text",
    }));
  };

  it("counts each candidate's held-out answers to tool cases by outcome, leaving out text cases and the shortlist half", () => {
    const other = heldOutFacts("delta/other").filter(
      ({ execution: item }) => item.caseId === "oh05" || item.caseId === "oh00",
    );
    const rows = toolStepRows(plan, [
      ...textFamilyFacts(),
      ...other,
      ...heldOutFacts(candidateId),
    ]);
    expect(rows).toEqual([
      {
        familyId: "tool",
        candidateId: "delta/cheap",
        judgedEquivalent: HOLDOUT_CASES - 5,
        judgedNotEquivalent: 1,
        invalidOutput: 1,
        noAnswer: 1,
      },
      {
        familyId: "tool",
        candidateId: "delta/other",
        judgedEquivalent: 1,
        judgedNotEquivalent: 0,
        invalidOutput: 1,
        noAnswer: 0,
      },
    ]);
    expect(toolStepSection(rows)).toEqual([
      "## Tool and JSON steps (held-out half)",
      "",
      "| Family | Candidate | Judged equivalent | Judged not equivalent | Invalid output | No answer within the limit |",
      "| --- | --- | --- | --- | --- | --- |",
      `| tool | delta/cheap | ${HOLDOUT_CASES - 5} | 1 | 1 | 1 |`,
      "| tool | delta/other | 1 | 0 | 1 | 0 |",
      "",
      "Tool steps are replayed one step at a time on the recorded conversation. No tool is run.",
      "",
    ]);
  });

  it("counts the facts a ledger gives, through the same aggregation facts the gates read", async () => {
    for (const [outcomes, expected] of [
      [
        ["equivalent", "equivalent", "invalid", "no_answer"],
        [HOLDOUT_CASES - 2, 0, 1, 1],
      ],
      [
        ["invalid", "no_answer", "not_equivalent", "equivalent"],
        [HOLDOUT_CASES - 1, 1, 0, 0],
      ],
    ] as const) {
      const text = textFacts(0b1010);
      const tool = toolFacts(outcomes);
      const facts = await materializeAggregationFacts(
        policy,
        ledger(
          [...text.executions, ...tool.executions],
          [...text.assessments, ...tool.assessments],
        ),
        plan,
        replay.candidates,
        replay.evaluation,
        ceilings,
      );
      expect(toolStepRows(plan, facts)).toEqual([
        {
          familyId: "tool",
          candidateId,
          judgedEquivalent: expected[0],
          judgedNotEquivalent: expected[1],
          invalidOutput: expected[2],
          noAnswer: expected[3],
        },
      ]);
    }
  });

  it("counts JSON cases that offer no tools", () => {
    const jsonPlan: Plan = {
      ...plan,
      cases: plan.cases.map(({ tools, ...item }) =>
        tools === undefined
          ? item
          : { ...item, responseFormat: { type: "json_object" as const } },
      ),
    };
    expect(toolStepRows(jsonPlan, heldOutFacts(candidateId))).toEqual([
      expect.objectContaining({ candidateId, invalidOutput: 1, noAnswer: 1 }),
    ]);
  });

  it("adds nothing for a run without tool or JSON cases", () => {
    const textOnly: Plan = {
      ...plan,
      cases: plan.cases.filter(({ family }) => family === "text"),
    };
    expect(
      toolStepRows(textOnly, [
        ...textFamilyFacts(),
        ...heldOutFacts(candidateId),
      ]),
    ).toEqual([]);
    expect(toolStepSection([])).toEqual([]);
  });
});

describe("a family with a step no model can serve", () => {
  // tool-b abstains no-capable-candidates; tool-a has a candidate, and its
  // answers were judged (a ledger the replay no longer writes, since it
  // replays nothing for such a family). The text family is untouched.
  const oneIncapable: Replay = {
    ...replay,
    candidates: replay.candidates.map((assignment) =>
      assignment.stepId === "tool-b"
        ? {
            ...assignment,
            candidates: [],
            abstention: {
              kind: "no-capable-candidates" as const,
              message:
                "No model other than the current one supports tool calls.",
            },
          }
        : assignment,
    ),
  };

  it("abstains the tool family no_capable_candidates when one step of two abstains no-capable-candidates", async () => {
    const text = textFacts(0);
    const tool = toolFacts(TOOL_OUTCOMES.map(() => "equivalent"));
    const onA = new Set(
      tool.executions
        .filter(({ stepId }) => stepId === "tool-a")
        .map(({ executionId }) => executionId),
    );
    const { families: outcomes } = await familyOutcomesFromLedger(
      ledger(
        [
          ...text.executions,
          ...tool.executions.filter(({ executionId }) => onA.has(executionId)),
        ],
        [
          ...text.assessments,
          ...tool.assessments.filter(({ executionId }) => onA.has(executionId)),
        ],
      ),
      plan,
      oneIncapable,
      ceilings,
      policy,
    );
    const outcome = (familyId: string) =>
      outcomes.find((family) => family.familyId === familyId)!;
    expect(outcome("tool").verdict.abstainReason).toMatchObject({
      reason: "no_capable_candidates",
    });
    expect(outcome("text").decisionDisplay).toBe("recommend");
  });
});
