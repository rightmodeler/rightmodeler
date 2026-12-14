import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  estimateReplay,
  runPipeline,
  type PipelineOptions,
} from "../pipeline.js";
import { Reporter } from "../protocol.js";
import {
  execFileAsync,
  lookupTableCases,
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  secret,
  startRenamedCatalogStub,
} from "./e2e.js";
import { hermeticPath } from "./fake-cli.js";

// The judge on a login and the vendors it meets, at selection level: planning
// through the shortlist and estimate, with the candidates on the stub provider or
// a faked login and the judge on a faked login. No model is called. One test
// file per candidates' route, judge login and recorded vendor {the judge's,
// another} keeps each file short; its cells are candidate vendor {the judge's,
// another} x rule {strict (--no-same-vendor-judge), default}. Cells a one-vendor login route cannot produce are built with
// --candidate and pinned as they come out. The scan's own warning
// (call_sites_collapsed) is left out of the outcomes: only the first cell of a
// store runs the scan.
//
// The outcomes are pinned in same-vendor-table.golden.json.
// RIGHTMODELER_WRITE_GOLDEN=1 with --no-file-parallelism rewrites the entries
// of the files that run.

export type JudgeLogin = "codex-login" | "claude-login";
export type CandidateRoute = "api" | "other-login" | "same-login";
export type Side = "judge" | "other";

const vendors = { "codex-login": "openai", "claude-login": "anthropic" };
const loginModels = {
  "codex-login": "openai/gpt-5.6-luna",
  "claude-login": "anthropic/claude-haiku-4.5",
};
const goldenPath = fileURLToPath(
  new URL("../same-vendor-table.golden.json", import.meta.url),
);
const fakeBin = fileURLToPath(
  new URL("../../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPrices = fileURLToPath(
  new URL(
    "../../../../fixtures/catalogs/plan-route-prices.json",
    import.meta.url,
  ),
);
const apiKeyEnv = "RIGHTMODELER_SAME_VENDOR_KEY";
const sameVendorWarnings = ["same_vendor_judge"];

interface CellOutcome {
  readonly outcome: "judged" | "stopped" | "error";
  readonly code?: string;
  readonly warnings: readonly string[];
  readonly kept: readonly string[];
  readonly judgeCalls?: number;
}

function otherLogin(judge: JudgeLogin): JudgeLogin {
  return judge === "codex-login" ? "claude-login" : "codex-login";
}

export function sameVendorTable(
  candidates: CandidateRoute,
  judge: JudgeLogin,
  recorded: Side,
): void {
  const vendor = vendors[judge];
  const route =
    candidates === "api"
      ? "api"
      : candidates === "same-login"
        ? judge
        : otherLogin(judge);
  const candidateId = (side: Side): string =>
    candidates === "api"
      ? side === "judge"
        ? `${vendor}/lite-1`
        : "acme/small-1"
      : side === "judge"
        ? loginModels[judge]
        : candidates === "same-login"
          ? "acme/small-1"
          : loginModels[otherLogin(judge)];
  let stub: Awaited<ReturnType<typeof startRenamedCatalogStub>> | undefined;
  let prices: string;

  beforeAll(async () => {
    process.env.PATH = hermeticPath(fakeBin, dirname(process.execPath));
    delete process.env.CI;
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CODEX_API_KEY",
      "OPENAI_API_KEY",
      "PLAN_STUB_FAULT",
      "PLAN_STUB_CODEX_FAULT",
      "PLAN_STUB_RECORD",
    ]) {
      delete process.env[name];
    }
    process.env[apiKeyEnv] = secret;
    stub = await startRenamedCatalogStub({
      "acme/lite-1": `${vendor}/lite-1`,
      "acme/max-1": `${vendor}/large-1`,
    });
  });

  afterAll(async () => {
    await stub?.close();
    await removeTemporaryDirectories();
  });

  async function store() {
    const label = `same-vendor-${candidates}-${judge}-${recorded}`;
    const { root, repo } = await lookupTableFixtureCopy(label);
    process.env.CODEX_HOME = join(root, "codex-home");
    process.env.PLAN_STUB_STATE = join(root, "plan-state");
    await mkdir(process.env.CODEX_HOME, { recursive: true });
    // A Codex default is set up, the model the ranking puts first, so the
    // table pins the judge rules alone; a login with no default is pinned in
    // e2e-plan-routes.test.ts.
    await writeFile(
      join(process.env.CODEX_HOME, "config.toml"),
      'model = "gpt-6-astra"\n',
    );
    const catalog = JSON.parse(await readFile(planPrices, "utf8")) as {
      data: unknown[];
    };
    prices = join(root, "plan-prices.json");
    await writeFile(
      prices,
      JSON.stringify({
        ...catalog,
        data: [
          ...catalog.data,
          ...["acme", "openai", "anthropic"].map((name) => ({
            id: `${name}/large-1`,
            type: "language",
            context_window: 128_000,
            pricing: { input: "0.00003", output: "0.00015" },
          })),
        ],
      }),
    );
    const traces = await lookupTableCases(root, ["router"]);
    if (recorded === "judge") {
      const modelsPath = join(repo, "src", "lib", "models.ts");
      await writeFile(
        modelsPath,
        (await readFile(modelsPath, "utf8")).replace(
          'router: "acme/large-1"',
          `router: "${vendor}/large-1"`,
        ),
      );
      await execFileAsync("git", ["-C", repo, "commit", "-qam", vendor]);
      const casesPath = join(traces, "lookup-table-app.jsonl");
      await writeFile(
        casesPath,
        (await readFile(casesPath, "utf8")).replaceAll(
          '"model":"acme/large-1"',
          `"model":"${vendor}/large-1"`,
        ),
      );
    }
    return { repo, traces };
  }

  async function cell(
    target: { repo: string; traces: string },
    side: Side,
    strict: boolean,
  ): Promise<CellOutcome> {
    const warnings = new Set<string>();
    const options: PipelineOptions = {
      repo: target.repo,
      traces: target.traces,
      route,
      judgeRoute: judge,
      ...(route === "api"
        ? { baseUrl: `http://127.0.0.1:${stub!.port}/v1`, apiKeyEnv }
        : {}),
      catalogReference: prices,
      releasedSince: "2000-01-01",
      namedCandidates: [candidateId(side)],
      ...(strict ? { noSameVendorJudge: true } : {}),
      reporter: new Reporter("json", {
        stdout: () => undefined,
        stderr: (text) => {
          for (const line of text.split("\n").filter(Boolean)) {
            const value = JSON.parse(line) as { event?: string; code: string };
            if (
              value.event === "warning" &&
              value.code !== "call_sites_collapsed" &&
              // Says how many calls a login judge runs at a time, whatever
              // the judge-vendor rule does.
              value.code !== "login_judge_concurrency" &&
              // The fake claude lists Fable models; plan-route tests cover it.
              value.code !== "plan_model_excluded"
            ) {
              warnings.add(value.code);
            }
          }
        },
      }),
    };
    try {
      await runPipeline({ ...options, through: "shortlist" });
      const estimate = await estimateReplay(options);
      return {
        outcome: "judged",
        warnings: [...warnings].sort(),
        kept: [
          ...new Set(
            estimate.shortlist.flatMap(({ candidateIds }) => candidateIds),
          ),
        ].sort(),
        judgeCalls: estimate.judgeCalls,
      };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return {
        outcome: code === "no_neutral_judge" ? "stopped" : "error",
        code:
          typeof code === "string"
            ? code
            : error instanceof Error
              ? error.message
              : String(error),
        warnings: [...warnings].sort(),
        kept: [],
      };
    }
  }

  describe(`candidates ${candidates} (${route}), judge ${judge}`, () => {
    {
      it(`recorded on ${recorded === "judge" ? `the judge's vendor (${vendor})` : "another vendor (acme)"}, each candidate vendor`, async () => {
        const target = await store();
        const outcomes: Record<string, CellOutcome> = {};
        for (const side of ["judge", "other"] as const) {
          const name = `${candidates} x ${judge} x recorded ${recorded} x candidate ${side} (${candidateId(side)})`;
          const strict = await cell(target, side, true);
          outcomes[`${name} x strict`] = strict;
          // By default a cell that meets the judge's vendor is judged by a
          // judge from the same vendor, which this login always has besides
          // the two models compared; every other cell is as under the strict
          // rule.
          expect(await cell(target, side, false), `${name} x default`).toEqual(
            strict.outcome !== "error" &&
              (side === "judge" || recorded === "judge")
              ? {
                  outcome: "judged",
                  warnings: sameVendorWarnings,
                  kept: [candidateId(side)],
                  judgeCalls: 168,
                }
              : strict,
          );
        }
        await checkGolden(outcomes);
      });
    }
  });
}

async function checkGolden(outcomes: Record<string, CellOutcome>) {
  const golden = JSON.parse(
    await readFile(goldenPath, "utf8").catch(() => "{}"),
  ) as Record<string, CellOutcome>;
  const off = Object.fromEntries(
    Object.entries(outcomes).filter(([name]) => name.endsWith(" x strict")),
  );
  if (process.env.RIGHTMODELER_WRITE_GOLDEN === "1") {
    const merged = { ...golden, ...off };
    await writeFile(
      goldenPath,
      `${JSON.stringify(
        Object.fromEntries(
          Object.entries(merged).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        ),
        null,
        2,
      )}\n`,
    );
    return;
  }
  for (const [name, outcome] of Object.entries(off)) {
    expect(outcome, name).toEqual(golden[name]);
  }
}
