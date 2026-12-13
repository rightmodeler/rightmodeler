import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { NoNeutralJudgeError, pickJudges } from "./judge.js";
import { loginJudgeCells } from "./test-utils/login-catalogs.js";

// Pins what pickJudges returns for a judge on a subscription login, over every
// cell of the domain in test-utils/login-catalogs.ts (exhaustive, 50 cells).
// RIGHTMODELER_WRITE_GOLDEN=1 rewrites the file.

const goldenPath = fileURLToPath(
  new URL("./judge-pick.golden.json", import.meta.url),
);

function picked(cell: ReturnType<typeof loginJudgeCells>[number]): unknown {
  try {
    return pickJudges(cell.catalog, {
      candidateFamily: cell.candidate.family,
      referenceFamily: cell.recorded.family,
    });
  } catch (error) {
    if (error instanceof NoNeutralJudgeError) return "NoNeutralJudgeError";
    throw error;
  }
}

describe("pickJudges on a one-vendor login catalog (exhaustive guard)", () => {
  it("returns today's ranked judges or NoNeutralJudgeError in every cell", () => {
    const results = Object.fromEntries(
      loginJudgeCells().map((cell) => [cell.name, picked(cell)]),
    );
    expect(Object.keys(results)).toHaveLength(50);
    if (process.env.RIGHTMODELER_WRITE_GOLDEN === "1") {
      writeFileSync(goldenPath, `${JSON.stringify(results, null, 2)}\n`);
    }
    expect(results).toEqual(JSON.parse(readFileSync(goldenPath, "utf8")));
  });
});
