import { DurableObject } from "cloudflare:workers";
import type { ServiceContext, ServiceDefinition, WebSocketHandler } from "./types.js";

/**
 * Serializable registration for a WebSocket service handler.
 * Stored in DO storage so the handler can be looked up after hibernation.
 */
interface WSServiceRegistration {
  path: string;
  handler: WebSocketHandler;
}

/**
 * A generic Durable Object that supports multiple independent WebSocket
 * services. Each service registers its `WebSocketHandler` callbacks by
 * path. When a WebSocket upgrade request arrives, the DO looks up the
 * handler for that path and delegates all lifecycle events to it.
 *
 * This allows developers to write WebSocket logic directly in their
 * service definitions without creating custom Durable Objects.
 */
export class WebSocketServiceDO extends DurableObject<CloudflareBindings> {
  /**
   * In-memory map of path → { handler, service }.
   * Populated by the worker entry point via `registerHandler()` before
   * any WebSocket connections are accepted.
   */
  private static handlerRegistry = new Map<
    string,
    { handler: WebSocketHandler; createContext: () => ServiceContext }
  >();

  /**
   * Register a WebSocket service handler for a given path.
   * Called at startup from the worker entry point.
   */
  static registerHandler(
    path: string,
    handler: WebSocketHandler,
    createContext: () => ServiceContext,
  ): void {
    WebSocketServiceDO.handlerRegistry.set(path, { handler, createContext });
  }

  /** Clear all registered handlers (useful for testing). */
  static clearHandlers(): void {
    WebSocketServiceDO.handlerRegistry.clear();
  }

  /** Get the handler registry (useful for testing). */
  static getHandlerRegistry(): Map<
    string,
    { handler: WebSocketHandler; createContext: () => ServiceContext }
  > {
    return WebSocketServiceDO.handlerRegistry;
  }

  /**
   * Accept WebSocket upgrade requests.
   * The path is extracted from the URL to look up the correct handler.
   */
  async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 400 });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    this.ctx.acceptWebSocket(server, [path]);

    const registration = WebSocketServiceDO.handlerRegistry.get(path);
    if (registration?.handler.onOpen) {
      try {
        const ctx = registration.createContext();
        await registration.handler.onOpen(ctx, server);
      } catch (err) {
        console.error(`[WebSocketServiceDO] onOpen error for "${path}":`, err);
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const path = this.getPathFromWebSocket(ws);
    const registration = path
      ? WebSocketServiceDO.handlerRegistry.get(path)
      : undefined;

    if (!registration) {
      console.error(
        `[WebSocketServiceDO] No handler registered for path "${path}"`,
      );
      ws.send(
        JSON.stringify({ type: "error", error: "No handler for this path" }),
      );
      return;
    }

    try {
      const ctx = registration.createContext();
      await registration.handler.onMessage(ctx, ws, message);
    } catch (err) {
      const errorMsg =
        err instanceof Error ? err.message : "Unknown error";
      console.error(
        `[WebSocketServiceDO] onMessage error for "${path}": ${errorMsg}`,
      );
      ws.send(
        JSON.stringify({ type: "error", error: errorMsg }),
      );
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    const path = this.getPathFromWebSocket(ws);
    const registration = path
      ? WebSocketServiceDO.handlerRegistry.get(path)
      : undefined;

    if (registration?.handler.onClose) {
      try {
        const ctx = registration.createContext();
        await registration.handler.onClose(ctx, ws, code, reason, wasClean);
      } catch (err) {
        console.error(
          `[WebSocketServiceDO] onClose error for "${path}":`,
          err,
        );
      }
    } else {
      console.log(
        `[WebSocketServiceDO] WebSocket closed: path="${path}", code=${code}, reason="${reason}"`,
      );
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const path = this.getPathFromWebSocket(ws);
    const registration = path
      ? WebSocketServiceDO.handlerRegistry.get(path)
      : undefined;

    if (registration?.handler.onError) {
      try {
        const ctx = registration.createContext();
        await registration.handler.onError(ctx, ws, error);
      } catch (err) {
        console.error(
          `[WebSocketServiceDO] onError handler failed for "${path}":`,
          err,
        );
      }
    } else {
      const msg =
        error instanceof Error ? error.message : "Unknown WebSocket error";
      console.error(
        `[WebSocketServiceDO] WebSocket error for "${path}": ${msg}`,
      );
    }
  }

  private getPathFromWebSocket(ws: WebSocket): string | undefined {
    const tags = this.ctx.getTags(ws);
    return tags?.[0];
  }
}
