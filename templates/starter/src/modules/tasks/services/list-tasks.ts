import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * List tasks — exposed as both an API endpoint and an MCP tool.
 * Demonstrates API + MCP dual exposure with GET method.
 */
export const listTasks = defineService({
  inputSchema: z.object({
    limit: z.number().int().min(1).max(100).optional().default(20),
    offset: z.number().int().min(0).optional().default(0),
  }),
  outputSchema: z.object({
    tasks: z.array(
      z.object({
        id: z.string().uuid(),
        title: z.string(),
        description: z.string().nullable(),
        dueDate: z.string().datetime().nullable(),
        createdAt: z.string().datetime(),
      }),
    ),
    total: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/tasks",
      method: "GET",
      description: "List tasks with pagination",
      tags: ["tasks"],
      auth: true,
      permission: "tasks:read",
    },
    mcp: {
      name: "list_tasks",
      description: "List tasks with optional pagination (limit and offset)",
    },
  },
  handler: async (_ctx, input) => {
    // Placeholder: in production this would query the database
    const sampleTasks = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        title: "Sample task",
        description: "This is a placeholder task",
        dueDate: null,
        createdAt: new Date().toISOString(),
      },
    ];

    return {
      tasks: sampleTasks.slice(input.offset, input.offset + input.limit),
      total: sampleTasks.length,
    };
  },
});
