import "./test-utils/hermetic-home.js";

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { FsStore, readLedger } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import {
  lookupTableCases,
  lookupTableFixtureCopy,
  readStageArtifact,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
  type StubNextMove,
  toolLoopFixtureCopy,
  toolLoopTracesPath,
  warningMessages,
} from "./test-utils/e2e.js";

// Acceptance runs for tool and JSON steps: the built CLI against the stub provider, on the
// lookup-table app's two reference case files and on a real AI SDK 7 tool loop capture.
// The stub's next moves and its judge rule for tool calls are described in
// fixtures/stub-provider/server.mjs.

const apiKeyEnv = "RIGHTMODELER_LOOKUP_TOOLS_API_KEY";
const judgeModels = new Set(["zeta/judge-1", "yotta/judge-2"]);
const toolCapable = [
  "max_tokens",
  "temperature",
  "tools",
  "tool_choice",
  "response_format",
  "structured_outputs",
];
const triageStep =
  "bd1b63ba9c1ecca214540116d51de483e0f41192fc793dbaac8b94faa7594689";
const extractStep =
  "b4186b6170532a04738b69916e092168b3a805fc73ab32b5773fd3f2828da132";
const confirmationBlocker = "Missing --modeb-config for cascade confirmation.";
const toolSentence =
  "Tool steps are replayed one step at a time on the recorded conversation. No tool is run.";

const capable = (...models: string[]) =>
  Object.fromEntries(models.map((model) => [model, toolCapable]));

interface StubRequest {
  model: string;
  messages: Array<{
    role: string;
    content: string | null;
    tool_calls?: Array<{ id: string; function: { name: string } }>;
    tool_call_id?: string;
  }>;
  tools?: Array<{ function: { name: string } }>;
  tool_choice?: unknown;
  response_format?: { type: string };
  max_tokens?: number;
}

interface FamilyOutcome {
  familyId: string;
  decisionDisplay: string;
  verdict?: { abstainReason?: { reason: string; observed: number } };
  confirmation?: { status: string; blocker?: string };
}

afterAll(removeTemporaryDirectories);

async function run(input: {
  label: string;
  families?: readonly string[];
  nextMoves?: Record<string, StubNextMove>;
  supportedParameters?: Record<string, string[]>;
  // One shortlisted candidate keeps a run of three families short.
  topOne?: boolean;
  estimateFirst?: boolean;
  args?: readonly string[];
  fixture?: (label: string) => Promise<{ root: string; repo: string }>;
  traces?: (root: string, repo: string) => Promise<string>;
}) {
  const { root, repo } = await (input.fixture ?? lookupTableFixtureCopy)(
    input.label,
  );
  const traces =
    (await input.traces?.(root, repo)) ??
    (await lookupTableCases(root, input.families));
  const policy = join(root, "policy.json");
  await writeFile(policy, JSON.stringify({ shortlistTop: 1 }));
  const stub = await startStub({
    ...(input.nextMoves === undefined ? {} : { nextMoves: input.nextMoves }),
    supportedParameters: input.supportedParameters ?? {},
  });
  const cli = (command: readonly string[]) =>
    runCli(
      [
        ...command,
        "--traces",
        traces,
        "--base-url",
        `http://127.0.0.1:${stub.port}/v1`,
        "--api-key-env",
        apiKeyEnv,
        ...(input.topOne === true ? ["--policy", policy] : []),
        ...(input.args ?? []),
        "--output",
        "json",
        "--repo",
        repo,
      ],
      { env: { [apiKeyEnv]: secret } },
    );
  try {
    const estimate =
      input.estimateFirst === true ? await cli(["estimate"]) : undefined;
    const result = await cli(["init", "--through", "report"]);
    const requests = stub.getRequests() as unknown as StubRequest[];
    const storeRoot = join(repo, ".rightmodeler");
    const output = JSON.parse(result.stdout) as {
      reportPath: string;
      familyOutcomes: FamilyOutcome[];
    };
    return {
      repo,
      estimate,
      result,
      outcome: (familyId: string) =>
        output.familyOutcomes.find((entry) => entry.familyId === familyId),
      candidateRequests: requests.filter(
        ({ model }) => !judgeModels.has(model),
      ),
      judgeRequests: requests.filter(({ model }) => judgeModels.has(model)),
      ledger: await readLedger(new FsStore(storeRoot), "project"),
      report: await readFile(output.reportPath, "utf8"),
      storeRoot,
    };
  } finally {
    await stub.close();
  }
}

function userText(request: StubRequest): string {
  return request.messages.find(({ role }) => role === "user")?.content ?? "";
}

// The cells of a family's row in the tool and JSON step table, after the family name.
function toolRow(report: string, family: string): string[] | undefined {
  return report
    .split("\n")
    .find((line) => line.startsWith(`| ${family} | acme/`))
    ?.split(" | ")
    .slice(1)
    .map((cell) => cell.replace(/ \|$/u, ""));
}

describe("lookup-table app with tool and JSON reference cases", () => {
  it("recommends router, and chat-agent unconfirmed, from both case files", async () => {
    const agent = await run({
      label: "lookup-tools-agent",
      families: ["router", "chat-agent"],
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
      topOne: true,
    });

    expect(agent.result.code, agent.result.stderr).toBe(1);
    expect(agent.outcome("router")?.decisionDisplay).toBe("recommend");
    expect(agent.outcome("chat-agent")).toMatchObject({
      decisionDisplay: "recommend (unconfirmed)",
      confirmation: { status: "blocked", blocker: confirmationBlocker },
    });
    // The four text cases of the first file sit on the tools call site without tools.
    expect(
      warningMessages(agent.result.stderr, "family_cases_left_out"),
    ).toEqual([
      "Family chat-agent: 4 of 88 traced cases were left out of the replay sample: 4 came from a call site that needs tools the traces did not record.",
    ]);

    const agentRequests = agent.candidateRequests.filter((request) =>
      userText(request).startsWith("Where is my order?"),
    );
    const textRequests = agent.candidateRequests.filter(
      (request) => !agentRequests.includes(request),
    );
    expect(agentRequests.length).toBeGreaterThan(0);
    for (const request of agentRequests) {
      expect(request.tools?.map(({ function: fn }) => fn.name)).toEqual([
        "lookupOrder",
        "refundOrder",
        "searchHelp",
      ]);
      expect(request.tool_choice).toBe("auto");
      expect(request.response_format).toBeUndefined();
    }
    // Second steps carry the recorded call and its result; no tool is run.
    const secondSteps = agentRequests.filter(
      ({ messages }) => messages.length === 4,
    );
    expect(secondSteps.length).toBeGreaterThan(0);
    for (const { messages } of secondSteps) {
      expect(messages[2]).toMatchObject({ role: "assistant", content: null });
      expect(messages[2]!.tool_calls?.[0]?.function.name).toBe("lookupOrder");
      expect(messages[3]).toMatchObject({
        role: "tool",
        tool_call_id: messages[2]!.tool_calls?.[0]?.id,
      });
    }
    expect(textRequests.length).toBeGreaterThan(0);
    for (const request of textRequests) {
      expect(request.tools).toBeUndefined();
      expect(request.tool_choice).toBeUndefined();
      expect(request.response_format).toBeUndefined();
      expect(request.max_tokens).toBe(256);
    }
    // The same call renders the same on both sides, so it is not sent to the
    // judge; the report says how many answers were identical.
    const callJudged = agent.judgeRequests.filter(({ messages }) =>
      messages[1]!.content!.includes(
        "<<<UNTRUSTED CANDIDATE>>>\ntool call: lookupOrder ",
      ),
    );
    expect(callJudged).toEqual([]);
    expect(agent.report).toMatch(
      /answers? (?:was|were) identical to the accepted one and not sent to the judge/u,
    );

    expect(toolRow(agent.report, "chat-agent")?.slice(1)).toEqual([
      expect.stringMatching(/^[1-9]\d*$/u),
      "0",
      "0",
      "0",
    ]);
    expect(agent.report).toContain(toolSentence);
    expect(agent.report).toContain(
      `\n| chat-agent | confirmation | ${confirmationBlocker} |  |\n`,
    );
  });

  it("recommends enrich-summary and triage-ticket from both case files", async () => {
    const triage = await run({
      label: "lookup-tools-triage",
      families: ["enrich-summary", "triage-ticket"],
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
      topOne: true,
    });

    expect(triage.result.code, triage.result.stderr).toBe(1);
    for (const family of ["enrich-summary", "triage-ticket"]) {
      expect(triage.outcome(family)?.decisionDisplay, family).toBe("recommend");
    }
    const tickets = triage.candidateRequests.filter((request) =>
      userText(request).startsWith("Ticket "),
    );
    expect(tickets.length).toBeGreaterThan(0);
    for (const request of tickets) {
      expect(request.tools?.map(({ function: fn }) => fn.name)).toEqual([
        "routeTicket",
      ]);
      expect(request.tool_choice).toBe("required");
    }
    expect(toolRow(triage.report, "triage-ticket")?.slice(1)).toEqual([
      expect.stringMatching(/^[1-9]\d*$/u),
      "0",
      "0",
      "0",
    ]);
  });

  it("recommends enrich-keywords and extract-invoice from both case files, within the estimate", async () => {
    const forms = await run({
      label: "lookup-tools-forms",
      families: ["enrich-keywords", "extract-invoice"],
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
      topOne: true,
      estimateFirst: true,
    });

    expect(forms.estimate?.code, forms.estimate?.stderr).toBe(0);
    expect(forms.result.code, forms.result.stderr).toBe(1);
    for (const family of ["enrich-keywords", "extract-invoice"]) {
      expect(forms.outcome(family)?.decisionDisplay, family).toBe("recommend");
    }
    // The estimate plans the run, so it is the one that names the cases left out.
    expect(
      warningMessages(forms.estimate!.stderr, "family_cases_left_out"),
    ).toEqual([
      "Family extract-invoice: 4 of 88 traced cases were left out of the replay sample: 4 came from a call site that needs a response schema the traces did not record.",
    ]);
    const invoices = forms.candidateRequests.filter((request) =>
      userText(request).startsWith("Invoice "),
    );
    expect(invoices.length).toBeGreaterThan(0);
    for (const request of invoices) {
      expect(request.tools).toBeUndefined();
      expect(request.response_format?.type).toBe("json_schema");
    }
    expect(toolRow(forms.report, "extract-invoice")?.slice(1)).toEqual([
      expect.stringMatching(/^[1-9]\d*$/u),
      "0",
      "0",
      "0",
    ]);
    const estimate = JSON.parse(forms.estimate!.stdout) as {
      projectedCostUsd: number;
      shortlist: Array<{ stepId: string; candidateIds: string[] }>;
    };
    expect(
      estimate.shortlist.find(({ stepId }) => stepId === extractStep)
        ?.candidateIds,
      // The held-out cases carry one candidate: the first in rank order is
      // acme/small-1, the recorded model's newer sibling.
    ).toEqual(["acme/small-1"]);
    const spent = forms.ledger.spendEvents.reduce(
      (total, { costUsd }) => total + costUsd,
      0,
    );
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(estimate.projectedCostUsd);
  });

  it("fails a call to a tool that was not offered and arguments or JSON that break the schema, with no judge request", async () => {
    const invalid = await run({
      label: "lookup-tools-invalid",
      families: ["triage-ticket", "extract-invoice"],
      nextMoves: {
        "acme/small-1": "unknown_tool",
        "acme/lite-1": "break_schema",
      },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
    });

    expect(invalid.result.code, invalid.result.stderr).toBe(0);
    for (const family of ["triage-ticket", "extract-invoice"]) {
      expect(invalid.outcome(family)?.decisionDisplay, family).not.toMatch(
        /^recommend/u,
      );
    }
    expect(invalid.candidateRequests.length).toBeGreaterThan(0);
    expect(invalid.judgeRequests).toEqual([]);
    expect(
      invalid.ledger.spendEvents.filter(({ actor }) => actor === "judge"),
    ).toEqual([]);
    const executions = new Map(
      invalid.ledger.executions.map((execution) => [
        execution.executionId,
        execution,
      ]),
    );
    const outcomes = new Set(
      invalid.ledger.assessments.map((assessment) => {
        const execution = executions.get(assessment.executionId)!;
        const ref = assessment.artifactRef as {
          deterministic: boolean;
          outcome: string;
          reason: string;
        };
        expect(assessment).toMatchObject({
          evaluatorId: "next-move-validity",
          rubricVersion: "next-move-v1",
          passed: false,
          score: 0,
        });
        expect(ref).toMatchObject({
          deterministic: true,
          outcome: "invalid_output",
        });
        return `${execution.candidateId} ${execution.stepId === triageStep ? "triage" : execution.stepId === extractStep ? "extract" : execution.stepId} ${ref.reason}`;
      }),
    );
    expect(invalid.ledger.assessments).toHaveLength(executions.size);
    expect([...outcomes].sort()).toEqual([
      "acme/lite-1 extract schema",
      "acme/lite-1 triage arguments_schema",
      "acme/small-1 extract unknown_tool",
      "acme/small-1 triage unknown_tool",
    ]);
  });

  it("asks the judge about a call to another offered tool, and counts a cut-off answer as no answer", async () => {
    const moves = await run({
      label: "lookup-tools-moves",
      families: ["chat-agent"],
      nextMoves: { "acme/small-1": "other_tool", "acme/lite-1": "cut_off" },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
    });

    expect(moves.result.code, moves.result.stderr).toBe(0);
    expect(moves.outcome("chat-agent")?.decisionDisplay).not.toMatch(
      /^recommend/u,
    );
    const byCandidate = (candidateId: string) =>
      moves.ledger.executions.filter(
        (execution) => execution.candidateId === candidateId,
      );
    const otherTool = byCandidate("acme/small-1");
    const cutOff = byCandidate("acme/lite-1");
    expect(otherTool.length).toBeGreaterThan(0);
    expect(cutOff.length).toBeGreaterThan(0);
    // Every answer of the candidate that calls another tool goes to the judge, twice.
    expect(moves.judgeRequests).toHaveLength(2 * otherTool.length);
    const refunds = moves.judgeRequests.filter(({ messages }) =>
      messages[1]!.content!.includes(
        "<<<UNTRUSTED CANDIDATE>>>\ntool call: refundOrder ",
      ),
    );
    expect(refunds.length).toBeGreaterThan(0);
    for (const { messages } of refunds) {
      expect(messages[1]!.content).toContain(
        "<<<UNTRUSTED REFERENCE>>>\ntool call: lookupOrder ",
      );
    }
    // Each refund call is judged divergent in both orders; the text answers after a tool
    // result are judged equivalent.
    const otherToolIds = new Set(
      otherTool.map(({ executionId }) => executionId),
    );
    const verdicts = moves.ledger.assessments
      .filter(({ executionId }) => otherToolIds.has(executionId))
      .map(
        ({ artifactRef }) =>
          (artifactRef as { evidence: { positionSwapVerdicts: string[] } })
            .evidence.positionSwapVerdicts,
      );
    expect(verdicts).toHaveLength(otherTool.length);
    expect(
      verdicts.filter((pair) => pair.join() === "divergent,divergent"),
    ).toHaveLength(refunds.length / 2);
    expect(
      verdicts.filter((pair) => pair.join() === "equivalent,equivalent"),
    ).toHaveLength(otherTool.length - refunds.length / 2);
    const assessed = new Set(
      moves.ledger.assessments.map(({ executionId }) => executionId),
    );
    for (const execution of cutOff) {
      expect(execution).toMatchObject({
        terminalOutcome: "failure",
        attribution: "silent-failure",
      });
      expect(assessed.has(execution.executionId)).toBe(false);
    }
  });

  it("says the answers were cut off at the output limit, counts them in the screening table, and names the action that helps", async () => {
    const cut = await run({
      label: "lookup-tools-cut-off",
      families: ["triage-ticket"],
      nextMoves: { "acme/lite-1": "cut_off" },
      supportedParameters: capable("acme/lite-1"),
      args: ["--candidate", "acme/lite-1"],
    });

    expect(cut.result.code, cut.result.stderr).toBe(0);
    const screened = cut.ledger.executions.filter(
      ({ candidateId, corpusSplit }) =>
        candidateId === "acme/lite-1" && corpusSplit === "shortlist",
    ).length;
    expect(screened).toBeGreaterThan(0);
    expect(cut.report).toContain(
      `| triage-ticket | acme/lite-1 | 0.175 | 0/0 (0.0%); no answer on ${screened} of ${screened} cases, cut off at the output limit | fail |`,
    );
    expect(cut.report).toMatch(
      new RegExp(
        `^\\| triage-ticket \\| answers-cut-off \\| ${screened} of ${screened} answers of acme/lite-1 were cut off at the replay output limit, so more cases will not help; try another candidate with --candidate <id>, or, for a reasoning candidate, set reasoningOutputTokens in the --policy file and rerun with a fresh store\\. \\| [0-9a-f]{64}(?:, [0-9a-f]{64})* \\|$`,
        "mu",
      ),
    );
    expect(cut.report).not.toContain("collect-evidence");
  });

  it("abstains no_capable_candidates on a tool family when no catalog model declares tool support", async () => {
    const none = await run({
      label: "lookup-tools-no-capable",
      families: ["triage-ticket"],
    });

    expect(none.result.code, none.result.stderr).toBe(0);
    expect(none.outcome("triage-ticket")).toMatchObject({
      decisionDisplay: "abstain",
      verdict: { abstainReason: { reason: "no_capable_candidates" } },
    });
    expect(
      warningMessages(none.result.stderr, "shortlist_no_capable_candidates"),
    ).toEqual([
      `Family triage-ticket, step ${triageStep}: No model other than the current one supports tool calls, which this call site needs, among the 6 models the provider catalog lists. If the catalog publishes no supported parameters, pass --catalog-reference <url> naming the upstream's public model list. A swap has to work at every call site of the family, so nothing is replayed for it.`,
    ]);
    expect(none.candidateRequests).toEqual([]);
    expect(none.judgeRequests).toEqual([]);
  });

  it("reports a pricier named candidate on a tool family as report only, without asking the judge's preference", async () => {
    const pricier = await run({
      label: "lookup-tools-pricier",
      families: ["triage-ticket"],
      nextMoves: { "acme/max-1": "same" },
      supportedParameters: capable("acme/max-1"),
      args: ["--candidate", "acme/max-1"],
    });

    expect(pricier.result.code, pricier.result.stderr).toBe(0);
    expect(pricier.outcome("triage-ticket")?.decisionDisplay).toBe(
      "recommend (report only)",
    );
    expect(pricier.report).toContain(
      "The judge's preference is not asked on tool-call answers.",
    );
    // Its moves are the recorded ones, so they are not sent to the judge.
    expect(pricier.report).toMatch(/identical to the accepted one/u);
    expect(
      pricier.judgeRequests.filter(({ messages }) =>
        messages[0]!.content!.startsWith(
          "You are a strict evaluation judge comparing two responses to the same request.",
        ),
      ),
    ).toEqual([]);
    expect(pricier.ledger.preferences).toEqual([]);
  });

  it("reports a pricier named candidate on a tool loop as report only, with its confirmation blocker kept in the Confirm table", async () => {
    const pricier = await run({
      label: "lookup-tools-pricier-loop",
      families: ["chat-agent"],
      nextMoves: { "acme/max-1": "same" },
      supportedParameters: capable("acme/max-1"),
      args: ["--candidate", "acme/max-1"],
    });

    expect(pricier.result.code, pricier.result.stderr).toBe(0);
    expect(JSON.parse(pricier.result.stdout)).toMatchObject({
      recommendationExists: false,
      reportOnlyExists: true,
    });
    expect(pricier.outcome("chat-agent")).toMatchObject({
      decisionDisplay: "recommend (report only)",
      confirmation: { status: "blocked", blocker: confirmationBlocker },
    });
    expect(pricier.report).toContain(
      "\n| chat-agent | recommend (report only) | judge: ",
    );
    expect(pricier.report).toContain("\n## Blocked families\n\nNone.\n");
    expect(pricier.report).toMatch(
      /^\| chat-agent \| blocked \| 0 \| .* \| Missing --modeb-config for cascade confirmation\. \|$/mu,
    );
  });

  it("names a pricier candidate once, with every family where it costs more", async () => {
    const pricier = await run({
      label: "lookup-tools-pricier-two-families",
      families: ["chat-agent", "triage-ticket"],
      nextMoves: { "acme/max-1": "same" },
      supportedParameters: capable("acme/max-1"),
      args: ["--candidate", "acme/max-1"],
    });

    expect(pricier.result.code, pricier.result.stderr).toBe(0);
    expect(
      warningMessages(pricier.result.stderr, "report_only_candidate"),
    ).toEqual([
      expect.stringMatching(
        /^acme\/max-1 costs more than the recorded model in families chat-agent \(recorded [^,]+, 3 vs [\d.]+ USD per million tokens\), triage-ticket \(recorded [^,]+, 3 vs [\d.]+ USD per million tokens\); it is replayed, judged and reported, and rightmodeler will not open a pull request for it\.$/u,
      ),
    ]);
  });

  // triage.ts sets toolChoice, so its call site needs a recorded tool choice. Cases whose
  // lines lose tool_choice are left out by name; estimate plans the run without spending.
  for (const [label, dropped] of [
    ["four", 4],
    ["all", 84],
  ] as const) {
    it(`leaves out triage-ticket cases that record no tool choice: ${label} of them`, async () => {
      const { root, repo } = await lookupTableFixtureCopy(
        `lookup-tools-no-choice-${label}`,
      );
      const traces = await lookupTableCases(root, ["triage-ticket"]);
      const file = join(traces, "lookup-table-app-tools.jsonl");
      const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
      expect(lines).toHaveLength(84);
      await writeFile(
        file,
        `${lines
          .map((line, index) => {
            const { tool_choice: _choice, ...rest } = JSON.parse(
              line,
            ) as Record<string, unknown>;
            return index < dropped ? JSON.stringify(rest) : line;
          })
          .join("\n")}\n`,
      );
      const stub = await startStub({
        supportedParameters: capable("acme/small-1", "acme/lite-1"),
      });
      let result;
      try {
        result = await runCli(
          [
            "estimate",
            "--traces",
            traces,
            "--base-url",
            `http://127.0.0.1:${stub.port}/v1`,
            "--api-key-env",
            apiKeyEnv,
            "--output",
            "json",
            "--repo",
            repo,
          ],
          { env: { [apiKeyEnv]: secret } },
        );
        expect(stub.getRequests()).toEqual([]);
      } finally {
        await stub.close();
      }

      expect(result.code, result.stderr).toBe(0);
      // With no case left, the family abstains instead of warning.
      expect(warningMessages(result.stderr, "family_cases_left_out")).toEqual(
        dropped === 84
          ? []
          : [
              `Family triage-ticket: ${dropped} of 84 traced cases were left out of the replay sample: ${dropped} came from a call site that needs a tool choice the traces did not record.`,
            ],
      );
      const plan = (
        (await readStageArtifact(join(repo, ".rightmodeler"), "shortlist")) as {
          familyPlans: Array<{
            familyId: string;
            cases: number;
            abstainReason?: { reason: string };
          }>;
        }
      ).familyPlans.find(({ familyId }) => familyId === "triage-ticket");
      if (dropped === 84) {
        expect(plan?.abstainReason?.reason).toBe(
          "bound_call_sites_not_replayable",
        );
      } else {
        expect(plan?.abstainReason).toBeUndefined();
      }
    });
  }
});

describe("a family keyed to a call site without tools and one with tools", () => {
  // Decisions section 19: the outcome when the tools step can be served by no model.
  it("needs tools on both steps when tool cases spread over both, and abstains no_capable_candidates with no spend", async () => {
    const mixed = await run({
      label: "lookup-tools-mixed-text",
      traces: async (root, repo) => {
        await writeFile(
          join(repo, "src/lib/triage-text.ts"),
          [
            'import { generateText } from "ai";',
            "",
            'import { LAYER, modelFor } from "./models";',
            "",
            "export async function triageByText(ticket: string) {",
            "  const { text } = await generateText({",
            "    model: modelFor(LAYER.triage),",
            '    system: "Send the ticket to the right support queue.",',
            "    prompt: ticket,",
            '    telemetry: { functionId: "triage-ticket" },',
            "  });",
            "  return text;",
            "}",
            "",
          ].join("\n"),
        );
        const dir = await lookupTableCases(root, ["triage-ticket"]);
        await writeFile(
          join(dir, "triage-text.jsonl"),
          Array.from({ length: 84 }, (_, index) =>
            JSON.stringify({
              name: "triage-ticket",
              case_id: `triage-text-${index + 1}`,
              model: "acme/large-1",
              messages: [
                {
                  role: "system",
                  content: "Send the ticket to the right support queue.",
                },
                { role: "user", content: `Ticket ${index + 1}: route me.` },
              ],
              response: {
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "billing" },
                    finish_reason: "stop",
                  },
                ],
              },
              usage: { prompt_tokens: 30, completion_tokens: 2 },
            }),
          )
            .map((line) => `${line}\n`)
            .join(""),
        );
        return dir;
      },
    });

    expect(mixed.result.code, mixed.result.stderr).toBe(0);
    const shortlist = (await readStageArtifact(
      mixed.storeRoot,
      "shortlist",
    )) as {
      steps: Array<{ family: string; needsTools: boolean }>;
    };
    expect(
      shortlist.steps
        .filter(({ family }) => family === "triage-ticket")
        .map(({ needsTools }) => needsTools),
    ).toEqual([true, true]);
    // Both steps abstain; the family is named once.
    expect(
      warningMessages(mixed.result.stderr, "shortlist_no_capable_candidates"),
    ).toHaveLength(1);
    expect(mixed.outcome("triage-ticket")).toMatchObject({
      verdict: { abstainReason: { reason: "no_capable_candidates" } },
    });
    expect(mixed.candidateRequests).toEqual([]);
    expect(mixed.ledger.spendEvents).toEqual([]);
  });

  // Decisions section 22: a family is not replayed when one of its steps has no capable model.
  it("replays nothing for a family whose tools step no model can serve, though its JSON step has candidates", async () => {
    const mixed = await run({
      label: "lookup-tools-mixed-json",
      estimateFirst: true,
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      // The cheaper models answer JSON but declare no tool support.
      supportedParameters: {
        "acme/small-1": ["response_format"],
        "acme/lite-1": ["response_format"],
      },
      traces: async (root, repo) => {
        await writeFile(
          join(repo, "src/lib/extract-tool.ts"),
          [
            'import { generateText, tool } from "ai";',
            'import { z } from "zod";',
            "",
            'import { LAYER, modelFor } from "./models";',
            "",
            "export async function extractWithTool(invoice: string) {",
            "  const { toolCalls } = await generateText({",
            "    model: modelFor(LAYER.vision),",
            "    prompt: invoice,",
            "    tools: {",
            "      routeTicket: tool({ inputSchema: z.object({ queue: z.string() }) }),",
            "    },",
            '    telemetry: { functionId: "extract-invoice" },',
            "  });",
            "  return toolCalls;",
            "}",
            "",
          ].join("\n"),
        );
        const dir = await lookupTableCases(root, ["extract-invoice"]);
        const triage = (
          await readFile(
            join(
              await lookupTableCases(join(root, "triage"), ["triage-ticket"]),
              "lookup-table-app-tools.jsonl",
            ),
            "utf8",
          )
        )
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const record = JSON.parse(line) as { case_id: string };
            return JSON.stringify({
              ...record,
              name: "extract-invoice",
              case_id: record.case_id.replace("triage-ticket", "extract-tool"),
            });
          });
        await writeFile(
          join(dir, "extract-tool.jsonl"),
          triage.map((line) => `${line}\n`).join(""),
        );
        return dir;
      },
    });

    expect(mixed.result.code, mixed.result.stderr).toBe(0);
    const shortlist = (await readStageArtifact(
      mixed.storeRoot,
      "shortlist",
    )) as {
      steps: Array<{
        stepId: string;
        family: string;
        needsTools: boolean;
        needsStructuredOutput: boolean;
      }>;
    };
    expect(
      shortlist.steps
        .filter(({ family }) => family === "extract-invoice")
        .map(({ stepId, needsTools, needsStructuredOutput }) => ({
          json: stepId === extractStep,
          needsTools,
          needsStructuredOutput,
        }))
        .sort((left, right) => Number(left.json) - Number(right.json)),
    ).toEqual([
      { json: false, needsTools: true, needsStructuredOutput: false },
      { json: true, needsTools: false, needsStructuredOutput: true },
    ]);
    const toolStep = shortlist.steps.find(
      ({ family, stepId }) =>
        family === "extract-invoice" && stepId !== extractStep,
    )!.stepId;
    // Printed once for the family, naming the step no model can serve, by the
    // estimate and again by init.
    for (const output of [mixed.estimate!.stderr, mixed.result.stderr]) {
      expect(
        warningMessages(output, "shortlist_no_capable_candidates"),
      ).toEqual([
        `Family extract-invoice, step ${toolStep}: No model other than the current one supports tool calls, which this call site needs, among the 6 models the provider catalog lists. If the catalog publishes no supported parameters, pass --catalog-reference <url> naming the upstream's public model list. A swap has to work at every call site of the family, so nothing is replayed for it.`,
      ]);
    }
    // The estimate plans no candidate call for either step.
    const estimate = JSON.parse(mixed.estimate!.stdout) as {
      projectedCostUsd: number;
      shortlist: Array<{ stepId: string; candidateIds: string[] }>;
    };
    expect(
      estimate.shortlist
        .filter(({ stepId }) => stepId === extractStep || stepId === toolStep)
        .map(({ candidateIds }) => candidateIds),
    ).toEqual([[], []]);
    expect(estimate.projectedCostUsd).toBe(0);
    // The JSON step, which has candidates, is not replayed either.
    expect(mixed.candidateRequests).toEqual([]);
    expect(mixed.judgeRequests).toEqual([]);
    expect(mixed.ledger.spendEvents).toEqual([]);
    expect(mixed.outcome("extract-invoice")).toMatchObject({
      decisionDisplay: "abstain",
      verdict: { abstainReason: { reason: "no_capable_candidates" } },
    });
  });
});

describe("tool loop capture from AI SDK 7", () => {
  it("replays the real span file of a two-step tool loop", async () => {
    const loop = await run({
      label: "tool-loop",
      fixture: toolLoopFixtureCopy,
      traces: async () => toolLoopTracesPath,
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: capable("acme/small-1", "acme/lite-1"),
      topOne: true,
    });

    // An unconfirmed recommendation is not an effective one, so init exits 0.
    expect(loop.result.code, loop.result.stderr).toBe(0);
    expect(loop.outcome("order-agent")).toMatchObject({
      decisionDisplay: "recommend (unconfirmed)",
      confirmation: { status: "blocked", blocker: confirmationBlocker },
    });
    for (const request of loop.candidateRequests) {
      expect(request.tools?.map(({ function: fn }) => fn.name)).toEqual([
        "lookupOrder",
      ]);
    }
  });
});
