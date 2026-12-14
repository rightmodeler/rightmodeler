import "./test-utils/hermetic-home.js";

import { cp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FsStore, setupStateKey } from "@rightmodeler/core";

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
// Refuses the model list read with this number, counted from when it is set.
let refuseListRead: number | undefined;
let listReads = 0;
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
    stages: Record<
      string,
      { inputDigest: string; completedAt: string; catalogIds?: string }
    >;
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
    if (request.method === "GET" && request.url?.startsWith("/v1/models")) {
      listReads += 1;
    }
    if (
      refuseListRead === listReads &&
      request.method === "GET" &&
      request.url?.startsWith("/v1/models")
    ) {
      refuseListRead = undefined;
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"refused once"}');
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
      "1 model was listed since the last replay: acme/lite-1. Replay runs again for the ones that qualify as candidates and reuses every earlier result; --max-cost-usd caps what it spends, and estimate shows that spend first.",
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

  it("calls no model when the list gains only a model that is no candidate", async () => {
    // yotta/judge-2 costs more than the recorded models and is not the preferred judge.
    const repo = await copyBase("gains-judge");
    const run = await rerun(repo, ["acme/lite-1"]);
    expect([0, 1], run.result.stderr).toContain(run.exitCode);
    expect(run.listReads).toBe(1);
    expect(
      warningMessages(run.result.stderr, "models_listed_since_last_run"),
    ).toEqual([
      "1 model was listed since the last replay: yotta/judge-2. Replay runs again for the ones that qualify as candidates and reuses every earlier result; --max-cost-usd caps what it spends, and estimate shows that spend first.",
    ]);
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

describe("a store whose replay was stored without model ids, as by 0.8.1", () => {
  it("reruns the last four stages once with no model call, then skips every stage; an unreadable list keeps its result", async () => {
    // The first list read, the one that decides whether replay runs, is refused, so the
    // replay digest is computed without model ids exactly as 0.8.1 computes it; replay
    // itself then reads the list again and runs, and its checkpoint is stored without ids.
    const { root, repo } = await fixtureCopy("rerun-model-list-081");
    await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub(baseOmitted);
    listReads = 0;
    refuseListRead = 1;
    try {
      const result = await runCli(initArgs(repo), env);
      expect([0, 1], result.stderr).toContain(result.code);
      expect(refuseListRead).toBeUndefined();
    } finally {
      refuseListRead = undefined;
      await stub.close();
    }
    expect((await replayCheckpoint(repo)).catalogIds).toBeUndefined();

    const copy = `${root}-unreadable`;
    temporaryDirectories.push(copy);
    await cp(root, copy, { recursive: true });
    const unreadable = await rerun(join(copy, "demo-app"), "down");
    expect(unreadable.executedStages).toEqual([]);
    expect(
      warningMessages(unreadable.result.stderr, "model_list_unavailable"),
    ).toHaveLength(1);

    const first = await rerun(repo, baseOmitted);
    expect(
      warningMessages(first.result.stderr, "models_listed_since_last_run"),
    ).toEqual([]);
    expect(first.executedStages).toEqual([
      "replay",
      "aggregate",
      "confirm",
      "report",
    ]);
    expect(first.candidateCalls.length + first.judgeCalls.length).toBe(0);
    expect((await replayCheckpoint(repo)).catalogIds).toEqual(
      expect.any(String),
    );
    const second = await rerun(repo, baseOmitted);
    expect(second.executedStages).toEqual([]);
    expect(second.candidateCalls.length + second.judgeCalls.length).toBe(0);
  });
});
