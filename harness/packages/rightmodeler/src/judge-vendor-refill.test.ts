import "./test-utils/hermetic-home.js";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { hermeticPath } from "./test-utils/fake-cli.js";
import {
  lookupTableCases,
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  runCli,
  secret,
  startRenamedCatalogStub,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// The built CLI's estimate with the judge on a faked Codex login, when the
// cheapest cheaper model is an openai one and shortlistTop is 1. No model is
// called.

const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPrices = fileURLToPath(
  new URL("../../../fixtures/catalogs/plan-route-prices.json", import.meta.url),
);
const apiKeyEnv = "RIGHTMODELER_JUDGE_VENDOR_REFILL_KEY";

describe("a login judge's vendor among the cheapest models", () => {
  it("gives the slot of the openai model the codex judge leaves out under --no-same-vendor-judge to the next cheaper model, and keeps it by default", async () => {
    const { root, repo } = await lookupTableFixtureCopy("judge-vendor-refill");
    const traces = await lookupTableCases(root, ["router"]);
    const policy = join(root, "policy.json");
    await writeFile(policy, JSON.stringify({ shortlistTop: 1 }));
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });
    // beta/small-1 is no sibling of the recorded acme/large-1, so the
    // cheapest model ranks first.
    const stub = await startRenamedCatalogStub({
      "acme/lite-1": "openai/lite-1",
      "acme/small-1": "beta/small-1",
    });
    const estimate = (judge: readonly string[]) =>
      runCli(
        [
          "estimate",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          ...judge,
          "--policy",
          policy,
          "--catalog-reference",
          planPrices,
          "--released-since",
          "2000-01-01",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        {
          env: {
            PATH: hermeticPath(fakeBin, dirname(process.execPath)),
            PLAN_STUB_STATE: join(root, "plan-state"),
            PLAN_STUB_FAULT: undefined,
            PLAN_STUB_CODEX_FAULT: undefined,
            CODEX_HOME: codexHome,
            CODEX_API_KEY: undefined,
            OPENAI_API_KEY: undefined,
            CI: undefined,
            [apiKeyEnv]: secret,
          },
        },
      );
    try {
      const strict = await estimate([
        "--judge",
        "codex",
        "--no-same-vendor-judge",
      ]);
      expect(strict.code, strict.stderr).toBe(0);
      expect(
        (
          JSON.parse(strict.stdout) as {
            shortlist: Array<{ candidateIds: string[] }>;
          }
        ).shortlist.map(({ candidateIds }) => candidateIds),
      ).toEqual([["beta/small-1"]]);
      expect(
        warningMessages(strict.stderr, "judge_vendor_candidates_dropped"),
      ).toEqual([
        expect.stringMatching(
          /^Candidates openai\/lite-1 were left out: the judge is codex-login \(openai\), and --no-same-vendor-judge keeps it from grading its own vendor/u,
        ),
      ]);

      // A model left out with --exclude-model never takes the freed slot: with
      // the judge's vendor left out too, no candidate is left to judge.
      const excluded = await estimate([
        "--judge",
        "codex",
        "--no-same-vendor-judge",
        "--exclude-model",
        "beta/small-1",
      ]);
      expect(excluded.code, excluded.stderr).toBe(2);
      expect(excluded.stderr).toContain('"code":"no_neutral_judge"');
      expect(excluded.stderr).not.toContain("beta/small-1");
      expect(
        warningMessages(excluded.stderr, "judge_vendor_candidates_dropped"),
      ).toEqual([expect.stringMatching(/^Candidates openai\/lite-1 were/u)]);

      // By default the codex judge grades its own vendor, so nothing is left
      // out.
      const codex = await estimate(["--judge", "codex"]);
      expect(codex.code, codex.stderr).toBe(0);
      expect(
        (
          JSON.parse(codex.stdout) as {
            shortlist: Array<{ candidateIds: string[] }>;
          }
        ).shortlist.map(({ candidateIds }) => candidateIds),
      ).toEqual([["openai/lite-1"]]);
      expect(
        warningMessages(codex.stderr, "judge_vendor_candidates_dropped"),
      ).toEqual([]);

      const api = await estimate([]);
      expect(api.code, api.stderr).toBe(0);
      expect(
        (
          JSON.parse(api.stdout) as {
            shortlist: Array<{ candidateIds: string[] }>;
          }
        ).shortlist.map(({ candidateIds }) => candidateIds),
      ).toEqual([["openai/lite-1"]]);
    } finally {
      await stub.close();
    }
  });
});
