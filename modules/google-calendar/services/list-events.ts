import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * List events from a Google Calendar.
 * Exposed as API + MCP tool.
 */
export const listEvents = defineService({
  inputSchema: z.object({
    calendarId: z.string().min(1),
    timeMin: z.string().optional(),
    timeMax: z.string().optional(),
    maxResults: z.number().min(1).max(100).optional().default(10),
  }),
  outputSchema: z.object({
    events: z.array(z.object({
      eventId: z.string(),
      summary: z.string(),
      startTime: z.string(),
      endTime: z.string(),
      status: z.string(),
    })),
    resultCount: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/google-calendar/list",
      method: "POST",
      description: "List events from a Google Calendar",
      tags: ["google-calendar"],
      auth: true,
      permission: "google-calendar:read",
    },
    mcp: {
      name: "list_google_calendar_events",
      description: "List upcoming events from a Google Calendar",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });

    const calendar = google.calendar({ version: "v3", auth });

    const res = await calendar.events.list({
      calendarId: input.calendarId,
      timeMin: input.timeMin,
      timeMax: input.timeMax,
      maxResults: input.maxResults,
      singleEvents: true,
      orderBy: "startTime",
    });

    const events = (res.data.items ?? []).map((e) => ({
      eventId: e.id ?? "",
      summary: e.summary ?? "",
      startTime: e.start?.dateTime ?? e.start?.date ?? "",
      endTime: e.end?.dateTime ?? e.end?.date ?? "",
      status: e.status ?? "",
    }));

    return {
      events,
      resultCount: events.length,
    };
  },
});
