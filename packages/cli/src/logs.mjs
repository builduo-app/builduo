/** builduo logs: recent tool calls and errors, from Builduo's get_logs (redacted the same way). */
import { client } from "./api.mjs";
import { builduoUrl } from "./config.mjs";
import { requireLink } from "./project.mjs";

export function formatEntry(e) {
  const time = e.at.replace("T", " ").replace(/\.\d+Z$/, "Z");
  if (e.kind === "tool_call") {
    const io = e.input !== undefined ? `  input=${JSON.stringify(e.input)}` : "";
    return `${time}  ${e.status === "error" ? "ERROR" : "call "}  ${e.tool}  ${e.ms}ms  ${e.caller}${io}`;
  }
  const what = e.message ?? [e.errorClass, e.request, e.status, e.outcome].filter(Boolean).join("  ");
  return `${time}  ${String(e.level).toUpperCase().padEnd(5)}  ${what}`;
}

const key = (e) => JSON.stringify([e.at, e.kind, e.tool ?? null, e.message ?? e.request ?? null, e.ms ?? null]);

export async function logs(dir, flags = {}, log = console.log) {
  const link = flags.project ? null : requireLink(dir);
  const projectId = flags.project ?? link.projectId;
  const api = client(builduoUrl(flags, link));
  const qs = (since) =>
    new URLSearchParams(
      Object.entries({ since, level: flags.level, tool: flags.tool, limit: flags.limit }).filter(([, v]) => v !== undefined),
    ).toString();

  const first = await api.get(`/projects/${projectId}/logs?${qs(flags.since ?? "1h")}`);
  const seen = new Set();
  const print = (entries) => {
    for (const e of [...entries].reverse()) {
      if (seen.has(key(e))) continue;
      seen.add(key(e));
      log(flags.json ? JSON.stringify(e) : formatEntry(e));
    }
  };
  if (!first.entries.length && !flags.follow) log(`No logs since ${first.since}.`);
  print(first.entries);
  if (first.workerLogsError) log(`(app logs unavailable: ${first.workerLogsError})`);
  if (!flags.follow) return first;

  for (;;) {
    await new Promise((r) => setTimeout(r, Number(flags.interval ?? 5) * 1000));
    const next = await api.get(`/projects/${projectId}/logs?${qs("5m")}`);
    print(next.entries);
  }
}
