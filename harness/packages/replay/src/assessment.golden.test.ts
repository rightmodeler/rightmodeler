import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore } from "@rightmodeler/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { judgedLedger, judgeInput } from "./test-utils/judged-assessments.js";

// Pins the shape of the gate assessment the driver stores for a judged text
// case, with the minted ids replaced. RIGHTMODELER_WRITE_GOLDEN=1 rewrites the
// file.

const goldenPath = fileURLToPath(
  new URL("./assessment.golden.json", import.meta.url),
);

let directory: string;
let store: FsStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rightmodeler-assessment-"));
  store = new FsStore(directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("the stored gate assessment (golden guard)", () => {
  it("keeps today's shape for a judged text case", async () => {
    const [assessment, ...rest] = (await judgedLedger(store, judgeInput()))
      .assessments;
    expect(rest).toEqual([]);
    const shape = {
      ...assessment,
      assessmentId: "<assessment id>",
      executionId: "<execution id>",
    };
    if (process.env.RIGHTMODELER_WRITE_GOLDEN === "1") {
      await writeFile(goldenPath, `${JSON.stringify(shape, null, 2)}\n`);
    }
    expect(shape).toEqual(JSON.parse(await readFile(goldenPath, "utf8")));
  });
});
