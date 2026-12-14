import "./test-utils/hermetic-home.js";

import { spawn } from "node:child_process";

import { afterAll, describe, expect, it } from "vitest";

import {
  cliPath,
  fixtureCopy,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// --max-cost-usd holds across a resume: a run of the same inputs that was cut off counts
// toward the cap of the run that resumes it.

const apiKeyEnv = "RIGHTMODELER_COST_CAP_RESUME_E2E_API_KEY";
const cap = "0.12";

describe("the cost cap across an interrupted run", () => {
  it("a resumed run counts what the interrupted run spent, and its refusal says so", async () => {
    const { root, repo } = await fixtureCopy("cost-cap-resume");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub();
    const args = [
      cliPath,
      "init",
      "--traces",
      traces,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      "--max-cost-usd",
      cap,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    try {
      // Cut the first run off after a fixed number of model calls, as a crash would.
      const child = spawn(process.execPath, args, {
        env: { ...process.env, [apiKeyEnv]: secret },
        stdio: "ignore",
      });
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (stub.getHitCount() >= 60) {
            clearInterval(timer);
            child.kill("SIGKILL");
          }
        }, 5);
        child.once("exit", () => {
          clearInterval(timer);
          resolve();
        });
      });
      const cutAt = stub.getHitCount();
      expect(cutAt).toBeGreaterThanOrEqual(60);

      const spent = async () =>
        (
          JSON.parse(
            (await runCli(["status", "--output", "json", "--repo", repo]))
              .stdout,
          ) as { spend: { totalCostUsd: number } }
        ).spend.totalCostUsd;

      const resumed = await runCli(args.slice(1), {
        env: { [apiKeyEnv]: secret },
      });
      expect(await spent()).toBeLessThanOrEqual(Number(cap));
      expect(resumed.code, resumed.stderr).toBe(3);
      const refusal = JSON.parse(resumed.stderr.trim().split("\n").at(-1)!) as {
        code: string;
        message: string;
        remedy: string;
      };
      expect(refusal.code).toBe("budget_cap_refusal");
      expect(refusal.message).toMatch(
        /^Budget cap is \$0\.12; \$[0-9.]+ of it was already spent on these inputs by an earlier run that did not finish; raise it to at least \$[0-9.]+ to start this execution$/u,
      );

      // The refused run did not finish either, so the next run on the same inputs still
      // counts both, and refuses before any further call.
      const hitsBefore = stub.getHitCount();
      const again = await runCli(args.slice(1), {
        env: { [apiKeyEnv]: secret },
      });
      expect(again.code, again.stderr).toBe(3);
      expect(stub.getHitCount() - hitsBefore).toBeLessThanOrEqual(1);
      expect(await spent()).toBeLessThanOrEqual(Number(cap));

      // Raising the cap resumes and finishes; the next run on these inputs then starts anew.
      const raised = args.slice(1);
      raised[raised.indexOf(cap)] = "5";
      const finished = await runCli(raised, { env: { [apiKeyEnv]: secret } });
      expect([0, 1], finished.stderr).toContain(finished.code);
    } finally {
      await stub.close();
    }
  });
});
