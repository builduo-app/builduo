import { defineService, ServiceError } from "@buildee/framework";
import { z } from "zod";
import { tasks } from "../schemas/db.js";
import { gte, lte, and, sql } from "drizzle-orm";
import type { ServiceContext } from "@buildee/framework";

// ── Schemas ─────────────────────────────────────────────────────────

const baseInput = z.object({
  format: z.enum(["csv", "pdf", "json"]).default("json"),
  dateFrom: z.string().datetime().optional(),
  dateTo: z.string().datetime().optional(),
});

/**
 * The queue message includes the original input plus a jobId and type
 * field added by the API handler when enqueuing.
 */
const queuePayload = baseInput.extend({
  jobId: z.string().uuid(),
  type: z.literal("export-report"),
});

type TaskRow = {
  id: string;
  title: string;
  description: string | null;
  dueDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
  userId: string;
};

// ── Report Generators ───────────────────────────────────────────────

function generateJsonReport(rows: TaskRow[]): string {
  return JSON.stringify(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      dueDate: r.dueDate?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    null,
    2,
  );
}

function generateCsvReport(rows: TaskRow[]): string {
  const header = "id,title,description,dueDate,createdAt";
  const escape = (v: string | null) => {
    if (v == null) return "";
    // Wrap in quotes if the value contains commas, quotes, or newlines
    if (/[",\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
  };
  const lines = rows.map(
    (r) =>
      [
        r.id,
        escape(r.title),
        escape(r.description),
        r.dueDate?.toISOString() ?? "",
        r.createdAt.toISOString(),
      ].join(","),
  );
  return [header, ...lines].join("\n");
}

function generatePdfReport(rows: TaskRow[]): string {
  // Minimal plain-text representation — swap for a real PDF library
  // (e.g. pdf-lib) when production-ready.
  const lines = [
    "TASK EXPORT REPORT",
    `Generated: ${new Date().toISOString()}`,
    `Total tasks: ${rows.length}`,
    "─".repeat(60),
    ...rows.map(
      (r) =>
        `[${r.id}] ${r.title}${r.dueDate ? ` (due ${r.dueDate.toISOString()})` : ""}`,
    ),
  ];
  return lines.join("\n");
}

const CONTENT_TYPES: Record<string, string> = {
  json: "application/json",
  csv: "text/csv",
  pdf: "text/plain", // plain-text stub; swap to application/pdf with real lib
};

const FILE_EXTENSIONS: Record<string, string> = {
  json: "json",
  csv: "csv",
  pdf: "txt",
};

// ── Queue-side: actual report generation ────────────────────────────

async function processReport(ctx: ServiceContext, payload: z.infer<typeof queuePayload>) {
  const { jobId, format, dateFrom, dateTo } = payload;
  const db = ctx.db as import("drizzle-orm/neon-http").NeonHttpDatabase<Record<string, unknown>>;

  console.log(`[export-report] Processing job ${jobId} (format=${format})`);

  // Build date filters
  const filters = [];
  if (dateFrom) filters.push(gte(tasks.createdAt, new Date(dateFrom)));
  if (dateTo) filters.push(lte(tasks.createdAt, new Date(dateTo)));

  const rows = (await db
    .select()
    .from(tasks)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(tasks.createdAt)) as TaskRow[];

  // Generate report content
  let content: string;
  switch (format) {
    case "csv":
      content = generateCsvReport(rows);
      break;
    case "pdf":
      content = generatePdfReport(rows);
      break;
    case "json":
    default:
      content = generateJsonReport(rows);
      break;
  }

  // Upload to R2
  const ext = FILE_EXTENSIONS[format] ?? "json";
  const key = `reports/${jobId}.${ext}`;

  await ctx.r2.put(key, content, {
    httpMetadata: { contentType: CONTENT_TYPES[format] ?? "application/json" },
    customMetadata: {
      jobId,
      format,
      taskCount: String(rows.length),
      generatedAt: new Date().toISOString(),
    },
  });

  console.log(`[export-report] Job ${jobId} complete — uploaded ${key} (${rows.length} tasks)`);
}

// ── Service Definition ──────────────────────────────────────────────

/**
 * Export a task report — exposed as both an API endpoint and a queue worker.
 *
 * API path:  enqueues the job and returns immediately with a jobId.
 * Queue path: picks up the message, queries tasks, generates the report
 *             in the requested format, and uploads it to R2.
 */
export const exportReport = defineService({
  inputSchema: baseInput,
  outputSchema: z.object({
    queued: z.boolean(),
    jobId: z.string().uuid(),
  }),
  exposure: {
    api: {
      path: "/api/tasks/export",
      method: "POST",
      description: "Queue a task report export for async processing",
      tags: ["tasks"],
      auth: true,
      permission: "tasks:export",
    },
    queue: {
      name: "TASK_QUEUE",
      batchSize: 5,
      retries: 3,
    },
  },
  handler: async (ctx, input) => {
    // ── Queue consumer path ───────────────────────────────────────
    // When the QueueWorker invokes this handler, message.body contains
    // the full payload including jobId and type.
    const parsed = queuePayload.safeParse(input);
    if (parsed.success) {
      await processReport(ctx, parsed.data);
      // Return value is ignored by QueueWorker, but satisfies the type
      return { queued: true, jobId: parsed.data.jobId };
    }

    // ── API path ──────────────────────────────────────────────────
    const jobId = crypto.randomUUID();

    await ctx.enqueue("TASK_QUEUE", {
      jobId,
      type: "export-report" as const,
      ...input,
    });

    return {
      queued: true,
      jobId,
    };
  },
});
