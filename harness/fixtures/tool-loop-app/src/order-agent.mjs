import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

const lookupOrder = tool({
  description: "Look up the status of an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: "shipped" }),
});

// A two-step tool loop: the model calls lookupOrder, the tool runs, and the model answers.
export async function answerOrderQuestion(baseURL, question) {
  const gateway = createOpenAICompatible({
    name: "gateway",
    baseURL,
    apiKey: "fixture-key",
  });
  const { text } = await generateText({
    model: gateway("acme/large-1"),
    system: "Answer the customer's order question with the lookup tool.",
    prompt: question,
    tools: { lookupOrder },
    stopWhen: stepCountIs(2),
    telemetry: { functionId: "order-agent" },
  });
  return text;
}
