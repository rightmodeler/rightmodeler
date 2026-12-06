import { OpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

// Spans carry timing and token usage only: prompts and outputs are never recorded.
// AI SDK 7 reads recordInputs and recordOutputs per call, so every call turns them off
// in its telemetry option.
export function register() {
  registerTelemetry(new OpenTelemetry());
}
