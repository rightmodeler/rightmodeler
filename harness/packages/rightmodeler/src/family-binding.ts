import { MIN_DISTINCT_STEPS } from "@rightmodeler/kernel";

// What a request carries besides its messages: what a call site needs, and what
// a recorded case has.
export interface RequestNeeds {
  readonly tools: boolean;
  readonly structuredOutput: boolean;
  readonly toolChoice: boolean;
}

type RequestNeed = keyof RequestNeeds;

const REQUEST_NEEDS = ["tools", "structuredOutput", "toolChoice"] as const;

export interface BindingCase {
  readonly caseId: string;
  readonly split: "shortlist" | "holdout";
  readonly traceId: string | undefined;
  readonly stepIndex: number;
  readonly has: RequestNeeds;
}

export interface BindingSite {
  readonly stepId: string;
  readonly traceKey?: string;
  readonly needs: RequestNeeds;
}

export type LeftOutByNeed = Readonly<Record<RequestNeed, number>>;

export interface FamilyBinding {
  readonly kind: "trace_key" | "trace_match";
  readonly stepIds: readonly string[];
  readonly caseSteps: ReadonlyMap<string, string>;
  readonly holdoutCases: number;
  readonly leftOut: {
    readonly ambiguous: number;
    readonly unmatched: number;
    readonly unreplayable: number;
    readonly unreplayableBy: LeftOutByNeed;
  };
  readonly requiredDistinctSteps: number;
}

export function traceStepKey(traceId: string, stepIndex: number): string {
  return `${traceId}\0${stepIndex}`;
}

// The first thing a call site needs that the case does not carry; a case is
// sent only with everything its call site needs.
export function missingNeed(
  needs: RequestNeeds,
  has: RequestNeeds,
): RequestNeed | undefined {
  return REQUEST_NEEDS.find((need) => needs[need] && !has[need]);
}

// A login route for the candidates sends neither tools nor a response schema.
export function hasRequestExtras(has: RequestNeeds): boolean {
  return REQUEST_NEEDS.some((need) => has[need]);
}

const SPLITS = ["shortlist", "holdout"] as const;

function boundStepIds(
  bindingCase: BindingCase,
  bindings: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
  return bindingCase.traceId === undefined
    ? undefined
    : bindings.get(traceStepKey(bindingCase.traceId, bindingCase.stepIndex));
}

function placedHoldoutCases(
  cases: readonly BindingCase[],
  caseSteps: ReadonlyMap<string, string>,
): number {
  return cases.filter(
    ({ caseId, split }) => split === "holdout" && caseSteps.has(caseId),
  ).length;
}

function unreplayableCounter(): {
  readonly count: (need: RequestNeed | undefined) => void;
  readonly total: () => number;
  readonly byNeed: () => LeftOutByNeed;
} {
  let total = 0;
  const byNeed = { tools: 0, structuredOutput: 0, toolChoice: 0 };
  return {
    count: (need) => {
      total += 1;
      if (need !== undefined) byNeed[need] += 1;
    },
    total: () => total,
    byNeed: () => ({ ...byNeed }),
  };
}

export function bindFamily(input: {
  readonly family: string;
  readonly cases: readonly BindingCase[];
  readonly sites: readonly BindingSite[];
  readonly sharedStepIds: ReadonlySet<string>;
  readonly bindings: ReadonlyMap<string, readonly string[]>;
}): FamilyBinding {
  const keyed = input.sites.filter(({ traceKey }) => traceKey === input.family);
  const caseSteps = new Map<string, string>();
  const unreplayable = unreplayableCounter();

  if (keyed.length === 0) {
    let ambiguous = 0;
    let unmatched = 0;
    for (const bindingCase of input.cases) {
      const bound = boundStepIds(bindingCase, input.bindings) ?? [];
      if (bound.length === 0) {
        unmatched += 1;
        continue;
      }
      const site = input.sites.find(({ stepId }) => stepId === bound[0]);
      const missing =
        site === undefined
          ? undefined
          : missingNeed(site.needs, bindingCase.has);
      if (
        bound.length > 1 ||
        site?.traceKey !== undefined ||
        input.sharedStepIds.has(bound[0]!)
      ) {
        ambiguous += 1;
      } else if (site !== undefined && missing === undefined) {
        caseSteps.set(bindingCase.caseId, bound[0]!);
      } else {
        unreplayable.count(missing);
      }
    }
    const used = new Set(caseSteps.values());
    return {
      kind: "trace_match",
      stepIds: input.sites
        .map(({ stepId }) => stepId)
        .filter((stepId) => used.has(stepId)),
      caseSteps,
      holdoutCases: placedHoldoutCases(input.cases, caseSteps),
      leftOut: {
        ambiguous,
        unmatched,
        unreplayable: unreplayable.total(),
        unreplayableBy: unreplayable.byNeed(),
      },
      requiredDistinctSteps: MIN_DISTINCT_STEPS,
    };
  }

  for (const split of SPLITS) {
    let next = 0;
    for (const bindingCase of input.cases.filter(
      (candidate) => candidate.split === split,
    )) {
      const bound = boundStepIds(bindingCase, input.bindings);
      const onlySite =
        bound?.length === 1
          ? keyed.find(({ stepId }) => stepId === bound[0])
          : undefined;
      if (onlySite !== undefined) {
        const missing = missingNeed(onlySite.needs, bindingCase.has);
        if (missing === undefined) {
          caseSteps.set(bindingCase.caseId, onlySite.stepId);
        } else {
          unreplayable.count(missing);
        }
        continue;
      }
      // A case the trace could not tie to one keyed site goes round-robin over
      // the keyed sites that can take it.
      const able = keyed.filter(
        (site) => missingNeed(site.needs, bindingCase.has) === undefined,
      );
      if (able.length > 0) {
        caseSteps.set(bindingCase.caseId, able[next % able.length]!.stepId);
        next += 1;
      } else {
        unreplayable.count(missingNeed(keyed[0]!.needs, bindingCase.has));
      }
    }
  }

  const used = new Set(caseSteps.values());
  const stepIds = keyed
    .map(({ stepId }) => stepId)
    .filter((stepId) => used.has(stepId));
  return {
    kind: "trace_key",
    stepIds,
    caseSteps,
    holdoutCases: placedHoldoutCases(input.cases, caseSteps),
    leftOut: {
      ambiguous: 0,
      unmatched: 0,
      unreplayable: unreplayable.total(),
      unreplayableBy: unreplayable.byNeed(),
    },
    requiredDistinctSteps: Math.min(MIN_DISTINCT_STEPS, stepIds.length),
  };
}

// An approved run spreads a family's cases over the approved call sites, by
// index within each split, each case only over the sites that can take it.
export function placeOnApprovedSites(input: {
  readonly cases: readonly BindingCase[];
  readonly sites: readonly BindingSite[];
}): Pick<FamilyBinding, "caseSteps" | "holdoutCases" | "leftOut"> {
  const caseSteps = new Map<string, string>();
  const unreplayable = unreplayableCounter();
  for (const split of SPLITS) {
    let next = 0;
    for (const bindingCase of input.cases.filter(
      (candidate) => candidate.split === split,
    )) {
      const able = input.sites.filter(
        (site) => missingNeed(site.needs, bindingCase.has) === undefined,
      );
      if (able.length > 0) {
        caseSteps.set(bindingCase.caseId, able[next % able.length]!.stepId);
        next += 1;
      } else {
        unreplayable.count(missingNeed(input.sites[0]!.needs, bindingCase.has));
      }
    }
  }
  return {
    caseSteps,
    holdoutCases: placedHoldoutCases(input.cases, caseSteps),
    leftOut: {
      ambiguous: 0,
      unmatched: 0,
      unreplayable: unreplayable.total(),
      unreplayableBy: unreplayable.byNeed(),
    },
  };
}
