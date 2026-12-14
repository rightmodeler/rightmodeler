import "./test-utils/hermetic-home.js";

import { cp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FsStore } from "@rightmodeler/core";

import { readSetupState, writeCheckpoint } from "./state.js";
import { hermeticPath } from "./test-utils/fake-cli.js";
import {
  fixtureCopy,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  type RecordingStubProvider,
  runCli,
  secret,
  temporaryDirectories,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// Candidates on the API route, the judge on the Claude Code login (the fake claude CLI).
// Reading the candidates' model list never needs the judge: an unchanged rerun does not
// start the judge's CLI, and a newly listed model that cannot be judged is named and left
// out while the stored result is kept.

const apiKeyEnv = "RIGHTMODELER_RERUN_LOGIN_JUDGE_E2E_API_KEY";
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;
const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPrices = fileURLToPath(
  new URL("../../../fixtures/catalogs/plan-route-prices.json", import.meta.url),
);
const planPath = hermeticPath(fakeBin, dirname(process.execPath));
const judgeModels = new Set(["zeta/judge-1", "yotta/judge-2"]);

let port = 0;
let baseRoot = "";
let traces = "";
let prices = "";
let baseExit = 0;

function planEnv(name: string, extra: NodeJS.ProcessEnv = {}) {
  return {
    env: {
      PATH: planPath,
      PLAN_STUB_RECORD: join(baseRoot, `${name}.record.jsonl`),
      PLAN_STUB_STATE: join(baseRoot, `${name}-state`),
      PLAN_STUB_FAULT: undefined,
      CI: undefined,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      [apiKeyEnv]: secret,
      ...extra,
    },
  };
}

async function cliRecords(name: string) {
  let text: string;
  try {
    text = await readFile(join(baseRoot, `${name}.record.jsonl`), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] });
}

async function startStub(
  omitCatalogModels: string[],
): Promise<RecordingStubProvider> {
  const { startStubProvider } = (await import(stubModuleUrl)) as {
    startStubProvider(options: {
      port: number;
      omitCatalogModels?: string[];
    }): Promise<RecordingStubProvider>;
  };
  const stub = await startStubProvider({ port, omitCatalogModels });
  port = stub.port;
  return stub;
}

function initArgs(repo: string): string[] {
  return [
    "init",
    "--traces",
    traces,
    "--base-url",
    `http://127.0.0.1:${port}/v1`,
    "--api-key-env",
    apiKeyEnv,
    "--judge-route",
    "claude-login",
    "--catalog-reference",
    prices,
    "--released-since",
    "2000-01-01",
    "--output",
    "json",
    "--repo",
    repo,
  ];
}

async function run(
  label: string,
  omit: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  as081 = false,
) {
  const copy = `${baseRoot}-${label}`;
  temporaryDirectories.push(copy);
  await cp(baseRoot, copy, { recursive: true });
  const repo = join(copy, "demo-app");
  if (as081) {
    // 0.8.1 stores no selection with its replay; the digest is the same.
    const store = new FsStore(join(repo, ".rightmodeler"));
    const { selectedCandidates, ...replay } = (
      await readSetupState(store, "project")
    ).stages.replay!;
    void selectedCandidates;
    await writeCheckpoint(store, "project", "replay", replay);
  }
  const stub = await startStub(omit);
  try {
    const result = await runCli(initArgs(repo), planEnv(label, extraEnv));
    const records = await cliRecords(label);
    return {
      result,
      executedStages:
        result.stdout === ""
          ? undefined
          : (JSON.parse(result.stdout) as { executedStages: string[] })
              .executedStages,
      candidateCalls: stub
        .getRequests()
        .map(({ model }) => model as string)
        .filter((model) => !judgeModels.has(model)),
      cliStarts: records.filter(({ event }) => event === "start").length,
      cliModelCalls: records.filter(
        ({ event, argv }) => event === "start" && argv?.includes("--model"),
      ).length,
    };
  } finally {
    await stub.close();
  }
}

beforeAll(async () => {
  const { root, repo } = await fixtureCopy("rerun-login-judge");
  baseRoot = root;
  traces = await narrowDemoFixtureForApply(root, repo);
  const catalog = JSON.parse(await readFile(planPrices, "utf8")) as {
    data: unknown[];
  };
  prices = join(root, "plan-prices.json");
  // The candidates' prices, as the stub lists them, beside the login's price list.
  const priced = (id: string, input: string, output: string) => ({
    id,
    type: "language",
    context_window: 128_000,
    pricing: { input, output },
  });
  await writeFile(
    prices,
    JSON.stringify({
      ...catalog,
      data: [
        ...catalog.data,
        priced("acme/lite-1", "0.0000001", "0.0000004"),
        priced("acme/small-1", "0.0000002", "0.0000008"),
        priced("acme/large-1", "0.000001", "0.000003"),
        priced("acme/max-1", "0.000002", "0.000006"),
      ],
    }),
  );
  const stub = await startStub(["acme/lite-1"]);
  try {
    const result = await runCli(initArgs(repo), planEnv("base"));
    expect([0, 1], result.stderr).toContain(result.code);
    baseExit = result.code;
    expect(await cliRecords("base")).not.toEqual([]);
  } finally {
    await stub.close();
  }
});

describe("a rerun with the judge on a login (signed in or out x newly listed model)", () => {
  it("unchanged list, judge CLI signed out, on a store as 0.8.1 left it: the stored result, and the judge's CLI never starts", async () => {
    const rerun = await run(
      "unchanged-signed-out",
      ["acme/lite-1"],
      { PLAN_STUB_FAULT: "logged-out" },
      true,
    );
    expect(rerun.result.code, rerun.result.stderr).toBe(baseExit);
    expect(rerun.executedStages).toEqual([]);
    expect(rerun.cliStarts).toBe(0);
    expect(rerun.candidateCalls).toEqual([]);
  });

  it("a newly listed model that qualifies, judge CLI signed out: named and not tried, the stored result kept", async () => {
    const rerun = await run("new-signed-out", [], {
      PLAN_STUB_FAULT: "logged-out",
    });
    expect(rerun.result.code, rerun.result.stderr).toBe(baseExit);
    expect(rerun.executedStages).toEqual([]);
    expect(rerun.candidateCalls).toEqual([]);
    expect(rerun.cliModelCalls).toBe(0);
    expect(
      warningMessages(rerun.result.stderr, "new_candidates_not_tried"),
    ).toEqual([
      expect.stringMatching(
        /^acme\/lite-1 is listed and qualifies as a candidate, but the judge on claude-login cannot run \(.+\), so it was not tried and the stored result is kept\. .+ Or judge on another route with --judge or --judge-route\.$/u,
      ),
    ]);
  });

  it("a newly listed model that qualifies, judge CLI signed in: only that model is replayed and judged", async () => {
    const rerun = await run("new-signed-in", []);
    expect([0, 1], rerun.result.stderr).toContain(rerun.result.code);
    expect(rerun.executedStages).toEqual([
      "replay",
      "aggregate",
      "confirm",
      "report",
    ]);
    expect(new Set(rerun.candidateCalls)).toEqual(new Set(["acme/lite-1"]));
    expect(rerun.cliModelCalls).toBeGreaterThan(0);
  });
});
