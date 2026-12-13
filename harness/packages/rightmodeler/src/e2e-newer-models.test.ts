import "./test-utils/hermetic-home.js";

import { appendFile, cp } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  execFileAsync,
  fixtureCopy,
  markDivergentAnswers,
  narrowDemoFixtureForApply,
  readStageArtifact,
  removeTemporaryDirectories,
  type RecordingStubProvider,
  runCli,
  secret,
  startStub,
  temporaryDirectories,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// No role's model is pinned: each run reads the model list the provider returns, so a
// model listed between two runs on fresh stores is used by the second with no flag and
// no code change.

const apiKeyEnv = "RIGHTMODELER_NEWER_MODELS_E2E_API_KEY";
const env = { env: { [apiKeyEnv]: secret } };
const judgeIds = new Set(["zeta/judge-1", "yotta/judge-2"]);
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;
const preferencePrompt =
  "You are a strict evaluation judge comparing two responses to the same request.";

function initArgs(
  traces: string,
  repo: string,
  port: number,
  extra: readonly string[] = [],
) {
  return [
    "init",
    "--traces",
    traces,
    "--base-url",
    `http://127.0.0.1:${port}/v1`,
    "--api-key-env",
    apiKeyEnv,
    ...extra,
    "--output",
    "json",
    "--repo",
    repo,
  ];
}

function requestModels(
  stub: RecordingStubProvider,
  keep: (request: Record<string, unknown>) => boolean,
): string[] {
  return [
    ...new Set(
      stub
        .getRequests()
        .filter(keep)
        .map(({ model }) => model as string),
    ),
  ].sort();
}

function isJudgeRequest(request: Record<string, unknown>): boolean {
  return judgeIds.has(request.model as string);
}

function isPreferenceRequest(request: Record<string, unknown>): boolean {
  const [first] = request.messages as Array<{ role: string; content: string }>;
  return first?.role === "system" && first.content.startsWith(preferencePrompt);
}

// One plain init on a fresh copy of the demo app, narrowed to the summarize family
// on acme/large-1 and acme/max-1 by default, against a stub that leaves the given
// models out of its list.
async function freshRun(
  label: string,
  omitCatalogModels: string[],
  fixture: (
    root: string,
    repo: string,
  ) => Promise<{ traces: string; extra?: readonly string[] }> = async (
    root,
    repo,
  ) => ({ traces: await narrowDemoFixtureForApply(root, repo) }),
) {
  const { root, repo } = await fixtureCopy(label);
  const { traces, extra } = await fixture(root, repo);
  const stub = await startStub({ omitCatalogModels });
  try {
    const result = await runCli(initArgs(traces, repo, stub.port, extra), env);
    expect([0, 1], result.stderr).toContain(result.code);
    return { stub, storeRoot: join(repo, ".rightmodeler") };
  } finally {
    await stub.close();
  }
}

async function replayedCandidates(storeRoot: string): Promise<string[]> {
  const replay = (await readStageArtifact(storeRoot, "replay")) as {
    candidates: Array<{ candidates: Array<{ id: string }> }>;
  };
  return [
    ...new Set(
      replay.candidates.flatMap(({ candidates }) =>
        candidates.map(({ id }) => id),
      ),
    ),
  ].sort();
}

describe("a newly listed model is used by default", () => {
  it("shortlists and replays a newly listed model that costs less than the recorded model and was released after it", async () => {
    // acme/lite-1 costs less than both recorded models and was released after them.
    const [before, after] = await Promise.all([
      freshRun("newer-candidate-before", ["acme/lite-1"]),
      freshRun("newer-candidate-after", []),
    ]);
    expect(await replayedCandidates(before.storeRoot)).not.toContain(
      "acme/lite-1",
    );
    expect(
      requestModels(before.stub, (request) => !isJudgeRequest(request)),
    ).not.toContain("acme/lite-1");
    expect(await replayedCandidates(after.storeRoot)).toContain("acme/lite-1");
    expect(
      requestModels(after.stub, (request) => !isJudgeRequest(request)),
    ).toContain("acme/lite-1");
  });

  it("judges with a newly listed model that is newer than the other judges, costs no less and has no less context, on the API route with no judge flag", async () => {
    // zeta/judge-1 is newer, costs more and has more context than yotta/judge-2.
    const [before, after] = await Promise.all([
      freshRun("newer-judge-before", ["zeta/judge-1"]),
      freshRun("newer-judge-after", []),
    ]);
    expect(requestModels(before.stub, isJudgeRequest)).toEqual([
      "yotta/judge-2",
    ]);
    expect(requestModels(after.stub, isJudgeRequest)).toEqual(["zeta/judge-1"]);
  });

  it("asks a newly listed judge about a candidate that costs more, with no judge flag", async () => {
    const pricierCandidate = async (root: string, repo: string) => ({
      traces: await markDivergentAnswers(
        root,
        await narrowDemoFixtureForApply(root, repo, "acme/small-1"),
      ),
      extra: ["--candidate", "acme/max-1"],
    });

    const [before, after] = await Promise.all([
      freshRun("newer-preference-before", ["zeta/judge-1"], pricierCandidate),
      freshRun("newer-preference-after", [], pricierCandidate),
    ]);
    expect(requestModels(before.stub, isPreferenceRequest)).toEqual([
      "yotta/judge-2",
    ]);
    expect(requestModels(after.stub, isPreferenceRequest)).toEqual([
      "zeta/judge-1",
    ]);
  });
});

describe("init on the same store", () => {
  it("reads the model list on every run: an unchanged rerun replays a newly listed model, and a new commit that changes no call site plans the shortlist again", async () => {
    const { startStubProvider } = (await import(stubModuleUrl)) as {
      startStubProvider(options: {
        port: number;
        omitCatalogModels?: string[];
      }): Promise<RecordingStubProvider>;
    };
    const { root, repo } = await fixtureCopy("newer-rerun");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const first = await startStubProvider({
      port: 0,
      omitCatalogModels: ["acme/lite-1"],
    });
    // Every run uses the same base URL, so only the model list changes.
    const { port } = first;
    try {
      const result = await runCli(initArgs(traces, repo, port), env);
      expect([0, 1], result.stderr).toContain(result.code);
    } finally {
      await first.close();
    }
    const copy = `${root}-commit`;
    temporaryDirectories.push(copy);
    await cp(root, copy, { recursive: true });
    const copyRepo = join(copy, "demo-app");
    await appendFile(join(copyRepo, "README.md"), "\nA note.\n");
    await execFileAsync("git", [
      "-C",
      copyRepo,
      "commit",
      "-am",
      "Edit the README",
    ]);

    const rerun = async (repoPath: string, tracesPath: string) => {
      const stub = await startStubProvider({ port });
      try {
        const result = await runCli(initArgs(tracesPath, repoPath, port), env);
        expect([0, 1], result.stderr).toContain(result.code);
        return {
          executedStages: (
            JSON.parse(result.stdout) as { executedStages: string[] }
          ).executedStages,
          modelListReads: stub
            .getRequestHeaders()
            .filter(
              ({ method, path }) => method === "GET" && path === "/v1/models",
            ).length,
          replayed: await replayedCandidates(join(repoPath, ".rightmodeler")),
        };
      } finally {
        await stub.close();
      }
    };

    // acme/lite-1 is listed from here on.
    expect(await rerun(repo, traces)).toEqual({
      executedStages: ["replay", "aggregate", "confirm", "report"],
      modelListReads: 1,
      replayed: ["acme/lite-1", "acme/small-1"],
    });
    const afterCommit = await rerun(
      copyRepo,
      join(copy, "summarize-otel.json"),
    );
    expect(afterCommit.executedStages).toContain("shortlist");
    expect(afterCommit.modelListReads).toBe(1);
    expect(afterCommit.replayed).toContain("acme/lite-1");
  });
});
