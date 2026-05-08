import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Delete a Google Calendar event.
 * Exposed as API + MCP tool.
 */
export const deleteEvent = defineService({
  inputSchema: z.object({
    calendarId: z.string().min(1),
    eventId: z.string().min(1),
  }),
  outputSchema: z.object({
    deleted: z.boolean(),
    eventId: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-calendar/delete",
      method: "POST",
      description: "Delete a Google Calendar event",
      tags: ["google-calendar"],
      auth: true,
      permission: "google-calendar:write",
    },
    mcp: {
      name: "delete_google_calendar_event",
      description: "Delete an event from Google Calendar",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });

    const calendar = google.calendar({ version: "v3", auth });

    await calendar.events.delete({
      calendarId: input.calendarId,
      eventId: input.eventId,
    });

    return {
      deleted: true,
      eventId: input.eventId,
    };
  },
});
