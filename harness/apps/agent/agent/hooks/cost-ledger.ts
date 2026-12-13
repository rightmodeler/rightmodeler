import { defineHook } from "eve/hooks";

import { persistAgentRecord } from "../lib/persistence.js";

export default defineHook({
  events: {
    async "usage.recorded"(event, ctx) {
      const { usage } = event.data;
      const turnId = event.scope?.turnId ?? ctx.turn?.id;
      if (usage.costUsd === undefined || turnId === undefined) return;
      // A position never changes, so it keys the record across retried steps.
      const eventId = `${ctx.session.id}:${ctx.position.line}:${ctx.position.index}`;
      await persistAgentRecord("spend", eventId, {
        schemaVersion: 1,
        kind: "agent_spend",
        eventId,
        emittedAt: ctx.now.toISOString(),
        sessionId: ctx.session.id,
        turnId,
        agent: ctx.agent.name,
        channel: ctx.channel.kind ?? null,
        costUsd: usage.costUsd,
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        },
      });
    },
  },
});
