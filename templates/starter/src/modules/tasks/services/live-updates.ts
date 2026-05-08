import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Live task updates — exposed via WebSocket transport.
 *
 * The `websocket` callbacks contain the core logic. The framework's
 * generic WebSocketServiceDO delegates lifecycle events to these
 * handlers, so you never need to write a custom Durable Object.
 */
export const liveUpdates = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  exposure: {
    api: {
      path: "/api/tasks/live",
      method: "GET",
      description: "Real-time task updates via WebSocket",
      tags: ["tasks"],
      transport: "websocket",
      auth: true,
    },
  },
  websocket: {
    onOpen: async (_ctx, ws) => {
      ws.send(JSON.stringify({ type: "connected", message: "Welcome to live task updates" }));
    },
    onMessage: async (_ctx, ws, message) => {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text);
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "Invalid JSON" }));
        return;
      }

      // Example: echo back with a timestamp
      ws.send(JSON.stringify({
        type: "update",
        received: parsed,
        timestamp: new Date().toISOString(),
      }));
    },
    onClose: async (_ctx, _ws, code, reason) => {
      console.log(`[live-updates] Client disconnected: code=${code}, reason="${reason}"`);
    },
  },
  // Not called for WebSocket services — exists to satisfy the type contract
  handler: async () => ({}),
});
