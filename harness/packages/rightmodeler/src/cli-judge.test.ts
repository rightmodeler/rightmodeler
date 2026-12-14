import "./test-utils/hermetic-home.js";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { FsStore } from "@rightmodeler/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { executeCli } from "./cli.js";
import {
  saveModelRoute,
  type ModelRoute,
  type PipelineOptions,
} from "./pipeline.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

// How the judge's route is resolved from the command line and a saved model
// route. The pipeline itself is replaced, so a cell records the options the
// command would run with, or the refusal it stops with, and nothing is called.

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
  apiKeyEnv: "RM_JUDGE_UNSET_KEY",
};
const savedRoutes = {
  none: undefined,
  api: { route: "api", judgeRoute: "api", api },
  "claude-login": { route: "claude-login", judgeRoute: "api", api },
  "codex-login": { route: "codex-login", judgeRoute: "claude-login" },
} as const satisfies Record<string, ModelRoute | undefined>;
type Saved = keyof typeof savedRoutes;

// The judge flags of the table, and the long form each one stands for.
const flags = {
  none: [],
  codex: ["--judge", "codex"],
  "claude-code": ["--judge", "claude-code"],
  api: ["--judge-route", "api"],
} as const satisfies Record<string, readonly string[]>;
const longForms = {
  none: [],
  codex: ["--judge-route", "codex-login"],
  "claude-code": ["--judge-route", "claude-login"],
  api: ["--judge-route", "api"],
} as const satisfies Record<Flag, readonly string[]>;
const flagRoutes = {
  codex: "codex-login",
  "claude-code": "claude-login",
  api: "api",
} as const;
type Flag = keyof typeof flags;
const commands = ["init", "estimate", "replay", "confirm"] as const;
type Command = (typeof commands)[number];

interface Routes {
  route?: string;
  judgeRoute?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
}
type Result = { refused: string } | { routes: Routes };

const repos = new Map<Saved, string>();
beforeAll(async () => {
  for (const [saved, route] of Object.entries(savedRoutes)) {
    const root = await mkdtemp(join(tmpdir(), `rightmodeler-judge-${saved}-`));
    roots.push(root);
    const repo = await makeGitFixture(root);
    if (route !== undefined) await saveModelRoute({ repo }, route);
    repos.set(saved as Saved, repo);
  }
}, 60_000);

function terminal(human: boolean) {
  let stderr = "";
  return {
    io: {
      stdout: () => undefined,
      stderr: (value: string) => {
        stderr += value;
      },
    },
    runtime: {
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
    stderr: () => stderr,
    human,
  };
}

async function resolveCell(
  saved: Saved,
  flag: Flag,
  human: boolean,
  command: Command,
): Promise<Result> {
  calls.length = 0;
  const run = terminal(human);
  const code = await executeCli(
    [
      ...(human ? [] : ["--output", "json"]),
      command,
      "--traces",
      join(tmpdir(), "traces.json"),
      ...(command === "init" || command === "estimate" ? ["--yes"] : []),
      ...flags[flag],
      "--repo",
      repos.get(saved)!,
    ],
    run.io,
    run.runtime,
  );
  if (calls.length === 0) {
    expect(code).toBe(2);
    const stderr = run.stderr();
    return {
      refused: human
        ? stderr.trim()
        : (JSON.parse(stderr) as { message: string }).message,
    };
  }
  const { route, judgeRoute, baseUrl, apiKeyEnv } = calls[0]!;
  return {
    routes: Object.fromEntries(
      Object.entries({ route, judgeRoute, baseUrl, apiKeyEnv }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  };
}

const judgeAloneBefore =
  "--judge-route needs --route or --base-url to say where candidates replay";

const apiFlags = `--base-url ${api.baseUrl} --api-key-env ${api.apiKeyEnv}`;
const savedFlags: Record<Exclude<Saved, "none">, string> = {
  api: apiFlags,
  "claude-login": `${apiFlags} --route claude-login --judge-route api`,
  "codex-login": "--route codex-login --judge-route claude-login",
};

// The refusal names a saved route that the command does not read.
function judgeAlone(flag: Flag, saved: Saved, command: Command): string {
  const judgeFlag = flag === "api" ? "--judge-route" : "--judge";
  return saved === "none"
    ? `${judgeFlag} needs --route or --base-url to say where candidates replay, or a model route saved for this repository, which init and estimate use (run init in a terminal without route flags once to choose and save one)`
    : `${judgeFlag} needs --route or --base-url to say where candidates replay. The saved model route is not read by ${command}, only by init and estimate; pass its flags: ${savedFlags[saved]}`;
}

// At 49f32a4 only init and estimate in a terminal with human output read the
// saved route; now init and estimate read it with any output.
function readsSavedBefore(human: boolean, command: Command): boolean {
  return human && readsSaved(command);
}

function readsSaved(command: Command): boolean {
  return command === "init" || command === "estimate";
}

function savedOptions(route: ModelRoute): Routes {
  return {
    ...(route.route === "api" && route.judgeRoute === "api"
      ? {}
      : { route: route.route, judgeRoute: route.judgeRoute }),
    ...(route.api === undefined
      ? {}
      : { baseUrl: api.baseUrl, apiKeyEnv: api.apiKeyEnv }),
  };
}

// The result at 49f32a4 (with the long form of each flag): a judge flag alone
// is refused everywhere, and a saved route is used only by init and estimate in
// a terminal with human output.
function before(
  saved: Saved,
  flag: Flag,
  human: boolean,
  command: Command,
): Result {
  if (flag !== "none") return { refused: judgeAloneBefore };
  const route = savedRoutes[saved];
  return route === undefined || !readsSavedBefore(human, command)
    ? { routes: {} }
    : { routes: savedOptions(route) };
}

// Now: where a saved route is read, a judge flag alone replaces only its judge
// route; everywhere else the flag alone is refused, naming both ways out.
function expected(
  saved: Saved,
  flag: Flag,
  human: boolean,
  command: Command,
): Result {
  const route = savedRoutes[saved];
  if (flag === "none") {
    return route === undefined || !readsSaved(command)
      ? { routes: {} }
      : { routes: savedOptions(route) };
  }
  if (route === undefined || !readsSaved(command)) {
    return { refused: judgeAlone(flag, saved, command) };
  }
  // The saved candidates' route, the flag's judge, and the API settings only
  // while a role still uses the API route.
  const judgeRoute = flagRoutes[flag];
  const keepsApi =
    "api" in route && (route.route === "api" || judgeRoute === "api");
  return {
    routes: {
      ...(route.route === "api" && judgeRoute === "api"
        ? {}
        : { route: route.route }),
      judgeRoute,
      ...(keepsApi ? { baseUrl: api.baseUrl, apiKeyEnv: api.apiKeyEnv } : {}),
    },
  };
}

const cells = (Object.keys(savedRoutes) as Saved[]).flatMap((saved) =>
  [true, false].flatMap((human) =>
    (Object.keys(flags) as Flag[]).flatMap((flag) =>
      commands.map((command) => ({ saved, flag, human, command })),
    ),
  ),
);

function humanRefusal(result: Result): Result {
  return "refused" in result
    ? { refused: expect.stringContaining(result.refused) as unknown as string }
    : result;
}

describe("judge route from flags and the saved route (exhaustive)", () => {
  // saved {none, api, claude-login, codex-login} x flag {none, codex,
  // claude-code, api} x terminal {human, not} x command: 128 cells, one test
  // per saved route and terminal.
  for (const saved of Object.keys(savedRoutes) as Saved[]) {
    for (const human of [true, false]) {
      it(`saved ${saved}, ${human ? "human terminal" : "machine output"}`, async () => {
        for (const flag of Object.keys(flags) as Flag[]) {
          for (const command of commands) {
            const cell = `${saved} x ${flag} x ${human ? "human" : "machine"} x ${command}`;
            const want = expected(saved, flag, human, command);
            expect(
              await resolveCell(saved, flag, human, command),
              cell,
            ).toEqual(human ? humanRefusal(want) : want);
          }
        }
      });
    }
  }

  it("changes from 49f32a4 only where a refusal became the merged saved route", () => {
    expect(cells).toHaveLength(128);
    const changed = cells.filter(
      ({ saved, flag, human, command }) =>
        "refused" in before(saved, flag, human, command) !==
        "refused" in expected(saved, flag, human, command),
    );
    for (const { saved, flag, human, command } of changed) {
      expect(before(saved, flag, human, command)).toHaveProperty("refused");
      expect(expected(saved, flag, human, command)).toHaveProperty("routes");
    }
    // init and estimate, with either output, with one of 3 saved routes and
    // one of 3 judge flags.
    expect(changed).toHaveLength(36);
  });

  it("init --yes --judge codex on a saved route leaves model-route.json byte for byte unchanged", async () => {
    for (const saved of ["api", "claude-login", "codex-login"] as const) {
      const repo = repos.get(saved)!;
      const store = new FsStore(join(repo, ".rightmodeler"));
      const bytes = async () =>
        Buffer.from((await store.get("project/setup/model-route.json"))!.body);
      const before = await bytes();
      calls.length = 0;
      const run = terminal(true);
      await executeCli(
        [
          "init",
          "--traces",
          join(tmpdir(), "traces.json"),
          "--yes",
          "--judge",
          "codex",
          "--repo",
          repo,
        ],
        run.io,
        run.runtime,
      );
      expect(calls[0], saved).toMatchObject({ judgeRoute: "codex-login" });
      expect((await bytes()).equals(before), saved).toBe(true);
    }
  });
});

describe("--judge is the short form of --judge-route (exhaustive)", () => {
  const apiFlags = ["--base-url", api.baseUrl, "--api-key-env", api.apiKeyEnv];

  async function options(
    command: Command,
    judge: readonly string[],
  ): Promise<Omit<PipelineOptions, "reporter"> | string> {
    calls.length = 0;
    const run = terminal(false);
    await executeCli(
      [
        "--output",
        "json",
        command,
        "--traces",
        join(tmpdir(), "traces.json"),
        ...apiFlags,
        ...judge,
        "--repo",
        repos.get("none")!,
      ],
      run.io,
      run.runtime,
    );
    if (calls.length === 0) {
      return (JSON.parse(run.stderr()) as { message: string }).message;
    }
    // Every field of the options feeds the run's context, so equal options
    // give the same resolved routes and the same replay stage input digest.
    const { reporter: _reporter, ...rest } = calls[0]!;
    return rest;
  }

  it("resolves the same options for every command and value, and refuses both forms together", async () => {
    for (const command of commands) {
      for (const flag of ["codex", "claude-code"] as const) {
        const cell = `${command} --judge ${flag}`;
        const short = await options(command, flags[flag]);
        expect(typeof short, cell).toBe("object");
        expect(short, cell).toMatchObject({ judgeRoute: flagRoutes[flag] });
        expect(short, cell).toEqual(await options(command, longForms[flag]));
        expect(
          await options(command, [...flags[flag], ...longForms[flag]]),
          cell,
        ).toBe(
          "--judge and --judge-route both choose the judge; pass one of them",
        );
      }
    }
  });
});
