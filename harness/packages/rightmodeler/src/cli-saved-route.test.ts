import "./test-utils/hermetic-home.js";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { executeCli } from "./cli.js";
import {
  saveModelRoute,
  type ModelRoute,
  type PipelineOptions,
} from "./pipeline.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

// What a run says about the model route saved for the repository: whether it
// used it, and, when it did not, why, in the refusal or in one line. The
// pipeline is replaced, so nothing is called.

const calls: PipelineOptions[] = [];
// The route the store's replay was made on, as baseUrl|judge; none when the
// store holds no replay.
let storedReplay: string | undefined;
const replayIdentity = (options: PipelineOptions) =>
  `${options.baseUrl ?? ""}|${options.judgeRoute ?? "api"}`;
vi.mock("./pipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pipeline.js")>();
  const result = {
    stages: [],
    executedStages: [],
    verdicts: [],
    recommendationExists: false,
    reportOnlyExists: false,
  };
  return {
    ...actual,
    runPipeline: vi.fn(async (options: PipelineOptions) => {
      calls.push(options);
      return result;
    }),
    planPipeline: vi.fn(async (options: PipelineOptions) => {
      calls.push(options);
      return result;
    }),
    replayWouldRestart: vi.fn(
      async (options: PipelineOptions) =>
        storedReplay !== undefined && storedReplay !== replayIdentity(options),
    ),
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
  apiKeyEnv: "RM_SAVED_UNSET_KEY",
};
const apiFlags = `--base-url ${api.baseUrl} --api-key-env ${api.apiKeyEnv}`;
const savedRoutes = {
  none: undefined,
  api: { route: "api", judgeRoute: "api", api },
  "codex-login": { route: "codex-login", judgeRoute: "api", api },
  "claude-login": { route: "claude-login", judgeRoute: "codex-login" },
} as const satisfies Record<string, ModelRoute | undefined>;
type Saved = keyof typeof savedRoutes;
const savedFlags: Record<Exclude<Saved, "none">, string> = {
  api: apiFlags,
  "codex-login": `${apiFlags} --route codex-login --judge-route api`,
  "claude-login": "--route claude-login --judge-route codex-login",
};

const flagSets = {
  none: [],
  "plan judge": ["--plan", "--judge", "codex"],
  "early through judge": ["--through", "shortlist", "--judge", "codex"],
  "judge api": ["--judge-route", "api"],
  "judge api base url": [
    "--judge-route",
    "api",
    "--base-url",
    "http://127.0.0.1:8/v1",
  ],
} as const satisfies Record<string, readonly string[]>;
type Flags = keyof typeof flagSets;

const repos = new Map<Saved, string>();
beforeAll(async () => {
  for (const [saved, route] of Object.entries(savedRoutes)) {
    const root = await mkdtemp(join(tmpdir(), `rightmodeler-saved-${saved}-`));
    roots.push(root);
    const repo = await makeGitFixture(root);
    if (route !== undefined) await saveModelRoute({ repo }, route);
    repos.set(saved as Saved, repo);
  }
}, 60_000);

async function run(
  saved: Saved,
  terminal: boolean,
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string; used: boolean }> {
  calls.length = 0;
  let stdout = "";
  let stderr = "";
  const isTTY = terminal ? true : undefined;
  const code = await executeCli(
    [
      ...argv,
      ...(argv[0] === "init" ? ["--yes"] : []),
      "--repo",
      repos.get(saved)!,
    ],
    {
      stdout: (value) => {
        stdout += value;
      },
      stderr: (value) => {
        stderr += value;
      },
    },
    {
      stdin: Object.assign(Readable.from([]), { isTTY }),
      stdout: Object.assign(
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
        { isTTY },
      ),
      env: {},
      homeDir: tmpdir(),
      now: () => new Date("2026-12-13T00:00:00.000Z"),
    },
  );
  const options = calls[0];
  return {
    code,
    stdout,
    stderr,
    used:
      options !== undefined &&
      (options.baseUrl === api.baseUrl ||
        (options.route !== undefined && options.route !== "api")),
  };
}

const judgeAloneNoSaved =
  "--judge needs --route or --base-url to say where candidates replay, or a model route saved for this repository, which init and estimate use (run init in a terminal without route flags once to choose and save one)";

describe("saved model route: used, or named with the reason it was not (exhaustive)", () => {
  // saved {none, api, codex-login, claude-login} x terminal {yes, no} x
  // flags {none, --plan --judge codex, --through shortlist --judge codex,
  // --judge-route api, --judge-route api --base-url}: 40 cells, one test per
  // saved route.
  for (const saved of Object.keys(savedRoutes) as Saved[]) {
    it(`saved ${saved}`, async () => {
      for (const terminal of [true, false]) {
        for (const flags of Object.keys(flagSets) as Flags[]) {
          const cell = `${saved} x ${terminal ? "terminal" : "no terminal"} x ${flags}`;
          const result = await run(saved, terminal, [
            "init",
            ...flagSets[flags],
          ]);
          const output = `${result.stdout}${result.stderr}`;
          if (saved === "none") {
            if (flags === "early through judge") {
              expect(result.code, cell).toBe(2);
              expect(result.stderr, cell).toContain(judgeAloneNoSaved);
            } else if (flags === "plan judge" || flags === "judge api") {
              expect(result.code, cell).toBe(2);
            } else {
              expect(result.code, cell).toBe(0);
            }
            expect(output, cell).not.toContain("saved model route");
            continue;
          }
          const routeFlags = savedFlags[saved];
          if (flags === "early through judge") {
            expect(result.code, cell).toBe(2);
            expect(result.stderr, cell).toContain(
              `--judge needs --route or --base-url to say where candidates replay. The saved model route is not read with --through before replay; pass its flags: ${routeFlags}`,
            );
            expect(result.used, cell).toBe(false);
            continue;
          }
          if (flags === "judge api base url") {
            const line = `Not using the saved model route (${routeFlags}): route flags were given.`;
            expect(terminal ? result.stdout : result.stderr, cell).toContain(
              terminal ? `${line}\n` : `WARNING: ${line}\n`,
            );
            expect(result.used, cell).toBe(false);
            continue;
          }
          // Read: no flags, a judge flag alone, or a plan.
          expect(result.code, cell).toBe(0);
          expect(result.used, cell).toBe(true);
          expect(output, cell).toMatch(
            terminal
              ? /^Using the saved model route: /mu
              : /^WARNING: Using the model route saved for this repository: /mu,
          );
          expect(output, cell).not.toContain("Not using the saved model route");
        }
      }
    });
  }

  // Without a terminal: saved route {api, codex-login, claude-login} x stored
  // replay {none, made on the saved route, made on it with the codex judge,
  // made on another endpoint} x {no flag, --judge codex}. A replay made with
  // other options is kept; otherwise the saved route is used, with the judge
  // flag applied.
  it("exhaustive: keeps only a replay made with other options", async () => {
    for (const name of ["api", "codex-login", "claude-login"] as const) {
      const route: ModelRoute = savedRoutes[name];
      const asSaved = `${route.api?.baseUrl ?? ""}|${route.judgeRoute}`;
      const withCodex = `${route.route === "api" ? route.api!.baseUrl : ""}|codex-login`;
      const stores = {
        none: undefined,
        saved: asSaved,
        "saved with codex judge": withCodex,
        other: "http://127.0.0.1:7/v1|api",
      };
      for (const [store, replay] of Object.entries(stores)) {
        for (const judge of [false, true]) {
          const cell = `${name} x ${store} x ${judge ? "--judge codex" : "no flag"}`;
          const runsOn = judge ? withCodex : asSaved;
          const kept =
            replay !== undefined &&
            replay !== runsOn &&
            (!judge || replay !== asSaved);
          storedReplay = replay;
          try {
            const result = await run(name, false, [
              "init",
              ...(judge ? ["--judge", "codex"] : []),
            ]);
            if (!kept) {
              expect(result.code, cell).toBe(0);
              expect(result.used, cell).toBe(true);
              expect(replayIdentity(calls[0]!), cell).toBe(runsOn);
              expect(result.stderr, cell).not.toContain("was not used");
            } else if (judge) {
              expect(result.code, cell).toBe(2);
              expect(result.stderr, cell).toContain(
                "The saved model route is not read by init without a terminal when the replay this store holds was made with other options",
              );
            } else {
              expect(result.code, cell).toBe(0);
              expect(result.used, cell).toBe(false);
              expect(result.stderr, cell).toContain(
                "WARNING: The model route saved for this repository was not used: the replay this store holds was made with other options",
              );
            }
          } finally {
            storedReplay = undefined;
          }
        }
      }
    }
  });

  it("replay names the saved route it does not read", async () => {
    const result = await run("api", false, [
      "replay",
      "--traces",
      join(tmpdir(), "traces.json"),
      "--judge-route",
      "api",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      `--judge-route needs --route or --base-url to say where candidates replay. The saved model route is not read by replay, only by init and estimate; pass its flags: ${apiFlags}`,
    );
  });
});
