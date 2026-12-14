import { readFileSync } from "node:fs";

import { blendedPrice, canonicalModelName } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import { shortlist, type ReplayStep } from "./shortlist.js";

// The recorded model's own newer, cheaper successor gets a candidate slot.
// Checked on a saved copy of a real gateway model list (language models only,
// trimmed to the fields the shortlist reads), for every model on it that has
// such a successor, and on a small stated domain.

interface ListedModel {
  id: string;
  released?: number;
  context_window?: number;
  pricing?: { input: string; output: string } | null;
  tags?: string[];
}

const listed = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../fixtures/catalogs/ai-gateway-models-2026-12.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { data: ListedModel[] }
).data;

const realList: ModelCatalogEntry[] = listed.map((model) => ({
  id: model.id,
  family: model.id.split("/")[0]!,
  contextLength: model.context_window ?? 0,
  pricing:
    model.pricing === undefined || model.pricing === null
      ? null
      : {
          input: Number(model.pricing.input),
          output: Number(model.pricing.output),
        },
  supportsTools: model.tags?.includes("tool-use") ?? false,
  supportsStructuredOutput: model.tags?.includes("structured-output") ?? false,
  releasedAt: model.released ?? null,
}));

const day = 86_400;
const since = Date.parse("2026-09-14") / 1000;

function step(currentModel: string): ReplayStep {
  return {
    stepId: "step-1",
    evidenceQuestionId: "question-1",
    currentModel,
    needsTools: false,
    needsStructuredOutput: false,
    observedContextTokens: 64,
    corpusSplit: "shortlist",
  };
}

// The successor read from the list's own data: same vendor, released after
// the recorded model and inside the window, cheaper, reading at least as much
// context, not the recorded model under another name; the dearest of those.
function successorOf(
  catalog: readonly ModelCatalogEntry[],
  recorded: ModelCatalogEntry,
  candidates: readonly string[],
): string | undefined {
  return catalog
    .filter(
      (model) =>
        candidates.includes(model.id) &&
        model.family === recorded.family &&
        typeof model.releasedAt === "number" &&
        typeof recorded.releasedAt === "number" &&
        model.releasedAt > recorded.releasedAt &&
        model.contextLength >= recorded.contextLength &&
        canonicalModelName(model.id) !== canonicalModelName(recorded.id),
    )
    .sort(
      (left, right) =>
        blendedPrice(right)! - blendedPrice(left)! ||
        right.releasedAt! - left.releasedAt!,
    )[0]?.id;
}

describe("the recorded model's newer sibling", () => {
  it("is among the three candidates for every recorded model on the saved gateway list that has one", () => {
    let withSuccessor = 0;
    const misses: string[] = [];
    for (const recorded of realList) {
      if (
        recorded.pricing === null ||
        blendedPrice(recorded) === 0 ||
        typeof recorded.releasedAt !== "number"
      ) {
        continue;
      }
      // Every model the shortlist would rank, without the top cut.
      const [all] = shortlist([step(recorded.id)], realList, {
        top: 1_000,
        releasedWithin: { since },
      });
      const successor = successorOf(
        realList,
        recorded,
        all!.candidates.map(({ id }) => id),
      );
      if (successor === undefined) continue;
      withSuccessor += 1;
      const [three] = shortlist([step(recorded.id)], realList, {
        top: 3,
        releasedWithin: { since },
      });
      const ids = three!.candidates.map(({ id }) => id);
      if (ids[0] !== successor)
        misses.push(`${recorded.id}: ${ids.join(", ")}`);
    }
    expect(withSuccessor).toBeGreaterThan(100);
    expect(misses).toEqual([]);
  });

  it("gives Claude Opus 5 the slot to Claude Opus 5.5, and Claude Sonnet 4.5 to Claude Sonnet 5.5", () => {
    for (const [recorded, successor] of [
      ["anthropic/claude-opus-5", "anthropic/claude-opus-5.5"],
      ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-5.5"],
    ]) {
      const [three] = shortlist([step(recorded!)], realList, {
        top: 3,
        releasedWithin: { since },
      });
      expect(three!.candidates.map(({ id }) => id)).toContain(successor);
      expect(three!.candidates).toHaveLength(3);
    }
  });

  // Exhaustive over a stated domain: a same-vendor model that is newer or
  // not, reads the same, less or more context, and is or is not the recorded
  // model under another name, beside three cheaper models of another vendor.
  it("takes the slot only when it is newer, reads at least as much context and is another model", () => {
    for (const newer of [false, true]) {
      for (const context of [500, 1_000, 2_000]) {
        for (const id of ["acme/large-2", "acme/large-1-20261001"]) {
          const catalog: ModelCatalogEntry[] = [
            entry("acme/large-1", 10, since + 10 * day, 1_000),
            entry(id, 8, since + (newer ? 20 : 5) * day, context),
            entry("beta/a", 1, since + 30 * day, 1_000),
            entry("beta/b", 2, since + 31 * day, 1_000),
            entry("beta/c", 3, since + 32 * day, 1_000),
          ];
          const [three] = shortlist([step("acme/large-1")], catalog, {
            top: 3,
            releasedWithin: { since },
          });
          const takes = newer && context >= 1_000 && id === "acme/large-2";
          expect(
            three!.candidates.map(({ id: listedId }) => listedId),
            JSON.stringify({ newer, context, id }),
          ).toEqual(
            takes ? [id, "beta/a", "beta/b"] : ["beta/a", "beta/b", "beta/c"],
          );
          expect(three!.newerSibling).toBe(takes ? id : undefined);
        }
      }
    }
  });

  // --exclude-model reaches the shortlist as a denied model.
  it("never gives the slot to a model left out", () => {
    const catalog: ModelCatalogEntry[] = [
      entry("acme/large-1", 10, since + 10 * day, 1_000),
      entry("acme/large-2", 8, since + 20 * day, 1_000),
      entry("beta/a", 1, since + 30 * day, 1_000),
      entry("beta/b", 2, since + 31 * day, 1_000),
      entry("beta/c", 3, since + 32 * day, 1_000),
    ];
    const [three] = shortlist([step("acme/large-1")], catalog, {
      top: 3,
      releasedWithin: { since },
      deny: ["acme/large-2"],
    });
    expect(three!.candidates.map(({ id }) => id)).toEqual([
      "beta/a",
      "beta/b",
      "beta/c",
    ]);
    expect(three!.newerSibling).toBeUndefined();
  });
});

function entry(
  id: string,
  usdPerMillion: number,
  releasedAt: number,
  contextLength: number,
): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength,
    pricing: { input: usdPerMillion / 1e6, output: usdPerMillion / 1e6 },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  };
}
