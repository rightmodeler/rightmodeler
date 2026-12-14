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

// --exclude-model leaves a model out of every shortlist without a policy file, so the
// gate policy and every evidence id stay as they were and stored results are reused.

const casesPath = fileURLToPath(
  new URL(
    "../../../fixtures/reference-cases/lookup-table-app.jsonl",
    import.meta.url,
  ),
);
const apiKeyEnv = "RIGHTMODELER_EXCLUDE_MODEL_API_KEY";

afterAll(removeTemporaryDirectories);

describe("--exclude-model", () => {
  it("leaves the model out of the family's shortlist, lists it per family, and calls nothing again", async () => {
    const { root, repo } = await lookupTableFixtureCopy("exclude-model");
    const traces = join(root, "cases");
    await mkdir(traces);
    const lines = (await readFile(casesPath, "utf8"))
      .split("\n")
      .filter((line) => line.includes('"name":"router"'));
    await writeFile(join(traces, "router.jsonl"), `${lines.join("\n")}\n`);
    const stub = await startStub();
    const options: PipelineOptions = {
      repo,
      traces,
      baseUrl: `http://127.0.0.1:${stub.port}/v1`,
      apiKeyEnv,
      reporter: new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      }),
    };
    process.env[apiKeyEnv] = secret;
    try {
      await runPipeline({ ...options, through: "shortlist" });
      expect((await estimateReplay(options)).familyShortlists).toEqual([
        { family: "router", candidateIds: ["acme/small-1", "acme/lite-1"] },
      ]);
      const first = await runPipeline({ ...options, through: "report" });
      const calls = stub.getRequests().length;
      expect(calls).toBeGreaterThan(0);

      const excluded = { ...options, excludedModels: ["acme/small-1"] };
      await runPipeline({ ...excluded, through: "shortlist" });
      const estimate = await estimateReplay(excluded);
      expect(estimate.familyShortlists).toEqual([
        { family: "router", candidateIds: ["acme/lite-1"] },
      ]);
      expect(estimate.policy.denyModels).toEqual([]);
      const second = await runPipeline({ ...excluded, through: "report" });
      expect(stub.getRequests().length).toBe(calls);
      const identities = (result: typeof first) => [
        ...new Set(
          result.verdicts.map(
            ({ evidenceQuestionId, gatePolicyVersion }) =>
              `${evidenceQuestionId} ${gatePolicyVersion}`,
          ),
        ),
      ];
      expect(identities(second)).toEqual(identities(first));
    } finally {
      delete process.env[apiKeyEnv];
      await stub.close();
    }
  });
});
