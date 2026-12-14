import "./test-utils/hermetic-home.js";

import { mkdir } from "node:fs/promises";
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
  startStub,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// The built CLI's estimate with the judge on a faked Codex login: the judging
// gets a rough duration, and a long one a warning. No model is called.

const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPrices = fileURLToPath(
  new URL("../../../fixtures/catalogs/plan-route-prices.json", import.meta.url),
);
const apiKeyEnv = "RIGHTMODELER_JUDGE_MINUTES_KEY";

interface Estimate {
  readonly judgeCalls: number;
  readonly preferenceCalls?: number;
  readonly judgeMinutes?: number;
  readonly judgeMinutesBasis?: string;
}

describe("the time a login judge takes", () => {
  it("projects the judging minutes, and warns long_run past half an hour", async () => {
    const { root, repo } = await lookupTableFixtureCopy("judge-minutes");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });
    const stub = await startStub();
    const estimate = (traces: string, judge: readonly string[]) =>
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
      const router = await lookupTableCases(join(root, "router"), ["router"]);
      const short = await estimate(router, ["--judge", "codex"]);
      expect(short.code, short.stderr).toBe(0);
      const shortResult = JSON.parse(short.stdout) as Estimate;
      const shortCalls =
        shortResult.judgeCalls + (shortResult.preferenceCalls ?? 0);
      expect(shortCalls).toBeGreaterThan(0);
      expect(shortResult.judgeMinutes).toBe(Math.ceil(shortCalls / 12));
      expect(shortResult.judgeMinutesBasis).toBe(
        `A rough figure: ${shortCalls} judge calls through the codex-login judge at about 12 calls a minute, the rate a login judge kept in a measured run. The store holds no duration for a judge call, so this rate is not measured on this project.`,
      );
      expect(shortResult.judgeMinutes).toBeLessThanOrEqual(30);
      expect(warningMessages(short.stderr, "long_run")).toEqual([]);

      // A model named for the login judge keeps the login's rate.
      const named = await estimate(router, [
        "--judge",
        "codex",
        "--judge-model",
        "gpt-5.6-luna",
      ]);
      expect(named.code, named.stderr).toBe(0);
      const namedResult = JSON.parse(named.stdout) as Estimate & {
        judges: { modelId: string }[];
      };
      expect(namedResult.judges.map(({ modelId }) => modelId)).toEqual([
        "openai/gpt-5.6-luna",
      ]);
      const namedCalls =
        namedResult.judgeCalls + (namedResult.preferenceCalls ?? 0);
      expect(namedResult.judgeMinutes).toBe(Math.ceil(namedCalls / 12));
      expect(namedResult.judgeMinutesBasis).toContain(
        "through the codex-login judge at about 12 calls a minute",
      );

      const all = await lookupTableCases(join(root, "all"));
      const long = await estimate(all, ["--judge", "codex"]);
      expect(long.code, long.stderr).toBe(0);
      const longResult = JSON.parse(long.stdout) as Estimate;
      expect(longResult.judgeMinutes).toBeGreaterThan(30);
      expect(warningMessages(long.stderr, "long_run")).toEqual([
        `The judging alone is projected to take about ${longResult.judgeMinutes} minutes (${longResult.judgeCalls + (longResult.preferenceCalls ?? 0)} judge calls through the codex-login judge at about 12 calls a minute; a rough figure). To shorten it, name fewer models with --candidate, leave models out with --exclude-model, or grade through an API route with --judge-route api.`,
      ]);

      const api = await estimate(all, []);
      expect(api.code, api.stderr).toBe(0);
      expect(JSON.parse(api.stdout)).not.toHaveProperty("judgeMinutes");
      expect(warningMessages(api.stderr, "long_run")).toEqual([]);
      expect(stub.getRequests()).toEqual([]);
    } finally {
      await stub.close();
    }
  });
});
