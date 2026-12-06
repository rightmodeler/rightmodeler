import { generateText, tool } from "ai";
import { z } from "zod";

import { LAYER, modelFor } from "./models";

const routeTicket = tool({
  description: "Send the ticket to a support queue.",
  inputSchema: z.object({
    queue: z.enum(["billing", "shipping", "account", "other"]),
  }),
});

// One forced tool call whose arguments are the answer: no tool runs and no second step follows.
export async function triageTicket(ticket: string) {
  const { toolCalls } = await generateText({
    model: modelFor(LAYER.triage),
    system: "Send the ticket to the right support queue.",
    prompt: ticket,
    tools: { routeTicket },
    toolChoice: "required",
    telemetry: {
      functionId: "triage-ticket",
      recordInputs: false,
      recordOutputs: false,
    },
  });
  return toolCalls[0]?.input;
}
