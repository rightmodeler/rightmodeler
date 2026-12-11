import "./test-utils/hermetic-home.js";

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, readLedger } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import { hermeticPath } from "./test-utils/fake-cli.js";
import {
  fixtureCopy,
  markDivergentAnswers,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  runCli,
  secret,
  startRenamedCatalogStub,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

// The built CLI with a judge on a faked login that may grade its own vendor
// (--allow-same-vendor-judge). The candidates replay on the stub provider.

const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const planPath = hermeticPath(fakeBin, dirname(process.execPath));
const apiKeyEnv = "RIGHTMODELER_SAME_VENDOR_E2E_KEY";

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
    try {
      const result = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--judge",
          "claude-code",
          "--allow-same-vendor-judge",
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "anthropic/max-1",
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
  }, 180_000);
});
