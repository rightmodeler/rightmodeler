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

// A judge from the same vendor changes no evidence id and no stage digest:
// every judge rule plans every family under the ids and the shortlist digest
// of a run without it, so no store replays anything on upgrade. Planning
// only: the shortlist stage starts no CLI.

afterAll(removeTemporaryDirectories);

describe("evidence identity with a judge from the same vendor", () => {
  it("gives every family the same ids and digest whichever judge rule applies", async () => {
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
    const claude = await planned({ judgeRoute: "claude-login" });
    const strict = await planned({
      judgeRoute: "codex-login",
      noSameVendorJudge: true,
    });
    const named = await planned({ judgeModel: "zeta/judge-1" });

    expect(Object.keys(api.ids).length).toBeGreaterThan(1);
    expect(codex).toEqual(api);
    expect(claude).toEqual(api);
    expect(strict).toEqual(api);
    expect(named).toEqual(api);
  });

  it("writes the candidates' login-route counts on every family when both roles use one login, with or without the strict rule", async () => {
    const { root, repo } = await lookupTableFixtureCopy(
      "same-vendor-same-login",
    );
    const traces = await lookupTableCases(root);
    const storeRoot = join(repo, ".rightmodeler");
    const counts = async (noSameVendorJudge: boolean) => {
      await runPipeline({
        repo,
        traces,
        through: "shortlist",
        route: "codex-login",
        judgeRoute: "codex-login",
        ...(noSameVendorJudge ? { noSameVendorJudge } : {}),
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
    const strict = await counts(true);
    const allowed = await counts(false);
    expect(allowed).toEqual(strict);
    expect(allowed.length).toBeGreaterThan(1);
    for (const family of allowed) {
      expect(typeof family.extrasLeftOutByRoute, family.familyId).toBe(
        "number",
      );
      expect(typeof family.multiTurnLeftOutByRoute, family.familyId).toBe(
        "number",
      );
    }
    expect(leftOutByRoute(allowed)!.extras).toBeGreaterThan(0);
  });
});
