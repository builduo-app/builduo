import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Read data from a Google Sheets range.
 * Exposed as API + MCP tool.
 */
export const readSheet = defineService({
  inputSchema: z.object({
    spreadsheetId: z.string().min(1),
    range: z.string().min(1).describe("A1 notation, e.g. 'Sheet1!A1:D10'"),
  }),
  outputSchema: z.object({
    values: z.array(z.array(z.string())),
    rowCount: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/google-sheets/read",
      method: "POST",
      description: "Read data from a Google Sheets range",
      tags: ["google-sheets"],
      auth: true,
      permission: "google-sheets:read",
    },
    mcp: {
      name: "read_google_sheet",
      description: "Read data from a Google Sheets spreadsheet by ID and range (A1 notation)",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });

    const sheets = google.sheets({ version: "v4", auth });
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: input.spreadsheetId,
      range: input.range,
    });

    const values = (res.data.values as string[][]) ?? [];

    return {
      values,
      rowCount: values.length,
    };
  },
});
