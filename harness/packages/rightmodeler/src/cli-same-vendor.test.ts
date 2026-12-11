import "./test-utils/hermetic-home.js";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { executeCli } from "./cli.js";
import {
  readSavedModelRoute,
  saveModelRoute,
  type ModelRoute,
  type PipelineOptions,
} from "./pipeline.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

// Where --allow-same-vendor-judge applies: a judge on a subscription login,
// named on the command line or saved for the repository. The pipeline is
// replaced, so a cell records the options a command would run with, or its
// refusal.

const calls: PipelineOptions[] = [];
vi.mock("./pipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pipeline.js")>();
  return {
    ...actual,
    runPipeline: vi.fn(async (options: PipelineOptions) => {
      calls.push(options);
      return {
        stages: [],
        executedStages: [],
        verdicts: [],
        recommendationExists: false,
        reportOnlyExists: false,
      };
    }),
    estimateReplay: vi.fn(async () => ({})),
  };
});

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true })),
  );
});

const api = {
  preset: "other" as const,
  baseUrl: "http://127.0.0.1:9/v1",
  apiKeyEnv: "RM_SAME_VENDOR_UNSET_KEY",
};
const savedRoutes = {
  none: undefined,
  "api judge": { route: "api", judgeRoute: "api", api },
  "codex judge": { route: "api", judgeRoute: "codex-login", api },
} as const satisfies Record<string, ModelRoute | undefined>;
type Saved = keyof typeof savedRoutes;

const repos = new Map<Saved, string>();
beforeAll(async () => {
  for (const [saved, route] of Object.entries(savedRoutes)) {
    const root = await mkdtemp(
      join(tmpdir(), `rightmodeler-same-vendor-${saved.replace(" ", "-")}-`),
    );
    roots.push(root);
    const repo = await makeGitFixture(root);
    if (route !== undefined) await saveModelRoute({ repo }, route);
    repos.set(saved as Saved, repo);
  }
}, 60_000);

const refusalOffLogin =
  "--allow-same-vendor-judge applies only to a judge on a subscription login (--judge codex or --judge claude-code); a judge on the API route always comes from another vendor than the candidate and the recorded model";

async function run(
  saved: Saved,
  args: readonly string[],
  human = false,
): Promise<
  | { readonly refused: string }
  | { readonly judgeRoute?: string; readonly allowSameVendorJudge?: boolean }
> {
  calls.length = 0;
  let stderr = "";
  const code = await executeCli(
    [
      ...(human ? [] : ["--output", "json"]),
      ...args,
      "--repo",
      repos.get(saved)!,
    ],
    {
      stdout: () => undefined,
      stderr: (value: string) => {
        stderr += value;
      },
    },
    {
      stdin: Object.assign(Readable.from([]), { isTTY: true as const }),
      stdout: Object.assign(
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
        { isTTY: true as const },
      ),
      env: {},
      homeDir: tmpdir(),
      now: () => new Date("2026-12-10T00:00:00.000Z"),
    },
  );
  if (calls.length === 0) {
    expect(code).toBe(2);
    return {
      refused: human
        ? stderr.trim()
        : (JSON.parse(stderr) as { message: string }).message,
    };
  }
  const { judgeRoute, allowSameVendorJudge } = calls[0]!;
  return {
    ...(judgeRoute === undefined ? {} : { judgeRoute }),
    ...(allowSameVendorJudge === undefined ? {} : { allowSameVendorJudge }),
  };
}

const traces = ["--traces", join(tmpdir(), "traces.json")];
const commands = ["init", "estimate", "replay", "confirm"] as const;
const judges = {
  "--judge codex": ["--judge", "codex"],
  "--judge claude-code": ["--judge", "claude-code"],
  "--judge-route codex-login": ["--judge-route", "codex-login"],
  "--judge-route claude-login": ["--judge-route", "claude-login"],
  "--judge-route api": ["--judge-route", "api"],
  "no judge flag": [],
} as const;
const loginOf = {
  "--judge codex": "codex-login",
  "--judge claude-code": "claude-login",
  "--judge-route codex-login": "codex-login",
  "--judge-route claude-login": "claude-login",
} as const;

describe("--allow-same-vendor-judge on the command line (exhaustive)", () => {
  for (const command of commands) {
    it(`${command}: allowed with a login judge, refused otherwise`, async () => {
      for (const [name, flags] of Object.entries(judges)) {
        const login = loginOf[name as keyof typeof loginOf];
        const result = await run("none", [
          command,
          ...traces,
          "--base-url",
          api.baseUrl,
          ...flags,
          "--allow-same-vendor-judge",
        ]);
        expect(result, name).toEqual(
          login === undefined
            ? { refused: refusalOffLogin }
            : { judgeRoute: login, allowSameVendorJudge: true },
        );
        // Without the flag nothing is set.
        const without = await run("none", [
          command,
          ...traces,
          "--base-url",
          api.baseUrl,
          ...flags,
        ]);
        expect(without, name).toEqual(
          name === "no judge flag" ? {} : { judgeRoute: login ?? "api" },
        );
      }
    });
  }

  it("refuses it with --approved-run", async () => {
    expect(
      await run("none", [
        "replay",
        "--base-url",
        api.baseUrl,
        "--judge",
        "codex",
        "--approved-run",
        "a".repeat(64),
        "--allow-same-vendor-judge",
      ]),
    ).toEqual({
      refused:
        "--approved-run replays a merged swap, and an approval does not record a judge from the same vendor; remove --allow-same-vendor-judge",
    });
  });
});

describe("--allow-same-vendor-judge with a saved model route", () => {
  it("applies to a saved login judge, is refused on a saved API judge and without a route, and is never saved", async () => {
    for (const command of ["init", "estimate"] as const) {
      const args = [command, ...traces, "--yes", "--allow-same-vendor-judge"];
      expect(await run("codex judge", args, true), command).toEqual({
        judgeRoute: "codex-login",
        allowSameVendorJudge: true,
      });
      expect(await run("api judge", args, true), command).toEqual({
        refused: `${refusalOffLogin} Remedy: Correct the option and rerun; run rightmodeler <command> --help for accepted values.`,
      });
      expect(await run("none", args, true), command).toEqual({
        refused: `${refusalOffLogin} Remedy: Correct the option and rerun; run rightmodeler <command> --help for accepted values.`,
      });
    }
    for (const saved of ["api judge", "codex judge"] as const) {
      expect(
        await readSavedModelRoute({ repo: repos.get(saved)! }),
        saved,
      ).toEqual(savedRoutes[saved]);
    }
  });
});
