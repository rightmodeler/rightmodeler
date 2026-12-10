import "./test-utils/hermetic-home.js";

import { join } from "node:path";

import type { SpendEvent } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import {
  modelRoutesSection,
  runPipeline,
  spendSummary,
  type FamilyPlan,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import {
  lookupTableCases,
  lookupTableFixtureCopy,
  readStageArtifact,
  removeTemporaryDirectories,
} from "./test-utils/e2e.js";

// Exhaustive over candidate route {api, login} x judge route {api, login} x family
// {text only, with tool cases, with JSON cases}, against planning (runPipeline through
// shortlist, which starts no CLI) and the report's model routes section. Only the
// candidates' route may leave tool or JSON cases out, and only then may anything be
// said about it.

afterAll(removeTemporaryDirectories);

const families = {
  text: "router",
  tools: "chat-agent",
  json: "extract-invoice",
} as const;
type Route = "api" | "claude-login" | "codex-login";
const candidateRoutes = ["api", "claude-login"] as const;
// claude-login candidates take a judge from another vendor.
const judgeRoutes = ["api", "codex-login"] as const;
const multiTurnSentence =
  "and recorded cases with more than one turn were left out.";

interface Warning {
  code: string;
  message: string;
}

interface Planned {
  familyPlans: FamilyPlan[];
  cases: Array<{ family: string; tools?: unknown; responseFormat?: unknown }>;
  warnings: Warning[];
}

async function plan(candidates: Route, judge: Route): Promise<Planned> {
  const label = `route-table-${candidates}-${judge}`;
  const { root, repo } = await lookupTableFixtureCopy(label);
  const traces = await lookupTableCases(root, Object.values(families));
  const warnings: Warning[] = [];
  await runPipeline({
    repo,
    traces,
    through: "shortlist",
    route: candidates,
    judgeRoute: judge,
    baseUrl: "http://127.0.0.1:9/v1",
    reporter: new Reporter("json", {
      stdout: () => undefined,
      stderr: (text) => {
        for (const line of text.split("\n").filter(Boolean)) {
          const value = JSON.parse(line) as Warning & { event?: string };
          if (value.event === "warning") {
            warnings.push({ code: value.code, message: value.message });
          }
        }
      },
    }),
  });
  const shortlist = (await readStageArtifact(
    join(repo, ".rightmodeler"),
    "shortlist",
  )) as Omit<Planned, "warnings">;
  return { ...shortlist, warnings };
}

function provider(route: Route): string {
  return route === "api" ? "configured-provider" : route;
}

// The report section for a run of one family on these routes, as the report
// builds it: routes from the spend events, the count from the family's plan.
function section(
  candidates: Route,
  judge: Route,
  familyPlan: FamilyPlan,
): string | undefined {
  const events = [
    ["replay-driver", candidates],
    ["judge", judge],
  ].map(
    ([actor, route]) =>
      ({
        actor,
        phase: "replay",
        costUsd: 0.001,
        provider: provider(route as Route),
        reconcilableTo: null,
      }) satisfies SpendEvent,
  );
  const { routes } = spendSummary(events);
  return routes === undefined
    ? undefined
    : modelRoutesSection(routes, familyPlan.extrasLeftOutByRoute).join("\n");
}

describe("login routes leave cases out only for the candidates (exhaustive)", () => {
  for (const candidates of candidateRoutes) {
    for (const judge of judgeRoutes) {
      it(`candidates ${candidates}, judge ${judge}`, async () => {
        const planned = await plan(candidates, judge);
        for (const [kind, familyId] of Object.entries(families)) {
          const cell = `${candidates} x ${judge} x ${kind}`;
          const familyPlan = planned.familyPlans.find(
            (entry) => entry.familyId === familyId,
          )!;
          expect(familyPlan, cell).toBeDefined();
          const extras = planned.cases.filter(
            ({ family, tools, responseFormat }) =>
              family === familyId &&
              (tools !== undefined || responseFormat !== undefined),
          ).length;
          const routeWarnings = planned.warnings.filter(
            ({ code, message }) =>
              code === "plan_route_cases_left_out" &&
              message.startsWith(`Family ${familyId}: `),
          );
          const text = section(candidates, judge, familyPlan);
          if (candidates !== "api" && kind !== "text") {
            const count = familyPlan.extrasLeftOutByRoute;
            expect(count, cell).toBeGreaterThan(0);
            expect(extras, cell).toBe(0);
            expect(familyPlan.leftOutCases, cell).toBeGreaterThanOrEqual(
              count!,
            );
            expect(
              routeWarnings.map(({ message }) => message),
              cell,
            ).toEqual([
              `Family ${familyId}: ${count} of ${familyPlan.cases} recorded cases need tools or a response schema, which the ${candidates} route cannot send, so they were left out of the replay sample.`,
            ]);
            expect(text, cell).toContain(
              `${multiTurnSentence} ${count} recorded cases that need tools or a response schema were left out because the candidates replay through a login route, which sends neither.`,
            );
          } else {
            expect(familyPlan.extrasLeftOutByRoute, cell).toBeUndefined();
            expect(
              routeWarnings.filter(({ message }) =>
                message.includes("tools or a response schema"),
              ),
              cell,
            ).toEqual([]);
            if (kind !== "text") expect(extras, cell).toBeGreaterThan(0);
            if (candidates === "api" && judge === "api") {
              expect(text, cell).toBeUndefined();
            } else {
              // 0.7.0's sentence, word for word.
              expect(text, cell).toContain(
                `output limit, ${multiTurnSentence}${candidates === "claude-login" ? " Their latency" : " Run"}`,
              );
              expect(text, cell).not.toContain("tools or a response schema");
            }
          }
          if (candidates === "api") {
            expect(routeWarnings, cell).toEqual([]);
          }
        }
      });
    }
  }
});
