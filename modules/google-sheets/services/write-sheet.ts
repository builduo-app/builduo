import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Write (overwrite) data to a Google Sheets range.
 * Exposed as API + MCP tool.
 */
export const writeSheet = defineService({
  inputSchema: z.object({
    spreadsheetId: z.string().min(1),
    range: z.string().min(1).describe("A1 notation, e.g. 'Sheet1!A1:D10'"),
    values: z.array(z.array(z.string())).min(1),
  }),
  outputSchema: z.object({
    updatedRange: z.string(),
    updatedRows: z.number(),
    updatedColumns: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/google-sheets/write",
      method: "POST",
      description: "Write data to a Google Sheets range (overwrites existing)",
      tags: ["google-sheets"],
      auth: true,
      permission: "google-sheets:write",
    },
    mcp: {
      name: "write_google_sheet",
      description: "Write (overwrite) data to a Google Sheets range",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });

    const sheets = google.sheets({ version: "v4", auth });
    const res = await sheets.spreadsheets.values.update({
      spreadsheetId: input.spreadsheetId,
      range: input.range,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: input.values },
    });

    return {
      updatedRange: res.data.updatedRange ?? input.range,
      updatedRows: res.data.updatedRows ?? 0,
      updatedColumns: res.data.updatedColumns ?? 0,
    };
  },
});
