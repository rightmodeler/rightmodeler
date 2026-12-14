import "./test-utils/hermetic-home.js";

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FsStore,
  readLedger,
  reportKey,
  resolveCommand,
  setupStateKey,
  type JsonValue,
} from "@rightmodeler/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  evidenceQuestionIdentity,
  releasePolicy,
  resolveCheckpointedPipelineCorpus,
} from "./pipeline.js";
import { hermeticPath } from "./test-utils/fake-cli.js";
import {
  allFileText,
  divergentAnswers,
  divergentCounts,
  execFileAsync,
  fixtureCopy,
  langgraphFixtureCopy,
  lastStderrEvent,
  lookupTableCases,
  lookupTableFixtureCopy,
  markDivergentAnswers,
  narrowDemoFixtureForApply,
  readStageArtifact,
  type RecordingStubProvider,
  removeTemporaryDirectories,
  runCli,
  secret,
  startGithubStub,
  startRenamedCatalogStub,
  startStub,
  storeText,
  tracesPath,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

describe("built CLI through plan routes", () => {
  const fakeBin = fileURLToPath(
    new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
  );
  const planPrices = fileURLToPath(
    new URL(
      "../../../fixtures/catalogs/plan-route-prices.json",
      import.meta.url,
    ),
  );
  const planPath = hermeticPath(fakeBin, dirname(process.execPath));
  const apiKeyEnv = "RIGHTMODELER_PLAN_E2E_API_KEY";
  const dummyAnthropicKey = "sk-ant-plan-e2e-dummy-must-stay-home";
  const judgeModels = new Set(["zeta/judge-1", "yotta/judge-2"]);
  const loginRemedy =
    "Run claude auth login, then rerun; finished calls are kept.";
  let routed:
    | {
        root: string;
        repo: string;
        baseUrl: string;
        prices: string;
        policy: string;
      }
    | undefined;

  interface StubRecord {
    event: "start" | "end";
    pid: number;
    argv?: string[];
    stdin?: string;
    envNames?: string[];
    outcome?: string;
  }

  beforeAll(() => {
    const root = join(tmpdir(), `rightmodeler-plan-fake-${process.pid}`);
    const record = `${root}.jsonl`;
    const env = { PATH: planPath, PLAN_STUB_RECORD: record };
    const claude = resolveCommand("claude", env);
    const version = spawnSync(claude.file, [...claude.args, "--version"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(version.stdout.trim()).toBe("2.1.282 (Claude Code)");
    const lines = readFileSync(record, "utf8").trim().split("\n");
    rmSync(record, { force: true });
    expect(lines.map((line) => JSON.parse(line).event)).toEqual([
      "start",
      "end",
    ]);
  });

  async function writePlanPrices(
    root: string,
    incumbents: Record<string, { input: string; output: string }> = {
      "acme/large-1": { input: "0.00003", output: "0.00015" },
    },
  ): Promise<string> {
    const catalog = JSON.parse(await readFile(planPrices, "utf8")) as {
      object: string;
      data: unknown[];
    };
    const path = join(root, "plan-prices.json");
    await writeFile(
      path,
      JSON.stringify({
        ...catalog,
        data: [
          ...catalog.data,
          // Synthetic incumbents: the fixtures' recorded models are not on the public list.
          ...Object.entries(incumbents).map(([id, pricing]) => ({
            id,
            type: "language",
            context_window: 128_000,
            pricing,
          })),
        ],
      }),
    );
    return path;
  }

  // The price list's release dates age out of the default window; these tests check routes.
  function priceListArgs(prices: string): string[] {
    return ["--catalog-reference", prices, "--released-since", "2000-01-01"];
  }

  async function writePolicy(root: string, shortlistTop: number) {
    const path = join(root, `policy-${shortlistTop}.json`);
    await writeFile(path, JSON.stringify({ shortlistTop }));
    return path;
  }

  function planEnv(
    root: string,
    name: string,
    extra: NodeJS.ProcessEnv = {},
  ): NodeJS.ProcessEnv {
    return {
      PATH: planPath,
      PLAN_STUB_RECORD: join(root, `${name}.record.jsonl`),
      PLAN_STUB_STATE: join(root, `${name}-state`),
      PLAN_STUB_FAULT: undefined,
      CI: undefined,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      [apiKeyEnv]: secret,
      ...extra,
    };
  }

  async function stubRecords(root: string, name: string) {
    let text: string;
    try {
      text = await readFile(join(root, `${name}.record.jsonl`), "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as StubRecord);
  }

  function modelCalls(records: readonly StubRecord[]): StubRecord[] {
    return records.filter(
      ({ event, argv }) => event === "start" && argv?.includes("--model"),
    );
  }

  function chatModels(stub: RecordingStubProvider): string[] {
    return stub
      .getRequestHeaders()
      .filter(
        ({ method, path }) =>
          method === "POST" && path === "/v1/chat/completions",
      )
      .map(({ model }) => model ?? "");
  }

  function spendProviders(ledger: Awaited<ReturnType<typeof readLedger>>) {
    const providers = (actor: string) => [
      ...new Set(
        ledger.spendEvents
          .filter((event) => event.actor === actor)
          .map(({ provider }) => provider),
      ),
    ];
    return {
      candidates: providers("replay-driver"),
      judge: providers("judge"),
    };
  }

  async function planRouteRun(label: string) {
    const { root, repo } = await fixtureCopy(label);
    const stub = await startStub();
    const baseUrl = `http://127.0.0.1:${stub.port}/v1`;
    const prices = await writePlanPrices(root);
    const policy = await writePolicy(root, 1);
    const args = (command: string, extra: readonly string[] = []) => [
      command,
      "--traces",
      tracesPath,
      "--route",
      "claude-login",
      "--judge-route",
      "api",
      "--base-url",
      baseUrl,
      "--api-key-env",
      apiKeyEnv,
      ...priceListArgs(prices),
      "--policy",
      policy,
      ...extra,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    return { root, repo, stub, baseUrl, prices, policy, args };
  }

  it("replays candidates through claude-login and judges through an API route", async () => {
    const run = await planRouteRun("plan-route");
    try {
      const result = await runCli(run.args("init"), {
        env: planEnv(run.root, "first", {
          ANTHROPIC_API_KEY: dummyAnthropicKey,
        }),
      });

      expect(result.code, result.stderr).toBe(0);
      expect(warningMessages(result.stderr, "plan_route_key_withheld")).toEqual(
        [
          "ANTHROPIC_API_KEY is set; rightmodeler keeps it away from claude so your plan is used, not a key.",
        ],
      );
      // The fake claude lists two Fable models: named once in the run.
      expect(warningMessages(result.stderr, "plan_model_excluded")).toEqual([
        "claude lists claude-fable-5-1, claude-fable-5; they are left out because Claude Code can bill Fable models to usage credits without asking in non-interactive mode.",
      ]);
      const records = await stubRecords(run.root, "first");
      expect(modelCalls(records).length).toBeGreaterThan(0);
      // Every claude start that is not the model list names its model.
      expect(
        records.filter(
          ({ event, argv }) =>
            event === "start" &&
            argv?.[0] === "-p" &&
            !argv.includes("--input-format") &&
            !argv.includes("--model"),
        ),
      ).toEqual([]);
      expect(records.filter(({ event }) => event === "end")).not.toContainEqual(
        expect.objectContaining({ outcome: "leaked-variable" }),
      );
      const chats = chatModels(run.stub);
      expect(chats.length).toBeGreaterThan(0);
      expect(chats.filter((model) => !judgeModels.has(model))).toEqual([]);
      const storeRoot = join(run.repo, ".rightmodeler");
      const store = new FsStore(storeRoot);
      expect(spendProviders(await readLedger(store, "project"))).toEqual({
        candidates: ["claude-login"],
        judge: ["configured-provider"],
      });
      const shortlist = (await readStageArtifact(storeRoot, "shortlist")) as {
        familyPlans: Array<{
          familyId: string;
          evidenceQuestionId: string;
          stepIds: string[];
        }>;
      };
      const { corpusVersionId } = await resolveCheckpointedPipelineCorpus({
        repo: run.repo,
        store,
        storeRoot,
        projectId: "project",
      });
      expect(shortlist.familyPlans.length).toBeGreaterThan(0);
      for (const family of shortlist.familyPlans) {
        const question = {
          corpusVersionId,
          gatePolicyVersion: releasePolicy({ shortlistTop: 1 }).gate
            .gatePolicyVersion,
          evaluatorPlan: {
            evaluatorKind: "judge",
            gateMetric: "replacement-quality",
          },
          family: family.familyId,
          stepIds: family.stepIds,
          reproofRequestIds: [],
        };
        expect(family.evidenceQuestionId).toBe(
          evidenceQuestionIdentity({
            ...question,
            candidateRoute: "claude-login",
          }),
        );
        expect(family.evidenceQuestionId).not.toBe(
          evidenceQuestionIdentity(question),
        );
      }
      const report = await storeText(store, reportKey("project", "report.md"));
      expect(report).toMatch(
        /\nThrough a plan you are signed in to \(list-price equivalent, not billed\): \$\d+\.\d{8}\. Billed through the API route: \$\d+\.\d{8}\.\n/u,
      );
      expect(report).toContain("\n## Model routes\n");
      expect(report).toContain(
        "cannot set temperature or an output limit. Their latency",
      );
      expect(report).not.toContain("left out because");
      expect(report).toMatch(
        /\| candidates \| claude-login \| \d+ \| \d+\.\d{8} \(list-price equivalent\) \|/u,
      );
      expect(report).toMatch(/\| judge \| api \| \d+ \| \d+\.\d{8} \|/u);
      for (const text of [
        result.stdout,
        result.stderr,
        await allFileText(storeRoot),
        await readFile(join(run.root, "first.record.jsonl"), "utf8"),
      ]) {
        expect(text).not.toContain(dummyAnthropicKey);
      }
      routed = run;
    } finally {
      await run.stub.close();
    }
  }, 180_000);

  it("keeps plan-route stages apart from API stages: an identical init --plan keeps them complete, --judge-route claude-login (without --base-url) makes replay stale, and --base-url alone makes shortlist stale", async () => {
    expect(routed).toBeDefined();
    const { root, repo, baseUrl, prices, policy } = routed!;
    const stages = async (extra: readonly string[]) => {
      const result = await runCli(
        [
          "init",
          "--plan",
          "--traces",
          tracesPath,
          ...extra,
          ...priceListArgs(prices),
          "--policy",
          policy,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "plan-only") },
      );
      expect(result.code, result.stderr).toBe(0);
      return Object.fromEntries(
        (
          JSON.parse(result.stdout) as {
            stages: Array<{ stage: string; state: string }>;
          }
        ).stages.map(({ stage, state }) => [stage, state]),
      );
    };

    const identical = await stages([
      "--route",
      "claude-login",
      "--judge-route",
      "api",
      "--base-url",
      baseUrl,
      "--api-key-env",
      apiKeyEnv,
    ]);
    const judgeOnPlan = await stages([
      "--route",
      "claude-login",
      "--judge-route",
      "claude-login",
    ]);
    const apiOnly = await stages([
      "--base-url",
      baseUrl,
      "--api-key-env",
      apiKeyEnv,
    ]);

    expect(new Set(Object.values(identical))).toEqual(new Set(["complete"]));
    expect(judgeOnPlan).toMatchObject({
      shortlist: "complete",
      replay: "stale",
    });
    expect(apiOnly).toMatchObject({ corpus: "complete", shortlist: "stale" });
    expect(await stubRecords(root, "plan-only")).toEqual([]);
  }, 180_000);

  it("drops candidates from the judge's vendor by name under --no-same-vendor-judge and judges the rest through claude-login", async () => {
    const { root, repo } = await fixtureCopy("plan-judge-vendor");
    const stub = await startRenamedCatalogStub({
      "acme/lite-1": "anthropic/claude-haiku-4.5",
    });
    const apiArgs = [
      "--traces",
      tracesPath,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      ...priceListArgs(await writePlanPrices(root)),
      "--policy",
      await writePolicy(root, 2),
      "--output",
      "json",
      "--repo",
      repo,
    ];
    try {
      const result = await runCli(
        [
          "init",
          "--judge-route",
          "claude-login",
          "--no-same-vendor-judge",
          ...apiArgs,
        ],
        { env: planEnv(root, "judge-vendor") },
      );

      expect(result.code, result.stderr).toBe(0);
      expect(
        warningMessages(result.stderr, "judge_vendor_candidates_dropped"),
      ).toEqual([
        "Candidates anthropic/claude-haiku-4.5 were left out: the judge is claude-login (anthropic), and --no-same-vendor-judge keeps it from grading its own vendor. To keep them, judge on the API route (--judge-route api with --base-url) through a catalog that lists a model from a third vendor, name the judge with --judge-model <id>, judge through your Codex login (--judge codex), let the judge grade its own vendor (leave out --no-same-vendor-judge), or grade with your own evaluator (--evaluator).",
      ]);
      const chats = chatModels(stub.upstream);
      expect(chats.length).toBeGreaterThan(0);
      expect(new Set(chats)).toEqual(new Set(["acme/small-1"]));
      expect(
        modelCalls(await stubRecords(root, "judge-vendor")).length,
      ).toBeGreaterThan(0);
      expect(
        spendProviders(
          await readLedger(new FsStore(join(repo, ".rightmodeler")), "project"),
        ),
      ).toEqual({
        candidates: ["configured-provider"],
        judge: ["claude-login"],
      });
      const estimated = await runCli(
        [
          "estimate",
          "--judge-route",
          "claude-login",
          "--no-same-vendor-judge",
          ...apiArgs,
        ],
        { env: planEnv(root, "judge-vendor-estimate") },
      );
      expect(estimated.code, estimated.stderr).toBe(0);
      expect(
        warningMessages(estimated.stderr, "judge_vendor_candidates_dropped"),
      ).toEqual([
        "Candidates anthropic/claude-haiku-4.5 were left out: the judge is claude-login (anthropic), and --no-same-vendor-judge keeps it from grading its own vendor. To keep them, judge on the API route (--judge-route api with --base-url) through a catalog that lists a model from a third vendor, name the judge with --judge-model <id>, judge through your Codex login (--judge codex), let the judge grade its own vendor (leave out --no-same-vendor-judge), or grade with your own evaluator (--evaluator).",
      ]);
      expect(
        modelCalls(await stubRecords(root, "judge-vendor-estimate")),
      ).toEqual([]);
      const apiJudge = await runCli(["init", "--plan", ...apiArgs], {
        env: planEnv(root, "judge-vendor-plan"),
      });
      expect(apiJudge.code, apiJudge.stderr).toBe(0);
      expect(
        Object.fromEntries(
          (
            JSON.parse(apiJudge.stdout) as {
              stages: Array<{ stage: string; state: string }>;
            }
          ).stages.map(({ stage, state }) => [stage, state]),
        ),
      ).toMatchObject({ shortlist: "complete", replay: "stale" });
    } finally {
      await stub.close();
    }
  }, 180_000);

  // Measured for 0.8.0 (switching the judge on a judged store). Pins what is
  // asked again, not what should be: a candidate answer judged before keeps its
  // earlier grade, whichever judge gave it.
  it("switching a judged store to --judge claude-code reuses earlier answers and their grades, judges only new answers through the login, and drops the judge's vendor from the verdicts", async () => {
    const { root, repo } = await fixtureCopy("plan-judge-switch");
    const stub = await startRenamedCatalogStub({
      "acme/lite-1": "anthropic/claude-haiku-4.5",
    });
    const args = [
      "init",
      "--traces",
      tracesPath,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      ...priceListArgs(await writePlanPrices(root)),
      "--policy",
      await writePolicy(root, 2),
      "--output",
      "json",
      "--repo",
      repo,
    ];
    const verdictCandidates = (stdout: string) =>
      [
        ...new Set(
          (
            JSON.parse(stdout) as { verdicts: Array<{ candidateId: string }> }
          ).verdicts.map(({ candidateId }) => candidateId),
        ),
      ].sort();
    try {
      const first = await runCli(args, { env: planEnv(root, "switch-api") });
      expect([0, 1], first.stderr).toContain(first.code);
      const firstChats = chatModels(stub.upstream);
      expect(
        firstChats.filter((model) => !judgeModels.has(model)),
      ).toHaveLength(105);
      expect(firstChats.filter((model) => judgeModels.has(model))).toHaveLength(
        210,
      );
      expect(verdictCandidates(first.stdout)).toEqual([
        "anthropic/claude-haiku-4.5",
        "unavailable",
      ]);

      const switched = await runCli(
        [...args, "--judge", "claude-code", "--no-same-vendor-judge"],
        {
          env: planEnv(root, "switch-login"),
        },
      );
      expect([0, 1], switched.stderr).toContain(switched.code);
      expect(
        warningMessages(switched.stderr, "judge_vendor_candidates_dropped"),
      ).toHaveLength(1);
      expect(
        (JSON.parse(switched.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual(["replay", "aggregate", "confirm", "report"]);
      const after = chatModels(stub.upstream).slice(firstChats.length);
      // Only acme/small-1's held-out answers are new; nothing goes to the API judge.
      expect(after.filter((model) => !judgeModels.has(model))).toHaveLength(35);
      expect(after.filter((model) => judgeModels.has(model))).toEqual([]);
      expect(modelCalls(await stubRecords(root, "switch-login"))).toHaveLength(
        70,
      );
      expect(verdictCandidates(switched.stdout)).toEqual([
        "acme/small-1",
        "unavailable",
      ]);

      // Unchanged, the rerun reads the API candidates' model list and starts no CLI.
      const listReads = () =>
        stub.upstream
          .getRequestHeaders()
          .filter(
            ({ method, path }) => method === "GET" && path === "/v1/models",
          ).length;
      const readsBefore = listReads();
      const chatsBefore = chatModels(stub.upstream).length;
      const unchanged = await runCli(
        [...args, "--judge", "claude-code", "--no-same-vendor-judge"],
        { env: planEnv(root, "switch-rerun") },
      );
      expect([0, 1], unchanged.stderr).toContain(unchanged.code);
      expect(
        (JSON.parse(unchanged.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual([]);
      expect(listReads() - readsBefore).toBe(1);
      expect(chatModels(stub.upstream)).toHaveLength(chatsBefore);
      expect(await stubRecords(root, "switch-rerun")).toEqual([]);

      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      const executions = new Map(
        ledger.executions.map((execution) => [
          execution.executionId,
          execution,
        ]),
      );
      const graded: Record<string, number> = {};
      for (const { executionId, artifactRef } of ledger.assessments) {
        const { candidateId, corpusSplit } = executions.get(executionId)!;
        const key = `${candidateId} ${corpusSplit} ${String((artifactRef as { judgeModel?: string }).judgeModel)}`;
        graded[key] = (graded[key] ?? 0) + 1;
      }
      expect(graded).toEqual({
        "anthropic/claude-haiku-4.5 shortlist zeta/judge-1": 35,
        "anthropic/claude-haiku-4.5 holdout zeta/judge-1": 35,
        "acme/small-1 shortlist zeta/judge-1": 35,
        "acme/small-1 holdout anthropic/claude-opus-5.5": 35,
      });
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("stops before any model call under --no-same-vendor-judge when every candidate shares the judge's vendor, naming the flags that let it run", async () => {
    const { root, repo } = await fixtureCopy("plan-same-vendor");
    const result = await runCli(
      [
        "init",
        "--traces",
        tracesPath,
        "--route",
        "claude-login",
        "--judge-route",
        "claude-login",
        "--no-same-vendor-judge",
        ...priceListArgs(await writePlanPrices(root)),
        "--policy",
        await writePolicy(root, 1),
        "--output",
        "json",
        "--repo",
        repo,
      ],
      { env: planEnv(root, "same-vendor") },
    );

    expect(result.code, result.stderr).toBe(2);
    expect(lastStderrEvent(result)).toEqual({
      code: "no_neutral_judge",
      message:
        "No candidate is left to judge: every shortlisted candidate is from anthropic, the vendor of the judge claude-login, or its family is recorded on it, and --no-same-vendor-judge keeps that judge from grading its own vendor.",
      remedy:
        "Judge on the API route (--judge-route api with --base-url) through a catalog that lists a model from a third vendor, name the judge with --judge-model <id>, judge through your Codex login (--judge codex), replay the candidates through an api --route whose catalog lists other vendors, let the judge grade its own vendor (leave out --no-same-vendor-judge), or grade with your own evaluator (--evaluator).",
    });
    expect(modelCalls(await stubRecords(root, "same-vendor"))).toEqual([]);
  }, 180_000);

  it("leaves multi-turn cases out of a plan route's sample with plan_route_cases_left_out", async () => {
    const run = await planRouteRun("plan-multi-turn");
    const traces = JSON.parse(await readFile(tracesPath, "utf8")) as Array<{
      attributes: Record<string, unknown>;
    }>;
    for (const { attributes } of traces
      .filter(
        ({ attributes }) => attributes["rightmodeler.family"] === "summarize",
      )
      .slice(0, 5)) {
      attributes["gen_ai.input.messages"] = [
        ...(attributes["gen_ai.input.messages"] as JsonValue[]),
        {
          role: "assistant",
          parts: [{ type: "text", content: "An earlier answer." }],
        },
        { role: "user", parts: [{ type: "text", content: "And then?" }] },
      ];
    }
    const multiTurn = join(run.root, "multi-turn.json");
    await writeFile(multiTurn, JSON.stringify(traces));
    try {
      const args = run.args("init");
      args[args.indexOf(tracesPath)] = multiTurn;
      const result = await runCli(args, {
        env: planEnv(run.root, "multi-turn"),
      });

      expect(result.code, result.stderr).toBe(0);
      const warnings = warningMessages(
        result.stderr,
        "plan_route_cases_left_out",
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(
        /^Family summarize: 5 of \d+ recorded cases have an earlier assistant or tool turn or more than one user message, and the claude-login route sends one user turn, so they were left out of the replay sample\.$/u,
      );
      expect(
        warningMessages(result.stderr, "recorded_messages_not_replayable"),
      ).toEqual([]);
      const bindingLeftOut = Number(
        /^Family summarize: (\d+) of /u.exec(
          warningMessages(result.stderr, "family_cases_left_out").find(
            (message) => message.startsWith("Family summarize: "),
          ) ?? "",
        )?.[1] ?? 0,
      );
      const shortlist = (await readStageArtifact(
        join(run.repo, ".rightmodeler"),
        "shortlist",
      )) as { familyPlans: Array<{ familyId: string; leftOutCases?: number }> };
      expect(
        shortlist.familyPlans.find(({ familyId }) => familyId === "summarize")
          ?.leftOutCases,
      ).toBe(bindingLeftOut + 5);
      const calls = modelCalls(await stubRecords(run.root, "multi-turn"));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter(({ stdin }) => stdin === "And then?")).toEqual([]);
    } finally {
      await run.stub.close();
    }
  }, 180_000);

  it("leaves tool and JSON cases out of a plan route's sample by name, and the text families keep their candidates", async () => {
    const { root, repo } = await lookupTableFixtureCopy("plan-tool-cases");
    const traces = await lookupTableCases(root);
    const stub = await startStub();
    const prices = await writePlanPrices(root);
    try {
      const result = await runCli(
        [
          "estimate",
          "--traces",
          traces,
          "--route",
          "claude-login",
          "--judge-route",
          "api",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          ...priceListArgs(prices),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "plan-tool-cases") },
      );

      expect(result.code, result.stderr).toBe(0);
      expect(
        warningMessages(result.stderr, "plan_route_cases_left_out"),
      ).toEqual(
        [
          ["chat-agent", 88],
          ["extract-invoice", 88],
          ["triage-ticket", 84],
        ].map(
          ([family, cases]) =>
            `Family ${family}: 84 of ${cases} recorded cases need tools or a response schema, which the claude-login route cannot send, so they were left out of the replay sample.`,
        ),
      );
      const shortlist = (await readStageArtifact(
        join(repo, ".rightmodeler"),
        "shortlist",
      )) as {
        familyPlans: Array<{ familyId: string; stepIds: string[] }>;
        cases: Array<{ family: string }>;
      };
      const textSteps = shortlist.familyPlans
        .filter(({ familyId }) =>
          ["enrich-keywords", "enrich-summary", "router"].includes(familyId),
        )
        .flatMap(({ stepIds }) => stepIds);
      expect(textSteps).toHaveLength(3);
      const estimate = JSON.parse(result.stdout) as {
        shortlist: Array<{ stepId: string; candidateIds: string[] }>;
      };
      expect(estimate.shortlist.map(({ stepId }) => stepId).sort()).toEqual(
        textSteps.sort(),
      );
      for (const { candidateIds } of estimate.shortlist) {
        expect(candidateIds.length).toBeGreaterThan(0);
      }
      expect(
        shortlist.cases.filter(({ family }) =>
          ["chat-agent", "extract-invoice", "triage-ticket"].includes(family),
        ),
      ).toEqual([]);
      expect(modelCalls(await stubRecords(root, "plan-tool-cases"))).toEqual(
        [],
      );
      expect(chatModels(stub)).toEqual([]);
    } finally {
      await stub.close();
    }
  });

  it("stops at plan_usage_limit (exit 2) and resumes on rerun without repeating completed calls", async () => {
    const run = await planRouteRun("plan-usage-limit");
    try {
      const limited = await runCli(run.args("init"), {
        env: planEnv(run.root, "limited", {
          PLAN_STUB_FAULT: "usage-limit-after:6",
        }),
      });

      expect(limited.code, limited.stderr).toBe(2);
      expect(lastStderrEvent(limited)).toEqual({
        code: "plan_usage_limit",
        message: expect.stringContaining(
          "claude-login reached its plan's usage limit (resets 2026-",
        ),
        remedy:
          "Rerun the same command after the limit resets; completed replay and judge calls are kept and not repeated. To go on now, choose a route that does not use this plan with --route or --judge-route.",
      });
      const store = new FsStore(join(run.repo, ".rightmodeler"));
      const state = JSON.parse(
        await storeText(store, setupStateKey("project")),
      ) as { stages: Record<string, unknown> };
      expect(state.stages.shortlist).toBeDefined();
      expect(state.stages.replay).toBeUndefined();

      const resumed = await runCli(run.args("init"), {
        env: planEnv(run.root, "resumed"),
      });

      expect(resumed.code, resumed.stderr).toBe(0);
      const firstRecords = await stubRecords(run.root, "limited");
      const finished = new Set(
        firstRecords
          .filter(({ outcome }) => outcome === "ok")
          .map(({ pid }) => pid),
      );
      const pair = ({ argv, stdin }: StubRecord) =>
        JSON.stringify([argv![argv!.indexOf("--model") + 1], stdin]);
      const completed = new Set(
        modelCalls(firstRecords)
          .filter(({ pid }) => finished.has(pid))
          .map(pair),
      );
      expect(completed.size).toBeGreaterThanOrEqual(6);
      const repeated = modelCalls(await stubRecords(run.root, "resumed"))
        .map(pair)
        .filter((key) => completed.has(key));
      expect(repeated).toEqual([]);
    } finally {
      await run.stub.close();
    }
  }, 180_000);

  it("exits 2 plan_login_required and plan_cli_unavailable with their remedies, in estimate and init, and when CI is set", async () => {
    const run = await planRouteRun("plan-errors");
    const cases = [
      {
        command: "estimate",
        env: { PLAN_STUB_FAULT: "logged-out" },
        error: {
          code: "plan_login_required",
          message: "claude is not signed in on this machine.",
          remedy: loginRemedy,
        },
      },
      {
        command: "estimate",
        env: { PLAN_STUB_FAULT: "old-version" },
        error: {
          code: "plan_cli_unavailable",
          message:
            "claude 2.1.281 is older than 2.1.282, the version rightmodeler's isolation settings were verified on.",
          remedy: "Update with claude update, then rerun.",
        },
      },
      {
        command: "init",
        env: { PLAN_STUB_FAULT: "auth-failed" },
        error: {
          code: "plan_login_required",
          message:
            "claude stopped accepting its login during the run (authentication_failed).",
          remedy: loginRemedy,
        },
      },
      {
        command: "init",
        env: { CI: "true" },
        error: {
          code: "plan_cli_unavailable",
          message: "Plan routes run only on your own machine, and CI is set.",
          remedy:
            "In continuous integration, use an API route: --base-url <url> and --api-key-env <name>. If this is your own machine, unset CI and rerun.",
        },
      },
    ];
    try {
      for (const [index, { command, env, error }] of cases.entries()) {
        const result = await runCli(run.args(command), {
          env: planEnv(run.root, `error-${index}`, env),
        });

        expect(result.code, result.stderr).toBe(2);
        expect(lastStderrEvent(result)).toEqual(error);
      }
    } finally {
      await run.stub.close();
    }
  }, 180_000);

  it("estimate states list-price equivalents for a plan route without calling a model", async () => {
    const run = await planRouteRun("plan-estimate");
    try {
      const result = await runCli(run.args("estimate"), {
        env: planEnv(run.root, "estimate"),
      });

      expect(result.code, result.stderr).toBe(0);
      const estimate = JSON.parse(result.stdout) as {
        basis: string;
        candidateExecutions: number;
      };
      expect(estimate.basis).toBe(
        `List-price equivalents from the price list ${run.prices} for calls made through a plan you are signed in to (charged to that plan's usage allowance, not billed in dollars), and current provider catalog pricing for any API route. Worst-case candidate reservation from corpus token bounds; holdout uses the most expensive possible family winner. Judge calls are priced at two calls per replayed cell, the most there can be: an answer identical to the accepted one is not sent to the judge. A plan route sets no output cap, so actual use can exceed this figure.`,
      );
      expect(estimate.candidateExecutions).toBeGreaterThan(0);
      const records = await stubRecords(run.root, "estimate");
      expect(records.length).toBeGreaterThan(0);
      expect(modelCalls(records)).toEqual([]);
      expect(chatModels(run.stub)).toEqual([]);
    } finally {
      await run.stub.close();
    }
  }, 180_000);

  it("marks a confirmation-needing family blocked with the API-route blocker on a plan route", async () => {
    const { root, repo, traces } =
      await langgraphFixtureCopy("plan-unconfirmed");
    const stub = await startStub();
    const blocker =
      "Mode B confirmation runs only when candidates and the judge use the api route; measure this family with --base-url and pass --modeb-config to confirm it.";
    const common = [
      "--traces",
      traces,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      ...priceListArgs(
        await writePlanPrices(root, {
          "acme/large-1": { input: "0.00003", output: "0.00015" },
          "acme/max-1": { input: "0.00006", output: "0.0003" },
        }),
      ),
      "--policy",
      await writePolicy(root, 1),
      "--output",
      "json",
      "--repo",
      repo,
    ];
    try {
      for (const [name, routes] of [
        ["unconfirmed", ["--route", "claude-login", "--judge-route", "api"]],
        ["unconfirmed-judge", ["--judge-route", "claude-login"]],
      ] as const) {
        const result = await runCli(["init", ...routes, ...common], {
          env: planEnv(root, name),
        });

        expect(result.code, result.stderr).toBe(0);
        expect(
          (JSON.parse(result.stdout) as { familyOutcomes: unknown[] })
            .familyOutcomes,
        ).toContainEqual(
          expect.objectContaining({
            familyId: "langgraph_order_lookup",
            decisionDisplay: "recommend (unconfirmed)",
            confirmation: expect.objectContaining({
              status: "blocked",
              blocker,
            }),
          }),
        );
        // Candidates on the login call claude; a login judge alone may have
        // nothing to grade, since answers identical to the accepted ones are
        // not sent to the judge.
        if (name === "unconfirmed") {
          expect(
            modelCalls(await stubRecords(root, name)).length,
          ).toBeGreaterThan(0);
        }
        expect(
          await storeText(
            new FsStore(join(repo, ".rightmodeler")),
            reportKey("project", "report.md"),
          ),
        ).toContain(blocker);
      }
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("keeps API-only report and status output free of plan-route text", async () => {
    const { root, repo } = await fixtureCopy("api-only-report");
    const stub = await startStub();
    const target = ["--output", "json", "--repo", repo];
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          tracesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--policy",
          await writePolicy(root, 1),
          ...target,
        ],
        { env: planEnv(root, "api-only") },
      );

      expect([0, 1], result.stderr).toContain(result.code);
      const store = new FsStore(join(repo, ".rightmodeler"));
      const markdown = await storeText(
        store,
        reportKey("project", "report.md"),
      );
      expect(markdown).toContain("\n## Spend\n");
      expect(markdown).not.toContain("## Model routes");
      expect(markdown).not.toContain("Through a plan you are signed in to");
      const report = JSON.parse(
        await storeText(store, reportKey("project", "report.json")),
      ) as { spend: Record<string, unknown> };
      expect(report.spend.events).toEqual(expect.any(Number));
      expect(report.spend).not.toHaveProperty("routes");
      const status = await runCli(["status", ...target], {
        env: planEnv(root, "api-only"),
      });
      expect(status.code, status.stderr).toBe(0);
      const { spend } = JSON.parse(status.stdout) as {
        spend: Record<string, unknown>;
      };
      expect(spend.events).toEqual(report.spend.events);
      expect(spend).not.toHaveProperty("routes");
      expect(await stubRecords(root, "api-only")).toEqual([]);
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("labels the apply pull request body when the winner was measured through claude-login", async () => {
    const { root, repo } = await fixtureCopy("route-apply");
    const filteredTraces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub();
    const githubToken = "github-plan-route-token";
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    const head = (
      await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      })
    ).stdout.trim();
    try {
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "demo-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: {
              "extract.ts": await readFile(
                join(repo, "src", "extract.ts"),
                "utf8",
              ),
              "summarize.ts": await readFile(
                join(repo, "src", "summarize.ts"),
                "utf8",
              ),
            },
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const env = planEnv(root, "apply", {
        RIGHTMODELER_PLAN_E2E_GITHUB_TOKEN: githubToken,
      });
      const initialized = await runCli(
        [
          "init",
          "--traces",
          filteredTraces,
          "--route",
          "claude-login",
          "--judge-route",
          "api",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          ...priceListArgs(
            await writePlanPrices(root, {
              "acme/large-1": { input: "0.00003", output: "0.00015" },
              "acme/max-1": { input: "0.00006", output: "0.0003" },
            }),
          ),
          "--policy",
          await writePolicy(root, 1),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env },
      );
      expect(initialized.code, initialized.stderr).toBe(1);
      expect(
        (JSON.parse(initialized.stdout) as { recommendationExists: boolean })
          .recommendationExists,
      ).toBe(true);

      const dryRun = await runCli(
        [
          "apply",
          "--owner",
          "acme",
          "--github-repo",
          "demo-app",
          "--github-base-url",
          githubBaseUrl,
          "--github-token-env",
          "RIGHTMODELER_PLAN_E2E_GITHUB_TOKEN",
          "--dry-run",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env },
      );

      expect(dryRun.code, dryRun.stderr).toBe(0);
      const preview = JSON.parse(dryRun.stdout) as {
        status: string;
        body: string;
      };
      expect(preview.status).toBe("dry_run");
      expect(preview.body).toContain(
        "\nCase IDs are SHA-256 digests of the replayed case, not file paths.\nMeasured through the claude CLI signed in to a Claude plan, not the Anthropic API: the CLI added its own instructions to each call and could not set temperature or an output limit. Run `rightmodeler docs model-routes` for details.\n",
      );
    } finally {
      await github.close();
      await stub.close();
    }
  }, 180_000);

  type CodexRecord = StubRecord & { command?: string; cwd?: string };
  const dummyCodexKey = "sk-codex-plan-e2e-dummy-must-stay-home";
  const codexSentence =
    "Codex does not report which model answered: the requested model is recorded, and a call Codex reports as rerouted is left out of the evidence. Codex keeps a code tool and a patch tool that cannot be turned off, so a call can include a tool step its output does not show; a call where Codex reports a tool step is left out of the evidence. Rightmodeler turns off Codex's code execution for these calls. Codex also adds your global instructions file, when you have one, to every call, and runs each model at its default reasoning effort. Codex reports no latency, so the p50 latency of a Codex answer reads n/a.";
  const claudeLatencySentence =
    " Their latency is the API time the CLI reports.";

  async function codexEnv(
    root: string,
    name: string,
    extra: NodeJS.ProcessEnv = {},
  ): Promise<NodeJS.ProcessEnv> {
    const codexHome = join(root, `${name}-codex-home`);
    await mkdir(codexHome, { recursive: true });
    return planEnv(root, name, {
      CODEX_HOME: codexHome,
      PLAN_STUB_CODEX_FAULT: undefined,
      CODEX_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      OPENAI_FEDERATION_RULE_ID: undefined,
      OPENAI_IDENTITY_TOKEN_FILE: undefined,
      ...extra,
    });
  }

  async function codexExecs(root: string, name: string) {
    return ((await stubRecords(root, name)) as CodexRecord[]).filter(
      ({ event, command, argv }) =>
        event === "start" && command === "codex" && argv?.[0] === "exec",
    );
  }

  async function codexRouteRun(label: string, route: string, judge: string) {
    const { root, repo } = await fixtureCopy(label);
    const prices = await writePlanPrices(root);
    const policy = await writePolicy(root, 1);
    const args = (command: string, extra: readonly string[] = []) => [
      command,
      "--traces",
      tracesPath,
      "--route",
      route,
      "--judge-route",
      judge,
      ...priceListArgs(prices),
      "--policy",
      policy,
      ...extra,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    return { root, repo, prices, args };
  }

  // A store with one family recorded on openai and one on `enricher`'s vendor.
  async function mixedStore(
    label: string,
    renames: Record<string, string>,
    enricher = "anthropic/max-1",
  ) {
    const { root, repo } = await lookupTableFixtureCopy(label);
    const modelsPath = join(repo, "src", "lib", "models.ts");
    await writeFile(
      modelsPath,
      (await readFile(modelsPath, "utf8"))
        .replace('router: "acme/large-1"', 'router: "openai/large-1"')
        .replace('enricher: "acme/large-1"', `enricher: "${enricher}"`),
    );
    await execFileAsync("git", ["-C", repo, "commit", "-qam", "Mixed vendors"]);
    const dir = await lookupTableCases(root, ["router", "enrich-summary"]);
    const casesPath = join(dir, "lookup-table-app.jsonl");
    await writeFile(
      casesPath,
      (await readFile(casesPath, "utf8"))
        .split("\n")
        .map((line) =>
          line.startsWith('{"name":"router"')
            ? line.replace('"model":"acme/large-1"', '"model":"openai/large-1"')
            : line.replace('"model":"acme/large-1"', `"model":"${enricher}"`),
        )
        .join("\n"),
    );
    const stub = await startRenamedCatalogStub({
      "acme/large-1": "openai/large-1",
      "acme/max-1": enricher,
      ...renames,
    });
    const args = (command: string, extra: readonly string[]) => [
      command,
      "--traces",
      dir,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      ...extra,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    return { root, repo, stub, args };
  }

  // Under --judge codex a family recorded on openai no longer stops the run:
  // the Codex judge grades it, labelled; under --no-same-vendor-judge it is
  // left out by name and the other family runs.
  it("judges a family recorded on the judge's vendor by default under --judge codex, and leaves it out by name under --no-same-vendor-judge", async () => {
    const { root, stub, args } = await mixedStore("codex-mixed-store", {});
    const prices = priceListArgs(await writePlanPrices(root));
    try {
      const result = await runCli(
        args("init", ["--judge", "codex", ...prices]),
        {
          env: await codexEnv(root, "mixed-default"),
        },
      );
      expect([0, 1], result.stderr).toContain(result.code);
      const families = (
        JSON.parse(result.stdout) as {
          familyOutcomes: Array<{
            familyId: string;
            sameVendorJudge?: unknown;
          }>;
        }
      ).familyOutcomes;
      expect(
        families.find(({ familyId }) => familyId === "router")?.sameVendorJudge,
      ).toEqual(["recorded"]);
      expect(warningMessages(result.stderr, "same_vendor_judge")).toHaveLength(
        1,
      );

      const strict = await mixedStore("codex-mixed-store-strict", {});
      const strictPrices = priceListArgs(await writePlanPrices(strict.root));
      try {
        const left = await runCli(
          strict.args("estimate", [
            "--judge",
            "codex",
            "--no-same-vendor-judge",
            ...strictPrices,
          ]),
          { env: await codexEnv(strict.root, "mixed-strict") },
        );
        expect(left.code, left.stderr).toBe(0);
        expect(
          warningMessages(left.stderr, "judge_vendor_family_left_out"),
        ).toEqual([
          "Family router is left out: it is recorded on openai, the vendor of the judge codex-login, and --no-same-vendor-judge keeps that judge from grading its own vendor. The other families run. To include it, leave out --no-same-vendor-judge.",
        ]);
        expect(await codexExecs(strict.root, "mixed-strict")).toEqual([]);
      } finally {
        await strict.stub.close();
      }
    } finally {
      await stub.close();
    }
  }, 180_000);

  // An API judge chosen by the ranking must still come from another vendor:
  // with every listed judge on openai, a family recorded on openai has none,
  // and the stop names every family at fault and flags the agent can pass.
  it("stops an API ranking with no judge from another vendor, naming the family and the flags that let it run", async () => {
    // Both families recorded on openai, and every listed judge on openai.
    const { root, stub, args } = await mixedStore(
      "api-no-neutral",
      {
        "zeta/judge-1": "openai/judge-1",
        "yotta/judge-2": "openai/judge-2",
      },
      "openai/max-1",
    );
    try {
      const result = await runCli(args("estimate", []), {
        env: planEnv(root, "api-no-neutral"),
      });
      expect(result.code, result.stderr).toBe(2);
      expect(lastStderrEvent(result)).toEqual({
        code: "no_neutral_judge",
        message: expect.stringMatching(
          /^No judge is available for (router|enrich-summary) \(recorded on openai\/(large|max)-1\): the candidates come from acme and the recorded model from openai, and the built-in judge must come from another vendor, but the catalog has no priced model from one\. The same holds for (router|enrich-summary)\.$/u,
        ),
        remedy:
          "List or price a model from a third vendor (a multi-vendor gateway, --catalog-reference or --pricing-file), name the judge with --judge-model <id>, judge through your Codex login (--judge codex), judge through your Claude Code login (--judge claude-code), or grade with your own evaluator (--evaluator).",
      });
      expect(chatModels(stub.upstream)).toEqual([]);
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("runs with both roles on codex-login and no extra flag, labelling the grades, and leaves every candidate out by name under --no-same-vendor-judge", async () => {
    const run = await codexRouteRun(
      "codex-same-vendor",
      "codex-login",
      "codex-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-same-vendor"),
    });

    expect([0, 1], result.stderr).toContain(result.code);
    expect(warningMessages(result.stderr, "same_vendor_judge")).toHaveLength(1);
    const ledger = await readLedger(
      new FsStore(join(run.repo, ".rightmodeler")),
      "project",
    );
    expect(ledger.assessments.length).toBeGreaterThan(0);
    for (const { artifactRef } of ledger.assessments) {
      expect(artifactRef).toMatchObject({ sameVendorJudge: ["candidate"] });
    }

    const strictRun = await codexRouteRun(
      "codex-same-vendor-strict",
      "codex-login",
      "codex-login",
    );
    const strict = await runCli(
      strictRun.args("init", ["--no-same-vendor-judge"]),
      { env: await codexEnv(strictRun.root, "codex-same-vendor-strict") },
    );
    expect(strict.code, strict.stderr).toBe(2);
    expect(lastStderrEvent(strict)).toMatchObject({
      code: "no_neutral_judge",
      remedy: expect.stringContaining(
        "let the judge grade its own vendor (leave out --no-same-vendor-judge)",
      ),
    });
    expect(
      await codexExecs(strictRun.root, "codex-same-vendor-strict"),
    ).toEqual([]);
  }, 180_000);

  it("replays candidates through codex-login and judges through claude-login", async () => {
    const run = await codexRouteRun(
      "codex-candidates",
      "codex-login",
      "claude-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-candidates", {
        ANTHROPIC_API_KEY: dummyAnthropicKey,
        CODEX_API_KEY: dummyCodexKey,
      }),
    });

    expect(result.code, result.stderr).toBe(0);
    expect(
      warningMessages(result.stderr, "plan_route_key_withheld").sort(),
    ).toEqual([
      "ANTHROPIC_API_KEY is set; rightmodeler keeps it away from claude so your plan is used, not a key.",
      "CODEX_API_KEY is set; rightmodeler keeps it away from codex so your plan is used, not a key.",
    ]);
    const records = (await stubRecords(
      run.root,
      "codex-candidates",
    )) as CodexRecord[];
    const execs = await codexExecs(run.root, "codex-candidates");
    expect(execs.length).toBeGreaterThan(0);
    expect(modelCalls(records).length).toBeGreaterThan(0);
    for (const { cwd } of execs) expect(existsSync(cwd!)).toBe(false);
    expect(records.filter(({ event }) => event === "end")).not.toContainEqual(
      expect.objectContaining({ outcome: "leaked-variable" }),
    );
    const storeRoot = join(run.repo, ".rightmodeler");
    const store = new FsStore(storeRoot);
    expect(spendProviders(await readLedger(store, "project"))).toEqual({
      candidates: ["codex-login"],
      judge: ["claude-login"],
    });
    const report = await storeText(store, reportKey("project", "report.md"));
    expect(report).toMatch(
      /\| candidates \| codex-login \| \d+ \| \d+\.\d{8} \(list-price equivalent\) \|/u,
    );
    expect(report).toMatch(
      /\| judge \| claude-login \| \d+ \| \d+\.\d{8} \(list-price equivalent\) \|/u,
    );
    expect(report).toContain(`\n\n${codexSentence}\n`);
    for (const text of [
      result.stdout,
      result.stderr,
      await allFileText(storeRoot),
      await readFile(join(run.root, "codex-candidates.record.jsonl"), "utf8"),
    ]) {
      expect(text).not.toContain(dummyAnthropicKey);
      expect(text).not.toContain(dummyCodexKey);
    }
  }, 180_000);

  type SchemaRecord = CodexRecord & { outputSchema?: unknown };
  const verdictSchema = {
    type: "object",
    properties: {
      verdict: {
        type: "string",
        enum: ["equivalent", "minor_drift", "divergent"],
      },
      score: { type: "number", minimum: 0, maximum: 1 },
      justification: { type: "string" },
    },
    required: ["verdict", "score", "justification"],
    additionalProperties: false,
  };

  function judgeFailureKinds(ledger: Awaited<ReturnType<typeof readLedger>>) {
    return ledger.spendEvents.flatMap(({ actor, reconcilableTo }) => {
      const kind = (reconcilableTo as Record<string, unknown> | null)
        ?.judgeFailureKind;
      return actor === "judge" && kind !== undefined ? [kind] : [];
    });
  }

  it("judges through claude-login with the verdict schema, replays codex candidates without one, and parses a justification that quotes the reference", async () => {
    const run = await codexRouteRun(
      "claude-schema-judge",
      "codex-login",
      "claude-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "claude-schema-judge", {
        PLAN_STUB_FAULT: "quoted-justification",
      }),
    });

    expect(result.code, result.stderr).toBe(0);
    const ledger = await readLedger(
      new FsStore(join(run.repo, ".rightmodeler")),
      "project",
    );
    expect(judgeFailureKinds(ledger)).toEqual([]);
    expect(ledger.executions.length).toBeGreaterThan(0);
    expect(ledger.assessments).toHaveLength(ledger.executions.length);
    for (const { artifactRef } of ledger.assessments) {
      expect((artifactRef as Record<string, unknown>).justification).toContain(
        'paraphrasing "prior to its debut performance"',
      );
    }
    const judgeCalls = modelCalls(
      await stubRecords(run.root, "claude-schema-judge"),
    );
    expect(judgeCalls.length).toBeGreaterThan(0);
    for (const { argv } of judgeCalls) {
      expect(argv!.at(-2)).toBe("--json-schema");
      expect(JSON.parse(argv!.at(-1)!)).toEqual(verdictSchema);
      expect(argv![argv!.indexOf("--max-turns") + 1]).toBe("3");
    }
    const execs = (await codexExecs(
      run.root,
      "claude-schema-judge",
    )) as SchemaRecord[];
    expect(execs.length).toBeGreaterThan(0);
    for (const exec of execs) {
      expect(exec.argv).not.toContain("--output-schema");
      expect(exec).not.toHaveProperty("outputSchema");
    }
  }, 180_000);

  it("judges through codex-login with the verdict schema file and replays claude candidates without one", async () => {
    const run = await codexRouteRun(
      "codex-schema-judge",
      "claude-login",
      "codex-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-schema-judge"),
    });

    expect(result.code, result.stderr).toBe(0);
    const ledger = await readLedger(
      new FsStore(join(run.repo, ".rightmodeler")),
      "project",
    );
    expect(judgeFailureKinds(ledger)).toEqual([]);
    expect(ledger.executions.length).toBeGreaterThan(0);
    expect(ledger.assessments).toHaveLength(ledger.executions.length);
    const execs = (await codexExecs(
      run.root,
      "codex-schema-judge",
    )) as SchemaRecord[];
    expect(execs.length).toBeGreaterThan(0);
    for (const { argv, outputSchema } of execs) {
      const at = argv!.indexOf("--output-schema");
      expect(argv!.slice(at, at + 3)).toEqual([
        "--output-schema",
        join(argv![argv!.indexOf("-C") + 1]!, "output-schema.json"),
        "-o",
      ]);
      expect(outputSchema).toEqual(verdictSchema);
    }
    const candidateCalls = modelCalls(
      await stubRecords(run.root, "codex-schema-judge"),
    );
    expect(candidateCalls.length).toBeGreaterThan(0);
    for (const { argv } of candidateCalls) {
      expect(argv).not.toContain("--json-schema");
      expect(argv![argv!.indexOf("--max-turns") + 1]).toBe("1");
    }
  }, 180_000);

  it("books a claude judge verdict that fails the schema as response_malformed", async () => {
    const run = await codexRouteRun(
      "claude-schema-mismatch",
      "codex-login",
      "claude-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "claude-schema-mismatch", {
        PLAN_STUB_FAULT: "schema-mismatch",
      }),
    });

    const ledger = await readLedger(
      new FsStore(join(run.repo, ".rightmodeler")),
      "project",
    );
    const kinds = judgeFailureKinds(ledger);
    expect(kinds.length, result.stderr).toBeGreaterThan(0);
    expect(new Set(kinds)).toEqual(new Set(["response_malformed"]));
    expect(ledger.assessments).toEqual([]);
  }, 180_000);

  it("judges API candidates through claude-login with the verdict schema", async () => {
    const { root, repo } = await fixtureCopy("plan-api-schema-judge");
    const stub = await startStub();
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          tracesPath,
          "--judge-route",
          "claude-login",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          ...priceListArgs(await writePlanPrices(root)),
          "--policy",
          await writePolicy(root, 1),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        {
          env: planEnv(root, "api-schema-judge", {
            PLAN_STUB_FAULT: "quoted-justification",
          }),
        },
      );

      expect(result.code, result.stderr).toBe(0);
      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      expect(spendProviders(ledger)).toEqual({
        candidates: ["configured-provider"],
        judge: ["claude-login"],
      });
      expect(judgeFailureKinds(ledger)).toEqual([]);
      expect(ledger.executions.length).toBeGreaterThan(0);
      expect(ledger.assessments).toHaveLength(ledger.executions.length);
      const judgeCalls = modelCalls(
        await stubRecords(root, "api-schema-judge"),
      );
      expect(judgeCalls.length).toBeGreaterThan(0);
      for (const { argv } of judgeCalls) {
        expect(argv!.at(-2)).toBe("--json-schema");
        expect(JSON.parse(argv!.at(-1)!)).toEqual(verdictSchema);
      }
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("replays and judges tool and JSON cases when only the judge is on claude-login, and the report leaves none out for the route", async () => {
    const { root, repo } = await lookupTableFixtureCopy("plan-judge-tools");
    const traces = await lookupTableCases(root, ["chat-agent", "router"]);
    const toolCapable = [
      "max_tokens",
      "temperature",
      "tools",
      "tool_choice",
      "response_format",
      "structured_outputs",
    ];
    const stub = await startStub({
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: {
        "acme/small-1": toolCapable,
        "acme/lite-1": toolCapable,
      },
    });
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--judge-route",
          "claude-login",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          ...priceListArgs(await writePlanPrices(root)),
          "--policy",
          await writePolicy(root, 1),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "judge-tools") },
      );

      expect([0, 1], result.stderr).toContain(result.code);
      expect(
        warningMessages(result.stderr, "plan_route_cases_left_out"),
      ).toEqual([]);
      const store = new FsStore(join(repo, ".rightmodeler"));
      const ledger = await readLedger(store, "project");
      expect(spendProviders(ledger)).toEqual({
        candidates: ["configured-provider"],
        judge: ["claude-login"],
      });
      const toolRequests = (
        stub.getRequests() as unknown as Array<{ tools?: unknown[] }>
      ).filter(({ tools }) => tools !== undefined);
      expect(toolRequests.length).toBeGreaterThan(0);
      // Tool answers are graded: by the judge, or as identical to the
      // accepted one with no judge call.
      const judgeTasks = modelCalls(await stubRecords(root, "judge-tools"));
      const identical = ledger.assessments.filter(
        ({ artifactRef }) =>
          (artifactRef as Record<string, unknown>).identicalAnswer === true,
      );
      expect(
        judgeTasks.filter(({ stdin }) => stdin?.includes("tool call: "))
          .length + identical.length,
      ).toBeGreaterThan(0);
      const report = await storeText(store, reportKey("project", "report.md"));
      expect(report).toMatch(/\n\| chat-agent \| acme\/[a-z]+-1 \| [1-9]/u);
      expect(report).toContain(
        "cannot set temperature or an output limit. Their latency",
      );
      expect(report).not.toContain("more than one turn");
      expect(report).not.toContain("tools or a response schema");
    } finally {
      await stub.close();
    }
  }, 180_000);

  // Measured for 0.8.0: the path to sandbox confirmation for a family judged
  // through a login. A later run with both roles on the API route (where
  // --modeb-config is accepted) runs replay again but asks no candidate or
  // judge call: it reuses the answers and the login judge's grades.
  it("reaches the API route for confirmation after a login judge without asking any call again", async () => {
    const { root, repo } = await lookupTableFixtureCopy("plan-judge-confirm");
    const traces = await lookupTableCases(root, ["chat-agent", "router"]);
    const toolCapable = [
      "max_tokens",
      "temperature",
      "tools",
      "tool_choice",
      "response_format",
      "structured_outputs",
    ];
    const stub = await startStub({
      nextMoves: { "acme/small-1": "same", "acme/lite-1": "same" },
      supportedParameters: {
        "acme/small-1": toolCapable,
        "acme/lite-1": toolCapable,
      },
    });
    const args = async (extra: readonly string[]) => [
      "init",
      "--traces",
      traces,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      ...priceListArgs(await writePlanPrices(root)),
      "--policy",
      await writePolicy(root, 1),
      ...extra,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    const count = () => {
      const all = (
        stub.getRequests() as unknown as Array<{ model: string }>
      ).map(({ model }) => model);
      return {
        candidates: all.filter((m) => !judgeModels.has(m)).length,
        judge: all.filter((m) => judgeModels.has(m)).length,
      };
    };
    try {
      const login = await runCli(await args(["--judge", "claude-code"]), {
        env: planEnv(root, "confirm-login"),
      });
      const afterLogin = count();
      const loginCalls = modelCalls(
        await stubRecords(root, "confirm-login"),
      ).length;
      const api = await runCli(await args(["--through", "aggregate"]), {
        env: planEnv(root, "confirm-api"),
      });
      const afterApi = count();
      expect(login.code, login.stderr).toBe(1);
      expect(afterLogin).toEqual({ candidates: 168, judge: 0 });
      // 42 answers are identical to the accepted ones and not sent to the
      // judge.
      expect(loginCalls).toBe(252);
      const families = (
        JSON.parse(login.stdout) as {
          familyOutcomes: Array<{
            familyId: string;
            decisionDisplay: string;
            confirmation: { status: string; blocker?: string };
          }>;
        }
      ).familyOutcomes;
      expect(
        families.find(({ familyId }) => familyId === "chat-agent"),
      ).toMatchObject({
        decisionDisplay: "recommend (unconfirmed)",
        confirmation: {
          status: "blocked",
          blocker:
            "Mode B confirmation runs only when candidates and the judge use the api route; measure this family with --base-url and pass --modeb-config to confirm it.",
        },
      });
      expect(api.code, api.stderr).toBe(0);
      expect(
        (JSON.parse(api.stdout) as { executedStages: string[] }).executedStages,
      ).toEqual(["replay", "aggregate"]);
      expect(afterApi).toEqual(afterLogin);
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("asks the judge's preference through claude-login on the cases its gate judge did not find equivalent", async () => {
    const { root, repo } = await fixtureCopy("plan-preference");
    const traces = await markDivergentAnswers(
      root,
      await narrowDemoFixtureForApply(root, repo, "acme/small-1"),
    );
    const stub = await startStub();
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--judge-route",
          "claude-login",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "acme/max-1",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "plan-preference") },
      );

      expect(result.code, result.stderr).toBe(0);
      expect(warningMessages(result.stderr, "report_only_candidate")).toEqual([
        "acme/max-1 costs more than the recorded model in family summarize (recorded acme/small-1, 3 vs 0.35 USD per million tokens); it is replayed, judged and reported, and rightmodeler will not open a pull request for it.",
      ]);
      const storeRoot = join(repo, ".rightmodeler");
      const ledger = await readLedger(new FsStore(storeRoot), "project");
      expect(spendProviders(ledger)).toEqual({
        candidates: ["configured-provider"],
        judge: ["claude-login"],
      });
      expect(judgeFailureKinds(ledger)).toEqual([]);
      expect(ledger.preferences).toHaveLength(divergentAnswers);
      expect(
        new Set(ledger.preferences.map(({ judgeProvider }) => judgeProvider)),
      ).toEqual(new Set(["claude-login"]));
      expect(
        ledger.spendEvents.filter(
          ({ actor, provider, reconcilableTo }) =>
            actor === "judge" &&
            provider === "claude-login" &&
            (reconcilableTo as Record<string, unknown> | null)?.purpose ===
              "preference",
        ),
      ).toHaveLength(2 * divergentAnswers);
      const preferenceCalls = modelCalls(
        await stubRecords(root, "plan-preference"),
      ).filter(({ argv }) => {
        const schema = argv![argv!.indexOf("--json-schema") + 1];
        return (
          argv!.includes("--json-schema") &&
          Object.hasOwn(JSON.parse(schema!).properties, "choice")
        );
      });
      expect(preferenceCalls).toHaveLength(2 * divergentAnswers);
      expect(
        chatModels(stub).filter((model) => judgeModels.has(model)),
      ).toEqual([]);

      const { shortlist, holdout } = await divergentCounts(storeRoot);
      const [family] = (
        JSON.parse(result.stdout) as {
          familyOutcomes: Array<{
            preference?: unknown;
            screening?: Array<{ preference?: unknown }>;
          }>;
        }
      ).familyOutcomes;
      expect(family?.preference).toMatchObject({
        status: "measured",
        split: "holdout",
        asked: holdout.asked,
        candidate: holdout.candidate,
        noPreference: holdout.noPreference,
        accepted: 0,
        inconsistent: 0,
        unanswered: 0,
      });
      expect(family?.screening?.[0]?.preference).toMatchObject({
        status: "measured",
        split: "shortlist",
        asked: shortlist.asked,
        candidate: shortlist.candidate,
        noPreference: shortlist.noPreference,
        accepted: 0,
        inconsistent: 0,
        unanswered: 0,
      });
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("states the latency sentence only with a claude-login route and the Codex sentences only with a codex-login route", async () => {
    expect(routed).toBeDefined();
    const claudeReport = await storeText(
      new FsStore(join(routed!.repo, ".rightmodeler")),
      reportKey("project", "report.md"),
    );
    const run = await codexRouteRun("codex-api-judge", "codex-login", "api");
    const stub = await startStub();
    try {
      const result = await runCli(
        run.args("init", [
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
        ]),
        { env: await codexEnv(run.root, "codex-api-judge") },
      );

      expect(result.code, result.stderr).toBe(0);
      const chats = chatModels(stub);
      expect(chats.length).toBeGreaterThan(0);
      expect(chats.filter((model) => !judgeModels.has(model))).toEqual([]);
      const store = new FsStore(join(run.repo, ".rightmodeler"));
      expect(spendProviders(await readLedger(store, "project"))).toEqual({
        candidates: ["codex-login"],
        judge: ["configured-provider"],
      });
      const codexReport = await storeText(
        store,
        reportKey("project", "report.md"),
      );
      expect(codexReport).toContain(`\n\n${codexSentence}\n`);
      expect(codexReport).not.toContain(claudeLatencySentence);
      expect(claudeReport).toContain(claudeLatencySentence);
      expect(claudeReport).not.toContain("Codex");
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("leaves multi-turn cases out of a codex-login sample with the plan route's own reason", async () => {
    const run = await codexRouteRun(
      "codex-multi-turn",
      "codex-login",
      "claude-login",
    );
    const traces = JSON.parse(await readFile(tracesPath, "utf8")) as Array<{
      attributes: Record<string, unknown>;
    }>;
    for (const { attributes } of traces
      .filter(
        ({ attributes }) => attributes["rightmodeler.family"] === "summarize",
      )
      .slice(0, 5)) {
      attributes["gen_ai.input.messages"] = [
        ...(attributes["gen_ai.input.messages"] as JsonValue[]),
        {
          role: "assistant",
          parts: [{ type: "text", content: "An earlier answer." }],
        },
        { role: "user", parts: [{ type: "text", content: "And then?" }] },
      ];
    }
    const multiTurn = join(run.root, "multi-turn.json");
    await writeFile(multiTurn, JSON.stringify(traces));
    const args = run.args("init");
    args[args.indexOf(tracesPath)] = multiTurn;

    const result = await runCli(args, {
      env: await codexEnv(run.root, "codex-multi-turn"),
    });

    expect(result.code, result.stderr).toBe(0);
    const warnings = warningMessages(
      result.stderr,
      "plan_route_cases_left_out",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^Family summarize: 5 of \d+ recorded cases have an earlier assistant or tool turn or more than one user message, and the codex-login route sends one user turn, so they were left out of the replay sample\.$/u,
    );
    const execs = await codexExecs(run.root, "codex-multi-turn");
    expect(execs.length).toBeGreaterThan(0);
    expect(execs.filter(({ stdin }) => stdin === "And then?")).toEqual([]);
  }, 180_000);

  it("judges claude-login candidates through codex-login, stops at plan_usage_limit (exit 2) quoting Codex's reset time, and resumes on rerun without repeating completed calls", async () => {
    const run = await codexRouteRun(
      "codex-usage-limit",
      "claude-login",
      "codex-login",
    );

    const limited = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-limited", {
        PLAN_STUB_CODEX_FAULT: "usage-limit-after:2",
      }),
    });

    expect(limited.code, limited.stderr).toBe(2);
    expect(lastStderrEvent(limited)).toEqual({
      code: "plan_usage_limit",
      message: expect.stringContaining(
        "codex-login reached its plan's usage limit (resets 3:45 PM): You've hit your usage limit. Try again at 3:45 PM.",
      ),
      remedy:
        "Rerun the same command after the limit resets; completed replay and judge calls are kept and not repeated. To go on now, choose a route that does not use this plan with --route or --judge-route.",
    });
    const store = new FsStore(join(run.repo, ".rightmodeler"));
    const state = JSON.parse(
      await storeText(store, setupStateKey("project")),
    ) as { stages: Record<string, unknown> };
    expect(state.stages.shortlist).toBeDefined();
    expect(state.stages.replay).toBeUndefined();

    const resumed = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-resumed"),
    });

    expect(resumed.code, resumed.stderr).toBe(0);
    const firstRecords = await stubRecords(run.root, "codex-limited");
    const finished = new Set(
      firstRecords
        .filter(({ outcome }) => outcome === "ok")
        .map(({ pid }) => pid),
    );
    const pair = ({ argv, stdin }: StubRecord) =>
      JSON.stringify([argv![argv!.indexOf("--model") + 1], stdin]);
    const completed = new Set(
      modelCalls(firstRecords)
        .filter(({ pid }) => finished.has(pid))
        .map(pair),
    );
    expect(completed.size).toBeGreaterThan(0);
    const repeated = modelCalls(await stubRecords(run.root, "codex-resumed"))
      .map(pair)
      .filter((key) => completed.has(key));
    expect(repeated).toEqual([]);
    expect(spendProviders(await readLedger(store, "project")).judge).toEqual([
      "codex-login",
    ]);
  }, 180_000);

  // A limit on one model is a rate limit, and the warning says so.
  it("moves the codex judge to its next model on a limit for one model", async () => {
    const run = await codexRouteRun(
      "codex-model-limit",
      "claude-login",
      "codex-login",
    );

    const result = await runCli(run.args("init"), {
      env: await codexEnv(run.root, "codex-model-limit", {
        PLAN_STUB_CODEX_FAULT: "model-limit:first",
      }),
    });

    expect(result.code, result.stderr).toBe(0);
    const unusable = warningMessages(result.stderr, "judge_unusable");
    expect(unusable).toHaveLength(1);
    const [, first, next] =
      /^Judge (openai\/[\w.-]+) is unusable after three rate-limited calls; switching to (openai\/[\w.-]+)\.$/u.exec(
        unusable[0]!,
      ) ?? [];
    expect(first).toBeDefined();
    expect(next).not.toBe(first);
    const execs = await codexExecs(run.root, "codex-model-limit");
    const model = ({ argv }: StubRecord) =>
      `openai/${argv![argv!.indexOf("-m") + 1]}`;
    expect(model(execs[0]!)).toBe(first);
    expect(execs.map(model)).toContain(next);
  }, 180_000);

  // A failed judge call is named when it happens, once for each judge and
  // cause, and a judge on a login runs two calls at a time unless
  // --judge-concurrency says otherwise; --max-concurrency does not raise it.
  it("names failed judge calls as they happen, grouped, and runs a login judge two calls at a time", async () => {
    const run = await codexRouteRun(
      "judge-failures-visible",
      "claude-login",
      "codex-login",
    );

    const result = await runCli(run.args("init", ["--max-concurrency", "6"]), {
      env: await codexEnv(run.root, "judge-failures", {
        PLAN_STUB_CODEX_FAULT: "crash",
      }),
    });

    expect(result.code, result.stderr).toBe(2);
    expect(lastStderrEvent(result).code).toBe("no_usable_judge");
    const failed = warningMessages(result.stderr, "judge_call_failed");
    const execs = await codexExecs(run.root, "judge-failures");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.length).toBeLessThan(execs.length);
    expect(failed[0]).toMatch(
      /^Judge openai\/[\w.-]+ failed a call: .*the fake codex crashed/u,
    );
    // The first failure is named before the judge is retired for it.
    const codes = result.stderr
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => (JSON.parse(line) as { code?: string }).code);
    expect(codes.indexOf("judge_call_failed")).toBeLessThan(
      codes.indexOf("judge_unusable"),
    );
    expect(warningMessages(result.stderr, "login_judge_concurrency")).toEqual([
      "The codex-login judge runs at most 2 calls at a time, as each call starts a codex process; pass --judge-concurrency <n> to raise it. --max-concurrency 6 sets the limit for the candidates' route only and does not apply to this judge.",
    ]);
    const plain = await runCli(run.args("estimate"), {
      env: await codexEnv(run.root, "judge-failures-plain"),
    });
    expect(plain.code, plain.stderr).toBe(0);
    expect(warningMessages(plain.stderr, "login_judge_concurrency")).toEqual([
      "The codex-login judge runs at most 2 calls at a time, as each call starts a codex process; pass --judge-concurrency <n> to raise it.",
    ]);
    let active = new Set<number>();
    let most = 0;
    for (const record of (await stubRecords(
      run.root,
      "judge-failures",
    )) as CodexRecord[]) {
      if (record.command !== "codex") continue;
      if (record.event === "start" && record.argv?.[0] === "exec") {
        active = new Set([...active, record.pid]);
        most = Math.max(most, active.size);
      } else if (record.event === "end") {
        active.delete(record.pid);
      }
    }
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(2);

    const explicit = await runCli(
      run.args("estimate", ["--judge-concurrency", "3"]),
      { env: await codexEnv(run.root, "judge-failures-explicit") },
    );
    expect(explicit.code, explicit.stderr).toBe(0);
    expect(warningMessages(explicit.stderr, "login_judge_concurrency")).toEqual(
      [],
    );
  }, 180_000);

  it("estimates a codex-login run without a model call", async () => {
    const run = await codexRouteRun(
      "codex-estimate",
      "codex-login",
      "claude-login",
    );

    const result = await runCli(run.args("estimate"), {
      env: await codexEnv(run.root, "codex-estimate"),
    });

    expect(result.code, result.stderr).toBe(0);
    const estimate = JSON.parse(result.stdout) as {
      basis: string;
      candidateExecutions: number;
    };
    expect(estimate.basis).toBe(
      `List-price equivalents from the price list ${run.prices} for calls made through a plan you are signed in to (charged to that plan's usage allowance, not billed in dollars), and current provider catalog pricing for any API route. Worst-case candidate reservation from corpus token bounds; holdout uses the most expensive possible family winner. Judge calls are priced at two calls per replayed cell, the most there can be: an answer identical to the accepted one is not sent to the judge. A plan route sets no output cap, so actual use can exceed this figure.`,
    );
    expect(estimate.candidateExecutions).toBeGreaterThan(0);
    const records = (await stubRecords(
      run.root,
      "codex-estimate",
    )) as CodexRecord[];
    expect(
      records.filter(({ command }) => command === "codex").length,
    ).toBeGreaterThan(0);
    expect(await codexExecs(run.root, "codex-estimate")).toEqual([]);
    expect(modelCalls(records)).toEqual([]);
  }, 180_000);

  it("keeps the run's --api-key-env variable and the gateway key variables away from every claude and codex process", async () => {
    const stub = await startStub();
    const baseUrl = `http://127.0.0.1:${stub.port}/v1`;
    const gatewayKeys = {
      AI_GATEWAY_API_KEY: "rm-gateway-dummy-key",
      OPENROUTER_API_KEY: "rm-openrouter-dummy-key",
    };
    const keyNames = [apiKeyEnv, ...Object.keys(gatewayKeys)];
    try {
      const judged = await fixtureCopy("plan-key-env-judge");
      const judgedResult = await runCli(
        [
          "init",
          "--judge-route",
          "claude-login",
          "--traces",
          tracesPath,
          "--base-url",
          baseUrl,
          "--api-key-env",
          apiKeyEnv,
          ...priceListArgs(await writePlanPrices(judged.root)),
          "--policy",
          await writePolicy(judged.root, 1),
          "--output",
          "json",
          "--repo",
          judged.repo,
        ],
        { env: planEnv(judged.root, "key-env-judge", gatewayKeys) },
      );
      const replayed = await codexRouteRun(
        "codex-key-env",
        "codex-login",
        "api",
      );
      const replayedResult = await runCli(
        replayed.args("init", [
          "--base-url",
          baseUrl,
          "--api-key-env",
          apiKeyEnv,
        ]),
        { env: await codexEnv(replayed.root, "codex-key-env", gatewayKeys) },
      );

      expect(judgedResult.code, judgedResult.stderr).toBe(0);
      expect(replayedResult.code, replayedResult.stderr).toBe(0);
      const judgeRecords = await stubRecords(judged.root, "key-env-judge");
      expect(modelCalls(judgeRecords).length).toBeGreaterThan(0);
      expect(
        (await codexExecs(replayed.root, "codex-key-env")).length,
      ).toBeGreaterThan(0);
      expect(
        [
          ...judgeRecords,
          ...(await stubRecords(replayed.root, "codex-key-env")),
        ]
          .filter(({ event }) => event === "start")
          .flatMap(({ argv, envNames }) =>
            envNames!
              .filter((name) => keyNames.includes(name))
              .map((name) => `${name} reached ${argv!.slice(0, 2).join(" ")}`),
          )
          .filter((line, index, lines) => lines.indexOf(line) === index),
      ).toEqual([]);
    } finally {
      await stub.close();
    }
  }, 180_000);

  async function judgesOf(repo: string): Promise<string[]> {
    const ledger = await readLedger(
      new FsStore(join(repo, ".rightmodeler")),
      "project",
    );
    return [
      ...new Set(
        ledger.assessments.flatMap(({ artifactRef }) => {
          const { judgeModel } = artifactRef as { judgeModel?: string };
          return judgeModel === undefined ? [] : [judgeModel];
        }),
      ),
    ];
  }

  // A codex judge for claude candidates, with config.toml in the run's
  // CODEX_HOME holding `config` when given.
  async function codexJudgeRun(
    label: string,
    config: string | undefined,
    extra: readonly string[] = [],
  ) {
    const run = await codexRouteRun(label, "claude-login", "codex-login");
    const env = await codexEnv(run.root, label);
    if (config !== undefined) {
      await writeFile(join(env.CODEX_HOME!, "config.toml"), config);
    }
    const result = await runCli(run.args("init", extra), { env });
    expect(result.code, result.stderr).toBe(0);
    // Every codex exec names its model; none is left to the CLI.
    const execs = await codexExecs(run.root, label);
    expect(execs.length).toBeGreaterThan(0);
    expect(execs.filter(({ argv }) => !argv!.includes("-m"))).toEqual([]);
    return { result, judges: await judgesOf(run.repo) };
  }

  it("judges with the model you have set up as the Codex default", async () => {
    const { result, judges } = await codexJudgeRun(
      "codex-default-sol",
      'model = "gpt-5.6-sol"\n',
    );

    expect(judges).toEqual(["openai/gpt-5.6-sol"]);
    expect(
      warningMessages(result.stderr, "judge_default_model_unused"),
    ).toEqual([]);
  }, 180_000);

  it("follows a change to the Codex default with no code change", async () => {
    const { judges } = await codexJudgeRun(
      "codex-default-terra",
      'model = "gpt-5.6-terra"\n',
    );

    expect(judges).toEqual(["openai/gpt-5.6-terra"]);
  }, 180_000);

  it("falls back to the ranking with one judge_default_model_unused when no Codex default can be read", async () => {
    const { result, judges } = await codexJudgeRun(
      "codex-no-default",
      undefined,
    );

    expect(judges).toEqual(["openai/gpt-6-astra"]);
    expect(
      warningMessages(result.stderr, "judge_default_model_unused"),
    ).toEqual([
      "rightmodeler could not tell which model you have set up as the default for the codex-login judge, so the judge is the top of its ranking. Choose the judge model with --judge-model <id>.",
    ]);
  }, 180_000);

  // A claude judge for codex candidates, estimated only, with the Claude Code
  // user settings holding `settings`.
  async function claudeJudgeEstimate(
    label: string,
    settings: Record<string, unknown>,
    extra: readonly string[] = [],
  ) {
    const run = await codexRouteRun(label, "codex-login", "claude-login");
    const configDir = join(run.root, "claude-config");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "settings.json"), JSON.stringify(settings));
    const result = await runCli(run.args("estimate", extra), {
      env: await codexEnv(run.root, label, { CLAUDE_CONFIG_DIR: configDir }),
    });
    return { result, records: await stubRecords(run.root, label) };
  }

  it("never judges with a Claude default the route leaves out, and says why", async () => {
    const { result, records } = await claudeJudgeEstimate(
      "claude-fable-default",
      { model: "claude-fable-5-1" },
    );

    expect(result.code, result.stderr).toBe(0);
    expect(
      warningMessages(result.stderr, "judge_default_model_unused"),
    ).toEqual([
      "claude-fable-5-1, the model you have set up as the default for the claude-login judge, is left out: Claude Code can bill a Fable model to usage credits without asking in non-interactive mode. The judge is the top of its ranking instead. Choose the judge model with --judge-model <id>.",
    ]);
    expect(modelCalls(records)).toEqual([]);
  }, 180_000);

  it("refuses --judge-model with a model the route leaves out, with the reason", async () => {
    const { result, records } = await claudeJudgeEstimate(
      "claude-fable-named",
      {},
      ["--judge-model", "claude-fable-5-1"],
    );

    expect(result.code).toBe(2);
    expect(lastStderrEvent(result)).toMatchObject({
      code: "invalid_option",
      message:
        "--judge-model claude-fable-5-1 is a model the claude-login route leaves out: Claude Code can bill a Fable model to usage credits without asking in non-interactive mode.",
    });
    expect(modelCalls(records)).toEqual([]);
  }, 180_000);

  it("prices the model named by --judge-model on a login, over the default", async () => {
    const run = await codexRouteRun(
      "codex-named-judge",
      "claude-login",
      "codex-login",
    );
    const env = await codexEnv(run.root, "codex-named-judge");
    await writeFile(
      join(env.CODEX_HOME!, "config.toml"),
      'model = "gpt-5.6-sol"\n',
    );
    const result = await runCli(
      run.args("estimate", ["--judge-model", "gpt-5.6-luna"]),
      { env },
    );

    expect(result.code, result.stderr).toBe(0);
    expect(
      (
        JSON.parse(result.stdout) as { judges: { modelId: string }[] }
      ).judges.map(({ modelId }) => modelId),
    ).toEqual(["openai/gpt-5.6-luna"]);
  }, 180_000);

  describe("--judge-model on an API route", () => {
    async function apiRun(
      label: string,
      judgeModel: string,
      command: string,
      renames: Readonly<Record<string, string>> = {},
      extra: readonly string[] = [],
    ) {
      const { root, repo } = await fixtureCopy(label);
      const stub = await startRenamedCatalogStub(renames);
      try {
        const result = await runCli(
          [
            command,
            "--traces",
            tracesPath,
            "--base-url",
            `http://127.0.0.1:${stub.port}/v1`,
            "--api-key-env",
            apiKeyEnv,
            "--policy",
            await writePolicy(root, 1),
            "--judge-model",
            judgeModel,
            ...extra,
            "--output",
            "json",
            "--repo",
            repo,
          ],
          { env: planEnv(root, label) },
        );
        return { result, repo, chats: chatModels(stub.upstream) };
      } finally {
        await stub.close();
      }
    }

    it("checks --judge-model on a store with nothing left to judge, and says it applies to new grades only", async () => {
      const { root, repo } = await fixtureCopy("judge-model-current");
      const stub = await startStub();
      const args = (extra: readonly string[]) => [
        "init",
        "--traces",
        tracesPath,
        "--base-url",
        `http://127.0.0.1:${stub.port}/v1`,
        "--api-key-env",
        apiKeyEnv,
        "--policy",
        join(root, "policy.json"),
        ...extra,
        "--output",
        "json",
        "--repo",
        repo,
      ];
      try {
        await writeFile(
          join(root, "policy.json"),
          await readFile(await writePolicy(root, 1), "utf8"),
        );
        const first = await runCli(args([]), {
          env: planEnv(root, "judge-model-current"),
        });
        expect([0, 1], first.stderr).toContain(first.code);
        const calls = chatModels(stub).length;

        const unlisted = await runCli(args(["--judge-model", "nope/model-9"]), {
          env: planEnv(root, "judge-model-current"),
        });
        expect(unlisted.code).toBe(2);
        expect(lastStderrEvent(unlisted)).toMatchObject({
          code: "invalid_option",
        });

        const current = await runCli(args(["--judge-model", "yotta/judge-2"]), {
          env: planEnv(root, "judge-model-current"),
        });
        expect([0, 1], current.stderr).toContain(current.code);
        expect(
          (JSON.parse(current.stdout) as { executedStages: string[] })
            .executedStages,
        ).toEqual([]);
        expect(warningMessages(current.stderr, "judge_model_unused")).toEqual([
          "Every stage is current, so yotta/judge-2, chosen with --judge-model, judges nothing in this run; it judges answers graded from now on.",
        ]);
        expect(chatModels(stub)).toHaveLength(calls);
      } finally {
        await stub.close();
      }
    }, 180_000);

    it("refuses a model name that matches more than one listed id", async () => {
      const { result, chats } = await apiRun(
        "api-ambiguous-judge",
        "judge-1",
        "estimate",
        { "yotta/judge-2": "yotta/judge-1" },
      );

      expect(result.code).toBe(2);
      expect(lastStderrEvent(result)).toMatchObject({
        code: "invalid_option",
        message:
          "--judge-model judge-1 names more than one model the judge's route offers: yotta/judge-1, zeta/judge-1.",
      });
      expect(chats).toEqual([]);
    }, 180_000);

    it("judges with the named model only", async () => {
      const { result, repo, chats } = await apiRun(
        "api-named-judge",
        "yotta/judge-2",
        "init",
      );

      expect(result.code, result.stderr).toBe(0);
      expect(await judgesOf(repo)).toEqual(["yotta/judge-2"]);
      expect(chats).not.toContain("zeta/judge-1");
    }, 180_000);

    it("refuses a model the route does not list, listing the ones it does, before any model call", async () => {
      const { result, chats } = await apiRun(
        "api-unlisted-judge",
        "nope/model-9",
        "estimate",
      );

      expect(result.code).toBe(2);
      expect(lastStderrEvent(result)).toMatchObject({
        code: "invalid_option",
        message: expect.stringMatching(
          /^--judge-model nope\/model-9 is not a model the judge's route offers \(http:\/\/127\.0\.0\.1:\d+\/v1\)\. It offers: acme\/large-1, acme\/lite-1, acme\/max-1, acme\/small-1, yotta\/judge-2, zeta\/judge-1\.$/u,
        ),
      });
      expect(chats).toEqual([]);
    }, 180_000);

    it("lets a named judge grade its own vendor, labelled, and stops under --no-same-vendor-judge naming the model and the rule", async () => {
      const graded = await apiRun(
        "api-same-vendor-named",
        "acme/max-1",
        "estimate",
      );
      expect(graded.result.code, graded.result.stderr).toBe(0);
      expect(
        warningMessages(graded.result.stderr, "same_vendor_judge"),
      ).toHaveLength(1);

      const { result, chats } = await apiRun(
        "api-excluded-judge",
        "acme/max-1",
        "estimate",
        {},
        ["--no-same-vendor-judge"],
      );

      expect(result.code).toBe(2);
      expect(lastStderrEvent(result)).toMatchObject({
        code: "no_neutral_judge",
        message:
          "The judge model acme/max-1 cannot grade a candidate from acme against a recorded model from acme: it comes from acme, and the judge must come from another vendor than the candidate and the recorded model.",
        remedy:
          "Choose another judge model with --judge-model, or leave it out to let rightmodeler choose the judge.",
      });
      expect(chats).toEqual([]);
    }, 180_000);
  });

  describe("estimate names the judge it priced", () => {
    it("on an API route, the judge the run then uses", async () => {
      const { root, repo } = await fixtureCopy("estimate-judge-api");
      const stub = await startStub();
      try {
        const args = (command: string) => [
          command,
          "--traces",
          tracesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ];
        const estimate = await runCli(args("estimate"), {
          env: planEnv(root, "estimate-judge-api"),
        });
        expect(estimate.code, estimate.stderr).toBe(0);
        expect(
          (JSON.parse(estimate.stdout) as { judges?: unknown }).judges,
        ).toEqual([
          {
            modelId: "zeta/judge-1",
            route: "api",
            inputUsdPerMillion: 4,
            outputUsdPerMillion: 12,
          },
        ]);
        const run = await runCli(args("init"), {
          env: planEnv(root, "estimate-judge-api"),
        });
        expect([0, 1], run.stderr).toContain(run.code);
        expect(await judgesOf(repo)).toEqual(["zeta/judge-1"]);
      } finally {
        await stub.close();
      }
    }, 180_000);

    it("on the Codex login, the judge the run then uses", async () => {
      const run = await codexRouteRun(
        "estimate-judge-codex",
        "claude-login",
        "codex-login",
      );
      const env = await codexEnv(run.root, "estimate-judge-codex");
      const estimate = await runCli(run.args("estimate"), { env });
      expect(estimate.code, estimate.stderr).toBe(0);
      expect(
        (JSON.parse(estimate.stdout) as { judges?: unknown }).judges,
      ).toEqual([
        {
          modelId: "openai/gpt-6-astra",
          route: "codex-login",
          inputUsdPerMillion: 10,
          outputUsdPerMillion: 50,
        },
      ]);
      const result = await runCli(run.args("init"), { env });
      expect(result.code, result.stderr).toBe(0);
      expect(await judgesOf(run.repo)).toEqual(["openai/gpt-6-astra"]);
    }, 180_000);
  });

  it("stops with no_usable_judge before more candidate calls when every judge is rate limited, and writes no replay checkpoint", async () => {
    const { root, repo } = await fixtureCopy("no-usable-judge");
    const stub = await startStub({
      rateLimitedModels: ["zeta/judge-1", "yotta/judge-2"],
    });
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          tracesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "no-usable-judge") },
      );

      expect(result.code, result.stderr).toBe(2);
      expect(lastStderrEvent(result)).toEqual({
        code: "no_usable_judge",
        message:
          "No judge is usable: zeta/judge-1 (rate limited), yotta/judge-2 (rate limited). The replay stopped before more candidate calls.",
        remedy:
          "Rerun the same command (completed replay and judge calls are kept, and a judge is retired for one run only); or name another judge with --judge-model, or judge on another route (--judge-route, --judge).",
      });
      expect(
        warningMessages(result.stderr, "judge_unusable").map((message) =>
          message.includes("after three rate-limited calls"),
        ),
      ).toEqual([true, true]);
      const state = JSON.parse(
        await storeText(
          new FsStore(join(repo, ".rightmodeler")),
          setupStateKey("project"),
        ),
      ) as { stages: Record<string, unknown> };
      expect(state.stages.shortlist).toBeDefined();
      expect(state.stages.replay).toBeUndefined();
    } finally {
      await stub.close();
    }
  }, 180_000);

  // The stub answers a request with "Deterministic reply" and a digest of its
  // messages, whatever the model; a recorded answer set to that text is
  // repeated word for word by every candidate.
  it("counts an answer identical to the accepted one as equivalent with no judge call, and says how many in the report", async () => {
    const { root, repo } = await lookupTableFixtureCopy("identical-answers");
    const dir = await lookupTableCases(root, ["router"]);
    const casesPath = join(dir, "lookup-table-app.jsonl");
    let identical = 0;
    await writeFile(
      casesPath,
      (await readFile(casesPath, "utf8"))
        .split("\n")
        .map((line) => {
          if (line === "" || identical >= 10) return line;
          const recorded = JSON.parse(line) as {
            messages: unknown[];
            response: {
              choices: Array<{ message: { content: string } }>;
            };
          };
          identical += 1;
          recorded.response.choices[0]!.message.content = `Deterministic reply ${createHash(
            "sha256",
          )
            .update(JSON.stringify(recorded.messages))
            .digest("hex")
            .slice(0, 16)}`;
          return JSON.stringify(recorded);
        })
        .join("\n"),
    );
    const stub = await startStub();
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          dir,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--policy",
          await writePolicy(root, 1),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "identical-answers") },
      );
      expect([0, 1], result.stderr).toContain(result.code);
      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      const notJudged = ledger.assessments.filter(
        ({ artifactRef }) =>
          (artifactRef as Record<string, unknown>).identicalAnswer === true,
      );
      expect(notJudged.length).toBeGreaterThan(0);
      const graded = ledger.assessments.length - notJudged.length;
      // Two judge calls for each answer that differs, none for the others.
      expect(
        chatModels(stub).filter((model) => judgeModels.has(model)),
      ).toHaveLength(2 * graded);
      const report = await storeText(
        new FsStore(join(repo, ".rightmodeler")),
        reportKey("project", "report.md"),
      );
      const line = report
        .split("\n## Judge disagreement\n\n")[1]!
        .split("\n")[0];
      expect(line).toBe(
        `0/${graded} (0.0%); ${notJudged.length} answers were identical to the accepted one and not sent to the judge`,
      );
    } finally {
      await stub.close();
    }
  }, 180_000);
});
