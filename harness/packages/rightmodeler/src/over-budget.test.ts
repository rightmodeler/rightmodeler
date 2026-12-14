import "./test-utils/hermetic-home.js";

import { afterAll, describe, expect, it } from "vitest";

import {
  estimateReplay,
  runPipeline,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import {
  lookupTableCases,
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  secret,
  startStub,
} from "./test-utils/e2e.js";

const apiKeyEnv = "RIGHTMODELER_OVER_BUDGET_API_KEY";

afterAll(removeTemporaryDirectories);

describe("an estimate above --max-cost-usd", () => {
  it("warns over_budget with the flags that shrink the run, and says nothing under the cap", async () => {
    const { root, repo } = await lookupTableFixtureCopy("over-budget");
    const traces = await lookupTableCases(root, ["router"]);
    const stub = await startStub();
    const warnings: Array<{ code: string; message: string }> = [];
    const options = (maxCostUsd: number): PipelineOptions => ({
      repo,
      traces,
      baseUrl: `http://127.0.0.1:${stub.port}/v1`,
      apiKeyEnv,
      maxCostUsd,
      reporter: new Reporter("json", {
        stdout: () => undefined,
        stderr: (text) => {
          for (const line of text.trim().split("\n")) {
            const value = JSON.parse(line) as {
              event?: string;
              code: string;
              message: string;
            };
            if (value.event === "warning") {
              warnings.push({ code: value.code, message: value.message });
            }
          }
        },
      }),
    });
    process.env[apiKeyEnv] = secret;
    try {
      await runPipeline({ ...options(100), through: "shortlist" });
      const roomy = await estimateReplay(options(100));
      expect(roomy.projectedCostUsd).toBeGreaterThan(0.0001);
      expect(warnings.filter(({ code }) => code === "over_budget")).toEqual([]);

      const tight = await estimateReplay(options(0.0001));
      expect(warnings.filter(({ code }) => code === "over_budget")).toEqual([
        {
          code: "over_budget",
          message: `The worst-case estimate of ${tight.projectedCostUsd.toFixed(4)} USD is above --max-cost-usd 0.0001, so the run may stop at the cap (budget_cap_refusal) before it finishes. To shrink it, name fewer or cheaper models with --candidate, choose a cheaper judge with --judge-model, or leave models out with --exclude-model; or raise --max-cost-usd.`,
        },
      ]);
      expect(stub.getRequests()).toEqual([]);
    } finally {
      delete process.env[apiKeyEnv];
      await stub.close();
    }
  });
});
