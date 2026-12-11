import type { ModelCatalogEntry } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import { NoNeutralJudgeError, pickJudges } from "./judge.js";
import {
  loginJudgeCells,
  type LoginJudgeCell,
} from "./test-utils/login-catalogs.js";

// S1, exhaustive over the 50 cells of test-utils/login-catalogs.ts with the
// opt-in off and on (100 cells). Off is pinned by judge-pick.golden.test.ts.
// On: never the candidate's own model, never the recorded model, empty only
// when nothing else is left, the ranking of what is left unchanged, and a
// comparison that has a judge from another vendor is never changed.

function picked(
  catalog: readonly ModelCatalogEntry[],
  options: Parameters<typeof pickJudges>[1],
): string[] | "none" {
  try {
    return pickJudges(catalog, options);
  } catch (error) {
    if (error instanceof NoNeutralJudgeError) return "none";
    throw error;
  }
}

function lastSegment(id: string): string {
  return id.split("/").at(-1)!;
}

function compared(cell: LoginJudgeCell, model: ModelCatalogEntry): boolean {
  return [cell.candidate, cell.recorded].some(
    ({ id, family }) =>
      model.family === family && lastSegment(model.id) === lastSegment(id),
  );
}

describe("pickJudges with a judge from the same vendor allowed (exhaustive, S1)", () => {
  it("keeps the two models compared out, and changes nothing that has a judge from another vendor", () => {
    let changed = 0;
    for (const cell of loginJudgeCells()) {
      const families = {
        candidateFamily: cell.candidate.family,
        referenceFamily: cell.recorded.family,
      };
      const off = picked(cell.catalog, families);
      const on = picked(cell.catalog, {
        ...families,
        sameVendor: {
          candidateModel: cell.candidate.id,
          referenceModel: cell.recorded.id,
        },
      });
      if (off !== "none") {
        expect(on, cell.name).toEqual(off);
        continue;
      }
      const left = cell.catalog.filter((model) => !compared(cell, model));
      if (left.length === 0) {
        expect(on, cell.name).toBe("none");
        continue;
      }
      changed += 1;
      // The ranking of what is left, as the judge ranking orders models of
      // a vendor that neither side comes from.
      const ranked = pickJudges(
        left.map((model) => ({ ...model, family: "elsewhere" })),
        { candidateFamily: "acme", referenceFamily: "acme" },
      );
      expect(on, cell.name).toEqual(ranked);
      for (const id of on as string[]) {
        expect(id, cell.name).not.toBe(cell.candidate.id);
        expect(id, cell.name).not.toBe(cell.recorded.id);
      }
    }
    // Every cell where a side comes from the login's vendor and the login
    // has a model besides the two compared.
    expect(changed).toBe(40);
  });

  it("treats another route's id of the same model as that model", () => {
    const [catalog] = loginJudgeCells()
      .map(({ catalog }) => catalog)
      .slice(-1);
    expect(
      pickJudges(catalog!, {
        candidateFamily: "openai",
        referenceFamily: "acme",
        sameVendor: {
          candidateModel: "gateway/openai/gpt-a",
          referenceModel: "acme/large-1",
        },
      }),
    ).not.toContain("openai/gpt-a");
  });

  it("treats a dated snapshot, a bare id and dashes for dots as the same model, on either side", () => {
    const catalog = [
      {
        id: "anthropic/claude-haiku-4.5",
        family: "anthropic",
        contextLength: 200_000,
        pricing: { input: 0.000_001, output: 0.000_005 },
        supportsTools: false,
        supportsStructuredOutput: false,
        releasedAt: 2,
      },
      {
        id: "anthropic/claude-sonnet-5",
        family: "anthropic",
        contextLength: 200_000,
        pricing: { input: 0.000_002, output: 0.000_01 },
        supportsTools: false,
        supportsStructuredOutput: false,
        releasedAt: 1,
      },
    ];
    for (const spelled of [
      "claude-haiku-4-5-20251001",
      "anthropic/Claude-Haiku-4-5",
      "gateway/anthropic/claude-haiku-4.5",
    ]) {
      for (const [candidateModel, referenceModel] of [
        [spelled, "acme/large-1"],
        ["acme/small-1", spelled],
      ] as const) {
        expect(
          pickJudges(catalog, {
            candidateFamily: candidateModel === spelled ? "anthropic" : "acme",
            referenceFamily: referenceModel === spelled ? "anthropic" : "acme",
            sameVendor: { candidateModel, referenceModel },
          }),
          `${candidateModel} vs ${referenceModel}`,
        ).toEqual(["anthropic/claude-sonnet-5"]);
      }
    }
  });
});
