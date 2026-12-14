import type { ModelCatalogEntry } from "@rightmodeler/core";
import { pickJudges } from "@rightmodeler/kernel";
import { describe, expect, it } from "vitest";

import { shortlist, type ReplayStep } from "./index.js";

// Exhaustive over a small domain: a service-tier suffix (or none) on a
// model id, with its base model listed or not. A tier whose base is listed is
// neither a judge nor a candidate; with no base listed it is a model like any
// other, except that an id with a colon is never a judge.

const suffixes = [
  "",
  "-fast",
  "-batch",
  ":batch",
  "-highspeed",
  "-ultraspeed",
  "-ultrafast",
] as const;

function model(
  id: string,
  price: number,
  releasedAt = 100,
  contextLength = 100_000,
): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength,
    pricing: { input: price / 1e6, output: (5 * price) / 1e6 },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  };
}

const step: ReplayStep = {
  stepId: "step-1",
  evidenceQuestionId: "question-1",
  currentModel: "acme/large-1",
  needsTools: false,
  needsStructuredOutput: false,
  observedContextTokens: 64,
  corpusSplit: "shortlist",
};

describe("service tiers (exhaustive: suffix x base listed)", () => {
  for (const suffix of suffixes) {
    for (const baseListed of [true, false]) {
      const tier = `zeta/judge-1${suffix}`;
      const catalog = [
        model("acme/large-1", 10),
        // The tier costs twice its base, like a faster tier.
        model(tier, suffix === "" ? 1 : 2),
        ...(baseListed && suffix !== "" ? [model("zeta/judge-1", 1)] : []),
      ];
      const dropped = suffix !== "" && baseListed;

      it(`${suffix || "no suffix"}, base ${baseListed ? "listed" : "not listed"}: ${dropped ? "dropped" : "kept"} as a judge and a candidate`, () => {
        let judges: string[] = [];
        if (suffix !== ":batch" || dropped) {
          judges = pickJudges(catalog, {
            candidateFamily: "acme",
            referenceFamily: "acme",
          });
        }
        const candidates = shortlist([step], catalog, {
          top: 10,
        })[0]!.candidates.map(({ id }) => id);

        expect(judges.includes(tier)).toBe(!dropped && suffix !== ":batch");
        expect(candidates.includes(tier)).toBe(!dropped);
        if (dropped) expect(judges[0]).toBe("zeta/judge-1");
      });
    }
  }

  it("never lets a newer tier take its base model's judge place through the successor rule", () => {
    const catalog = [
      model("zeta/judge-1", 1, 100),
      model("zeta/judge-0", 1.2, 50),
      model("zeta/judge-1-highspeed", 2, 200),
      model("zeta/judge-0-ultraspeed", 2.4, 300),
    ];

    expect(
      pickJudges(catalog, { candidateFamily: "acme", referenceFamily: "acme" }),
    ).toEqual(["zeta/judge-1", "zeta/judge-0"]);
  });

  it("names the base model when a named candidate is a tier", () => {
    const catalog = [
      model("acme/large-1", 10),
      model("zeta/judge-1", 1),
      model("zeta/judge-1-highspeed", 2),
    ];

    const [result] = shortlist([step], catalog, {
      named: ["zeta/judge-1-highspeed"],
    });

    expect(result!.namedCandidatesLeftOut).toEqual([
      {
        modelId: "zeta/judge-1-highspeed",
        reason:
          "it is a service tier of zeta/judge-1; name zeta/judge-1 instead",
      },
    ]);
  });
});
