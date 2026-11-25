/**
 * ctx.notify (D13): notify someone using this app through Builduo, so the app needs no mail or
 * Slack credentials. The person is identified by their pairwise id in this app (`ctx.user.id`,
 * or the id a scheduled run received); Builduo maps it to them, checks they may still use the
 * app, delivers by email or by Slack (each person chooses; email is the default), rate-limits
 * per app and logs the notification.
 *
 * A team destination instead of a person (6.4): `ctx.notify({ channel: "ops" }, message)` posts
 * to the channel the project's editors set up in Builduo under that name: a Slack channel
 * (through the project's Slack connection in OpenConnector) or a webhook.
 *
 * The request is signed with the app's gateway secret (the same HMAC as jobs and identity
 * headers), so Builduo knows which app sent it.
 */
import { gatewaySecrets } from "./gateway-auth.js";
import { hmacSha256Hex } from "./gateway-contract.js";

export const NOTIFY_PATH = "/api/apps/notify";

// ── The request signature ───────────────────────────────────────────

/**
 * An app calling Builduo proves which app it is the same way jobs do: an HMAC with its own
 * gateway secret, so apps need no extra credential. `worker` is the app's worker name
 * (WORKER_NAME); the body is signed as sent. Builduo verifies it with its own copy.
 */
export const APP_WORKER_HEADER = "x-builduo-app";
export const APP_SIGNATURE_HEADER = "x-builduo-app-signature";

export function appRequestSignedString(t: number, worker: string, method: string, path: string, body: string): string {
  return ["app-v1", String(t), worker, method.toUpperCase(), path, body].join("\n");
}

/** `t=<unix seconds>,v1=<hex>` for an app's request to Builduo. */
export async function signAppRequest(
  secret: string,
  req: { worker: string; method: string; path: string; body: string; now?: number },
): Promise<string> {
  const t = Math.floor((req.now ?? Date.now()) / 1000);
  const mac = await hmacSha256Hex(secret, appRequestSignedString(t, req.worker, req.method, req.path, req.body));
  return `t=${t},v1=${mac}`;
}


/**
 * Who to notify: the caller (`ctx.user`), a pairwise user id, or `{ channel }`, a team channel
 * named in Builduo (project → Settings → Notifications).
 */
export type NotifyRecipient = string | { id: string } | { channel: string };
/** A plain message, or a subject and text. */
export type NotifyMessage = string | { subject?: string; text: string };

export interface NotifyResult {
  id: string;
  status: "sent";
  /** How it was delivered. */
  via?: "email" | "slack" | "webhook";
}

export class NotifyError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "NotifyError";
  }
}

export type Notify = (user: NotifyRecipient, message: NotifyMessage) => Promise<NotifyResult>;

/** Builduo's origin: BUILDUO_URL, else the origin of JWKS_URL (both set by Builduo). */
export function builduoOrigin(env: Record<string, unknown>): string | null {
  const explicit = env["BUILDUO_URL"];
  if (typeof explicit === "string" && explicit) return explicit.replace(/\/+$/, "");
  const jwks = env["JWKS_URL"];
  if (typeof jwks === "string" && jwks) {
    try {
      return new URL(jwks).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function createNotifier(env: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Notify {
  return async (user, message) => {
    const channel = user && typeof user === "object" && "channel" in user ? user.channel : undefined;
    const to = typeof user === "string" ? user : user && typeof user === "object" && "id" in user ? user.id : undefined;
    if (!to && !channel) {
      throw new NotifyError("ctx.notify needs a user (pass ctx.user or a user id) or { channel: \"name\" }", 400, "NO_RECIPIENT");
    }
    const { subject, text } = typeof message === "string" ? { subject: undefined, text: message } : message;
    if (!text) throw new NotifyError("ctx.notify needs a message", 400, "EMPTY_MESSAGE");

    const origin = builduoOrigin(env);
    const worker = typeof env["WORKER_NAME"] === "string" ? (env["WORKER_NAME"] as string) : "";
    const [secret] = gatewaySecrets(env);
    if (!origin || !worker || !secret) {
      throw new NotifyError(
        "ctx.notify isn't available: the app is missing BUILDUO_URL/JWKS_URL, WORKER_NAME or its gateway secret (set by Builduo on deploy)",
        500,
        "NOT_CONFIGURED",
      );
    }

    // A fresh id per request: Builduo refuses one it has already seen, so a captured request
    // can't be replayed within the signature window
    const body = JSON.stringify({ ...(channel ? { channel } : { to }), subject, text, requestId: crypto.randomUUID() });
    const signature = await signAppRequest(secret, { worker, method: "POST", path: NOTIFY_PATH, body });
    const res = await fetchImpl(`${origin}${NOTIFY_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        [APP_WORKER_HEADER]: worker,
        [APP_SIGNATURE_HEADER]: signature,
      },
      body,
    });
    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON answer: reported below by status
    }
    if (!res.ok) {
      throw new NotifyError(
        typeof payload.message === "string" ? payload.message : `Builduo answered ${res.status}`,
        res.status,
        typeof payload.code === "string" ? payload.code : "FAILED",
      );
    }
    const via = payload.via === "email" || payload.via === "slack" || payload.via === "webhook" ? payload.via : undefined;
    return { id: String(payload.id ?? ""), status: "sent", ...(via ? { via } : {}) };
  };
}
