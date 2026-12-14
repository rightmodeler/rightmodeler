import "./test-utils/hermetic-home.js";

import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FsStore, setupStateKey } from "@rightmodeler/core";

import {
  execFileAsync,
  fixtureCopy,
  narrowDemoFixtureForApply,
  readStageArtifact,
  removeTemporaryDirectories,
  type RecordingStubProvider,
  runCli,
  secret,
  storeText,
  temporaryDirectories,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// Without provider flags a stored replay is reused only when it was made after the
// shortlist it sits on; a shortlist planned again since then is never answered with
// the old verdicts.

const apiKeyEnv = "RIGHTMODELER_RERUN_SHORTLIST_E2E_API_KEY";
const env = { env: { [apiKeyEnv]: secret } };
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;
// A named candidate plans the shortlist again; acme/small-1 was replayed in the base
// store, so replaying the new shortlist makes no new candidate call.
const replanned = ["--candidate", "acme/small-1"];

type Command = "init" | "aggregate" | "init --plan";
type Flags = "none" | "given";
type Outcome =
  | "skips every stage"
  | "replays"
  | "missing_provider_configuration"
  | "plan: replay complete"
  | "plan: replay stale";

let port = 0;
let baseRoot = "";
let traces = "";

async function startStub(): Promise<RecordingStubProvider> {
  const { startStubProvider } = (await import(stubModuleUrl)) as {
    startStubProvider(options: {
      port: number;
    }): Promise<RecordingStubProvider>;
  };
  return startStubProvider({ port });
}

function providerFlags(): string[] {
  return [
    "--base-url",
    `http://127.0.0.1:${port}/v1`,
    "--api-key-env",
    apiKeyEnv,
  ];
}

async function copyRoot(source: string, label: string): Promise<string> {
  const copy = `${baseRoot}-${label}`;
  temporaryDirectories.push(copy);
  await cp(source, copy, { recursive: true });
  return join(copy, "demo-app");
}

function copyBase(label: string): Promise<string> {
  return copyRoot(baseRoot, label);
}

async function replayCheckpoint(repo: string) {
  const state = JSON.parse(
    await storeText(
      new FsStore(join(repo, ".rightmodeler")),
      setupStateKey("project"),
    ),
  ) as { stages: Record<string, { inputDigest: string; completedAt: string }> };
  return state.stages.replay;
}

function args(
  command: Command,
  flags: Flags,
  extra: readonly string[],
  repo: string,
): string[] {
  const [name, ...rest] = command.split(" ");
  return [
    name!,
    ...rest,
    ...(name === "init" && !rest.includes("--plan")
      ? ["--traces", traces]
      : []),
    ...extra,
    ...(flags === "given" ? providerFlags() : []),
    "--output",
    "json",
    "--repo",
    repo,
  ];
}

async function runCell(
  repo: string,
  command: Command,
  flags: Flags,
  extra: readonly string[],
  stub: RecordingStubProvider,
): Promise<{ outcome: Outcome | string; modelCalls: number }> {
  const before = await replayCheckpoint(repo);
  const callsBefore = stub.getRequests().length;
  const result = await runCli(args(command, flags, extra, repo), env);
  const modelCalls = stub.getRequests().length - callsBefore;
  if (result.code === 2) {
    const error = JSON.parse(result.stderr.trim().split("\n").at(-1)!) as {
      code: string;
    };
    // A refused run leaves the stored replay exactly as it was.
    expect(await replayCheckpoint(repo)).toEqual(before);
    return { outcome: error.code, modelCalls };
  }
  expect([0, 1], result.stderr).toContain(result.code);
  const output = JSON.parse(result.stdout) as {
    executedStages: string[];
    stages: Array<{ stage: string; state: string }>;
  };
  if (command === "init --plan") {
    const replay = output.stages.find(({ stage }) => stage === "replay");
    return { outcome: `plan: replay ${replay?.state}`, modelCalls };
  }
  if (output.executedStages.length === 0) {
    return { outcome: "skips every stage", modelCalls };
  }
  return {
    outcome: output.executedStages.includes("replay")
      ? "replays"
      : `ran ${output.executedStages.join(",")} without replay`,
    modelCalls,
  };
}

type State = "current" | "replanned now" | "replanned earlier";

// The table: store state x provider flags x command, one test per cell. aggregate takes
// no provider flags, so it has no "given" cell.
const table: ReadonlyArray<[State, Command, Flags, Outcome]> = [
  ["current", "init", "none", "skips every stage"],
  ["current", "init", "given", "skips every stage"],
  ["current", "aggregate", "none", "skips every stage"],
  ["current", "init --plan", "none", "plan: replay complete"],
  ["current", "init --plan", "given", "plan: replay complete"],
  ["replanned now", "init", "none", "missing_provider_configuration"],
  ["replanned now", "init", "given", "replays"],
  ["replanned now", "aggregate", "none", "missing_provider_configuration"],
  ["replanned now", "init --plan", "none", "plan: replay stale"],
  ["replanned now", "init --plan", "given", "plan: replay stale"],
  ["replanned earlier", "init", "none", "missing_provider_configuration"],
  ["replanned earlier", "init", "given", "replays"],
  ["replanned earlier", "aggregate", "none", "missing_provider_configuration"],
  ["replanned earlier", "init --plan", "none", "plan: replay stale"],
  ["replanned earlier", "init --plan", "given", "plan: replay stale"],
];

// The earlier run plans the new shortlist and stops before replay, so the stored
// shortlist is newer than the stored replay; the run under test plans nothing.
let earlierRoot: Promise<string> | undefined;
function replannedEarlier(): Promise<string> {
  earlierRoot ??= (async () => {
    const repo = await copyBase("earlier");
    await runCli(
      ["aggregate", ...replanned, "--output", "json", "--repo", repo],
      env,
    );
    const state = JSON.parse(
      await storeText(
        new FsStore(join(repo, ".rightmodeler")),
        setupStateKey("project"),
      ),
    ) as { stages: Record<string, { completedAt: string }> };
    expect(
      state.stages.shortlist!.completedAt > state.stages.replay!.completedAt,
    ).toBe(true);
    return `${baseRoot}-earlier`;
  })();
  return earlierRoot;
}

beforeAll(async () => {
  const { startStubProvider } = (await import(stubModuleUrl)) as {
    startStubProvider(options: {
      port: number;
    }): Promise<RecordingStubProvider>;
  };
  const { root, repo } = await fixtureCopy("rerun-shortlist");
  baseRoot = root;
  traces = await narrowDemoFixtureForApply(root, repo);
  const stub = await startStubProvider({ port: 0 });
  port = stub.port;
  try {
    const result = await runCli(
      [
        "init",
        "--traces",
        traces,
        ...providerFlags(),
        "--output",
        "json",
        "--repo",
        repo,
      ],
      env,
    );
    expect([0, 1], result.stderr).toContain(result.code);
  } finally {
    await stub.close();
  }
});

describe("a stored replay without provider flags (table: store state x provider flags x command)", () => {
  for (const [state, command, flags, expected] of table) {
    it(`${state}, ${command}, provider flags ${flags}: ${expected}`, async () => {
      const source =
        state === "replanned earlier" ? await replannedEarlier() : baseRoot;
      const repo = await copyRoot(
        source,
        `${state}-${command}-${flags}`.replace(/[^a-z]+/gu, "-"),
      );
      const stub = await startStub();
      try {
        const { outcome, modelCalls } = await runCell(
          repo,
          command,
          flags,
          state === "current" ? [] : replanned,
          stub,
        );
        expect(outcome).toBe(expected);
        if (expected !== "replays") expect(modelCalls).toBe(0);
      } finally {
        await stub.close();
      }
    });
  }
});

describe("a shortlist planned again to the same plan without provider flags", () => {
  it("stops until one run with provider flags confirms the stored replay, then runs without them skip again", async () => {
    const repo = await copyBase("same-plan");
    const noFlags = (extra: readonly string[]) =>
      runCli(["aggregate", ...extra, "--output", "json", "--repo", repo], env);
    // On and off again: the shortlist ends on the plan the replay was made for, but
    // it was planned after the replay.
    expect((await noFlags(replanned)).code).toBe(2);
    expect((await noFlags([])).code).toBe(2);

    const stub = await startStub();
    try {
      const confirmed = await runCell(repo, "init", "given", [], stub);
      expect(confirmed).toEqual({
        outcome: "skips every stage",
        modelCalls: 0,
      });
    } finally {
      await stub.close();
    }

    const after = await noFlags([]);
    expect(after.code, after.stderr).toBe(0);
    expect(
      (JSON.parse(after.stdout) as { executedStages: string[] }).executedStages,
    ).toEqual([]);
  });
});

describe("a commit that changes a call site's model", () => {
  it("stops without provider flags and keeps the stored verdicts, then replays with them", async () => {
    const repo = await copyBase("model-commit");
    const source = join(repo, "src", "summarize.ts");
    await writeFile(
      source,
      (await readFile(source, "utf8")).replace(
        '"acme/large-1"',
        '"acme/max-1"',
      ),
    );
    await execFileAsync("git", [
      "-C",
      repo,
      "commit",
      "-am",
      "Move summarize to acme/max-1",
    ]);
    const storeRoot = join(repo, ".rightmodeler");
    const aggregateBefore = await readStageArtifact(storeRoot, "aggregate");

    const without = await runCli(
      ["init", "--traces", traces, "--output", "json", "--repo", repo],
      env,
    );
    expect(without.code, without.stderr).toBe(2);
    expect(JSON.parse(without.stderr.trim())).toEqual({
      code: "missing_provider_configuration",
      message:
        "The shortlist was planned again after the last replay, and replaying it needs provider configuration.",
      remedy:
        "Run init with --base-url <url> and, if needed, --api-key-env <environment-variable-name> to replay the new shortlist.",
    });
    expect(await readStageArtifact(storeRoot, "aggregate")).toEqual(
      aggregateBefore,
    );

    const stub = await startStub();
    try {
      const withFlags = await runCli(
        [
          "init",
          "--traces",
          traces,
          ...providerFlags(),
          "--output",
          "json",
          "--repo",
          repo,
        ],
        env,
      );
      expect([0, 1], withFlags.stderr).toContain(withFlags.code);
      expect(
        (JSON.parse(withFlags.stdout) as { executedStages: string[] })
          .executedStages,
      ).toEqual(["replay", "aggregate", "confirm", "report"]);
    } finally {
      await stub.close();
    }
  });
});
