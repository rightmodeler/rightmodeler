import { describe, expect, it } from "vitest";

import type { ModelCatalogEntry } from "@rightmodeler/core";

import { pickJudges } from "./judge.js";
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

describe("judge ranking on a Claude login", () => {
  it("ranks the list by the sum of the three percentiles", () => {
    expect(pickJudges(claudeLogin, pair)[0]).toBe("anthropic/claude-opus-5");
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

describe("judge ranking (exhaustive)", () => {
  for (const sizeA of [1, 2, 3]) {
    it(`matches the sum of percentiles with ${sizeA} model(s) from vendor a`, async () => {
      const count = await forEachCatalog(sizeA, (catalog) => {
        expect(
          pickJudges(catalog, { candidateFamily: "c", referenceFamily: "r" }),
        ).toEqual(sumOrder(catalog));
      });
      expect(count).toBe(multisets(sizeA).length * 19);
    });
  }
});
