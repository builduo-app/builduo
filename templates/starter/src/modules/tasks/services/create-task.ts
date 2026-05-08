import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Create a new task — exposed as both an API endpoint and an MCP tool.
 * Demonstrates API + MCP dual exposure.
 */
export const createTask = defineService({
  inputSchema: z.object({
    title: z.string().min(1).max(200),
    description: z.string().optional(),
    dueDate: z.string().datetime().optional(),
  }),
  outputSchema: z.object({
    id: z.string().uuid(),
    title: z.string(),
    createdAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/tasks",
      method: "POST",
      description: "Create a new task",
      tags: ["tasks"],
      auth: true,
      permission: "tasks:create",
    },
    mcp: {
      name: "create_task",
      description: "Create a new task with a title and optional description",
    },
  },
  handler: async (_ctx, input) => {
    // Placeholder: in production this would insert into the database
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    return {
      id,
      title: input.title,
      createdAt: now,
    };
  },
});
