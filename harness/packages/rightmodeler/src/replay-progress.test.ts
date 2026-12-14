import "./test-utils/hermetic-home.js";

import { afterAll, describe, expect, it } from "vitest";

import { runPipeline, type PipelineOptions } from "./pipeline.js";
import { Reporter } from "./protocol.js";
import {
  lookupTableCases,
  lookupTableFixtureCopy,
  removeTemporaryDirectories,
  secret,
  startStub,
} from "./test-utils/e2e.js";

// Replay and judging report progress on a timer; nothing about it is stored.

const apiKeyEnv = "RIGHTMODELER_REPLAY_PROGRESS_API_KEY";

afterAll(removeTemporaryDirectories);

interface Progress {
  readonly event: "progress";
  readonly stage: string;
  readonly cells: { readonly done: number; readonly total: number };
  readonly judgeCalls: { readonly done: number; readonly total: number };
  readonly spentUsd: number;
  readonly judgeFailures: number;
}

describe("replay progress", () => {
  it("emits progress events on the timer in jsonl, and none in a run shorter than the interval", async () => {
    const { root, repo } = await lookupTableFixtureCopy("replay-progress");
    const traces = await lookupTableCases(root, ["router"]);
    const stub = await startStub();
    const lines: string[] = [];
    const options = (progressIntervalMs?: number): PipelineOptions => ({
      repo,
      traces,
      baseUrl: `http://127.0.0.1:${stub.port}/v1`,
      apiKeyEnv,
      ...(progressIntervalMs === undefined ? {} : { progressIntervalMs }),
      reporter: new Reporter("jsonl", {
        stdout: (text) => lines.push(...text.trim().split("\n")),
        stderr: () => undefined,
      }),
    });
    const progress = () =>
      lines
        .map((line) => JSON.parse(line) as { event: string })
        .filter((value): value is Progress => value.event === "progress");
    process.env[apiKeyEnv] = secret;
    try {
      await runPipeline({ ...options(1), through: "report" });
      const events = progress();
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(Object.keys(event).sort()).toEqual(
          [
            "cells",
            "event",
            "judgeCalls",
            "judgeFailures",
            "spentUsd",
            "stage",
          ].sort(),
        );
        expect(event.stage).toBe("replay");
        expect(event.cells.done).toBeLessThanOrEqual(event.cells.total);
        expect(event.judgeCalls.total).toBe(2 * event.cells.total);
        expect(event.judgeFailures).toBe(0);
        expect(event.spentUsd).toBeGreaterThanOrEqual(0);
      }
      const last = events.at(-1)!;
      expect(last.cells.total).toBeGreaterThan(0);
      expect(
        events.some(({ judgeCalls }) => judgeCalls.done > 0) ||
          last.cells.done < last.cells.total,
      ).toBe(true);

      lines.length = 0;
      const { root: again, repo: second } = await lookupTableFixtureCopy(
        "replay-progress-default",
      );
      await runPipeline({
        ...options(),
        repo: second,
        traces: await lookupTableCases(again, ["router"]),
        through: "report",
      });
      expect(progress()).toEqual([]);
      expect(
        lines.some((line) => line.includes('"event":"stage_completed"')),
      ).toBe(true);
    } finally {
      delete process.env[apiKeyEnv];
      await stub.close();
    }
  });

  it("prints one short line in text output and nothing in json", () => {
    const out: string[] = [];
    const value = {
      event: "progress" as const,
      stage: "replay",
      cells: { done: 120, total: 506 },
      judgeCalls: { done: 240, total: 1012 },
      spentUsd: 0.123456,
      judgeFailures: 2,
    };
    new Reporter("human", {
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
    }).progress(value);
    expect(out).toEqual([
      "replay: 120 of 506 cells, 240 of 1012 judge calls, 0.1235 USD spent, 2 judge failures\n",
    ]);
    out.length = 0;
    new Reporter("json", {
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
    }).progress(value);
    expect(out).toEqual([]);
  });
});
