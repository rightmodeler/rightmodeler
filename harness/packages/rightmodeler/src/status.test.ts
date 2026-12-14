import "./test-utils/hermetic-home.js";

import { afterAll, describe, expect, it } from "vitest";

import {
  fixtureCopy,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

const apiKeyEnv = "RIGHTMODELER_STATUS_E2E_API_KEY";
const env = { env: { [apiKeyEnv]: secret } };

describe("status", () => {
  it("never reports a step as pending after a completed run that replayed it", async () => {
    const { root, repo } = await fixtureCopy("status-completed");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub();
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "acme/lite-1",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        env,
      );
      expect(result.code, result.stderr).toBe(1);
    } finally {
      await stub.close();
    }

    const status = await runCli(
      ["status", "--output", "json", "--repo", repo],
      env,
    );
    expect(status.code, status.stderr).toBe(0);
    const output = JSON.parse(status.stdout) as {
      factCounts: { Execution: number };
      lastRun: { status: string };
    };
    expect(output.lastRun.status).toBe("completed");
    expect(output.factCounts.Execution).toBeGreaterThan(0);
    expect(status.stdout).not.toContain("pending");
    expect(Object.keys(output).sort()).toEqual([
      "corpusVersion",
      "droppedFacts",
      "factCounts",
      "lastRun",
      "pullRequests",
      "spend",
    ]);
  });
});
