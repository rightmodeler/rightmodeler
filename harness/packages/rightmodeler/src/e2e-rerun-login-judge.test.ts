import "./test-utils/hermetic-home.js";

import { cp, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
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

function initArgs(
  repo: string,
  url = `http://127.0.0.1:${port}/v1`,
  extra: readonly string[] = [],
): string[] {
  return [
    "init",
    "--traces",
    traces,
    "--base-url",
    url,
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
    ...extra,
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
    // Its aggregate digest still follows the selection; one run with the base list
    // re-aggregates stored results (no call) into the 0.8.1 form.
    const settleStub = await startStub(["acme/lite-1"]);
    try {
      const settle = await runCli(initArgs(repo), planEnv(`${label}-settle`));
      expect(
        (JSON.parse(settle.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual(["aggregate", "confirm", "report"]);
    } finally {
      await settleStub.close();
    }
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
        priced("anthropic/lite-1", "0.0000001", "0.0000004"),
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

describe("a candidate of the login judge's own vendor, left out by replay", () => {
  it("is never taken for a newly listed model, so a 0.8.1 store with a signed-out judge reruns nothing", async () => {
    // A proxy lists acme/lite-1 as anthropic/lite-1, a candidate the claude-login judge
    // leaves out under --no-same-vendor-judge.
    const strict = ["--no-same-vendor-judge"];
    const upstream = await startStub([]);
    const proxy: Server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const answer = await fetch(
        `http://127.0.0.1:${upstream.port}${request.url}`,
        {
          method: request.method,
          headers: {
            "content-type": "application/json",
            authorization: request.headers.authorization ?? "",
          },
          ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
        },
      );
      const text = await answer.text();
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(
        request.method === "GET" && request.url?.startsWith("/v1/models")
          ? text.replaceAll('"acme/lite-1"', '"anthropic/lite-1"')
          : text,
      );
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/v1`;
    try {
      const copy = `${baseRoot}-own-vendor`;
      temporaryDirectories.push(copy);
      await cp(baseRoot, copy, { recursive: true });
      const repo = join(copy, "demo-app");
      const built = await runCli(
        initArgs(repo, url, strict),
        planEnv("own-vendor-base"),
      );
      expect([0, 1], built.stderr).toContain(built.code);
      expect(
        warningMessages(built.stderr, "judge_vendor_candidates_dropped"),
      ).toHaveLength(1);
      // As 0.8.1 left it: no selection stored with the replay.
      const store = new FsStore(join(repo, ".rightmodeler"));
      const { selectedCandidates, ...replay } = (
        await readSetupState(store, "project")
      ).stages.replay!;
      void selectedCandidates;
      await writeCheckpoint(store, "project", "replay", replay);
      const settle = await runCli(
        initArgs(repo, url, strict),
        planEnv("own-vendor-settle"),
      );
      expect(
        (JSON.parse(settle.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual(["aggregate", "confirm", "report"]);

      const rerun = await runCli(
        initArgs(repo, url, strict),
        planEnv("own-vendor-rerun", { PLAN_STUB_FAULT: "logged-out" }),
      );
      expect(rerun.code, rerun.stderr).toBe(built.code);
      expect(
        (JSON.parse(rerun.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual([]);
      expect(warningMessages(rerun.stderr, "new_candidates_not_tried")).toEqual(
        [],
      );
      expect(await cliRecords("own-vendor-rerun")).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await upstream.close();
    }
  });

  it("init --plan with a newly listed model starts no judge CLI and names no model", async () => {
    const copy = `${baseRoot}-plan-new`;
    temporaryDirectories.push(copy);
    await cp(baseRoot, copy, { recursive: true });
    const repo = join(copy, "demo-app");
    const stub = await startStub([]);
    try {
      const args = initArgs(repo);
      const plan = await runCli(
        [args[0]!, "--plan", ...args.slice(1)],
        planEnv("plan-new"),
      );
      expect(plan.code, plan.stderr).toBe(0);
      expect(plan.stderr).toBe("");
      expect(
        (
          JSON.parse(plan.stdout) as {
            stages: Array<{ stage: string; state: string }>;
          }
        ).stages.find(({ stage }) => stage === "replay")?.state,
      ).toBe("stale");
      expect(await cliRecords("plan-new")).toEqual([]);
    } finally {
      await stub.close();
    }
  });
});
