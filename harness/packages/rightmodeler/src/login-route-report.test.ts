import { describe, expect, it } from "vitest";

import {
  leftOutByRoute,
  modelRoutesSection,
  type FamilyPlan,
} from "./pipeline.js";

// The Model routes section for plans written by 0.7.0, which carry no left-out
// counts, and for plans this version writes. The expected 0.7.0 text is the
// section of report.md as 0.7.0 wrote it for a store whose candidates ran
// through claude-login and whose judge ran on the API route, and for one whose
// judge alone ran through claude-login (the demo app, five summarize cases made
// multi-turn in the second store).

function plan(counts?: {
  extras: number;
  multiTurn: number;
}): Pick<
  FamilyPlan,
  "familyId" | "extrasLeftOutByRoute" | "multiTurnLeftOutByRoute"
>[] {
  return ["summarize", "support"].map((familyId, index) => ({
    familyId,
    ...(counts === undefined
      ? {}
      : {
          extrasLeftOutByRoute: index === 0 ? counts.extras : 0,
          multiTurnLeftOutByRoute: index === 0 ? counts.multiTurn : 0,
        }),
  }));
}

const loginCandidates = [
  {
    actor: "judge",
    provider: "configured-provider",
    events: 130,
    costUsd: 0.190592,
  },
  {
    actor: "replay-driver",
    provider: "claude-login",
    events: 65,
    costUsd: 0.003943,
  },
];
const loginJudge = [
  { actor: "judge", provider: "claude-login", events: 140, costUsd: 0.31661 },
  {
    actor: "replay-driver",
    provider: "configured-provider",
    events: 70,
    costUsd: 0.0006586,
  },
];

const table = (rows: readonly string[]) => [
  "## Model routes",
  "",
  "| Role | Route | Events | Cost (USD) |",
  "| --- | --- | --- | --- |",
  ...rows,
  "",
];

// 0.7.0's report.md for the store with login candidates, lines from "Through a
// plan" to the blank line before "## Stratum weights".
const candidates070 = [
  "Through a plan you are signed in to (list-price equivalent, not billed): $0.00394300. Billed through the API route: $0.19059200.",
  "",
  ...table([
    "| judge | api | 130 | 0.19059200 |",
    "| candidates | claude-login | 65 | 0.00394300 (list-price equivalent) |",
  ]),
  "Calls through a plan route were measured through a coding CLI, not the API your application calls: the CLI adds its own instructions to each call and cannot set temperature or an output limit, and recorded cases with more than one turn were left out. Their latency is the API time the CLI reports. Run `rightmodeler docs model-routes` for details.",
  "",
];
const judgeHeader = [
  "Through a plan you are signed in to (list-price equivalent, not billed): $0.31661000. Billed through the API route: $0.00065860.",
  "",
  ...table([
    "| judge | claude-login | 140 | 0.31661000 (list-price equivalent) |",
    "| candidates | api | 70 | 0.00065860 |",
  ]),
];

describe("Model routes section for plans an earlier version wrote", () => {
  it("prints 0.7.0's sentence word for word when the candidates ran through a login", () => {
    expect(leftOutByRoute(plan())).toBeUndefined();
    expect(modelRoutesSection(loginCandidates, leftOutByRoute(plan()))).toEqual(
      candidates070,
    );
  });

  it("prints no left-out clause when only the judge ran through a login", () => {
    expect(modelRoutesSection(loginJudge, leftOutByRoute(plan()))).toEqual([
      ...judgeHeader,
      "Calls through a plan route were measured through a coding CLI, not the API your application calls: the CLI adds its own instructions to each call and cannot set temperature or an output limit. Their latency is the API time the CLI reports. Run `rightmodeler docs model-routes` for details.",
      "",
    ]);
  });
});

describe("Model routes section for plans this version writes", () => {
  it("names no left-out cause when the candidates' login route left none out", () => {
    const counts = leftOutByRoute(plan({ extras: 0, multiTurn: 0 }));
    expect(counts).toEqual({ extras: 0, multiTurn: 0 });
    expect(modelRoutesSection(loginCandidates, counts).at(-2)).toBe(
      "Calls through a plan route were measured through a coding CLI, not the API your application calls: the CLI adds its own instructions to each call and cannot set temperature or an output limit. Their latency is the API time the CLI reports. Run `rightmodeler docs model-routes` for details.",
    );
  });

  it("names the multi-turn cases with their count when the candidates' login route left five out", () => {
    const counts = leftOutByRoute(plan({ extras: 0, multiTurn: 5 }));
    expect(modelRoutesSection(loginCandidates, counts).at(-2)).toBe(
      "Calls through a plan route were measured through a coding CLI, not the API your application calls: the CLI adds its own instructions to each call and cannot set temperature or an output limit. 5 recorded cases with more than one turn were left out because the candidates replay through a login route, which sends one user turn. Their latency is the API time the CLI reports. Run `rightmodeler docs model-routes` for details.",
    );
  });
});
