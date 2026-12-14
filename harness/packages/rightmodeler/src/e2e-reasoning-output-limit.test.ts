import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, readLedger } from "@rightmodeler/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runPipeline, type PipelineOptions } from "./pipeline.js";
import { Reporter } from "./protocol.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

// A candidate that reasons before it answers: the list marks it, replay gives it room
// above each case's output limit, and an answer whose reasoning still uses up the limit
// is recorded as no answer, never judged or sent to an evaluator as a success.

const demoAppPath = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const traceFixturePath = fileURLToPath(
  new URL("../../../fixtures/traces/otel-genai.json", import.meta.url),
);
const promptfooCommandPath = fileURLToPath(
  new URL("../../../fixtures/promptfoo-stub/run.mjs", import.meta.url),
);
const promptfooAssertionsPath = fileURLToPath(
  new URL("../../../fixtures/promptfoo-stub/assertions.yaml", import.meta.url),
);
const stubProviderUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;

const API_KEY = "RIGHTMODELER_REASONING_LIMIT_TEST_API_KEY";
// acme/small-1 reasons for longer than the default room gives; acme/lite-1 fits in it.
const reasoningModels = {
  "acme/small-1": { tokens: 10_000, marker: "tags" },
  "acme/lite-1": { tokens: 1_000, marker: "supported_parameters" },
};

interface ProviderStub {
  port: number;
  close(): Promise<void>;
}

let stub: ProviderStub;
const directories: string[] = [];

beforeAll(async () => {
  stub = await (
    (await import(stubProviderUrl)) as {
      startStubProvider(input: {
        port: number;
        reasoningModels: typeof reasoningModels;
      }): Promise<ProviderStub>;
    }
  ).startStubProvider({ port: 0, reasoningModels });
  process.env[API_KEY] = "fixture-key";
});

afterAll(async () => {
  delete process.env[API_KEY];
  await stub.close();
  await Promise.all(
    directories.map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function run(
  evaluator?: PipelineOptions["evaluator"],
  reasoningOutputTokens?: number,
) {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-reasoning-"));
  directories.push(root);
  const repo = await makeGitFixture(root, demoAppPath, "demo-app");
  const traces = join(root, "traces.json");
  await writeFile(traces, await readFile(traceFixturePath));
  const rubric = join(root, "rubric");
  await mkdir(rubric);
  await copyFile(promptfooAssertionsPath, join(rubric, "assertions.yaml"));
  const store = join(root, "store");
  const policy = join(root, "policy.json");
  if (reasoningOutputTokens !== undefined) {
    await writeFile(policy, JSON.stringify({ reasoningOutputTokens }));
  }
  const lines: string[] = [];
  await runPipeline({
    repo,
    store,
    traces,
    baseUrl: `http://127.0.0.1:${stub.port}/v1`,
    apiKeyEnv: API_KEY,
    through: "aggregate",
    ...(reasoningOutputTokens === undefined ? {} : { policyFilePath: policy }),
    ...(evaluator === undefined
      ? {}
      : {
          evaluator: {
            ...evaluator,
            assertionsPath: join(rubric, "assertions.yaml"),
          } as PipelineOptions["evaluator"],
        }),
    reporter: new Reporter("json", {
      stdout: () => undefined,
      stderr: (text) => lines.push(text),
    }),
  });
  const warnings = lines
    .flatMap((text) => text.split("\n"))
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ event }) => event === "warning") as unknown as {
    code: string;
    message: string;
  }[];
  const ledger = await readLedger(new FsStore(store), "project");
  return { warnings, ledger };
}

describe("a reasoning candidate's output limit", { timeout: 180_000 }, () => {
  it.each([
    ["the built-in judge", undefined],
    [
      "an evaluator",
      {
        provider: "promptfoo",
        command: promptfooCommandPath,
        assertionsPath: "",
        scorers: ["output_similarity"],
      },
    ],
  ] as const)(
    "with %s: an answer whose reasoning used up the limit is no answer and is not graded",
    async (_label, evaluator) => {
      const { warnings, ledger } = await run(
        evaluator as PipelineOptions["evaluator"],
      );
      const of = (candidateId: string) =>
        ledger.executions.filter(
          (execution) => execution.candidateId === candidateId,
        );

      expect(of("acme/small-1").length).toBeGreaterThan(0);
      expect(
        new Set(of("acme/small-1").map(({ attribution }) => attribution)),
      ).toEqual(new Set(["silent-failure"]));
      expect(
        new Set(of("acme/lite-1").map(({ attribution }) => attribution)),
      ).toEqual(new Set(["ok"]));
      const unanswered = new Set(
        of("acme/small-1").map(({ executionId }) => executionId),
      );
      expect(
        ledger.assessments.filter(({ executionId }) =>
          unanswered.has(executionId),
        ),
      ).toEqual([]);

      const warning = warnings.find(
        ({ code }) => code === "output_limit_used_by_reasoning",
      );
      expect(warning?.message).toMatch(
        new RegExp(
          `^${of("acme/small-1").length} answers are no answer: the output limit was used up by reasoning \\(acme/small-1 ${of("acme/small-1").length}\\)\\. A candidate the model list marks as reasoning gets 2048 output tokens above each case's limit; set reasoningOutputTokens in the --policy file to give it more`,
          "u",
        ),
      );
    },
  );

  it("answers when the policy file gives reasoning more room, and says nothing", async () => {
    const { warnings, ledger } = await run(undefined, 12_000);
    expect(
      new Set(
        ledger.executions
          .filter(({ candidateId }) => candidateId === "acme/small-1")
          .map(({ attribution }) => attribution),
      ),
    ).toEqual(new Set(["ok"]));
    expect(
      warnings.some(({ code }) => code === "output_limit_used_by_reasoning"),
    ).toBe(false);
  });
});
