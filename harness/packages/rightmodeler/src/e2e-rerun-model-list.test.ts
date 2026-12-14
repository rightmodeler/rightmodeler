import "./test-utils/hermetic-home.js";

import { cp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FsStore, setupStateKey } from "@rightmodeler/core";

import { readSetupState, writeCheckpoint } from "./state.js";

import {
  fixtureCopy,
  narrowDemoFixtureForApply,
  readStageArtifact,
  removeTemporaryDirectories,
  type RecordingStubProvider,
  runCli,
  secret,
  storeText,
  temporaryDirectories,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// Every init on an API candidates route reads the model list; when its ids differ from
// the last replay's, replay runs again, and only the models that now qualify are called.

const apiKeyEnv = "RIGHTMODELER_RERUN_MODEL_LIST_E2E_API_KEY";
const env = { env: { [apiKeyEnv]: secret } };
const judgeIds = new Set(["zeta/judge-1", "yotta/judge-2"]);
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;
// The base store is replayed without acme/lite-1 (cheaper than the recorded models and
// released after them) and without yotta/judge-2 (a judge, never a candidate).
const baseOmitted = ["acme/lite-1", "yotta/judge-2"];

// Every run goes through one proxy, so the base URL, and with it every other replay
// input, stays the same while the provider behind it changes or goes away.
type ProxyMode = "forward" | "down";
let proxyMode: ProxyMode = "forward";
let upstreamPort = 0;
let proxy: Server;
let proxyPort = 0;
let baseRoot = "";
let traces = "";

async function startStub(
  omitCatalogModels: string[],
): Promise<RecordingStubProvider> {
  const { startStubProvider } = (await import(stubModuleUrl)) as {
    startStubProvider(options: {
      port: number;
      omitCatalogModels?: string[];
    }): Promise<RecordingStubProvider>;
  };
  const stub = await startStubProvider({ port: 0, omitCatalogModels });
  upstreamPort = stub.port;
  return stub;
}

function initArgs(repo: string): string[] {
  return [
    "init",
    "--traces",
    traces,
    "--base-url",
    `http://127.0.0.1:${proxyPort}/v1`,
    "--api-key-env",
    apiKeyEnv,
    "--output",
    "json",
    "--repo",
    repo,
  ];
}

async function copyBase(label: string): Promise<string> {
  const copy = `${baseRoot}-${label}`;
  temporaryDirectories.push(copy);
  await cp(baseRoot, copy, { recursive: true });
  return join(copy, "demo-app");
}

async function replayCheckpoint(repo: string) {
  const state = JSON.parse(
    await storeText(
      new FsStore(join(repo, ".rightmodeler")),
      setupStateKey("project"),
    ),
  ) as {
    stages: Record<string, { inputDigest: string; completedAt: string }>;
  };
  return state.stages.replay!;
}

async function replayedCandidates(repo: string): Promise<string[]> {
  const replay = (await readStageArtifact(
    join(repo, ".rightmodeler"),
    "replay",
  )) as { candidates: Array<{ candidates: Array<{ id: string }> }> };
  return [
    ...new Set(
      replay.candidates.flatMap(({ candidates }) =>
        candidates.map(({ id }) => id),
      ),
    ),
  ].sort();
}

async function rerun(repo: string, omitCatalogModels: string[] | "down") {
  const stub =
    omitCatalogModels === "down"
      ? undefined
      : await startStub(omitCatalogModels);
  proxyMode = stub === undefined ? "down" : "forward";
  try {
    const result = await runCli(initArgs(repo), env);
    const output =
      result.stdout === ""
        ? undefined
        : (JSON.parse(result.stdout) as {
            executedStages: string[];
            verdicts: Array<{ familyId: string; candidateId: string }>;
          });
    const requests = stub?.getRequests() ?? [];
    return {
      result,
      exitCode: result.code,
      executedStages: output?.executedStages,
      verdicts: output?.verdicts.map(
        ({ familyId, candidateId }) => `${familyId}: ${candidateId}`,
      ),
      listReads:
        stub
          ?.getRequestHeaders()
          .filter(
            ({ method, path }) => method === "GET" && path === "/v1/models",
          ).length ?? 0,
      candidateCalls: requests.filter(
        ({ model }) => !judgeIds.has(model as string),
      ),
      judgeCalls: requests.filter(({ model }) => judgeIds.has(model as string)),
    };
  } finally {
    proxyMode = "forward";
    await stub?.close();
  }
}

let base: Awaited<ReturnType<typeof rerun>>;

beforeAll(async () => {
  proxy = createServer(async (request, response) => {
    if (proxyMode === "down") {
      request.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const upstream = await fetch(
      `http://127.0.0.1:${upstreamPort}${request.url}`,
      {
        method: request.method,
        headers: {
          "content-type": request.headers["content-type"] ?? "application/json",
          authorization: request.headers.authorization ?? "",
        },
        ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
      },
    );
    response.writeHead(upstream.status, {
      "content-type":
        upstream.headers.get("content-type") ?? "application/json",
    });
    response.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyPort = (proxy.address() as { port: number }).port;

  const { root, repo } = await fixtureCopy("rerun-model-list");
  baseRoot = root;
  traces = await narrowDemoFixtureForApply(root, repo);
  base = await rerun(repo, baseOmitted);
  expect([0, 1], base.result.stderr).toContain(base.exitCode);
  expect(await replayedCandidates(repo)).toEqual(["acme/small-1"]);
});

afterAll(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

describe("init on the same store, with the same commit, traces and options", () => {
  it("replays only a cheaper newer model the provider listed since the last run, and keeps the plan and its window", async () => {
    const repo = await copyBase("gains-candidate");
    const storeRoot = join(repo, ".rightmodeler");
    const shortlistBefore = await readStageArtifact(storeRoot, "shortlist");
    const run = await rerun(repo, ["yotta/judge-2"]);
    expect([0, 1], run.result.stderr).toContain(run.exitCode);
    expect(run.executedStages).toEqual([
      "replay",
      "aggregate",
      "confirm",
      "report",
    ]);
    expect(run.listReads).toBe(1);
    expect(
      warningMessages(run.result.stderr, "models_listed_since_last_run"),
    ).toEqual([
      "1 model listed since the last replay qualifies as a candidate: acme/lite-1. Replay runs it and reuses every earlier result; --max-cost-usd caps what it spends, and estimate shows that spend first.",
    ]);
    expect(
      new Set(run.candidateCalls.map(({ model }) => model as string)),
    ).toEqual(new Set(["acme/lite-1"]));
    expect(run.candidateCalls).toHaveLength(70);
    expect(new Set(run.judgeCalls.map(({ model }) => model as string))).toEqual(
      new Set(["zeta/judge-1"]),
    );
    expect(run.judgeCalls).toHaveLength(140);
    expect(await replayedCandidates(repo)).toEqual([
      "acme/lite-1",
      "acme/small-1",
    ]);
    expect(await readStageArtifact(storeRoot, "shortlist")).toEqual(
      shortlistBefore,
    );

    // The list is unchanged now, so the next run calls no model.
    const again = await rerun(repo, ["yotta/judge-2"]);
    expect(
      warningMessages(again.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
    expect(again.executedStages).toEqual([]);
    expect(again.candidateCalls.length + again.judgeCalls.length).toBe(0);
  });

  it("replays a model the last replay's list held but did not select, without naming it as listed since", async () => {
    // As when a changed selection rule picks a model that was already listed.
    const repo = await copyBase("listed-before");
    const store = new FsStore(join(repo, ".rightmodeler"));
    const replay = (await readSetupState(store, "project")).stages.replay!;
    expect(replay.listedModels).not.toContain("acme/lite-1");
    await writeCheckpoint(store, "project", "replay", {
      ...replay,
      listedModels: [...replay.listedModels!, "acme/lite-1"].sort(),
    });
    const run = await rerun(repo, ["yotta/judge-2"]);
    expect(run.executedStages).toEqual([
      "replay",
      "aggregate",
      "confirm",
      "report",
    ]);
    expect(
      new Set(run.candidateCalls.map(({ model }) => model as string)),
    ).toEqual(new Set(["acme/lite-1"]));
    expect(
      warningMessages(run.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
  });

  it("reads the list once and runs no stage when nothing changed", async () => {
    const repo = await copyBase("unchanged");
    const run = await rerun(repo, baseOmitted);
    expect(run.exitCode).toBe(base.exitCode);
    expect(run.executedStages).toEqual([]);
    expect(run.listReads).toBe(1);
    expect(
      warningMessages(run.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
    expect(run.candidateCalls.length + run.judgeCalls.length).toBe(0);
    expect(run.verdicts).toEqual(base.verdicts);
  });

  it("runs no stage and calls no model when the list gains only a model that is no candidate", async () => {
    // yotta/judge-2 costs more than the recorded models and is not the preferred judge.
    const repo = await copyBase("gains-judge");
    const run = await rerun(repo, ["acme/lite-1"]);
    expect([0, 1], run.result.stderr).toContain(run.exitCode);
    expect(run.listReads).toBe(1);
    expect(run.executedStages).toEqual([]);
    expect(
      warningMessages(run.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
    expect(run.candidateCalls.length + run.judgeCalls.length).toBe(0);
    expect(run.verdicts).toEqual(base.verdicts);
  });

  it("keeps the stored result and warns model_list_unavailable when the list cannot be read", async () => {
    const repo = await copyBase("unreachable");
    const before = await replayCheckpoint(repo);
    const run = await rerun(repo, "down");
    expect(run.exitCode).toBe(base.exitCode);
    expect(run.executedStages).toEqual([]);
    expect(run.verdicts).toEqual(base.verdicts);
    expect(await replayCheckpoint(repo)).toEqual(before);
    expect(
      warningMessages(run.result.stderr, "model_list_unavailable"),
    ).toEqual([
      expect.stringMatching(
        new RegExp(
          `^The model list at http://127\\.0\\.0\\.1:${proxyPort}/v1 could not be read \\(.+\\), so the stored replay result is kept and a model listed since the last run is not tried\\.$`,
          "u",
        ),
      ),
    ]);
  });
});

describe("a newly listed model across commands and runs", () => {
  it("a replay command that tried the new model leaves aggregate to the next run, which then runs it", async () => {
    const repo = await copyBase("replay-then-init");
    const stub = await startStub(["yotta/judge-2"]);
    try {
      const replay = await runCli(["replay", ...initArgs(repo).slice(1)], env);
      expect(replay.code, replay.stderr).toBe(0);
      expect(
        (JSON.parse(replay.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual(["replay"]);
    } finally {
      await stub.close();
    }
    const run = await rerun(repo, ["yotta/judge-2"]);
    expect(run.executedStages).toEqual(["aggregate", "confirm", "report"]);
    expect(run.candidateCalls.length + run.judgeCalls.length).toBe(0);
    const again = await rerun(repo, ["yotta/judge-2"]);
    expect(again.executedStages).toEqual([]);
  });

  it("says nothing about new models when replay runs for another input, and init --plan names none", async () => {
    const repo = await copyBase("other-input");
    const stub = await startStub(["yotta/judge-2"]);
    try {
      const plan = await runCli(
        ["init", "--plan", ...initArgs(repo).slice(1)],
        env,
      );
      expect(plan.code, plan.stderr).toBe(0);
      expect(
        warningMessages(plan.stderr, "models_listed_since_last_run"),
      ).toEqual([]);
      expect(
        (
          JSON.parse(plan.stdout) as {
            stages: Array<{ stage: string; state: string }>;
          }
        ).stages.find(({ stage }) => stage === "replay")?.state,
      ).toBe("stale");
      const named = await runCli(
        [...initArgs(repo), "--candidate", "acme/lite-1"],
        env,
      );
      expect([0, 1], named.stderr).toContain(named.code);
      expect(
        warningMessages(named.stderr, "models_listed_since_last_run"),
      ).toEqual([]);
    } finally {
      await stub.close();
    }
  });
});

describe("estimate on a finished store", () => {
  async function estimate(repo: string, omitCatalogModels: string[]) {
    const stub = await startStub(omitCatalogModels);
    try {
      const result = await runCli(
        ["estimate", ...initArgs(repo).slice(1)],
        env,
      );
      expect(result.code, result.stderr).toBe(0);
      expect(stub.getRequests()).toEqual([]);
      return JSON.parse(result.stdout) as {
        candidateExecutions: number;
        judgeCalls: number;
        projectedCostUsd: number;
      };
    } finally {
      await stub.close();
    }
  }

  it("counts nothing when everything is stored, and only a newly listed model's calls, which the run then makes", async () => {
    const repo = await copyBase("estimate");
    expect(await estimate(repo, baseOmitted)).toMatchObject({
      candidateExecutions: 0,
      judgeCalls: 0,
      projectedCostUsd: 0,
    });
    const projected = await estimate(repo, ["yotta/judge-2"]);
    const run = await rerun(repo, ["yotta/judge-2"]);
    expect(projected.candidateExecutions).toBe(run.candidateCalls.length);
    expect(projected.judgeCalls).toBe(run.judgeCalls.length);
  });

  it("counts no held-out call once the stored shortlist results have chosen the winner", async () => {
    // A store replayed from scratch on two candidates: only the winner's held-out half
    // was run, and the stored shortlist results choose that same winner again, so
    // nothing is left to call.
    const repo = await copyBase("estimate-two");
    await rm(join(repo, ".rightmodeler"), { recursive: true, force: true });
    const first = await rerun(repo, ["yotta/judge-2"]);
    expect([0, 1], first.result.stderr).toContain(first.exitCode);
    expect(await replayedCandidates(repo)).toEqual([
      "acme/lite-1",
      "acme/small-1",
    ]);
    expect(await estimate(repo, ["yotta/judge-2"])).toMatchObject({
      candidateExecutions: 0,
      judgeCalls: 0,
      projectedCostUsd: 0,
    });
    const run = await rerun(repo, ["yotta/judge-2"]);
    expect(run.candidateCalls.length + run.judgeCalls.length).toBe(0);
  });
});

describe("a store whose replay was stored without its selection, as by 0.8.1", () => {
  // 0.8.1 computes the same replay digest and stores no selection, so a copy of the base
  // store without the field, its aggregate settled once, is the store 0.8.1 leaves.
  async function storeOf081(label: string): Promise<string> {
    const repo = await copyBase(label);
    const store = new FsStore(join(repo, ".rightmodeler"));
    const {
      selectedCandidates,
      listedModels: _listed,
      ...replay
    } = (await readSetupState(store, "project")).stages.replay!;
    expect(selectedCandidates).toEqual(expect.any(Array));
    await writeCheckpoint(store, "project", "replay", replay);
    // The stored aggregate digest still follows the selection; one run with nothing
    // new gives it the 0.8.1 form, re-aggregating stored results with no call.
    const settle = await rerun(repo, baseOmitted);
    expect(settle.executedStages).toEqual(["aggregate", "confirm", "report"]);
    expect(settle.candidateCalls.length + settle.judgeCalls.length).toBe(0);
    return repo;
  }

  it("skips every stage with no model call when nothing that qualifies was listed, also when the list cannot be read", async () => {
    const repo = await storeOf081("from-081");
    const first = await rerun(repo, baseOmitted);
    expect(first.exitCode).toBe(base.exitCode);
    expect(first.executedStages).toEqual([]);
    expect(first.listReads).toBe(1);
    expect(first.candidateCalls.length + first.judgeCalls.length).toBe(0);
    expect(first.verdicts).toEqual(base.verdicts);
    const second = await rerun(repo, ["acme/lite-1"]);
    expect(second.executedStages).toEqual([]);
    expect(second.candidateCalls.length + second.judgeCalls.length).toBe(0);

    const unreadable = await rerun(await storeOf081("from-081-down"), "down");
    expect(unreadable.exitCode).toBe(base.exitCode);
    expect(unreadable.executedStages).toEqual([]);
    expect(
      warningMessages(unreadable.result.stderr, "model_list_unavailable"),
    ).toHaveLength(1);
  });

  it("replays only a newly listed model that qualifies, then skips every stage", async () => {
    const repo = await storeOf081("from-081-new");
    const first = await rerun(repo, ["yotta/judge-2"]);
    expect(first.executedStages).toEqual([
      "replay",
      "aggregate",
      "confirm",
      "report",
    ]);
    expect(
      new Set(first.candidateCalls.map(({ model }) => model as string)),
    ).toEqual(new Set(["acme/lite-1"]));
    // The store does not say which models were listed then, so none is named as
    // listed since.
    expect(
      warningMessages(first.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
    const second = await rerun(repo, ["yotta/judge-2"]);
    expect(second.executedStages).toEqual([]);
    expect(second.candidateCalls.length + second.judgeCalls.length).toBe(0);
  });
});
