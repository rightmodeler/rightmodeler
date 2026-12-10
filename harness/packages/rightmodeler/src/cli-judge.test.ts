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
  codex: ["--judge-route", "codex-login"],
  "claude-code": ["--judge-route", "claude-login"],
  api: ["--judge-route", "api"],
} as const satisfies Record<string, readonly string[]>;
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

const judgeAlone =
  "--judge-route needs --route or --base-url to say where candidates replay";

// The result at 49f32a4: a judge flag alone is refused everywhere, and a saved
// route is used only by init and estimate in a terminal with human output.
function expected(
  saved: Saved,
  flag: Flag,
  human: boolean,
  command: Command,
): Result {
  if (flag !== "none") return { refused: judgeAlone };
  const route = savedRoutes[saved];
  if (
    !human ||
    route === undefined ||
    (command !== "init" && command !== "estimate")
  ) {
    return { routes: {} };
  }
  return {
    routes: {
      ...(route.route === "api" && route.judgeRoute === "api"
        ? {}
        : { route: route.route, judgeRoute: route.judgeRoute }),
      ...("api" in route
        ? { baseUrl: api.baseUrl, apiKeyEnv: api.apiKeyEnv }
        : {}),
    },
  };
}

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
});
