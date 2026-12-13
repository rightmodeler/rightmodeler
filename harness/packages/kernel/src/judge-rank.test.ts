import { describe, expect, it } from "vitest";

import { blendedPrice, type ModelCatalogEntry } from "@rightmodeler/core";

import { JudgeModelExcludedError, pickJudges } from "./judge.js";
import { sumOrder } from "./test-utils/judge-order.js";

const DAY = 86_400;
const date = (iso: string) => Date.parse(iso) / 1000;

function model(
  id: string,
  perMillion: readonly [number, number],
  releasedAt: number | null,
  contextLength = 1_000_000,
): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength,
    pricing: { input: perMillion[0] / 1e6, output: perMillion[1] / 1e6 },
    supportsTools: false,
    supportsStructuredOutput: false,
    releasedAt,
  };
}

// The Claude login's list as rightmodeler read it on 2026-12-13.
const claudeLogin = [
  model("anthropic/claude-opus-5.5", [4, 20], date("2026-09-22")),
  model("anthropic/claude-sonnet-5", [2, 10], date("2026-06-29")),
  model("anthropic/claude-haiku-4.5", [1, 5], date("2025-10-15"), 200_000),
  model("anthropic/claude-opus-5", [5, 25], date("2026-07-24")),
  model("anthropic/claude-opus-4.8", [5, 25], date("2026-05-28")),
  model("anthropic/claude-opus-4.7", [5, 25], date("2026-04-16")),
  model("anthropic/claude-opus-4.6", [5, 25], date("2026-02-05")),
  model("anthropic/claude-sonnet-4.6", [3, 15], date("2026-02-17")),
];

const pair = { candidateFamily: "openai", referenceFamily: "google" };

const newer = date("2026-11-01");
const opus55 = claudeLogin[0]!;
const withModel = (added: ModelCatalogEntry) => [...claudeLogin, added];

describe("judge ranking on a Claude login", () => {
  it("picks Claude Opus 5.5, though it costs less than Claude Opus 5", () => {
    expect(sumOrder(claudeLogin)[0]).toBe("anthropic/claude-opus-5");
    expect(pickJudges(claudeLogin, pair)[0]).toBe("anthropic/claude-opus-5.5");
  });

  it("picks a newer flagship that costs 20% less", () => {
    const added = model("anthropic/x-flagship", [3.2, 16], newer);
    expect(pickJudges(withModel(added), pair)[0]).toBe(added.id);
  });

  it("keeps a newer model at half the price below the flagship", () => {
    const added = model("anthropic/x-mid", [2, 10], newer);
    expect(pickJudges(withModel(added), pair)[0]).toBe(opus55.id);
  });

  it("does not let a newer model with less context take the place", () => {
    const added = model("anthropic/x-short", [4, 20], newer, 200_000);
    expect(pickJudges(withModel(added), pair)[0]).toBe(opus55.id);
  });

  it("never picks a newer small model at 10% of the price", () => {
    const added = model("anthropic/x-small", [0.4, 2], newer);
    expect(pickJudges(withModel(added), pair)[0]).toBe(opus55.id);
  });

  it("never picks a model with no release date", () => {
    const added = model("anthropic/x-undated", [4, 20], null);
    expect(pickJudges(withModel(added), pair)[0]).toBe(opus55.id);
  });

  it("does not let another vendor's newer model take a place", () => {
    const added = model("acme/x-flagship", [3.2, 16], newer);
    const order = pickJudges(withModel(added), pair);
    expect(order[0]).toBe(opus55.id);
    // It moves up only by the places a successor left behind.
    expect(order.indexOf(added.id)).toBeLessThanOrEqual(
      sumOrder(withModel(added)).indexOf(added.id),
    );
  });
});

// Exhaustive domain: vendor a has one to three models and vendor b none or
// one; each model is one of 18 shapes (input price 10, 8 or 5 per million
// with output five times that, release day 10, 20 or 30, context 100,000 or
// 200,000). Vendor a's models are taken as multisets of shapes.
const shapes = [10, 8, 5].flatMap((price) =>
  [10, 20, 30].flatMap((day) =>
    [100_000, 200_000].map((context) => ({ price, day, context })),
  ),
);

function multisets(size: number, from = 0): number[][] {
  if (size === 0) return [[]];
  const out: number[][] = [];
  for (let index = from; index < shapes.length; index += 1) {
    for (const rest of multisets(size - 1, index)) out.push([index, ...rest]);
  }
  return out;
}

function catalogOf(
  vendorA: readonly number[],
  vendorB: number | undefined,
): ModelCatalogEntry[] {
  const build = (vendor: string, shape: number, index: number) => {
    const { price, day, context } = shapes[shape]!;
    return model(`${vendor}/m${index}`, [price, price * 5], day * DAY, context);
  };
  return [
    ...vendorA.map((shape, index) => build("a", shape, index)),
    ...(vendorB === undefined ? [] : [build("b", vendorB, 0)]),
  ];
}

async function forEachCatalog(
  sizeA: number,
  check: (catalog: ModelCatalogEntry[]) => void,
): Promise<number> {
  let count = 0;
  for (const vendorA of multisets(sizeA)) {
    for (const vendorB of [undefined, ...shapes.keys()]) {
      check(catalogOf(vendorA, vendorB));
      count += 1;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return count;
}

// Whether `next` may take the place of `model` under the rule: same vendor,
// newer, at least 60% of its price, at least its context.
function succeeds(next: ModelCatalogEntry, model: ModelCatalogEntry): boolean {
  return (
    next.family === model.family &&
    (next.releasedAt ?? 0) > (model.releasedAt ?? 0) &&
    blendedPrice(next)! >= 0.6 * blendedPrice(model)! &&
    next.contextLength >= model.contextLength
  );
}

function checkRule(catalog: readonly ModelCatalogEntry[]): void {
  const today = sumOrder(catalog);
  const order = pickJudges(catalog, {
    candidateFamily: "c",
    referenceFamily: "r",
  });
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  expect([...order].sort()).toEqual([...today].sort());
  if (new Set(catalog.map((entry) => blendedPrice(entry))).size === 1) {
    expect(order).toEqual(today);
  }
  // A model falls below one it was above only when it was itself displaced by
  // a successor, or when the model now above it is the successor of a model
  // ranked at or above it.
  for (const [upper, above] of today.entries()) {
    for (const below of today.slice(upper + 1)) {
      if (order.indexOf(below) > order.indexOf(above)) continue;
      const lower = byId.get(below)!;
      const displaced = catalog.some((entry) =>
        succeeds(entry, byId.get(above)!),
      );
      const tookPlace = today
        .slice(0, upper + 1)
        .some((id) => succeeds(lower, byId.get(id)!));
      expect(displaced || tookPlace).toBe(true);
    }
  }
  const [pick, todayPick] = [byId.get(order[0]!)!, byId.get(today[0]!)!];
  expect(pick.family).toBe(todayPick.family);
  expect(pick.id === todayPick.id || succeeds(pick, todayPick)).toBe(true);
}

describe("judge ranking (exhaustive)", () => {
  for (const sizeA of [1, 2, 3]) {
    it(`reorders the sum of percentiles only by the successor rule, with ${sizeA} model(s) from vendor a`, async () => {
      const count = await forEachCatalog(sizeA, checkRule);
      expect(count).toBe(multisets(sizeA).length * 19);
    });
  }
});

describe("a judge model the caller named or the login's default", () => {
  const sol = "anthropic/claude-sonnet-5";

  it("judges alone when named and every rule allows it", () => {
    expect(
      pickJudges(claudeLogin, {
        ...pair,
        judgeModel: { id: sol, named: true },
      }),
    ).toEqual([sol]);
  });

  it("goes first, with the ranking after it, when it is the login's default", () => {
    const order = pickJudges(claudeLogin, {
      ...pair,
      judgeModel: { id: sol, named: false },
    });
    expect(order[0]).toBe(sol);
    expect(order.slice(1)).toEqual(
      pickJudges(claudeLogin, pair).filter((id) => id !== sol),
    );
  });

  it("refuses a named model from the candidate's vendor, naming the model and the rule", () => {
    expect(() =>
      pickJudges(claudeLogin, {
        candidateFamily: "anthropic",
        referenceFamily: "google",
        judgeModel: { id: sol, named: true },
      }),
    ).toThrow(
      new JudgeModelExcludedError(
        "The judge model anthropic/claude-sonnet-5 cannot grade a candidate from anthropic against a recorded model from google: it comes from anthropic, and the judge must come from another vendor than the candidate and the recorded model.",
      ),
    );
  });

  it("refuses a named model that is one of the two models compared", () => {
    const options = {
      candidateFamily: "anthropic",
      referenceFamily: "anthropic",
      sameVendor: {
        candidateModel: "anthropic/claude-sonnet-5",
        referenceModel: "claude-opus-5",
      },
    };
    expect(() =>
      pickJudges(claudeLogin, {
        ...options,
        judgeModel: { id: sol, named: true },
      }),
    ).toThrow(/it is the candidate's own model, and the judge is never one/u);
    expect(() =>
      pickJudges(claudeLogin, {
        ...options,
        judgeModel: { id: "anthropic/claude-opus-5", named: true },
      }),
    ).toThrow(/it is the recorded model, and the judge is never one/u);
    // The login's default in that place leaves the ranking as it is.
    expect(
      pickJudges(claudeLogin, {
        ...options,
        judgeModel: { id: sol, named: false },
      }),
    ).toEqual(pickJudges(claudeLogin, options));
  });
});
