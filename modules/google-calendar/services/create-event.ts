import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Create a new Google Calendar event.
 * Exposed as API + MCP tool.
 */
export const createEvent = defineService({
  inputSchema: z.object({
    calendarId: z.string().min(1),
    summary: z.string().min(1),
    startTime: z.string().min(1),
    endTime: z.string().min(1),
    description: z.string().optional(),
    location: z.string().optional(),
  }),
  outputSchema: z.object({
    eventId: z.string(),
    summary: z.string(),
    startTime: z.string(),
    endTime: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-calendar/create",
      method: "POST",
      description: "Create a new Google Calendar event",
      tags: ["google-calendar"],
      auth: true,
      permission: "google-calendar:write",
    },
    mcp: {
      name: "create_google_calendar_event",
      description: "Create a new event on Google Calendar",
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

    const res = await calendar.events.insert({
      calendarId: input.calendarId,
      requestBody: {
        summary: input.summary,
        description: input.description,
        location: input.location,
        start: { dateTime: input.startTime },
        end: { dateTime: input.endTime },
      },
    });

    return {
      eventId: res.data.id ?? "",
      summary: res.data.summary ?? input.summary,
      startTime: res.data.start?.dateTime ?? input.startTime,
      endTime: res.data.end?.dateTime ?? input.endTime,
    };
  },
});
