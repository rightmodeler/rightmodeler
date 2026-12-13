import "./test-utils/hermetic-home.js";

import { join } from "node:path";

import { FsStore } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import {
  leftOutByRoute,
  runPipeline,
  type FamilyPlan,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import { readSetupState } from "./state.js";
import {
  lookupTableCases,
  lookupTableFixtureCopy,
  readStageArtifact,
  removeTemporaryDirectories,
} from "./test-utils/e2e.js";

// S2: a run that allows a judge from the same vendor plans every family under
// other evidence question ids and another shortlist digest; without the
// option nothing changes, whichever route the judge takes. Planning only: the
// shortlist stage starts no CLI.

afterAll(removeTemporaryDirectories);

describe("evidence identity with a judge from the same vendor (S2)", () => {
  it("gives every family other ids under the option and today's ids without it", async () => {
    const { root, repo } = await lookupTableFixtureCopy("same-vendor-identity");
    const traces = await lookupTableCases(root);
    const storeRoot = join(repo, ".rightmodeler");
    const planned = async (options: Partial<PipelineOptions>) => {
      await runPipeline({
        repo,
        traces,
        through: "shortlist",
        baseUrl: "http://127.0.0.1:9/v1",
        reporter: new Reporter("json", {
          stdout: () => undefined,
          stderr: () => undefined,
        }),
        ...options,
      });
      const { steps } = (await readStageArtifact(storeRoot, "shortlist")) as {
        steps: Array<{ family: string; evidenceQuestionId: string }>;
      };
      const state = await readSetupState(new FsStore(storeRoot), "project");
      return {
        ids: Object.fromEntries(
          steps.map(({ family, evidenceQuestionId }) => [
            family,
            evidenceQuestionId,
          ]),
        ),
        digest: state.stages.shortlist!.inputDigest,
      };
    };
    const api = await planned({});
    const codex = await planned({ judgeRoute: "codex-login" });
    const optIn = await planned({
      judgeRoute: "codex-login",
      allowSameVendorJudge: true,
    });
    const claudeOptIn = await planned({
      judgeRoute: "claude-login",
      allowSameVendorJudge: true,
    });
    const back = await planned({});

    expect(Object.keys(api.ids).length).toBeGreaterThan(1);
    expect(codex).toEqual(api);
    expect(back).toEqual(api);
    expect(optIn.digest).not.toBe(api.digest);
    for (const [family, id] of Object.entries(api.ids)) {
      expect(optIn.ids[family], family).toBeDefined();
      expect(optIn.ids[family], family).not.toBe(id);
    }
    // The ids name the opt-in, not the login.
    expect(claudeOptIn).toEqual(optIn);
    // The option is ignored where it does not apply (the CLI refuses it).
    expect(await planned({ allowSameVendorJudge: true })).toEqual(api);
  });

  it("writes the candidates' login-route counts on every family when both roles use one login under the option, as without it", async () => {
    const { root, repo } = await lookupTableFixtureCopy(
      "same-vendor-same-login",
    );
    const traces = await lookupTableCases(root);
    const storeRoot = join(repo, ".rightmodeler");
    const counts = async (allowSameVendorJudge: boolean) => {
      await runPipeline({
        repo,
        traces,
        through: "shortlist",
        route: "codex-login",
        judgeRoute: "codex-login",
        ...(allowSameVendorJudge ? { allowSameVendorJudge } : {}),
        reporter: new Reporter("json", {
          stdout: () => undefined,
          stderr: () => undefined,
        }),
      });
      const { familyPlans } = (await readStageArtifact(
        storeRoot,
        "shortlist",
      )) as { familyPlans: FamilyPlan[] };
      return familyPlans.map(
        ({ familyId, extrasLeftOutByRoute, multiTurnLeftOutByRoute }) => ({
          familyId,
          extrasLeftOutByRoute,
          multiTurnLeftOutByRoute,
        }),
      );
    };
    const off = await counts(false);
    const on = await counts(true);
    expect(on).toEqual(off);
    expect(on.length).toBeGreaterThan(1);
    for (const family of on) {
      expect(typeof family.extrasLeftOutByRoute, family.familyId).toBe(
        "number",
      );
      expect(typeof family.multiTurnLeftOutByRoute, family.familyId).toBe(
        "number",
      );
    }
    expect(leftOutByRoute(on)!.extras).toBeGreaterThan(0);
  });
});
