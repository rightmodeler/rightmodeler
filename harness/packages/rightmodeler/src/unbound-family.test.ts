import "./test-utils/hermetic-home.js";

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  estimateReplay,
  runPipeline,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import {
  initializeFixtureRepository,
  removeTemporaryDirectories,
  secret,
  startStub,
  temporaryDirectories,
} from "./test-utils/e2e.js";

// An OpenAI SDK app whose two calls take their model from one same-file constant
// and carry no functionId, as in the agent run of 2026-12-14: the scan reads the
// constant's name, so no traced case is tied to a call site.

const apiKeyEnv = "RIGHTMODELER_UNBOUND_FAMILY_API_KEY";

const source = (first: string, second: string) => `import OpenAI from "openai";

const client = new OpenAI();

const MODEL = "acme/large-1";

export async function scheduleMeeting(request) {
  const completion = await client.chat.completions.create({
    model: ${first},
    messages: [{ role: "user", content: request }],
    tools: [createEvent],
  });
  return completion.choices[0].message.tool_calls[0];
}

export async function extractContact(signature) {
  const completion = await client.chat.completions.create({
    model: ${second},
    messages: [{ role: "user", content: signature }],
    response_format: { type: "json_schema", json_schema: { name: "contact", schema: {} } },
  });
  return completion.choices[0].message.content;
}

const createEvent = { type: "function", function: { name: "createEvent", parameters: {} } };
`;

const schema = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
};
const createEvent = {
  type: "function",
  function: {
    name: "createEvent",
    description: "Put a meeting on the team calendar.",
    parameters: schema,
  },
};

function cases(): string {
  const lines: string[] = [];
  for (let index = 1; index <= 30; index += 1) {
    lines.push(
      JSON.stringify({
        name: "scheduleMeeting",
        case_id: `schedule-${index}`,
        model: "acme/large-1",
        messages: [{ role: "user", content: `Book sync ${index}` }],
        tools: [createEvent],
        response: {
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call_${index}`,
                    type: "function",
                    function: {
                      name: "createEvent",
                      arguments: JSON.stringify({ name: `Sync ${index}` }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      }),
      JSON.stringify({
        name: "extractContact",
        case_id: `contact-${index}`,
        model: "acme/large-1",
        messages: [{ role: "user", content: `name: Person ${index}` }],
        response_format: {
          type: "json_schema",
          json_schema: { name: "contact", schema, strict: true },
        },
        response: {
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({ name: `Person ${index}` }),
              },
              finish_reason: "stop",
            },
          ],
        },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

async function project(first: string, second: string) {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-unbound-"));
  temporaryDirectories.push(root);
  const repo = join(root, "app");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "assistant.mjs"), source(first, second));
  await initializeFixtureRepository(repo);
  const traces = join(root, "cases");
  await mkdir(traces);
  await writeFile(join(traces, "calls.jsonl"), cases());
  return { repo, traces };
}

afterAll(removeTemporaryDirectories);

describe("families with no traced case tied to a call site", () => {
  const unmatched =
    "No call site names the traced model or carries the trace key: write the model id as a string in the call, and when families share a traced model, give each family its own call site and model id and record new traces; or for an AI SDK call, set telemetry functionId";
  const ambiguous =
    "The traced model is read at a call site another family shares, or at more than one call site: give each family its own call site and model id and record new traces; or for an AI SDK call, set telemetry functionId";
  it.each([
    {
      models: ["MODEL", "MODEL"],
      reason: "unmatched_call_site_binding",
      remedy: unmatched,
    },
    {
      models: ['"acme/large-1"', '"acme/large-1"'],
      reason: "ambiguous_call_site_binding",
      remedy: ambiguous,
    },
    // Both families' cases ran one model, so the one call site that names it is
    // shared by the two families.
    {
      models: ['"acme/large-1"', '"acme/other-1"'],
      reason: "ambiguous_call_site_binding",
      remedy: ambiguous,
    },
  ])(
    "warns per family at estimate, and the report asks to fix the binding ($reason, $models)",
    async ({ models, reason, remedy }) => {
      const [first, second] = models.map((model) => model.replaceAll('"', ""));
      const { repo, traces } = await project(models[0]!, models[1]!);
      const stub = await startStub();
      const warnings: Array<{ code: string; message: string }> = [];
      const options: PipelineOptions = {
        repo,
        traces,
        baseUrl: `http://127.0.0.1:${stub.port}/v1`,
        apiKeyEnv,
        reporter: new Reporter("json", {
          stdout: () => undefined,
          stderr: (text) => {
            for (const line of text.trim().split("\n")) {
              const value = JSON.parse(line) as {
                event?: string;
                code: string;
                message: string;
              };
              if (value.event === "warning") {
                warnings.push({ code: value.code, message: value.message });
              }
            }
          },
        }),
      };
      process.env[apiKeyEnv] = secret;
      try {
        await runPipeline({ ...options, through: "shortlist" });
        const estimate = await estimateReplay(options);
        expect(estimate.corpusCases).toBe(0);
        const sites = `src/assistant.mjs:8 (model read: ${first}), src/assistant.mjs:17 (model read: ${second})`;
        expect(
          warnings.filter(({ code }) => code === "unbound_family"),
        ).toEqual(
          ["extractContact", "scheduleMeeting"].map((family) => ({
            code: "unbound_family",
            message: `Family ${family}: none of its 30 traced cases is tied to one call site (${reason}), so nothing is replayed for it. Call sites found: ${sites}. The traces ran acme/large-1. ${remedy} "${family}"; see rightmodeler docs reference-cases.`,
          })),
        );
        await runPipeline({ ...options, through: "report" });
        expect(stub.getRequests()).toEqual([]);
        const report = await readFile(
          join(repo, ".rightmodeler", "project", "reports", "report.md"),
          "utf8",
        );
        for (const family of ["extractContact", "scheduleMeeting"]) {
          expect(report).toContain(`| ${family} | ingestion | fix-ingestion |`);
        }
        expect(report).not.toContain("collect-evidence");
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );
});
