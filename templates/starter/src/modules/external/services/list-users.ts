import { z } from "zod";
import { defineService } from "@buildee/framework";
import type { UiSchema } from "@buildee/framework";
import { users } from "../../../db/auth-schema.js";

export const listUsers = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    users: z.array(z.object({
      id: z.string().uuid(),
      email: z.string(),
      name: z.string().nullable(),
      createdAt: z.string().datetime(),
      updatedAt: z.string().datetime(),
    })),
  }),
  exposure: {
    api: {
      path: "/api/external/users",
      method: "GET",
      description: "List all users",
      tags: ["external-users"],
      auth: false,
    },
    mcp: {
      name: "list_users",
      description: "List all users with an interactive table UI",
      ui: { enabled: true },
    },
  },
  handler: async (ctx) => {
    const rows = await (ctx.db as any).select().from(users);
    const userList = rows.map((r: any) => ({
      id: r.id,
      email: r.email,
      name: r.name,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));

    /** UI rendered via MCP Apps protocol (iframe in Builduo + external hosts) */
    const ui: UiSchema = {
      type: "table",
      columns: [
        { key: "name", label: "Name" },
        { key: "email", label: "Email" },
        { key: "createdAt", label: "Created", format: "date" },
      ],
      rows: userList,
      rowActions: [
        {
          type: "button",
          label: "Delete",
          variant: "destructive",
          action: { tool: "delete_user", argsFromRow: ["id"] },
          confirm: "Are you sure you want to delete this user?",
        },
      ],
      emptyMessage: "No users found.",
    };

    return { users: userList, ui };
  },
});
