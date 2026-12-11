import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FsStore } from "@rightmodeler/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { judgedLedger, judgeInput } from "./test-utils/judged-assessments.js";

let directory: string;
let store: FsStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rightmodeler-same-vendor-"));
  store = new FsStore(directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("the marker on a grade from a judge from the same vendor (S3)", () => {
  for (const sides of [
    ["candidate"],
    ["recorded"],
    ["candidate", "recorded"],
  ] as const) {
    it(`names the sides ${sides.join(" and ")}`, async () => {
      const [assessment] = (
        await judgedLedger(store, judgeInput({ sameVendorJudge: sides }))
      ).assessments;
      expect(assessment!.artifactRef).toMatchObject({
        judgeModel: "openai/gpt-a",
        sameVendorJudge: [...sides],
      });
    });
  }

  it("is absent for a judge from another vendor, and for an empty list", async () => {
    for (const judge of [judgeInput(), judgeInput({ sameVendorJudge: [] })]) {
      const ledger = await judgedLedger(
        store,
        judge,
        `question-${judge.rankedModels[0]!.sameVendorJudge === undefined ? "a" : "b"}`,
      );
      for (const { artifactRef } of ledger.assessments) {
        expect(Object.keys(artifactRef as object)).not.toContain(
          "sameVendorJudge",
        );
      }
    }
  });
});

describe("evidence kept apart by question id (S2, driver level)", () => {
  it("does not treat a cell finished under one evidence question as finished under the other, in both directions", async () => {
    for (const order of [
      ["question-default", "question-same-vendor"],
      ["question-same-vendor", "question-default"],
    ] as const) {
      const target = new FsStore(join(directory, order[0]));
      const first = judgeInput();
      const second = judgeInput({ sameVendorJudge: ["candidate"] });
      await judgedLedger(target, first, order[0]);
      const ledger = await judgedLedger(target, second, order[1]);
      expect(first.calls).toHaveLength(2);
      expect(second.calls).toHaveLength(2);
      expect(
        ledger.executions
          .map(({ evidenceQuestionId }) => evidenceQuestionId)
          .sort(),
      ).toEqual([...order].sort());
      expect(ledger.assessments).toHaveLength(2);
      // The same question again asks nothing.
      const again = judgeInput();
      await judgedLedger(target, again, order[1]);
      expect(again.calls).toEqual([]);
    }
  });
});
