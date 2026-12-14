import "./test-utils/hermetic-home.js";

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  execFileAsync,
  lookupTableCases,
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

const apiKeyEnv = "RIGHTMODELER_NOT_REPLAYED_E2E_API_KEY";

// Three families of the lookup-table app: router recorded on acme/lite-1, the
// cheapest priced model, so no model is cheaper; enrich-summary cut to 40
// traced cases, too few held-out cases to clear the floor; enrich-keywords
// replayed as usual.
describe("families skipped before any replay", () => {
  it("names each with a warning, and the report shows its reason with no gate rows and a replay sample of 0", async () => {
    const { root, repo } = await lookupTableFixtureCopy("not-replayed");
    const models = join(repo, "src", "lib", "models.ts");
    await writeFile(
      models,
      (await readFile(models, "utf8")).replace(
        'router: "acme/large-1"',
        'router: "acme/lite-1"',
      ),
    );
    await execFileAsync("git", [
      "-C",
      repo,
      "commit",
      "-qam",
      "Router on lite",
    ]);
    const traces = await lookupTableCases(root, [
      "router",
      "enrich-keywords",
      "enrich-summary",
    ]);
    const file = join(traces, "lookup-table-app.jsonl");
    let summaries = 0;
    await writeFile(
      file,
      `${(await readFile(file, "utf8"))
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          const value = JSON.parse(line) as { name: string; model: string };
          if (value.name === "router") value.model = "acme/lite-1";
          if (value.name === "enrich-summary" && ++summaries > 40) return [];
          return [JSON.stringify(value)];
        })
        .join("\n")}\n`,
    );
    const policy = join(root, "policy.json");
    await writeFile(policy, JSON.stringify({ shortlistTop: 1 }));
    const stub = await startStub();
    const cli = (command: string) =>
      runCli(
        [
          command,
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--policy",
          policy,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
    try {
      const noCheaper =
        "Family router: no catalog model costs less than the recorded model acme/lite-1, so nothing is replayed for it; pass --include-newer to try newer models at any price, or name models with --candidate <id>.";
      const tooFew =
        /^Family enrich-summary: (\d+) held-out cases? of the 22 needed \(about 44 traced cases in all\); nothing is replayed for it\. Add traced cases for this family\.$/u;
      for (const command of ["estimate", "init"]) {
        const result = await cli(command);
        expect(result.code, result.stderr).toBe(command === "init" ? 1 : 0);
        expect(
          warningMessages(result.stderr, "shortlist_no_cheaper_candidates"),
          command,
        ).toEqual([noCheaper]);
        const [holdout] = warningMessages(
          result.stderr,
          "family_holdout_below_minimum",
        );
        expect(holdout, command).toMatch(tooFew);
      }

      const report = await readFile(
        join(repo, ".rightmodeler", "project", "reports", "report.md"),
        "utf8",
      );
      const gates = report.slice(
        report.indexOf("## Gates"),
        report.indexOf("## Selection"),
      );
      expect(gates).toContain("| enrich-keywords | ");
      expect(gates).not.toContain("| router | ");
      expect(gates).not.toContain("| enrich-summary | ");
      expect(report).toContain("\n- replay sample size (router): 0\n");
      expect(report).toContain("\n- replay sample size (enrich-summary): 0\n");
      expect(report).toMatch(
        /^\| enrich-summary \| not-replayed \| Add traced cases: \d+ held-out cases? of the 22 needed \(about 44 traced cases in all\)\. \|  \|$/mu,
      );
      expect(report).toContain(
        "\n| router | not-replayed | No candidate was shortlisted: see the shortlist warnings, or name models with --candidate <id>. |  |\n",
      );
    } finally {
      await stub.close();
    }
  });
});
