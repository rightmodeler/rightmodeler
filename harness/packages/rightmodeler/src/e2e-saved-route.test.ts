import "./test-utils/hermetic-home.js";

import { afterAll, describe, expect, it } from "vitest";

import { saveModelRoute } from "./pipeline.js";
import {
  fixtureCopy,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// An agent runs without a terminal: these runs use the model route saved for
// the repository, say so, and never start a new replay on a store that
// already holds one.
const apiKeyEnv = "RIGHTMODELER_SAVED_ROUTE_E2E_API_KEY";
const env = { env: { [apiKeyEnv]: secret } };

function warnings(
  stdout: string,
): Array<{ event: string; code: string; message: string }> {
  return stdout
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { event: string; code: string; message: string },
    )
    .filter(({ event }) => event === "warning");
}

describe("saved model route without a terminal", () => {
  it("init and estimate use the saved route on a store with no replay, and name it", async () => {
    const { root, repo } = await fixtureCopy("saved-route-fresh");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub();
    try {
      const baseUrl = `http://127.0.0.1:${stub.port}/v1`;
      await saveModelRoute(
        { repo },
        {
          route: "api",
          judgeRoute: "api",
          api: { preset: "other", baseUrl, apiKeyEnv },
        },
      );
      const flags = `--base-url ${baseUrl} --api-key-env ${apiKeyEnv}`;
      // A judge flag replaces the saved judge, and the warning says so.
      const named = await runCli(
        [
          "estimate",
          "--traces",
          traces,
          "--candidate",
          "acme/lite-1",
          "--judge-model",
          "yotta/judge-2",
          "--output",
          "jsonl",
          "--repo",
          repo,
        ],
        env,
      );
      expect(named.code, named.stderr).toBe(0);
      expect(
        warnings(named.stdout).filter(
          ({ code }) => code === "saved_model_route",
        ),
      ).toEqual([
        {
          event: "warning",
          code: "saved_model_route",
          message: `Using the model route saved for this repository: ${flags}. --route, --base-url, --api-key-env or --header replace it; --judge-route changes only the judge. The judge comes from --judge-model yotta/judge-2, not from the saved route (its judge route is api).`,
        },
      ]);
      expect(
        named.stdout.includes('"modelId":"yotta/judge-2"'),
        named.stdout,
      ).toBe(true);
      for (const command of ["estimate", "init"]) {
        const result = await runCli(
          [
            command,
            "--traces",
            traces,
            "--candidate",
            "acme/lite-1",
            "--output",
            "jsonl",
            "--repo",
            repo,
          ],
          env,
        );
        expect(result.code, result.stderr).toBe(command === "init" ? 1 : 0);
        expect(
          warnings(result.stdout).filter(({ code }) =>
            code.startsWith("saved_model_route"),
          ),
          command,
        ).toEqual([
          {
            event: "warning",
            code: "saved_model_route",
            message: `Using the model route saved for this repository: ${flags}. --route, --base-url, --api-key-env or --header replace it; --judge-route changes only the judge.`,
          },
        ]);
      }
      expect(
        stub
          .getRequestHeaders()
          .some(({ path }) => path.endsWith("/chat/completions")),
      ).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it("keeps the stored replay when the saved route differs from the one it used, and starts no new spend", async () => {
    const { root, repo } = await fixtureCopy("saved-route-upgrade");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const first = await startStub();
    const saved = await startStub();
    try {
      const replayed = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${first.port}/v1`,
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
      expect(replayed.code, replayed.stderr).toBe(1);
      const savedUrl = `http://127.0.0.1:${saved.port}/v1`;
      await saveModelRoute(
        { repo },
        {
          route: "api",
          judgeRoute: "api",
          api: { preset: "other", baseUrl: savedUrl, apiKeyEnv },
        },
      );
      const firstRequests = first.getRequestHeaders().length;

      const resumed = await runCli(
        [
          "init",
          "--candidate",
          "acme/lite-1",
          "--output",
          "jsonl",
          "--repo",
          repo,
        ],
        env,
      );
      expect(resumed.code, resumed.stderr).toBe(1);
      expect(
        warnings(resumed.stdout).filter(({ code }) =>
          code.startsWith("saved_model_route"),
        ),
      ).toEqual([
        {
          event: "warning",
          code: "saved_model_route_not_used",
          message: `The model route saved for this repository was not used: the replay this store holds was made with other options, and the saved route would start a new paid replay, so the stored one is resumed as it is. To replay on the saved route, pass its flags: --base-url ${savedUrl} --api-key-env ${apiKeyEnv}`,
        },
      ]);
      // Telling whether the saved route would restart the replay lists its
      // models; it calls none.
      expect(
        saved
          .getRequestHeaders()
          .filter(({ path }) => !path.endsWith("/models")),
      ).toEqual([]);
      expect(first.getRequestHeaders()).toHaveLength(firstRequests);

      // estimate spends nothing: it projects a replay on the saved route,
      // which lists that route's catalog and calls no model.
      const projected = await runCli(
        [
          "estimate",
          "--candidate",
          "acme/lite-1",
          "--output",
          "jsonl",
          "--repo",
          repo,
        ],
        env,
      );
      expect(projected.code, projected.stderr).toBe(0);
      expect(warnings(projected.stdout).map(({ code }) => code)).toContain(
        "saved_model_route",
      );
      expect(
        saved
          .getRequestHeaders()
          .filter(({ path }) => !path.endsWith("/models")),
      ).toEqual([]);
      expect(first.getRequestHeaders()).toHaveLength(firstRequests);

      // After that estimate, init still keeps the stored replay.
      const again = await runCli(
        [
          "init",
          "--candidate",
          "acme/lite-1",
          "--output",
          "jsonl",
          "--repo",
          repo,
        ],
        env,
      );
      expect(again.code, again.stderr).toBe(1);
      expect(warnings(again.stdout).map(({ code }) => code)).toContain(
        "saved_model_route_not_used",
      );
      expect(
        saved
          .getRequestHeaders()
          .filter(({ path }) => !path.endsWith("/models")),
      ).toEqual([]);
    } finally {
      await first.close();
      await saved.close();
    }
  });

  it("resumes a replay made on the saved route on it, with no new model call", async () => {
    const { root, repo } = await fixtureCopy("saved-route-resume");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startStub();
    try {
      await saveModelRoute(
        { repo },
        {
          route: "api",
          judgeRoute: "api",
          api: {
            preset: "other",
            baseUrl: `http://127.0.0.1:${stub.port}/v1`,
            apiKeyEnv,
          },
        },
      );
      const args = [
        "init",
        "--traces",
        traces,
        "--candidate",
        "acme/lite-1",
        "--output",
        "jsonl",
        "--repo",
        repo,
      ];
      const replayed = await runCli(args, env);
      expect(replayed.code, replayed.stderr).toBe(1);
      const chats = () =>
        stub
          .getRequestHeaders()
          .filter(({ path }) => path.endsWith("/chat/completions")).length;
      const before = chats();
      expect(before).toBeGreaterThan(0);

      const resumed = await runCli(args, env);
      expect(resumed.code, resumed.stderr).toBe(1);
      expect(
        warnings(resumed.stdout)
          .map(({ code }) => code)
          .filter((code) => code.startsWith("saved_model_route")),
      ).toEqual(["saved_model_route"]);
      expect(chats()).toBe(before);
    } finally {
      await stub.close();
    }
  });
});
