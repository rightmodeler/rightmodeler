import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import { shortlist, type ReplayStep } from "./shortlist.js";

// Exhaustive over a small stated domain: model acme/twin-a and a second model
// acme/twin-b that costs the same or less and is released the same day or a
// day earlier, with and without a dearer, newer beta/dear-1; inside a release
// window, so the cheaper-and-newer rounds rank them. The recorded model is
// another vendor's, so no newer-sibling slot applies.

const day = 86_400;
const since = Date.UTC(2026, 6, 17) / 1000;
const released = since + 10 * day;

function model(
  id: string,
  usdPerMillion: number,
  releasedAt: number,
): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 1_000,
    pricing: { input: usdPerMillion / 1e6, output: usdPerMillion / 1e6 },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  };
}

const step: ReplayStep = {
  stepId: "step-1",
  evidenceQuestionId: "question-1",
  currentModel: "omega/current",
  needsTools: false,
  needsStructuredOutput: false,
  observedContextTokens: 64,
  corpusSplit: "shortlist",
};

const pairs = {
  "same price, same date": { price: 1, releasedAt: released },
  "same price, older": { price: 1, releasedAt: released - day },
  "cheaper, same date": { price: 0.5, releasedAt: released },
  "cheaper, older": { price: 0.5, releasedAt: released - day },
} as const;

const expected: Record<
  string,
  { readonly alone: string[]; readonly withDearer: string[] }
> = {
  "same price, same date": {
    alone: ["acme/twin-a", "acme/twin-b"],
    withDearer: ["acme/twin-a", "acme/twin-b", "beta/dear-1"],
  },
  "same price, older": {
    alone: ["acme/twin-a", "acme/twin-b"],
    withDearer: ["acme/twin-a", "beta/dear-1", "acme/twin-b"],
  },
  "cheaper, same date": {
    alone: ["acme/twin-b", "acme/twin-a"],
    withDearer: ["acme/twin-b", "beta/dear-1", "acme/twin-a"],
  },
  "cheaper, older": {
    alone: ["acme/twin-b", "acme/twin-a"],
    withDearer: ["acme/twin-b", "acme/twin-a", "beta/dear-1"],
  },
};

describe("shortlist order of two models (exhaustive)", () => {
  for (const [name, twin] of Object.entries(pairs)) {
    for (const dearer of [false, true]) {
      const want = expected[name]!;
      it(`${name}, ${dearer ? "with" : "without"} a dearer newer model`, () => {
        const catalog = [
          model("omega/current", 5, released - 100 * day),
          model("acme/twin-a", 1, released),
          model("acme/twin-b", twin.price, twin.releasedAt),
          ...(dearer ? [model("beta/dear-1", 2, released + 5 * day)] : []),
        ];
        const [result] = shortlist([step], catalog, {
          top: 3,
          releasedWithin: { since },
        });
        expect(result!.candidates.map(({ id }) => id)).toEqual(
          dearer ? want.withDearer : want.alone,
        );
      });
    }
  }

  it("keeps two models tied on price and date next to each other whatever their ids", () => {
    for (const [first, second] of [
      ["acme/twin-a", "acme/twin-b"],
      ["acme/twin-b", "acme/twin-c"],
      ["zeta/twin-y", "acme/twin-z"],
    ]) {
      const [result] = shortlist(
        [step],
        [
          model("omega/current", 5, released - 100 * day),
          model(first!, 1, released),
          model(second!, 1, released),
          model("beta/dear-1", 2, released + 5 * day),
          model("gamma/dear-2", 3, released + 6 * day),
        ],
        { top: 3, releasedWithin: { since } },
      );
      expect(result!.candidates.map(({ id }) => id)).toEqual([
        ...[first!, second!].sort(),
        "beta/dear-1",
      ]);
    }
  });
});
