import "./test-utils/hermetic-home.js";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  estimateReplay,
  runPipeline,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import {
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  secret,
  startStub,
} from "./test-utils/e2e.js";

// A family whose held-out half can carry one candidate only: 48 router cases,
// 24 of them held out, against the two cheaper models of the stub catalog;
// acme/small-1, the recorded model's newer sibling, ranks first.

const casesPath = fileURLToPath(
  new URL(
    "../../../fixtures/reference-cases/lookup-table-app.jsonl",
    import.meta.url,
  ),
);
const apiKeyEnv = "RIGHTMODELER_HOLDOUT_CUT_API_KEY";

afterAll(removeTemporaryDirectories);

describe("a family whose held-out cases carry fewer candidates than the shortlist", () => {
  it("replays only the candidates its held-out cases can carry, and recommends", async () => {
    const { root, repo } = await lookupTableFixtureCopy("holdout-cut");
    const traces = join(root, "cases");
    await mkdir(traces);
    const lines = (await readFile(casesPath, "utf8"))
      .split("\n")
      .filter((line) => line.includes('"name":"router"'))
      .slice(0, 48);
    await writeFile(join(traces, "router.jsonl"), `${lines.join("\n")}\n`);
    const stub = await startStub();
    const warnings: Array<{ code: string; message: string }> = [];
    const options: PipelineOptions = {
      repo,
      traces,
      baseUrl: `http://127.0.0.1:${stub.port}/v1`,
      apiKeyEnv,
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
    };
    process.env[apiKeyEnv] = secret;
    try {
      await runPipeline({ ...options, through: "shortlist" });
      const estimate = await estimateReplay(options);
      expect(
        estimate.shortlist.map(({ candidateIds }) => candidateIds),
      ).toEqual([["acme/small-1"]]);
      const result = await runPipeline({ ...options, through: "report" });
      expect(
        stub
          .getRequests()
          .map(({ model }) => model)
          .filter((model) => model === "acme/lite-1"),
      ).toEqual([]);
      expect(
        result.verdicts.map(({ familyId, decision }) => ({
          familyId,
          decision,
        })),
      ).toEqual([{ familyId: "router", decision: "recommend" }]);
      expect(result.recommendationExists).toBe(true);
      expect(
        warnings.filter(({ code }) => code === "shortlist_cut_for_holdout"),
      ).toEqual([
        {
          code: "shortlist_cut_for_holdout",
          message:
            "Family router: its 24 held-out cases can clear the 0.85 quality floor for at most 1 candidate, so acme/lite-1 is left out. Add cases, or name at most 1 model with --candidate.",
        },
        {
          code: "shortlist_cut_for_holdout",
          message:
            "Family router: its 24 held-out cases can clear the 0.85 quality floor for at most 1 candidate, so acme/lite-1 is left out. Add cases, or name at most 1 model with --candidate.",
        },
      ]);
    } finally {
      delete process.env[apiKeyEnv];
      await stub.close();
    }
  });
});
