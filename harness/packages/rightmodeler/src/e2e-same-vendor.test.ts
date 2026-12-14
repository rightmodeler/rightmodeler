import "./test-utils/hermetic-home.js";

import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, readLedger, reportKey } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import { hermeticPath } from "./test-utils/fake-cli.js";
import {
  execFileAsync,
  fixtureCopy,
  lastStderrEvent,
  lookupTableCases,
  lookupTableFixtureCopy,
  markDivergentAnswers,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  runCli,
  secret,
  startGithubStub,
  startEvaluatorStub,
  startRenamedCatalogStub,
  storeText,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// The built CLI with a judge on a faked login that may grade its own vendor
// (the default on a login). The candidates replay on the stub provider.

const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPath = hermeticPath(fakeBin, dirname(process.execPath));
const apiKeyEnv = "RIGHTMODELER_SAME_VENDOR_E2E_KEY";
// The judge's login prices come from this list, so no run reads the network.
const planPrices = fileURLToPath(
  new URL("../../../fixtures/catalogs/plan-route-prices.json", import.meta.url),
);

function planEnv(root: string, name: string): NodeJS.ProcessEnv {
  return {
    PATH: planPath,
    PLAN_STUB_RECORD: join(root, `${name}.record.jsonl`),
    PLAN_STUB_STATE: join(root, `${name}-state`),
    PLAN_STUB_FAULT: undefined,
    CI: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    [apiKeyEnv]: secret,
  };
}

async function codexEnv(root: string, name: string) {
  const codexHome = join(root, `${name}-codex-home`);
  await mkdir(codexHome, { recursive: true });
  return {
    ...planEnv(root, name),
    CODEX_HOME: codexHome,
    PLAN_STUB_CODEX_FAULT: undefined,
    CODEX_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
  };
}

// The model calls the fake claude received, split into the gate judge's and
// the preference judge's by the schema each one asks for.
async function claudeCalls(root: string, name: string) {
  const text = await readFile(join(root, `${name}.record.jsonl`), "utf8");
  const calls = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter(
      ({ event, argv }) => event === "start" && argv?.includes("--model"),
    );
  const preference = calls.filter(({ argv }) => {
    const index = argv!.indexOf("--json-schema");
    return (
      index !== -1 &&
      Object.hasOwn(JSON.parse(argv![index + 1]!).properties, "choice")
    );
  });
  return { gate: calls.length - preference.length, preference };
}

describe("built CLI with a judge from the same vendor", () => {
  it("never asks the judge's preference of a judge from the candidate's vendor (S5)", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-preference");
    const traces = await markDivergentAnswers(
      root,
      await narrowDemoFixtureForApply(root, repo, "acme/small-1"),
    );
    const stub = await startRenamedCatalogStub({
      "acme/max-1": "anthropic/max-1",
    });
    const estimate = async (candidate: string) => {
      const estimated = await runCli(
        [
          "estimate",
          "--traces",
          traces,
          "--judge",
          "claude-code",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          candidate,
          "--catalog-reference",
          planPrices,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "same-vendor-preference-estimate") },
      );
      expect(estimated.code, estimated.stderr).toBe(0);
      return (JSON.parse(estimated.stdout) as { preferenceCalls?: number })
        .preferenceCalls;
    };
    try {
      // zeta/judge-1 costs more too, and its judge is from another vendor.
      expect(await estimate("zeta/judge-1")).toBeGreaterThan(0);
      expect(await estimate("anthropic/max-1")).toBeUndefined();
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--judge",
          "claude-code",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "anthropic/max-1",
          "--catalog-reference",
          planPrices,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "same-vendor-preference") },
      );

      expect(result.code, result.stderr).toBe(0);
      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      const calls = await claudeCalls(root, "same-vendor-preference");
      expect(calls.gate).toBeGreaterThan(0);
      expect(calls.preference).toEqual([]);
      expect(ledger.preferences).toEqual([]);
      expect(
        ledger.spendEvents.filter(
          ({ reconcilableTo }) =>
            (reconcilableTo as Record<string, unknown> | null)?.purpose ===
            "preference",
        ),
      ).toEqual([]);
      // Every grade the judge gave carries the marker, naming the candidate.
      const graded = ledger.assessments.filter(
        ({ artifactRef }) =>
          (artifactRef as Record<string, unknown>).judgeProvider ===
          "claude-login",
      );
      expect(graded.length).toBeGreaterThan(0);
      for (const { artifactRef } of graded) {
        expect(artifactRef).toMatchObject({ sameVendorJudge: ["candidate"] });
      }
    } finally {
      await stub.close();
    }
  });

  // S7 (i), and S6 at the end-to-end level: a store with one family recorded
  // on the judge's vendor and one recorded on another vendor.
  async function recordedStore(label: string) {
    const { root, repo } = await lookupTableFixtureCopy(label);
    const modelsPath = join(repo, "src", "lib", "models.ts");
    await writeFile(
      modelsPath,
      (await readFile(modelsPath, "utf8"))
        .replace('router: "acme/large-1"', 'router: "openai/large-1"')
        .replace('enricher: "acme/large-1"', 'enricher: "acme/max-1"'),
    );
    await execFileAsync("git", ["-C", repo, "commit", "-qam", "Vendors"]);
    const dir = await lookupTableCases(root, ["router", "enrich-summary"]);
    const casesPath = join(dir, "lookup-table-app.jsonl");
    const kept = new Map<string, number>();
    await writeFile(
      casesPath,
      (await readFile(casesPath, "utf8"))
        .split("\n")
        // Seventy cases a family keep the run short, and their held-out
        // half carries enrich-summary's three candidates.
        .filter((line) => {
          const name = line.slice(0, 30);
          kept.set(name, (kept.get(name) ?? 0) + 1);
          return line === "" || kept.get(name)! <= 70;
        })
        .map((line) =>
          line.replace(
            '"model":"acme/large-1"',
            line.startsWith('{"name":"router"')
              ? '"model":"openai/large-1"'
              : '"model":"acme/max-1"',
          ),
        )
        .join("\n"),
    );
    const stub = await startRenamedCatalogStub({
      "acme/large-1": "openai/large-1",
    });
    const args = (command: string, extra: readonly string[] = []) => [
      command,
      "--traces",
      dir,
      "--base-url",
      `http://127.0.0.1:${stub.port}/v1`,
      "--api-key-env",
      apiKeyEnv,
      "--judge",
      "codex",
      "--catalog-reference",
      planPrices,
      "--released-since",
      "2000-01-01",
      ...extra,
      "--output",
      "json",
      "--repo",
      repo,
    ];
    return { root, repo, stub, args };
  }
  const recordedWarning =
    "The judge runs through codex-login (openai) and grades candidates from openai (openai/large-1) and families recorded on openai (router). These grades come from a judge from the same vendor, never one of the two models compared; they are labelled in the report, and the judge's preference on candidates that cost more is not asked of it. To leave them out instead, pass --no-same-vendor-judge.";

  it("estimates an app recorded on the judge's vendor by default, warning what the judge from the same vendor grades, and leaves that family out by name under --no-same-vendor-judge (S7 i)", async () => {
    const { root, stub, args } = await recordedStore("same-vendor-estimate");
    try {
      const estimated = await runCli(args("estimate"), {
        env: await codexEnv(root, "recorded-estimate"),
      });
      expect(estimated.code, estimated.stderr).toBe(0);
      expect(warningMessages(estimated.stderr, "same_vendor_judge")).toEqual([
        recordedWarning,
      ]);

      const strict = await runCli(
        args("estimate", ["--no-same-vendor-judge"]),
        { env: await codexEnv(root, "recorded-strict") },
      );
      expect(strict.code, strict.stderr).toBe(0);
      expect(
        warningMessages(strict.stderr, "judge_vendor_family_left_out"),
      ).toEqual([
        "Family router is left out: it is recorded on openai, the vendor of the judge codex-login, and --no-same-vendor-judge keeps that judge from grading its own vendor. The other families run. To include it, leave out --no-same-vendor-judge.",
      ]);
      expect(warningMessages(strict.stderr, "same_vendor_judge")).toEqual([]);
      const families = (
        JSON.parse(strict.stdout) as {
          shortlist: Array<{ candidateIds: string[] }>;
        }
      ).shortlist.filter(({ candidateIds }) => candidateIds.length > 0);
      expect(families.length).toBeGreaterThan(0);
    } finally {
      await stub.close();
    }
  });

  // With --evaluator the user's own evaluator grades, so no judge-vendor rule
  // leaves anything out; when the evaluator cannot be reached, the judge
  // grades and the rule applies again.
  it("leaves nothing out for the judge's vendor when your own evaluator grades", async () => {
    const { root, repo, stub, args } = await recordedStore(
      "same-vendor-evaluator",
    );
    const evaluatorStub = await startEvaluatorStub();
    const evaluator = (port: number) => [
      "--evaluator",
      "braintrust",
      "--evaluator-base-url",
      `http://127.0.0.1:${port}`,
      "--evaluator-api-key-env",
      "RIGHTMODELER_SAME_VENDOR_EVALUATOR_KEY",
      "--evaluator-project-id",
      "00000000-0000-4000-8000-000000000001",
      "--evaluator-scorer",
      "output_similarity",
      "--evaluator-gate-threshold",
      "0.8",
    ];
    const env = async (name: string) => ({
      ...(await codexEnv(root, name)),
      RIGHTMODELER_SAME_VENDOR_EVALUATOR_KEY: "same-vendor-evaluator-key",
    });
    const judgeRuleCodes = [
      "same_vendor_judge",
      "judge_vendor_candidates_dropped",
      "judge_vendor_family_left_out",
    ];
    try {
      for (const extra of [[], ["--no-same-vendor-judge"]]) {
        const estimated = await runCli(
          args("estimate", [...evaluator(evaluatorStub.port), ...extra]),
          { env: await env("evaluator-estimate") },
        );
        expect(estimated.code, estimated.stderr).toBe(0);
        for (const code of judgeRuleCodes) {
          expect(warningMessages(estimated.stderr, code)).toEqual([]);
        }
        // Both families keep candidates, the openai one among them.
        const { shortlist } = JSON.parse(estimated.stdout) as {
          shortlist: Array<{ candidateIds: string[] }>;
        };
        expect(shortlist).toHaveLength(2);
        expect(
          shortlist.every(({ candidateIds }) => candidateIds.length > 0),
        ).toBe(true);
        expect(shortlist.flatMap(({ candidateIds }) => candidateIds)).toContain(
          "openai/large-1",
        );
      }

      const graded = await runCli(
        args("init", [
          ...evaluator(evaluatorStub.port),
          "--no-same-vendor-judge",
        ]),
        { env: await env("evaluator-init") },
      );
      expect([0, 1], graded.stderr).toContain(graded.code);
      for (const code of judgeRuleCodes) {
        expect(warningMessages(graded.stderr, code)).toEqual([]);
      }
      // No judge call: the evaluator grades every answer.
      const codexExecs = (
        await readFile(join(root, "evaluator-init.record.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map(
          (line) => JSON.parse(line) as { command?: string; argv?: string[] },
        )
        .filter(
          ({ command, argv }) => command === "codex" && argv?.[0] === "exec",
        );
      expect(codexExecs).toEqual([]);
      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      // The candidate from the judge's vendor is replayed.
      expect(
        ledger.executions.some(
          ({ candidateId }) => candidateId === "openai/large-1",
        ),
      ).toBe(true);
    } finally {
      await Promise.all([stub.close(), evaluatorStub.close()]);
    }
  });

  it("applies the judge-vendor rule again when the evaluator cannot be reached and the judge grades", async () => {
    const { root, stub, args } = await recordedStore(
      "same-vendor-evaluator-down",
    );
    try {
      const fallback = await runCli(
        args("init", [
          "--evaluator",
          "braintrust",
          "--evaluator-base-url",
          "http://127.0.0.1:9",
          "--evaluator-api-key-env",
          "RIGHTMODELER_SAME_VENDOR_EVALUATOR_KEY",
          "--evaluator-project-id",
          "00000000-0000-4000-8000-000000000001",
          "--evaluator-scorer",
          "output_similarity",
          "--evaluator-gate-threshold",
          "0.8",
          "--no-same-vendor-judge",
        ]),
        {
          env: {
            ...(await codexEnv(root, "evaluator-down")),
            RIGHTMODELER_SAME_VENDOR_EVALUATOR_KEY: "same-vendor-evaluator-key",
          },
        },
      );
      expect([0, 1], fallback.stderr).toContain(fallback.code);
      expect(
        warningMessages(fallback.stderr, "external_evaluator_unreachable"),
      ).toHaveLength(1);
      expect(
        warningMessages(fallback.stderr, "judge_vendor_family_left_out"),
      ).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("init labels exactly the family the same vendor graded (S7 i, S6)", async () => {
    const { root, repo, stub, args } = await recordedStore(
      "same-vendor-recorded",
    );
    try {
      const initialized = await runCli(args("init"), {
        env: await codexEnv(root, "recorded-on"),
      });
      expect([0, 1], initialized.stderr).toContain(initialized.code);
      expect(warningMessages(initialized.stderr, "same_vendor_judge")).toEqual([
        recordedWarning,
      ]);
      const families = (
        JSON.parse(initialized.stdout) as {
          familyOutcomes: Array<{
            familyId: string;
            sameVendorJudge?: unknown;
          }>;
        }
      ).familyOutcomes;
      expect(
        Object.fromEntries(
          families.map(({ familyId, sameVendorJudge }) => [
            familyId,
            sameVendorJudge ?? null,
          ]),
        ),
      ).toEqual({ "enrich-summary": null, router: ["recorded"] });
      const report = await storeText(
        new FsStore(join(repo, ".rightmodeler")),
        reportKey("project", "report.md"),
      );
      const rows = report
        .split("\n")
        .filter((line) => /^\| (router|enrich-summary) \| /u.test(line));
      const labelled = rows.filter((line) =>
        line.includes(
          "(graded by a judge from the same vendor as the recorded model)",
        ),
      );
      expect(labelled).toHaveLength(1);
      expect(labelled[0]).toMatch(/^\| router \| /u);
      expect(report).toContain("## Grades from a judge from the same vendor\n");
      expect(report).toMatch(
        /\n\| router \| [^|]+ \| the recorded model \|\n/u,
      );
      expect(report).not.toMatch(/\n\| enrich-summary \| [^|]+ \| the /u);
      const ledger = await readLedger(
        new FsStore(join(repo, ".rightmodeler")),
        "project",
      );
      const marked = ledger.assessments.filter(
        ({ artifactRef }) =>
          (artifactRef as Record<string, unknown>).sameVendorJudge !==
          undefined,
      );
      expect(marked.length).toBeGreaterThan(0);
      // router's grades name the recorded model; enrich-summary's grades of
      // the candidate openai/large-1 name the candidate, and that candidate
      // is not the family's verdict, so enrich-summary carries no label.
      expect(
        new Set(
          marked.map(({ artifactRef }) =>
            JSON.stringify(
              (artifactRef as { sameVendorJudge: unknown }).sameVendorJudge,
            ),
          ),
        ),
      ).toEqual(new Set(['["recorded"]', '["candidate"]']));
      for (const { artifactRef } of marked) {
        expect(artifactRef).toMatchObject({ judgeProvider: "codex-login" });
        expect((artifactRef as { judgeModel: string }).judgeModel).not.toMatch(
          /\/large-1$/u,
        );
      }
    } finally {
      await stub.close();
    }
  });

  // S7 (ii): later commands read the stored grades and keep their label.
  it("keeps the label in report, status, apply --dry-run and watch after an init with a login judge (S7 ii)", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-commands");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startRenamedCatalogStub({
      "acme/small-1": "openai/small-1",
    });
    const githubToken = "github-same-vendor-token";
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    const head = (
      await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      })
    ).stdout.trim();
    const env = {
      ...(await codexEnv(root, "commands")),
      RIGHTMODELER_SAME_VENDOR_GITHUB_TOKEN: githubToken,
    };
    const github_ = [
      "--owner",
      "acme",
      "--github-repo",
      "demo-app",
      "--github-base-url",
      githubBaseUrl,
      "--github-token-env",
      "RIGHTMODELER_SAME_VENDOR_GITHUB_TOKEN",
    ];
    const plain = (args: readonly string[]) =>
      runCli([...args, "--output", "json", "--repo", repo], { env });
    try {
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "demo-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: {
              "extract.ts": await readFile(
                join(repo, "src", "extract.ts"),
                "utf8",
              ),
              "summarize.ts": await readFile(
                join(repo, "src", "summarize.ts"),
                "utf8",
              ),
            },
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const initialized = await plain([
        "init",
        "--traces",
        traces,
        "--base-url",
        `http://127.0.0.1:${stub.port}/v1`,
        "--api-key-env",
        apiKeyEnv,
        "--judge",
        "codex",
        "--candidate",
        "openai/small-1",
        "--catalog-reference",
        planPrices,
      ]);
      expect(initialized.code, initialized.stderr).toBe(1);

      const reported = await plain(["report"]);
      expect(reported.code, reported.stderr).toBe(1);
      expect(
        (
          JSON.parse(reported.stdout) as {
            families: Array<{ sameVendorJudge?: unknown }>;
          }
        ).families.map(({ sameVendorJudge }) => sameVendorJudge),
      ).toEqual([["candidate"]]);
      const report = await storeText(
        new FsStore(join(repo, ".rightmodeler")),
        reportKey("project", "report.md"),
      );
      expect(report).toContain(
        "(graded by a judge from the same vendor as the candidate)",
      );

      // status lists counts, spend and runs; it names no decision to label.
      const status = await plain(["status"]);
      expect(status.code, status.stderr).toBe(0);
      expect(Object.keys(JSON.parse(status.stdout) as object).sort()).toEqual([
        "corpusVersion",
        "droppedFacts",
        "factCounts",
        "lastRun",
        "pullRequests",
        "spend",
        "stepsByStatus",
      ]);

      const dryRun = await plain(["apply", ...github_, "--dry-run"]);
      expect(dryRun.code, dryRun.stderr).toBe(0);
      const preview = JSON.parse(dryRun.stdout) as {
        status: string;
        body: string;
        sameVendorJudgeFamilies?: string[];
      };
      expect(preview.status).toBe("dry_run");
      expect(preview.sameVendorJudgeFamilies).toEqual(["summarize"]);
      expect(preview.body).toContain(
        "\nsummarize: graded by a judge from the same vendor as the candidate. That judge is never one of the two models compared. Run `rightmodeler docs model-routes` for details.\n",
      );

      const applied = await plain(["apply", ...github_]);
      expect(applied.code, applied.stderr).toBe(0);
      const opened = JSON.parse(applied.stdout) as {
        status: string;
        prNumber: number;
        sameVendorJudgeFamilies?: string[];
      };
      expect(opened).toMatchObject({
        status: "applied",
        sameVendorJudgeFamilies: ["summarize"],
      });
      const again = await plain(["apply", ...github_]);
      expect(JSON.parse(again.stdout)).toMatchObject({
        status: "existing",
        sameVendorJudgeFamilies: ["summarize"],
      });
      const watched = await plain([
        "watch",
        ...github_,
        "--pr",
        String(opened.prNumber),
      ]);
      expect([0, 1], watched.stderr).toContain(watched.code);
      expect(JSON.parse(watched.stdout)).toMatchObject({
        status: expect.any(String),
      });
    } finally {
      await github.close();
      await stub.close();
    }
  });

  // S7 (iii): --no-same-vendor-judge after a default run, and back. The
  // switch enters the replay digest, so each switch runs the replay stage
  // again; nothing already replayed or graded is called again, and under the
  // switch the same-vendor grades in the store are named and not used.
  it("leaves stored same-vendor grades unused under --no-same-vendor-judge and asks nothing again when switching (S7 iii)", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-switch");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startRenamedCatalogStub({
      "acme/small-1": "anthropic/small-1",
    });
    const env = planEnv(root, "switch");
    const run = (strict: boolean) =>
      runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--judge",
          "claude-code",
          ...(strict ? ["--no-same-vendor-judge"] : []),
          "--candidate",
          "acme/lite-1",
          "--candidate",
          "anthropic/small-1",
          "--catalog-reference",
          planPrices,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env },
      );
    const candidateCalls = () =>
      stub.upstream
        .getRequestHeaders()
        .filter(
          ({ method, path }) =>
            method === "POST" && path === "/v1/chat/completions",
        ).length;
    const runs: Array<{
      candidates: number;
      judge: number;
      executed: string[];
      unused: string[];
      labelled: unknown[];
    }> = [];
    try {
      for (const strict of [false, true, false, true]) {
        const before = {
          candidates: candidateCalls(),
          judge: (await claudeCalls(root, "switch").catch(() => ({ gate: 0 })))
            .gate,
        };
        const result = await run(strict);
        expect([0, 1], result.stderr).toContain(result.code);
        const output = JSON.parse(result.stdout) as {
          executedStages: string[];
          familyOutcomes: Array<{ sameVendorJudge?: unknown }>;
        };
        runs.push({
          candidates: candidateCalls() - before.candidates,
          judge: (await claudeCalls(root, "switch")).gate - before.judge,
          executed: output.executedStages,
          unused: warningMessages(result.stderr, "same_vendor_grades_unused"),
          labelled: output.familyOutcomes.flatMap(({ sameVendorJudge }) =>
            sameVendorJudge === undefined ? [] : [sameVendorJudge],
          ),
        });
      }
      const [first, strict, back, strictAgain] = runs;
      expect(first!.candidates).toBeGreaterThan(0);
      expect(first!.judge).toBeGreaterThan(0);
      expect(first!.unused).toEqual([]);
      for (const later of [strict, back, strictAgain]) {
        expect(later!.executed).toContain("replay");
        expect(later!.candidates).toBe(0);
        expect(later!.judge).toBe(0);
      }
      for (const run of [strict, strictAgain]) {
        expect(run!.unused).toEqual([
          "Grades from a judge from the same vendor exist in this store for anthropic/small-1; --no-same-vendor-judge leaves them out, so no verdict rests on them. Leave out --no-same-vendor-judge to use them.",
        ]);
        expect(run!.labelled).toEqual([]);
      }
      expect(back!.unused).toEqual([]);
    } finally {
      await stub.close();
    }
  });

  // Nothing names the judge's model: it is picked at run time from what the
  // login lists and the price list prices. A model the login starts to list
  // becomes the judge on a fresh store, with no flag and no code change. The
  // new model is the newest and costs as much as the dearest listed model, so
  // this does not depend on how the ranking weighs price against recency.
  it("picks a model the Codex login newly lists as the judge from the same vendor on a fresh store", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-new-model");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stubDir = join(root, "plan-cli-stub");
    await cp(
      fileURLToPath(
        new URL("../../../fixtures/plan-cli-stub", import.meta.url),
      ),
      stubDir,
      {
        recursive: true,
      },
    );
    const listPath = join(stubDir, "captured", "codex", "models.json");
    const list = JSON.parse(await readFile(listPath, "utf8")) as {
      models: Array<{ slug: string }>;
    };
    const astra = list.models.find(({ slug }) => slug === "gpt-6-astra")!;
    list.models.push({ ...structuredClone(astra), slug: "gpt-7-nova" });
    await writeFile(listPath, JSON.stringify(list));
    const prices = JSON.parse(await readFile(planPrices, "utf8")) as {
      data: Array<{ id: string; released: number; created?: number }>;
    };
    const dearest = prices.data.find(({ id }) => id === "openai/gpt-6-astra")!;
    const newest = Math.max(...prices.data.map(({ released }) => released));
    const pricesPath = join(root, "prices-new-model.json");
    await writeFile(
      pricesPath,
      JSON.stringify({
        ...prices,
        data: [
          ...prices.data,
          {
            ...structuredClone(dearest),
            id: "openai/gpt-7-nova",
            name: "GPT-7-Nova",
            released: newest + 30 * 86_400,
          },
        ],
      }),
    );
    const stub = await startRenamedCatalogStub({
      "acme/small-1": "openai/small-1",
    });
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
          "--judge",
          "codex",
          "--candidate",
          "openai/small-1",
          "--catalog-reference",
          pricesPath,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        {
          env: {
            ...(await codexEnv(root, "new-model")),
            PATH: hermeticPath(join(stubDir, "bin"), dirname(process.execPath)),
          },
        },
      );
      expect([0, 1], result.stderr).toContain(result.code);
      const judges = new Set(
        (
          await readLedger(new FsStore(join(repo, ".rightmodeler")), "project")
        ).assessments.flatMap(({ artifactRef }) => {
          const ref = artifactRef as {
            judgeModel?: string;
            sameVendorJudge?: unknown;
          };
          return ref.judgeModel === undefined ? [] : [ref.judgeModel];
        }),
      );
      expect(judges).toEqual(new Set(["openai/gpt-7-nova"]));
      // No Codex default is set up in this CODEX_HOME, so the ranking picks.
      expect(
        warningMessages(result.stderr, "judge_default_model_unused"),
      ).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  // The model set up as the Codex default is the candidate itself: a judge
  // from the same vendor is never one of the two models compared, so the
  // ranking judges that comparison and the warning says so, once.
  it("judges with the ranking where the Codex default is the candidate, and warns once", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-default-candidate");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startRenamedCatalogStub({
      "acme/small-1": "openai/gpt-5.6-sol",
    });
    try {
      const env = await codexEnv(root, "default-candidate");
      await writeFile(
        join(env.CODEX_HOME, "config.toml"),
        'model = "gpt-5.6-sol"\n',
      );
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--judge",
          "codex",
          "--candidate",
          "openai/gpt-5.6-sol",
          "--catalog-reference",
          planPrices,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env },
      );
      expect([0, 1], result.stderr).toContain(result.code);
      const judges = new Set(
        (
          await readLedger(new FsStore(join(repo, ".rightmodeler")), "project")
        ).assessments.flatMap(({ artifactRef }) => {
          const ref = artifactRef as { judgeModel?: string };
          return ref.judgeModel === undefined ? [] : [ref.judgeModel];
        }),
      );
      expect(judges).toEqual(new Set(["openai/gpt-6-astra"]));
      expect(
        warningMessages(result.stderr, "judge_default_model_unused"),
      ).toEqual([
        "openai/gpt-5.6-sol, the model you have set up as the default for the codex-login judge, does not judge every comparison: the judge is never one of the two models compared, so where openai/gpt-5.6-sol is one of them, the judge is the top of the ranking instead. Choose the judge model with --judge-model <id>.",
      ]);
    } finally {
      await stub.close();
    }
  });

  // The report describes the evidence of the run it reports. After a run under
  // --no-same-vendor-judge and a default run on one store, the report counts
  // the grades of the evidence it shows, not every grade in the store.
  it("reports the judge disagreement and receipts of the evidence shown when --no-same-vendor-judge is switched off and on", async () => {
    const { root, repo } = await fixtureCopy("same-vendor-disagreement");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const stub = await startRenamedCatalogStub({
      "acme/small-1": "anthropic/small-1",
    });
    const run = (strict: boolean) =>
      runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--judge",
          "claude-code",
          ...(strict ? ["--no-same-vendor-judge"] : []),
          "--candidate",
          "acme/lite-1",
          "--candidate",
          "anthropic/small-1",
          "--catalog-reference",
          planPrices,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: planEnv(root, "disagreement") },
      );
    // The lines of the sections that count grades and executions.
    const sections = async () => {
      const report = await storeText(
        new FsStore(join(repo, ".rightmodeler")),
        reportKey("project", "report.md"),
      );
      const section = (heading: string) =>
        report.split(`\n## ${heading}\n\n`)[1]!.split("\n## ")[0];
      return {
        disagreement: section("Judge disagreement"),
        receipts: section("Cost and latency receipts").replace(
          /\| \d+(?:\.\d+)? ms \|/gu,
          "| <latency> |",
        ),
      };
    };
    try {
      const first = await run(true);
      expect([0, 1], first.stderr).toContain(first.code);
      const before = await sections();
      const on = await run(false);
      expect([0, 1], on.stderr).toContain(on.code);
      const afterOn = await sections();
      const off = await run(true);
      expect([0, 1], off.stderr).toContain(off.code);
      expect(await sections()).toEqual(before);
      // The default run also grades anthropic/small-1, so it counts more
      // grades than the run under the switch.
      const counted = (line: string) => Number(/\/(\d+) /u.exec(line)![1]);
      expect(counted(afterOn.disagreement)).toBeGreaterThan(
        counted(before.disagreement),
      );
    } finally {
      await stub.close();
    }
  });
});
