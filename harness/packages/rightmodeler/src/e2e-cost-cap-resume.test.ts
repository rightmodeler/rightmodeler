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
// toward the cap of the run that resumes it. A run that stopped at its cap and reported it
// has finished its cap period, so the next run starts its own cap.

const apiKeyEnv = "RIGHTMODELER_COST_CAP_RESUME_E2E_API_KEY";
const cap = "0.12";

describe("the cost cap across an interrupted run", () => {
  it("a resumed run counts what the interrupted run spent and says so; after that cap stop the next run starts its own cap", async () => {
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

      // The resumed run stopped at its cap and reported it, so its cap period is over: the
      // next run on the same inputs starts its own cap and makes progress within it.
      const spentBefore = await spent();
      const hitsBefore = stub.getHitCount();
      const next = await runCli(args.slice(1), {
        env: { [apiKeyEnv]: secret },
      });
      expect(stub.getHitCount() - hitsBefore).toBeGreaterThan(1);
      expect((await spent()) - spentBefore).toBeLessThanOrEqual(Number(cap));
      if (next.code === 3) {
        expect(next.stderr).toMatch(
          /"message":"Budget cap is \$0\.12; raise it to at least/u,
        );
      } else {
        expect([0, 1], next.stderr).toContain(next.code);
      }
    } finally {
      await stub.close();
    }
  });
});
