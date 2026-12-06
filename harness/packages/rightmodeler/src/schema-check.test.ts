import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { JsonValue } from "@rightmodeler/core";
import { recordedNextMove, validateNextMove } from "@rightmodeler/kernel";
import { describe, expect, it } from "vitest";

import {
  decodeText,
  detectFormat,
  parseTraceRecords,
  readTraceFile,
  traceAdapters,
  type NormalizedRun,
} from "./data/index.js";
import { schemaCheck } from "./schema-check.js";

const lookupOrder = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: { orderId: { type: "string" } },
  required: ["orderId"],
  additionalProperties: false,
};

describe("schemaCheck", () => {
  it("passes a value that fits and names the path and rule of one that does not, never the value", () => {
    expect(schemaCheck(lookupOrder, { orderId: "ORD-1" })).toBeUndefined();
    expect(schemaCheck(lookupOrder, { orderId: 7 })).toBe(
      "/orderId must be string",
    );
    expect(schemaCheck(lookupOrder, {})).toBe(
      "/ must have required property 'orderId'",
    );
    const extra = schemaCheck(lookupOrder, {
      orderId: "ORD-1",
      secret: "SECRET-VALUE",
    });
    expect(extra).toBe("/ must NOT have additional properties");
    expect(
      schemaCheck(
        { type: "object", properties: { code: { enum: ["a", "b"] } } },
        { code: "SECRET-VALUE" },
      ),
    ).not.toContain("SECRET-VALUE");
  });

  it("compiles draft-07 and 2020-12 schemas alike", () => {
    const modern = {
      ...lookupOrder,
      $schema: "https://json-schema.org/draft/2020-12/schema",
    };
    expect(schemaCheck(modern, { orderId: 7 })).toBe("/orderId must be string");
    expect(schemaCheck(modern, { orderId: "ORD-1" })).toBeUndefined();
  });

  it("skips a schema that does not compile", () => {
    expect(schemaCheck({ $ref: "#/definitions/missing" }, {})).toBe("skip");
    expect(schemaCheck("not a schema", {})).toBe("skip");
  });

  it("checks two schemas that share an $id each against its own rules", () => {
    const first = { $id: "https://example.test/args", ...lookupOrder };
    const second = {
      $id: "https://example.test/args",
      type: "object",
      properties: { total: { type: "number" } },
      required: ["total"],
    };
    expect(schemaCheck(first, { orderId: "ORD-1" })).toBeUndefined();
    expect(schemaCheck(second, { total: 3 })).toBeUndefined();
    expect(schemaCheck(second, { orderId: "ORD-1" })).toBe(
      "/ must have required property 'total'",
    );
  });
});

const fixturesDir = fileURLToPath(
  new URL("../../../fixtures", import.meta.url),
);
const files = ["traces", "reference-cases"].flatMap((folder) =>
  readdirSync(join(fixturesDir, folder))
    .filter((name) => /\.(json|jsonl)$/u.test(name))
    .sort()
    .map((name) => `${folder}/${name}`),
);

async function readSteps(file: string) {
  const text = decodeText(await readTraceFile(join(fixturesDir, file)));
  const adapter = detectFormat(text, traceAdapters);
  const records = parseTraceRecords(text);
  const result =
    adapter.adaptFiles?.([records]) ?? adapter.adaptWithReport(records);
  const runs = JSON.parse(JSON.stringify(result.runs)) as NormalizedRun[];
  return runs.flatMap(({ steps }) => steps);
}

describe("schemaCheck on the schemas the trace readers store", () => {
  it("compiles every fixture tool and response schema, finds every recorded answer valid and fails a broken one", async () => {
    let schemas = 0;
    let broken = 0;
    for (const file of files) {
      for (const step of await readSteps(file)) {
        for (const tool of step.tools ?? []) {
          const parameters = tool.function.parameters as JsonValue;
          // A check that skips would let every answer through unseen.
          expect(schemaCheck(parameters, {}), file).not.toBe("skip");
          schemas += 1;
        }
        const format = step.responseFormat;
        if (format?.type === "json_schema") {
          expect(
            schemaCheck(format.json_schema.schema as JsonValue, null),
            file,
          ).not.toBe("skip");
          schemas += 1;
        }
        const move = recordedNextMove(step.output);
        if (move === undefined) continue;
        if (step.tools === undefined && format === undefined) continue;
        const check = (candidate: typeof move) =>
          validateNextMove({
            move: candidate,
            tools: step.tools,
            responseFormat: format,
            validate: schemaCheck,
          });
        expect(check(move), file).toEqual({ valid: true });
        // Every recorded call takes one string argument, so a number breaks
        // it wherever the tool's schema types its properties.
        const typed = (step.tools ?? []).every(
          ({ function: tool }) => tool.parameters.properties !== undefined,
        );
        if (move.toolCalls.length > 0) {
          const mutated = {
            ...move,
            toolCalls: move.toolCalls.map((call) => ({
              ...call,
              arguments: Object.fromEntries(
                Object.keys(call.arguments as object).map((key) => [key, 7]),
              ),
            })),
          };
          if (typed) {
            expect(check(mutated), file).toMatchObject({
              valid: false,
              reason: "arguments_schema",
            });
            broken += 1;
          } else {
            expect(check(mutated), file).toEqual({ valid: true });
          }
        }
      }
    }
    expect(schemas).toBeGreaterThan(0);
    expect(broken).toBeGreaterThan(0);
  });
});
