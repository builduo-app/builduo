import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Update an existing Google Calendar event.
 * Exposed as API + MCP tool.
 */
export const updateEvent = defineService({
  inputSchema: z.object({
    calendarId: z.string().min(1),
    eventId: z.string().min(1),
    summary: z.string().optional(),
    description: z.string().optional(),
    location: z.string().optional(),
    startTime: z.string().optional(),
    endTime: z.string().optional(),
  }),
  outputSchema: z.object({
    eventId: z.string(),
    summary: z.string(),
    startTime: z.string(),
    endTime: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-calendar/update",
      method: "POST",
      description: "Update an existing Google Calendar event",
      tags: ["google-calendar"],
      auth: true,
      permission: "google-calendar:write",
    },
    mcp: {
      name: "update_google_calendar_event",
      description: "Update an existing event on Google Calendar",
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

    const requestBody: Record<string, unknown> = {};
    if (input.summary !== undefined) requestBody.summary = input.summary;
    if (input.description !== undefined) requestBody.description = input.description;
    if (input.location !== undefined) requestBody.location = input.location;
    if (input.startTime !== undefined) requestBody.start = { dateTime: input.startTime };
    if (input.endTime !== undefined) requestBody.end = { dateTime: input.endTime };

    const res = await calendar.events.patch({
      calendarId: input.calendarId,
      eventId: input.eventId,
      requestBody,
    });

    return {
      eventId: res.data.id ?? input.eventId,
      summary: res.data.summary ?? "",
      startTime: res.data.start?.dateTime ?? res.data.start?.date ?? "",
      endTime: res.data.end?.dateTime ?? res.data.end?.date ?? "",
    };
  },
});
