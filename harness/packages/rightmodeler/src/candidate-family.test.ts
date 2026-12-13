import type { ModelCatalogEntry } from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import { dropJudgeVendorCandidates, replayCandidates } from "./pipeline.js";
import { Reporter } from "./protocol.js";

// Candidate selection at the level of a family, against the real functions with
// a catalog built in the test: how the call sites of a family share candidates,
// and which models a login judge's vendor leaves out. No model is called.

type Plan = Parameters<typeof replayCandidates>[0];
type Context = Parameters<typeof dropJudgeVendorCandidates>[0];
type Needs = "text" | "json" | "tools";

const day = 86_400;
const window = { since: "2026-07-17", until: null };
const since = Date.parse(window.since) / 1000;

// Dearer models are newer, so the release-window rounds keep price order.
function model(
  id: string,
  usdPerMillion: number,
  supports: { tools?: boolean; json?: boolean } = { tools: true, json: true },
): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 128_000,
    pricing: { input: usdPerMillion / 1e6, output: usdPerMillion / 1e6 },
    supportsTools: supports.tools ?? false,
    supportsStructuredOutput: supports.json ?? false,
    releasedAt: since + Math.round(usdPerMillion * 10) * day,
  };
}

function plan(
  steps: readonly { readonly family: string; readonly needs: Needs }[],
  overrides: Partial<Plan> = {},
): Plan {
  return {
    top: 3,
    includeFreeModels: false,
    includeNewer: false,
    allowModels: [],
    denyModels: [],
    releasedSince: window.since,
    releasedUntil: null,
    namedCandidates: [],
    sampleSizes: {},
    familyPlans: [],
    steps: steps.map(({ family, needs }, index) => ({
      family,
      stepId: `step-${index + 1}`,
      evidenceQuestionId: `question-${family}`,
      currentModel: "acme/large-1",
      needsTools: needs === "tools",
      needsStructuredOutput: needs === "json",
      observedContextTokens: 64,
    })),
    cases: [],
    ...overrides,
  };
}

function candidateIds(
  shortlists: ReturnType<typeof replayCandidates>["shortlists"],
): string[][] {
  return shortlists.map(({ candidates }) => candidates.map(({ id }) => id));
}

// The three cheapest take JSON but no tools; one takes tools only; two dearer
// cheaper ones take both.
const capabilityCatalog = [
  model("acme/large-1", 10),
  model("acme/json-a", 1, { json: true }),
  model("beta/json-b", 1.5, { json: true }),
  model("gamma/json-c", 2, { json: true }),
  model("theta/tools-f", 3, { tools: true }),
  model("delta/both-d", 4),
  model("eps/both-e", 5),
];

describe("candidates of a family with several call sites (exhaustive)", () => {
  const shapes: Record<
    string,
    {
      readonly needs: readonly Needs[];
      readonly catalog: readonly ModelCatalogEntry[];
      readonly expected: Record<1 | 3, string[]>;
    }
  > = {
    "one step": {
      needs: ["json"],
      catalog: capabilityCatalog,
      expected: {
        1: ["acme/json-a"],
        3: ["acme/json-a", "beta/json-b", "gamma/json-c"],
      },
    },
    "two steps with the same needs": {
      needs: ["json", "json"],
      catalog: capabilityCatalog,
      expected: {
        1: ["acme/json-a"],
        3: ["acme/json-a", "beta/json-b", "gamma/json-c"],
      },
    },
    "JSON and tools where no model takes both": {
      needs: ["json", "tools"],
      catalog: capabilityCatalog.filter(({ id }) => !id.includes("/both-")),
      expected: { 1: [], 3: [] },
    },
  };
  for (const [name, shape] of Object.entries(shapes)) {
    for (const top of [1, 3] as const) {
      it(`${name}, shortlistTop ${top}`, () => {
        const { shortlists } = replayCandidates(
          plan(
            shape.needs.map((needs) => ({ family: "extract", needs })),
            { top },
          ),
          shape.catalog,
          undefined,
          window,
        );
        expect(candidateIds(shortlists)).toEqual(
          shape.needs.map(() => shape.expected[top]),
        );
      });
    }
  }

  it("keeps the cheaper and the newer lists of a one-step family with --include-newer", () => {
    const { shortlists } = replayCandidates(
      plan([{ family: "extract", needs: "json" }], {
        top: 1,
        includeNewer: true,
      }),
      [
        { ...model("acme/large-1", 10), releasedAt: since + day },
        ...capabilityCatalog.slice(1),
        model("zeta/newer-1", 12),
        model("zeta/newer-2", 14),
      ],
      undefined,
      window,
    );
    expect(candidateIds(shortlists)).toEqual([["acme/json-a", "zeta/newer-1"]]);
  });
});

function judgeContext(
  judge: "api" | "codex-login" | "claude-login",
  sameVendorJudge?: string,
) {
  const warnings: Array<{ code: string; message: string }> = [];
  const context = {
    reporter: new Reporter("json", {
      stdout: () => undefined,
      stderr: (text) => {
        for (const line of text.trim().split("\n")) {
          const value = JSON.parse(line) as {
            event?: string;
            code: string;
            message: string;
          };
          if (value.event === "warning") {
            warnings.push({ code: value.code, message: value.message });
          }
        }
      },
    }),
    routes: { candidates: "api", judge },
    ...(sameVendorJudge === undefined ? {} : { sameVendorJudge }),
  } as unknown as Context;
  return { context, warnings };
}

// The judge vendor's models, cheapest first, then other vendors' models.
function judgeVendorCatalog(vendor: string, count: number, others: number) {
  return [
    model("acme/large-1", 10),
    ...[1, 1.5, 2].map((price, index) =>
      index < count
        ? model(`${vendor}/v-${index + 1}`, price)
        : model(`beta/b-${index + 1}`, price),
    ),
    ...[3, 4]
      .slice(0, others)
      .map((price, index) =>
        model(`${["gamma/g-1", "delta/d-1"][index]}`, price),
      ),
  ];
}

describe("candidates with the judge on a login", () => {
  it("leaves the candidates alone with the judge on the API route", () => {
    const catalog = judgeVendorCatalog("openai", 3, 2);
    const routerPlan = plan([{ family: "router", needs: "text" }]);
    const { context, warnings } = judgeContext("api");
    const kept = dropJudgeVendorCandidates(
      context,
      routerPlan,
      catalog,
      replayCandidates(routerPlan, catalog, undefined, window).shortlists,
      catalog,
    );
    expect(candidateIds(kept)).toEqual([
      ["openai/v-1", "openai/v-2", "openai/v-3"],
    ]);
    expect(warnings).toEqual([]);
  });

  it("keeps the judge vendor's models under --allow-same-vendor-judge when the login offers another judge", () => {
    const catalog = judgeVendorCatalog("openai", 3, 2);
    const routerPlan = plan([{ family: "router", needs: "text" }]);
    const { context, warnings } = judgeContext("codex-login", "openai");
    const kept = dropJudgeVendorCandidates(
      context,
      routerPlan,
      catalog,
      replayCandidates(routerPlan, catalog, undefined, window).shortlists,
      [model("openai/judge-1", 20)],
    );
    expect(candidateIds(kept)).toEqual([
      ["openai/v-1", "openai/v-2", "openai/v-3"],
    ]);
    expect(warnings.map(({ code }) => code)).toEqual(["same_vendor_judge"]);
  });
});
