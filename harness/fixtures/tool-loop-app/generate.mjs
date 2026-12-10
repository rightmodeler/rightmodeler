// Runs the tool loop in src/order-agent.mjs against the stub provider with AI SDK 7's default
// OpenTelemetry integration and writes the spans as OTLP JSON lines, one trace per line:
//   node generate.mjs <path to harness/fixtures/stub-provider/server.mjs> > ai-sdk-v7-tool-loop.jsonl
import { pathToFileURL } from "node:url";

import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { OpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

import { answerOrderQuestion } from "./src/order-agent.mjs";

// Each conversation gives two chat steps, so 60 give the family enough held-out cases for a
// verdict with the stub's two cheaper candidates.
const CONVERSATIONS = 60;

const [stubPath] = process.argv.slice(2);
if (stubPath === undefined) {
  throw new Error(
    "Usage: node generate.mjs <path to stub-provider/server.mjs>",
  );
}
const { startStubProvider } = await import(pathToFileURL(stubPath).href);
const stub = await startStubProvider({
  port: 0,
  nextMoves: { "acme/large-1": "same" },
});

let traceCount = 0;
let spanCount = 0;
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  idGenerator: {
    generateTraceId: () => (++traceCount).toString(16).padStart(32, "0"),
    generateSpanId: () => (++spanCount).toString(16).padStart(16, "0"),
  },
  resource: resourceFromAttributes({ "service.name": "tool-loop-app" }),
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(provider);
registerTelemetry(new OpenTelemetry());

try {
  for (let index = 0; index < CONVERSATIONS; index += 1) {
    await answerOrderQuestion(
      `http://127.0.0.1:${stub.port}/v1`,
      `Where is my order? (orderId: ORD-${601 + index})`,
    );
  }
} finally {
  await stub.close();
}

await provider.forceFlush();
const traces = Map.groupBy(
  exporter.getFinishedSpans(),
  (span) => span.spanContext().traceId,
);
for (const spans of traces.values()) {
  process.stdout.write(
    `${new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans))}\n`,
  );
}
