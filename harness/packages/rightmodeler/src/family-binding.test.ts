import { describe, expect, it } from "vitest";

import {
  bindFamily,
  hasRequestExtras,
  placeOnApprovedSites,
  traceStepKey,
  type BindingCase,
  type BindingSite,
  type RequestNeeds,
} from "./family-binding.js";

const TEXT: RequestNeeds = {
  tools: false,
  structuredOutput: false,
  toolChoice: false,
};
const TOOLS: RequestNeeds = { ...TEXT, tools: true };

function cases(
  split: BindingCase["split"],
  count: number,
  traceId?: (index: number) => string,
): BindingCase[] {
  return Array.from({ length: count }, (_, index) => ({
    caseId: `${split}-${index}`,
    split,
    traceId: traceId?.(index),
    stepIndex: 0,
    has: TEXT,
  }));
}

const NOTHING_UNREPLAYABLE = { tools: 0, structuredOutput: 0, toolChoice: 0 };

function bindings(
  entries: ReadonlyArray<readonly [string, readonly string[]]>,
): ReadonlyMap<string, readonly string[]> {
  return new Map(
    entries.map(([traceId, stepIds]) => [traceStepKey(traceId, 0), stepIds]),
  );
}

const unkeyed: BindingSite[] = [
  { stepId: "a", needs: TEXT },
  { stepId: "b", needs: TEXT },
];

describe("bindFamily", () => {
  it("places each case of an unkeyed family on the call site its trace matched", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: [
        ...cases("shortlist", 3, (index) => `trace-${index}`),
        ...cases("holdout", 2, (index) => `trace-${index + 3}`),
      ],
      sites: unkeyed,
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["b"]],
        ["trace-1", ["b"]],
        ["trace-2", ["a"]],
        ["trace-3", ["a"]],
        ["trace-4", ["a"]],
      ]),
    });

    expect(binding).toMatchObject({
      kind: "trace_match",
      stepIds: ["a", "b"],
      holdoutCases: 2,
      leftOut: {
        ambiguous: 0,
        unmatched: 0,
        unreplayable: 0,
        unreplayableBy: NOTHING_UNREPLAYABLE,
      },
    });
    expect([...binding.caseSteps]).toEqual([
      ["shortlist-0", "b"],
      ["shortlist-1", "b"],
      ["shortlist-2", "a"],
      ["holdout-0", "a"],
      ["holdout-1", "a"],
    ]);
  });

  it("leaves out cases matched to several call sites as ambiguous", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("holdout", 2, (index) => `trace-${index}`),
      sites: unkeyed,
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["a", "b"]],
        ["trace-1", ["b"]],
      ]),
    });

    expect([...binding.caseSteps]).toEqual([["holdout-1", "b"]]);
    expect(binding.leftOut).toEqual({
      ambiguous: 1,
      unmatched: 0,
      unreplayable: 0,
      unreplayableBy: NOTHING_UNREPLAYABLE,
    });
    expect(binding.stepIds).toEqual(["b"]);
    expect(binding.holdoutCases).toBe(1);
  });

  it("leaves out cases with no recorded match as unmatched", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: [
        ...cases("shortlist", 3, (index) => `trace-${index}`),
        ...cases("holdout", 1),
      ],
      sites: unkeyed,
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", []],
        ["trace-2", ["a"]],
      ]),
    });

    expect([...binding.caseSteps]).toEqual([["shortlist-2", "a"]]);
    expect(binding.leftOut).toEqual({
      ambiguous: 0,
      unmatched: 3,
      unreplayable: 0,
      unreplayableBy: NOTHING_UNREPLAYABLE,
    });
  });

  it("never places an unkeyed family on another family's keyed call site", () => {
    const binding = bindFamily({
      family: "support",
      cases: cases("shortlist", 2, (index) => `trace-${index}`),
      sites: [
        { stepId: "text", traceKey: "summarize", needs: TEXT },
        ...unkeyed,
      ],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["text"]],
        ["trace-1", ["a"]],
      ]),
    });

    expect(binding.kind).toBe("trace_match");
    expect([...binding.caseSteps]).toEqual([["shortlist-1", "a"]]);
    expect(binding.leftOut.ambiguous).toBe(1);
  });

  it("never places a case on a call site that another family's traces also matched", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("shortlist", 2, (index) => `trace-${index}`),
      sites: unkeyed,
      sharedStepIds: new Set(["a"]),
      bindings: bindings([
        ["trace-0", ["a"]],
        ["trace-1", ["b"]],
      ]),
    });

    expect([...binding.caseSteps]).toEqual([["shortlist-1", "b"]]);
    expect(binding.stepIds).toEqual(["b"]);
    expect(binding.leftOut.ambiguous).toBe(1);
  });

  it("leaves out cases from a call site replay cannot run", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("holdout", 2, (index) => `trace-${index}`),
      sites: [...unkeyed, { stepId: "agent", needs: TOOLS }],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["agent"]],
        ["trace-1", ["a"]],
      ]),
    });

    expect([...binding.caseSteps]).toEqual([["holdout-1", "a"]]);
    expect(binding.leftOut).toEqual({
      ambiguous: 0,
      unmatched: 0,
      unreplayable: 1,
      unreplayableBy: { ...NOTHING_UNREPLAYABLE, tools: 1 },
    });
    expect(binding.holdoutCases).toBe(1);
  });

  it("keeps the unbound distinct-step floor at two", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("shortlist", 2, (index) => `trace-${index}`),
      sites: unkeyed,
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["a"]],
        ["trace-1", ["a"]],
      ]),
    });

    expect(binding.stepIds).toEqual(["a"]);
    expect(binding.requiredDistinctSteps).toBe(2);
  });

  it("places a uniquely bound case on its own call site", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("shortlist", 4, (index) => `trace-${index}`),
      sites: [
        { stepId: "text", traceKey: "summarize", needs: TEXT },
        { stepId: "stream", traceKey: "summarize", needs: TEXT },
      ],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["stream"]],
        ["trace-1", ["stream"]],
        ["trace-2", ["stream"]],
        ["trace-3", ["text"]],
      ]),
    });

    expect(binding.kind).toBe("trace_key");
    expect([...binding.caseSteps]).toEqual([
      ["shortlist-0", "stream"],
      ["shortlist-1", "stream"],
      ["shortlist-2", "stream"],
      ["shortlist-3", "text"],
    ]);
    expect(binding.stepIds).toEqual(["text", "stream"]);
  });

  it("leaves out a case bound to a call site that needs tools", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("holdout", 2, (index) => `trace-${index}`),
      sites: [
        { stepId: "text", traceKey: "summarize", needs: TEXT },
        { stepId: "agent", traceKey: "summarize", needs: TOOLS },
      ],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["agent"]],
        ["trace-1", ["text"]],
      ]),
    });

    expect(binding.leftOut.unreplayable).toBe(1);
    expect(binding.caseSteps.has("holdout-0")).toBe(false);
    expect([...binding.caseSteps]).toEqual([["holdout-1", "text"]]);
    expect(binding.holdoutCases).toBe(1);
  });

  it("round-robins cases the trace could not tell apart over the replayable keyed sites only", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: [
        ...cases("shortlist", 3, (index) => `trace-${index}`),
        ...cases("holdout", 1),
      ],
      sites: [
        { stepId: "other", needs: TEXT },
        { stepId: "text", traceKey: "summarize", needs: TEXT },
        { stepId: "agent", traceKey: "summarize", needs: TOOLS },
        { stepId: "stream", traceKey: "summarize", needs: TEXT },
      ],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["agent", "stream", "text"]],
        ["trace-1", ["agent", "stream", "text"]],
        ["trace-2", ["agent", "stream", "text"]],
      ]),
    });

    expect([...binding.caseSteps]).toEqual([
      ["shortlist-0", "text"],
      ["shortlist-1", "stream"],
      ["shortlist-2", "text"],
      ["holdout-0", "text"],
    ]);
    expect(binding.leftOut.unreplayable).toBe(0);
  });

  it("drops a keyed call site that received no case", () => {
    const binding = bindFamily({
      family: "summarize",
      cases: cases("shortlist", 2, (index) => `trace-${index}`),
      sites: [
        { stepId: "text", traceKey: "summarize", needs: TEXT },
        { stepId: "stream", traceKey: "summarize", needs: TEXT },
      ],
      sharedStepIds: new Set(),
      bindings: bindings([
        ["trace-0", ["text"]],
        ["trace-1", ["text"]],
      ]),
    });

    expect(binding.stepIds).toEqual(["text"]);
  });

  it("requires min(2, bound sites) distinct steps", () => {
    const three: BindingSite[] = ["a", "b", "c"].map((stepId) => ({
      stepId,
      traceKey: "summarize",
      needs: TEXT,
    }));

    expect(
      bindFamily({
        family: "summarize",
        cases: cases("shortlist", 3),
        sites: three.slice(0, 1),
        sharedStepIds: new Set(),
        bindings: new Map(),
      }).requiredDistinctSteps,
    ).toBe(1);
    expect(
      bindFamily({
        family: "summarize",
        cases: cases("shortlist", 3),
        sites: three,
        sharedStepIds: new Set(),
        bindings: new Map(),
      }).requiredDistinctSteps,
    ).toBe(2);
  });
});

// Every combination of what one or two call sites need (tools, a response
// schema, a tool choice) and what a case has, for a keyed family, an unkeyed
// family and an approved run, with the case tied to each site or (keyed and
// approved) to none, on the API route and on a login route.
const NEED_KEYS = ["tools", "structuredOutput", "toolChoice"] as const;
const ALL_NEEDS: RequestNeeds[] = Array.from({ length: 8 }, (_, bits) => ({
  tools: (bits & 1) !== 0,
  structuredOutput: (bits & 2) !== 0,
  toolChoice: (bits & 4) !== 0,
}));
const SITE_SETS: RequestNeeds[][] = [
  ...ALL_NEEDS.map((needs) => [needs]),
  ...ALL_NEEDS.flatMap((first) => ALL_NEEDS.map((second) => [first, second])),
];

// A macrotask lets the vitest worker answer its own messages during a long
// synchronous loop; a resolved promise does not.
const turnEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

async function sendRuleFailures(
  route: "api" | "login",
  kind: "keyed" | "unkeyed" | "approved",
): Promise<{
  failures: string[];
  placed: number;
  leftOut: number;
  checked: number;
}> {
  const failures: string[] = [];
  let placed = 0;
  let leftOut = 0;
  let checked = 0;
  for (const siteNeeds of SITE_SETS) {
    const sites: BindingSite[] = siteNeeds.map((needs, index) => ({
      stepId: `site-${index}`,
      ...(kind === "keyed" ? { traceKey: "family" } : {}),
      needs,
    }));
    const targets: Array<number | undefined> = [
      ...sites.keys(),
      ...(kind === "unkeyed" ? [] : [undefined]),
    ];
    for (const has of ALL_NEEDS) {
      for (const target of targets) {
        checked += 1;
        if (checked % 500 === 0) await turnEventLoop();
        const label = JSON.stringify({ siteNeeds, has, target });
        const meets = (needs: RequestNeeds) =>
          NEED_KEYS.every((need) => !needs[need] || has[need]);
        const firstMissing = (needs: RequestNeeds) =>
          NEED_KEYS.find((need) => needs[need] && !has[need]);
        const extras = NEED_KEYS.some((need) => has[need]);
        if (hasRequestExtras(has) !== extras) {
          failures.push(`${label}: hasRequestExtras`);
        }
        const bindingCase: BindingCase = {
          caseId: "case",
          split: "holdout",
          traceId: target === undefined ? undefined : "trace",
          stepIndex: 0,
          has,
        };
        // The pipeline keeps a tool or JSON case off a login route before binding.
        const cases =
          route === "login" && hasRequestExtras(has) ? [] : [bindingCase];
        const result =
          kind === "approved"
            ? placeOnApprovedSites({ cases, sites })
            : bindFamily({
                family: "family",
                cases,
                sites,
                sharedStepIds: new Set(),
                bindings:
                  target === undefined
                    ? new Map()
                    : new Map([[traceStepKey("trace", 0), [`site-${target}`]]]),
              });
        const able = sites.filter(({ needs }) => meets(needs));
        const expectedSite =
          route === "login" && extras
            ? undefined
            : kind === "approved" || target === undefined
              ? able[0]?.stepId
              : meets(siteNeeds[target]!)
                ? `site-${target}`
                : undefined;
        const actualSite = result.caseSteps.get("case");
        if (actualSite !== expectedSite) {
          failures.push(
            `${label}: placed on ${actualSite}, expected ${expectedSite}`,
          );
        }
        if (actualSite !== undefined) {
          placed += 1;
          const site = sites.find(({ stepId }) => stepId === actualSite)!;
          if (!meets(site.needs)) {
            failures.push(`${label}: placed without what the site needs`);
          }
        }
        if (route === "login" && extras && actualSite !== undefined) {
          failures.push(`${label}: a tool or JSON case on a login route`);
        }
        const expectedCause =
          cases.length === 0 || expectedSite !== undefined
            ? undefined
            : firstMissing(
                siteNeeds[
                  kind === "approved" || target === undefined ? 0 : target
                ]!,
              );
        const expectedBy = { tools: 0, structuredOutput: 0, toolChoice: 0 };
        if (expectedCause !== undefined) {
          expectedBy[expectedCause] += 1;
          leftOut += 1;
        }
        if (
          result.leftOut.unreplayable !==
            (expectedCause === undefined ? 0 : 1) ||
          JSON.stringify(result.leftOut.unreplayableBy) !==
            JSON.stringify(expectedBy) ||
          result.leftOut.ambiguous + result.leftOut.unmatched !== 0
        ) {
          failures.push(`${label}: left out ${JSON.stringify(result.leftOut)}`);
        }
        if (result.holdoutCases !== (actualSite === undefined ? 0 : 1)) {
          failures.push(`${label}: holdout ${result.holdoutCases}`);
        }
      }
    }
  }
  return { failures, placed, leftOut, checked };
}

describe("the send rule (exhaustive)", () => {
  for (const route of ["api", "login"] as const) {
    for (const kind of ["keyed", "unkeyed", "approved"] as const) {
      it(`places a case only with everything its call site needs: ${kind} family, ${route} route`, async () => {
        const { failures, placed, leftOut, checked } = await sendRuleFailures(
          route,
          kind,
        );
        expect(failures.slice(0, 20)).toEqual([]);
        // Eight site needs, one or two sites, eight case needs, and each target
        // (a site, or no binding where the family takes one).
        const targets = (sites: number) => sites + (kind === "unkeyed" ? 0 : 1);
        expect(checked).toBe(8 * (8 * targets(1) + 64 * targets(2)));
        // Both outcomes occur, so the checks are not vacuous.
        expect(placed).toBeGreaterThan(0);
        expect(leftOut).toBeGreaterThan(0);
      });
    }
  }
});

describe("placeOnApprovedSites", () => {
  const TOOL_CASE: RequestNeeds = { ...TEXT, tools: true, toolChoice: true };
  const mixed = (split: BindingCase["split"], count: number): BindingCase[] =>
    Array.from({ length: count }, (_, index) => ({
      caseId: `${split}-${index}`,
      split,
      traceId: undefined,
      stepIndex: 0,
      has: index % 2 === 0 ? TOOL_CASE : TEXT,
    }));

  it("spreads text cases by index exactly as before when every site is a text site", () => {
    const placement = placeOnApprovedSites({
      cases: [...cases("shortlist", 3), ...cases("holdout", 3)],
      sites: [
        { stepId: "a", needs: TEXT },
        { stepId: "b", needs: TEXT },
      ],
    });

    expect([...placement.caseSteps]).toEqual([
      ["shortlist-0", "a"],
      ["shortlist-1", "b"],
      ["shortlist-2", "a"],
      ["holdout-0", "a"],
      ["holdout-1", "b"],
      ["holdout-2", "a"],
    ]);
    expect(placement.holdoutCases).toBe(3);
    expect(placement.leftOut.unreplayable).toBe(0);
  });

  it("puts tool cases and text cases of an approved family only on sites that can take them", () => {
    const placement = placeOnApprovedSites({
      cases: [...mixed("shortlist", 4), ...mixed("holdout", 4)],
      sites: [
        { stepId: "agent", needs: TOOLS },
        { stepId: "text", needs: TEXT },
      ],
    });

    expect([...placement.caseSteps]).toEqual([
      ["shortlist-0", "agent"],
      ["shortlist-1", "text"],
      ["shortlist-2", "agent"],
      ["shortlist-3", "text"],
      ["holdout-0", "agent"],
      ["holdout-1", "text"],
      ["holdout-2", "agent"],
      ["holdout-3", "text"],
    ]);
    expect(placement.holdoutCases).toBe(4);
    expect(placement.leftOut.unreplayable).toBe(0);
  });

  it("leaves out by name a case no approved site can take", () => {
    const placement = placeOnApprovedSites({
      cases: mixed("holdout", 4),
      sites: [{ stepId: "agent", needs: TOOLS }],
    });

    expect([...placement.caseSteps]).toEqual([
      ["holdout-0", "agent"],
      ["holdout-2", "agent"],
    ]);
    expect(placement.holdoutCases).toBe(2);
    expect(placement.leftOut).toEqual({
      ambiguous: 0,
      unmatched: 0,
      unreplayable: 2,
      unreplayableBy: { ...NOTHING_UNREPLAYABLE, tools: 2 },
    });
  });
});
