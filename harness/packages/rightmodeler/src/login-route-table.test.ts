import "./test-utils/hermetic-home.js";

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { SpendEvent } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import {
  leftOutByRoute,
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
// {text only, with tool cases, with JSON cases, text with multi-turn cases}, against
// planning (runPipeline through
// shortlist, which starts no CLI) and the report's model routes section. Only the
// candidates' route may leave tool, JSON or multi-turn cases out, and only then may
// anything be said about it.

afterAll(removeTemporaryDirectories);

const families = {
  text: "router",
  tools: "chat-agent",
  json: "extract-invoice",
  multiTurn: "enrich-summary",
} as const;
const multiTurnCases = 5;
type Route = "api" | "claude-login" | "codex-login";
const candidateRoutes = ["api", "claude-login"] as const;
// claude-login candidates take a judge from another vendor.
const judgeRoutes = ["api", "codex-login"] as const;
const general =
  "the CLI adds its own instructions to each call and cannot set temperature or an output limit.";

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
  // Five enrich-summary cases gain an earlier answer and a second user message.
  const file = join(traces, "lookup-table-app.jsonl");
  let added = 0;
  await writeFile(
    file,
    (await readFile(file, "utf8"))
      .split("\n")
      .map((line) => {
        if (
          !line.startsWith('{"name":"enrich-summary"') ||
          added === multiTurnCases
        ) {
          return line;
        }
        added += 1;
        const value = JSON.parse(line) as { messages: unknown[] };
        value.messages.push(
          { role: "assistant", content: "An earlier summary." },
          { role: "user", content: "Shorter, please." },
        );
        return JSON.stringify(value);
      })
      .join("\n"),
  );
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
    : modelRoutesSection(routes, leftOutByRoute([familyPlan])).join("\n");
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
          const login = candidates !== "api";
          if (candidates === "api" && judge === "api") {
            expect(text, cell).toBeUndefined();
          } else {
            expect(text, cell).toContain(`output limit.`);
          }
          if (login && (kind === "tools" || kind === "json")) {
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
              `${general} ${count} recorded cases that need tools or a response schema were left out because the candidates replay through a login route, which sends neither.`,
            );
          } else {
            // A login candidate route writes the count, zero included.
            expect(familyPlan.extrasLeftOutByRoute, cell).toBe(
              login ? 0 : undefined,
            );
            if (kind === "tools" || kind === "json") {
              expect(extras, cell).toBeGreaterThan(0);
            }
            expect(text ?? "", cell).not.toContain(
              "tools or a response schema",
            );
          }
          if (login && kind === "multiTurn") {
            expect(familyPlan.multiTurnLeftOutByRoute, cell).toBe(
              multiTurnCases,
            );
            expect(
              routeWarnings.map(({ message }) => message),
              cell,
            ).toEqual([
              `Family ${familyId}: ${multiTurnCases} of ${familyPlan.cases} recorded cases have an earlier assistant or tool turn or more than one user message, and the ${candidates} route sends one user turn, so they were left out of the replay sample.`,
            ]);
            expect(text, cell).toContain(
              `${general} ${multiTurnCases} recorded cases with more than one turn were left out because the candidates replay through a login route, which sends one user turn.`,
            );
          } else {
            expect(familyPlan.multiTurnLeftOutByRoute, cell).toBe(
              login ? 0 : undefined,
            );
            expect(text ?? "", cell).not.toContain("more than one turn");
          }
          if (!login || kind === "text") {
            // Nothing was left out for the route, and nothing says so.
            expect(text ?? "", cell).not.toContain("left out because");
            expect(text ?? "", cell).not.toContain("cases were left out");
          }
          if (candidates === "api") {
            expect(routeWarnings, cell).toEqual([]);
          }
        }
      });
    }
  }
});
