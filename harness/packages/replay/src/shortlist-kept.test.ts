import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import { shortlist, type ReplayStep } from "./shortlist.js";

// Exhaustive over a small stated domain: a cheaper model released inside the
// window, before it, or with no release date, that already has results or
// not. A model with results stays whatever the window says; any other model
// is still limited to the window.

const day = 86_400;
const since = Date.UTC(2026, 9, 20) / 1000;

const step: ReplayStep = {
  stepId: "step-1",
  evidenceQuestionId: "question-1",
  currentModel: "zeta/current",
  needsTools: false,
  needsStructuredOutput: false,
  observedContextTokens: 64,
  corpusSplit: "shortlist",
};

function model(id: string, releasedAt: number | null): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 1_000,
    pricing: { input: 1e-6, output: 1e-6 },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  };
}

describe("candidates kept past the release window for their results (exhaustive)", () => {
  for (const [when, releasedAt] of [
    ["inside the window", since + day],
    ["before the window", since - 95 * day],
    ["with no release date", null],
  ] as const) {
    for (const withResults of [false, true]) {
      it(`a model released ${when}, ${withResults ? "with" : "without"} results`, () => {
        const [result] = shortlist(
          [step],
          [
            {
              ...model("zeta/current", null),
              pricing: { input: 1, output: 1 },
            },
            model("acme/a", releasedAt),
          ],
          {
            releasedWithin: { since },
            ...(withResults ? { keepOutsideWindow: ["acme/a"] } : {}),
          },
        );
        const inside = releasedAt !== null && releasedAt >= since;
        expect(result!.candidates.map(({ id }) => id)).toEqual(
          inside || withResults ? ["acme/a"] : [],
        );
        expect(result!.droppedByReleaseWindow).toBe(
          inside || withResults ? 0 : 1,
        );
        expect(result!.keptOutsideWindow).toEqual(
          withResults && !inside ? ["acme/a"] : undefined,
        );
      });
    }
  }
});
