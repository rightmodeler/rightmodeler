import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, setupStateKey, type JsonValue } from "@rightmodeler/core";
import { toolJudgeTask, type ToolDefinition } from "@rightmodeler/kernel";
import { createMatcherRegistry, scan } from "@rightmodeler/scanner";
import { afterEach, describe, expect, it } from "vitest";

import {
  evidenceQuestionIdentity,
  releasePolicy,
  replayOutputCap,
  requestExtrasDigest,
  runPipeline,
  type FamilyPlan,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import { markReadByEarlierVersion } from "./test-utils/earlier-reader.js";
import { commitGitFixture, makeGitFixture } from "./test-utils/git-fixture.js";

// Planning tool and JSON cases from the AI SDK app and its legacy capture, whose
// spans record each call's tool definitions, tool choice and object schema.

const temporaryDirectories: string[] = [];
const aiSdkAppPath = fileURLToPath(
  new URL("../../../fixtures/ai-sdk-app", import.meta.url),
);
const legacyCapture = fileURLToPath(
  new URL("../../../fixtures/traces/ai-sdk-v7-legacy.jsonl", import.meta.url),
);

interface PlanCase {
  family: string;
  caseId: string;
  stepId: string;
  trajectoryId: string;
  task: string;
  maxOutputTokens: number;
  tools?: ToolDefinition[];
  toolChoice?: JsonValue;
  responseFormat?: JsonValue;
  referenceOutput: JsonValue;
}

interface PlanArtifact {
  familyPlans: FamilyPlan[];
  steps: Array<{
    family: string;
    stepId: string;
    needsTools: boolean;
    needsStructuredOutput: boolean;
  }>;
  cases: PlanCase[];
}

interface IngestStep {
  trajectoryId: string;
  output: JsonValue;
  usage?: { inputTokens: number; outputTokens: number };
}

interface Warning {
  code: string;
  message: string;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixtureRepo(
  label: string,
  files: Record<string, string> = {},
): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), `rightmodeler-tools-${label}-`));
  temporaryDirectories.push(root);
  const repo = await makeGitFixture(root, aiSdkAppPath, "ai-sdk-app");
  if (Object.keys(files).length > 0) {
    for (const [path, content] of Object.entries(files)) {
      await writeFile(join(repo, path), content);
    }
    await commitGitFixture(repo, "Edit fixture");
  }
  return { root, repo };
}

// The capture repeated under new trace ids, so each family has enough cases to
// clear the held-out floor, with the named span attributes removed.
async function capture(
  root: string,
  copies: number,
  dropped: readonly string[] = [],
): Promise<string> {
  const lines = (await readFile(legacyCapture, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0);
  const out: string[] = [];
  for (let copy = 0; copy < copies; copy += 1) {
    for (const line of lines) {
      const record = JSON.parse(line) as {
        resourceSpans: Array<{
          scopeSpans: Array<{
            spans: Array<{
              traceId: string;
              attributes: Array<{ key: string }>;
            }>;
          }>;
        }>;
      };
      for (const resourceSpan of record.resourceSpans) {
        for (const scopeSpan of resourceSpan.scopeSpans) {
          for (const span of scopeSpan.spans) {
            span.traceId = `${copy.toString(16).padStart(2, "0")}${span.traceId.slice(2)}`;
            span.attributes = span.attributes.filter(
              ({ key }) => !dropped.includes(key),
            );
          }
        }
      }
      out.push(JSON.stringify(record));
    }
  }
  const path = join(root, `capture-${copies}-${dropped.length}.jsonl`);
  await writeFile(path, `${out.join("\n")}\n`);
  return path;
}

function reporter(warnings: Warning[]): Reporter {
  return new Reporter("json", {
    stdout: () => undefined,
    stderr: (text) => {
      for (const line of text.split("\n").filter(Boolean)) {
        const value = JSON.parse(line) as Warning & { event?: string };
        if (value.event === "warning") {
          warnings.push({ code: value.code, message: value.message });
        }
      }
    },
  });
}

async function readSetupState(storeRoot: string) {
  const store = new FsStore(storeRoot);
  const entry = (await store.get(setupStateKey("project")))!;
  return {
    store,
    entry,
    state: JSON.parse(Buffer.from(entry.body).toString("utf8")) as {
      stages: Record<string, { outputKey: string }>;
    },
  };
}

async function artifact<T>(storeRoot: string, stage: string): Promise<T> {
  const { store, state } = await readSetupState(storeRoot);
  return JSON.parse(
    Buffer.from(
      (await store.get(state.stages[stage]!.outputKey))!.body,
    ).toString("utf8"),
  ) as T;
}

async function shortlist(
  root: string,
  repo: string,
  traces: string | undefined,
  options: Partial<PipelineOptions> = {},
): Promise<{ plan: PlanArtifact; warnings: Warning[]; storeRoot: string }> {
  const storeRoot = join(root, "store");
  const warnings: Warning[] = [];
  await runPipeline({
    repo,
    store: storeRoot,
    ...(traces === undefined ? {} : { traces }),
    through: "shortlist",
    reporter: reporter(warnings),
    ...options,
  });
  return {
    plan: await artifact<PlanArtifact>(storeRoot, "shortlist"),
    warnings,
    storeRoot,
  };
}

function familyPlan(plan: PlanArtifact, familyId: string): FamilyPlan {
  const found = plan.familyPlans.find((entry) => entry.familyId === familyId);
  expect(found, `no plan for ${familyId}`).toBeDefined();
  return found!;
}

function siteOf(repo: string, path: string): string {
  return scan(repo, createMatcherRegistry(), "project").find(
    ({ callSite }) => callSite.path === path,
  )!.stepId;
}

describe("planning tool and JSON cases", () => {
  it("places tool and object cases on their call sites with what they are sent with, and leaves text cases as they are", async () => {
    const { root, repo } = await fixtureRepo("plan");
    const { plan, storeRoot } = await shortlist(
      root,
      repo,
      await capture(root, 12),
    );
    const ingest = await artifact<{ runs: Array<{ steps: IngestStep[] }> }>(
      storeRoot,
      "ingest",
    );
    const corpus = await artifact<{ corpusVersionId: string }>(
      storeRoot,
      "corpus",
    );
    const steps = ingest.runs.flatMap((run) => run.steps);
    const recordedOutputTokens = (planCase: PlanCase): number =>
      steps.find(
        (step) =>
          step.trajectoryId === planCase.trajectoryId &&
          JSON.stringify(step.output) ===
            JSON.stringify(planCase.referenceOutput),
      )!.usage!.outputTokens;
    const identity = (familyId: string, requestExtras?: string) =>
      evidenceQuestionIdentity({
        corpusVersionId: corpus.corpusVersionId,
        gatePolicyVersion: releasePolicy(undefined).gate.gatePolicyVersion,
        evaluatorPlan: {
          evaluatorKind: "judge",
          gateMetric: "replacement-quality",
        },
        family: familyId,
        stepIds: familyPlan(plan, familyId).stepIds,
        reproofRequestIds: [],
        ...(requestExtras === undefined ? {} : { requestExtras }),
      });

    for (const [familyId, path, tools, structured] of [
      ["support-agent", "src/support-agent.mjs", true, false],
      ["extract-order", "src/extract.mjs", false, true],
      ["summarize", undefined, false, false],
      ["triage", "src/triage.mjs", false, false],
    ] as const) {
      const family = familyPlan(plan, familyId);
      expect(family.abstainReason, familyId).toBeUndefined();
      if (path !== undefined)
        expect(family.stepIds).toEqual([siteOf(repo, path)]);
      const cases = plan.cases.filter((entry) => entry.family === familyId);
      expect(cases.length, familyId).toBeGreaterThan(0);
      const task = `Evaluate the ${familyId} response for the recorded request.`;
      for (const planCase of cases) {
        expect(planCase.tools !== undefined, familyId).toBe(tools);
        expect(planCase.toolChoice !== undefined, familyId).toBe(tools);
        expect(planCase.responseFormat !== undefined, familyId).toBe(
          structured,
        );
        expect(planCase.task).toBe(
          tools ? toolJudgeTask(task, planCase.tools!) : task,
        );
        expect(planCase.maxOutputTokens).toBe(
          tools || structured
            ? replayOutputCap(true, recordedOutputTokens(planCase))
            : 256,
        );
      }
      for (const step of plan.steps.filter(
        (entry) => entry.family === familyId,
      )) {
        expect(step.needsTools).toBe(tools);
        expect(step.needsStructuredOutput).toBe(structured);
      }
      // Only a family with tool or JSON cases gets a request shape in its id.
      const extras = requestExtrasDigest(
        cases.map(
          ({ caseId, tools, toolChoice, responseFormat, maxOutputTokens }) => ({
            caseId,
            request: {
              ...(tools === undefined ? {} : { tools }),
              ...(toolChoice === undefined
                ? {}
                : { toolChoice: toolChoice as "auto" }),
              ...(responseFormat === undefined
                ? {}
                : {
                    responseFormat: responseFormat as { type: "json_object" },
                  }),
              maxOutputTokens,
            },
          }),
        ),
      );
      expect(extras === undefined, familyId).toBe(!tools && !structured);
      expect(family.evidenceQuestionId, familyId).toBe(
        identity(familyId, extras),
      );
    }
    expect(
      plan.cases.find(({ family }) => family === "support-agent")!.tools,
    ).toMatchObject([{ type: "function", function: { name: "lookup_order" } }]);
    expect(
      plan.cases.find(({ family }) => family === "extract-order")!
        .responseFormat,
    ).toMatchObject({ type: "json_schema", json_schema: { name: "response" } });
  });

  it("leaves tool and object cases out of a login route's sample by name and keeps the text families' plans", async () => {
    const { root, repo } = await fixtureRepo("login");
    const traces = await capture(root, 12);
    const api = await shortlist(root, repo, traces);
    const { root: loginRoot, repo: loginRepo } =
      await fixtureRepo("login-route");
    const login = await shortlist(loginRoot, loginRepo, traces, {
      route: "claude-login",
    });

    const routeWarnings = login.warnings.filter(
      ({ code }) => code === "plan_route_cases_left_out",
    );
    for (const familyId of ["support-agent", "extract-order"]) {
      // Every case of these families is sent with tools or a schema.
      const cases = familyPlan(login.plan, familyId).cases;
      expect(familyPlan(login.plan, familyId).stepIds).toEqual([]);
      expect(familyPlan(login.plan, familyId).leftOutCases).toBe(cases);
      expect(
        login.plan.cases.filter(({ family }) => family === familyId),
      ).toEqual([]);
      expect(
        routeWarnings.filter(({ message }) =>
          message.startsWith(`Family ${familyId}: `),
        ),
      ).toEqual([
        {
          code: "plan_route_cases_left_out",
          message: `Family ${familyId}: ${cases} of ${cases} recorded cases need tools or a response schema, which the claude-login route cannot send, so they were left out of the replay sample.`,
        },
      ]);
    }
    for (const familyId of ["summarize", "triage"]) {
      const loginPlan = familyPlan(login.plan, familyId);
      const apiPlan = familyPlan(api.plan, familyId);
      expect(loginPlan.abstainReason).toBeUndefined();
      expect(loginPlan.stepIds).toEqual(apiPlan.stepIds);
      expect(
        login.plan.cases
          .filter(({ family }) => family === familyId)
          .map(({ caseId, stepId }) => [caseId, stepId]),
      ).toEqual(
        api.plan.cases
          .filter(({ family }) => family === familyId)
          .map(({ caseId, stepId }) => [caseId, stepId]),
      );
    }
    expect(login.plan.steps.some(({ needsTools }) => needsTools)).toBe(false);
  });

  it("says once that traces read by an earlier version kept no tool definitions", async () => {
    const { root, repo } = await fixtureRepo("earlier");
    const first = await shortlist(
      root,
      repo,
      await capture(root, 1, ["ai.prompt.tools"]),
    );
    expect(familyPlan(first.plan, "support-agent").abstainReason).toMatchObject(
      {
        reason: "bound_call_sites_not_replayable",
      },
    );
    expect(
      first.warnings.filter(
        ({ code }) => code === "traces_read_by_earlier_version",
      ),
    ).toEqual([]);

    await markReadByEarlierVersion(first.storeRoot);
    const second = await shortlist(root, repo, undefined);

    expect(
      second.warnings.filter(
        ({ code }) => code === "traces_read_by_earlier_version",
      ),
    ).toEqual([
      {
        code: "traces_read_by_earlier_version",
        message:
          "These traces were read by an earlier rightmodeler, which kept no tool definitions or response schemas. Run init again with --traces <file> to read them.",
      },
    ]);
  });

  it("blames the trace for missing tool definitions only when this version read it", async () => {
    const { root, repo } = await fixtureRepo("earlier-messages");
    const first = await shortlist(
      root,
      repo,
      await capture(root, 12, ["ai.prompt.tools"]),
    );
    const unsendable = (warnings: Warning[]) =>
      warnings
        .filter(({ code }) => code === "recorded_messages_not_replayable")
        .map(({ message }) => message);
    const head =
      "Family support-agent: 72 of 144 recorded cases carry messages the replay cannot send and were left out of the replay sample (first: Recorded message 2 carries tool calls, which replay sends only with tool definitions or a response schema).";
    // This version read the trace, so the trace is what lacks the definitions.
    expect(unsendable(first.warnings)).toEqual([
      `${head} Non-text parts are not replayed, nor are tool calls in a conversation whose trace recorded neither the tool definitions nor a response schema.`,
    ]);

    await markReadByEarlierVersion(first.storeRoot);
    const second = await shortlist(root, repo, undefined);

    // An earlier reader dropped them, so the message names the reader and the
    // way to read the trace again.
    expect(unsendable(second.warnings)).toEqual([
      `${head} Non-text parts are not replayed, nor are tool calls in traces an earlier rightmodeler read, since it kept no tool definitions or response schemas; for those, run init again with --traces <file>.`,
    ]);
  });

  it("stops with no_replayable_call_sites only when no case carries what any call site needs", async () => {
    const textFree = {
      "src/summarize.mjs": "export {};\n",
      "src/summarize-stream.mjs": "export {};\n",
      "src/triage.mjs": "export {};\n",
    };
    const { root, repo } = await fixtureRepo("tools-only", textFree);
    const planned = await shortlist(root, repo, await capture(root, 1));
    expect(familyPlan(planned.plan, "support-agent").holdoutCases).toBe(6);

    const { root: bareRoot, repo: bareRepo } = await fixtureRepo(
      "tools-only-bare",
      textFree,
    );
    await expect(
      shortlist(
        bareRoot,
        bareRepo,
        await capture(bareRoot, 1, ["ai.prompt.tools", "ai.schema"]),
      ),
    ).rejects.toMatchObject({
      code: "no_replayable_call_sites",
      message:
        "No replayable call sites were found: every matched call site needs tools or a response schema, and no recorded case carries the tool definitions or the response schema it needs",
    });
  });
});

describe("replayOutputCap", () => {
  it("keeps 256 for a text case and gives a tool or JSON case twice its recorded answer and 64", () => {
    for (const recorded of [0, 1, 50, 95, 96, 97, 100, 1_000]) {
      expect(replayOutputCap(false, recorded)).toBe(256);
      expect(replayOutputCap(true, recorded)).toBe(
        Math.max(256, 2 * recorded + 64),
      );
    }
    expect(replayOutputCap(true, 96)).toBe(256);
    expect(replayOutputCap(true, 97)).toBe(258);
  });
});

describe("requestExtrasDigest", () => {
  const tools: ToolDefinition[] = [
    {
      type: "function",
      function: { name: "lookup", parameters: { type: "object" } },
    },
  ];
  const base = [
    {
      caseId: "b",
      request: { tools, toolChoice: "auto" as const, maxOutputTokens: 256 },
    },
    { caseId: "a", request: { maxOutputTokens: 256 } },
    {
      caseId: "c",
      request: {
        responseFormat: { type: "json_object" as const },
        maxOutputTokens: 300,
      },
    },
  ];

  it("is absent for a family without tool or JSON cases", () => {
    expect(requestExtrasDigest([])).toBeUndefined();
    expect(
      requestExtrasDigest([{ caseId: "a", request: { maxOutputTokens: 256 } }]),
    ).toBeUndefined();
  });

  it("is stable under case order and text cases, and moves when an extra or a cap moves", () => {
    const digest = requestExtrasDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(requestExtrasDigest([...base].reverse())).toBe(digest);
    expect(
      requestExtrasDigest(base.filter(({ caseId }) => caseId !== "a")),
    ).toBe(digest);
    const changed = [
      base.map((entry) =>
        entry.caseId === "b"
          ? {
              ...entry,
              request: { ...entry.request, toolChoice: "required" as const },
            }
          : entry,
      ),
      base.map((entry) =>
        entry.caseId === "b"
          ? {
              ...entry,
              request: {
                ...entry.request,
                tools: [
                  {
                    type: "function" as const,
                    function: { name: "find", parameters: { type: "object" } },
                  },
                ],
              },
            }
          : entry,
      ),
      base.map((entry) =>
        entry.caseId === "c"
          ? { ...entry, request: { ...entry.request, maxOutputTokens: 400 } }
          : entry,
      ),
      base.map((entry) =>
        entry.caseId === "c" ? { ...entry, caseId: "d" } : entry,
      ),
    ];
    for (const variant of changed) {
      expect(requestExtrasDigest(variant)).not.toBe(digest);
    }
  });

  it("enters the evidence question id only when present", () => {
    const input = {
      corpusVersionId: "corpus",
      gatePolicyVersion: "policy",
      evaluatorPlan: { evaluatorKind: "judge" },
      family: "support",
      stepIds: ["step"],
      reproofRequestIds: [],
    };
    const text = evidenceQuestionIdentity(input);
    expect(
      evidenceQuestionIdentity({ ...input, requestExtras: undefined }),
    ).toBe(text);
    const withExtras = evidenceQuestionIdentity({
      ...input,
      requestExtras: requestExtrasDigest(base)!,
    });
    expect(withExtras).not.toBe(text);
    expect(
      evidenceQuestionIdentity({ ...input, requestExtras: "other" }),
    ).not.toBe(withExtras);
  });
});
