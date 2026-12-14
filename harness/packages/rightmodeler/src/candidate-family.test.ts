import { minimumTrialsForFloor } from "@rightmodeler/kernel";
import type { ModelCatalogEntry } from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import {
  cutForHoldout,
  dropJudgeVendorCandidates,
  replayCandidates,
  selectReplayCandidates,
} from "./pipeline.js";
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
    "JSON and tools where the three cheapest take JSON only": {
      needs: ["json", "tools"],
      catalog: capabilityCatalog,
      expected: {
        1: ["delta/both-d"],
        3: ["delta/both-d", "eps/both-e"],
      },
    },
    "tools and text": {
      needs: ["tools", "text"],
      catalog: capabilityCatalog,
      expected: {
        1: ["theta/tools-f"],
        3: ["theta/tools-f", "delta/both-d", "eps/both-e"],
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

  it("ranks a family's candidates whatever the release dates of models that serve one call site only", () => {
    for (const offset of [-30, 0, 1, 30]) {
      const catalog = capabilityCatalog.map((entry) =>
        entry.id.includes("/json-")
          ? { ...entry, releasedAt: since + (40 + offset) * day }
          : entry,
      );
      const { shortlists } = replayCandidates(
        plan([
          { family: "extract", needs: "json" },
          { family: "extract", needs: "tools" },
        ]),
        catalog,
        undefined,
        window,
      );
      expect(candidateIds(shortlists), `offset ${offset}`).toEqual([
        ["delta/both-d", "eps/both-e"],
        ["delta/both-d", "eps/both-e"],
      ]);
    }
  });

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
  noSameVendorJudge?: boolean,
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
    release: { effective: { qualityFloor: 0.85 } },
    ...(sameVendorJudge === undefined ? {} : { sameVendorJudge }),
    ...(noSameVendorJudge === true ? { noSameVendorJudge } : {}),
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

  it("keeps the judge vendor's models by default when the login offers another judge", () => {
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

describe("candidates a family's held-out cases can carry (exhaustive)", () => {
  // The largest number of candidates whose corrected bound the held-out cases
  // can clear at the 0.85 floor when every one of them passes.
  const supported: Record<number, number> = {
    21: 1,
    22: 1,
    28: 1,
    29: 2,
    32: 2,
    33: 3,
    40: 3,
  };

  it("matches the kernel's minimum held-out cases at 0.85", () => {
    expect(
      [1, 2, 3].map((count) => minimumTrialsForFloor(0.85, count)),
    ).toEqual([22, 29, 33]);
  });

  for (const [holdoutCases, most] of Object.entries(supported)) {
    it(`${holdoutCases} held-out cases`, () => {
      for (const size of [1, 2, 3]) {
        const catalog = judgeVendorCatalog("beta", 0, 0).slice(0, size + 1);
        const routerPlan = plan([{ family: "router", needs: "text" }], {
          familyPlans: [
            {
              familyId: "router",
              evidenceQuestionId: "question-router",
              cases: 2 * Number(holdoutCases),
              holdoutCases: Number(holdoutCases),
              minimumHoldoutCases: 22,
              stepIds: ["step-1"],
            },
          ],
        });
        const { context, warnings } = judgeContext("api");
        const listed = candidateIds(
          replayCandidates(routerPlan, catalog, undefined, window).shortlists,
        )[0]!;
        expect(listed).toHaveLength(size);
        const kept = Math.min(size, most);
        expect(
          candidateIds(
            cutForHoldout(
              context,
              routerPlan,
              replayCandidates(routerPlan, catalog, undefined, window)
                .shortlists,
            ),
          ),
          `${size} shortlisted`,
        ).toEqual([listed.slice(0, kept)]);
        expect(warnings, `${size} shortlisted`).toEqual(
          kept === size
            ? []
            : [
                {
                  code: "shortlist_cut_for_holdout",
                  message: `Family router: its ${holdoutCases} held-out cases can clear the 0.85 quality floor for at most ${kept} ${kept === 1 ? "candidate" : "candidates"}, so ${listed.slice(kept).join(", ")} ${size - kept === 1 ? "is" : "are"} left out. Add cases, or name at most ${kept} ${kept === 1 ? "model" : "models"} with --candidate.`,
                },
              ],
        );
      }
    });
  }
});

describe("candidates with the judge on a login, refilled (exhaustive)", () => {
  // The judge vendor's models among the three cheapest {0, 1, 2, 3} x other
  // vendors' cheaper models after them {0, 2} x judge route x the rule: under
  // --no-same-vendor-judge they are always left out; by default only when the
  // login offers no other judge, and kept when it does.
  const vendors = { "codex-login": "openai", "claude-login": "anthropic" };
  const cells = [
    { judge: "api", rule: "default", otherJudge: true },
    { judge: "codex-login", rule: "strict", otherJudge: true },
    { judge: "claude-login", rule: "strict", otherJudge: true },
    { judge: "codex-login", rule: "default", otherJudge: false },
    { judge: "claude-login", rule: "default", otherJudge: false },
    { judge: "codex-login", rule: "default", otherJudge: true },
    { judge: "claude-login", rule: "default", otherJudge: true },
  ] as const;
  for (const { judge, rule, otherJudge } of cells) {
    const strict = rule === "strict";
    const sameVendor = judge !== "api" && !strict;
    // Whether the judge leaves the vendor's candidates out.
    const leaves = judge !== "api" && (strict || !otherJudge);
    for (const count of [0, 1, 2, 3]) {
      it(`judge ${judge}${strict ? " under --no-same-vendor-judge" : judge === "api" ? "" : ` by default with ${otherJudge ? "another" : "no other"} judge`}, ${count} of the three cheapest from the login's vendor`, () => {
        for (const others of [0, 2]) {
          const vendor = judge === "api" ? "openai" : vendors[judge];
          const catalog = judgeVendorCatalog(vendor, count, others);
          const routerPlan = plan([{ family: "router", needs: "text" }]);
          const { context, warnings } = judgeContext(
            judge,
            sameVendor ? vendor : undefined,
            strict,
          );
          // A login whose only model is a judge of the candidate's own
          // vendor, or none at all.
          const judgeCatalog = otherJudge
            ? [model(`${vendor}/judge-1`, 20)]
            : [];
          let ids: string[] = [];
          let code: unknown;
          try {
            const selection = selectReplayCandidates(
              context,
              routerPlan,
              catalog,
              undefined,
              window,
              judgeCatalog,
            );
            ids = candidateIds(
              dropJudgeVendorCandidates(
                context,
                routerPlan,
                catalog,
                selection.shortlists,
                judgeCatalog,
                selection.judgeVendorShortlists,
              ),
            )[0]!;
          } catch (error) {
            code = (error as { code?: unknown }).code;
          }
          const ranked = catalog.slice(1).map(({ id }) => id);
          const judgeVendorIds = ranked.filter((id) =>
            id.startsWith(`${vendor}/`),
          );
          const expected = leaves
            ? ranked.filter((id) => !id.startsWith(`${vendor}/`)).slice(0, 3)
            : ranked.slice(0, 3);
          const cell = `${others} other cheaper models`;
          expect(ids, cell).toEqual(expected.length === 0 ? [] : expected);
          expect(code, cell).toBe(
            expected.length === 0 ? "no_neutral_judge" : undefined,
          );
          expect(
            warnings.map(({ code }) => code),
            cell,
          ).toEqual(
            count === 0 || judge === "api"
              ? []
              : leaves
                ? ["judge_vendor_candidates_dropped"]
                : ["same_vendor_judge"],
          );
          if (leaves && count > 0) {
            expect(warnings[0]!.message, cell).toMatch(
              `Candidates ${judgeVendorIds.join(", ")} were left out: the judge is ${judge} (${vendor}), and ${strict ? "--no-same-vendor-judge keeps it from grading its own vendor" : "a judge from the same vendor is never one of the two models compared, and the login offers no other model"}. To keep them, `,
            );
          }
        }
      });
    }
  }
});

describe("the recorded model's newer sibling at the family level", () => {
  it("gives it the first slot and names it in a warning with the flag that changes it", () => {
    const catalog = [
      model("acme/large-1", 10),
      { ...model("acme/large-2", 8), releasedAt: since + 120 * day },
      ...judgeVendorCatalog("beta", 0, 0).slice(1),
    ];
    const routerPlan = plan([
      { family: "router", needs: "text" },
      { family: "router", needs: "text" },
    ]);
    const { context, warnings } = judgeContext("api");
    const selection = selectReplayCandidates(
      context,
      routerPlan,
      catalog,
      undefined,
      window,
      catalog,
    );
    expect(candidateIds(selection.shortlists)).toEqual([
      ["acme/large-2", "beta/b-1", "beta/b-2"],
      ["acme/large-2", "beta/b-1", "beta/b-2"],
    ]);
    expect(warnings).toEqual([
      {
        code: "shortlist_newer_sibling",
        message:
          "Family router: acme/large-2, newer and cheaper than the recorded model acme/large-1 and from its vendor, takes the first candidate slot ahead of cheaper models; name the models to try with --candidate to choose otherwise.",
      },
    ]);
  });
});
