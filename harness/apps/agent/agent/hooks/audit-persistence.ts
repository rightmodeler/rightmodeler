import { defineHook } from "eve/hooks";

import { persistAgentRecord } from "../lib/persistence.js";

// A wildcard handler never receives the streaming progress records, so every
// event it sees is a recorded fact.
export default defineHook({
  events: {
    async "*"(event, ctx) {
      const eventId = `${ctx.session.id}:${ctx.position.line}:${ctx.position.index}`;
      await persistAgentRecord("audit", eventId, {
        schemaVersion: 1,
        kind: "agent_audit_event",
        eventId,
        emittedAt: ctx.now.toISOString(),
        sessionId: ctx.session.id,
        agent: ctx.agent,
        channel: ctx.channel,
        event,
      });
    },
  },
});
