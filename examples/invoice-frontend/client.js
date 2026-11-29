/**
 * A client generated at runtime from an app's /openapi.json (D39): one function per operation,
 * named by its operationId (`listInvoices`, `addInvoice`, ...). Path parameters are filled from
 * the input, GET/DELETE send the rest as the query string, POST/PUT/PATCH as a JSON body. Errors
 * come back in the API's envelope `{ error, message, details? }` and are thrown as ApiError.
 *
 * Plain JavaScript with no dependencies, so it runs in the browser (index.html) and in Node
 * (the release gate test). A code generator (openapi-typescript, orval, ...) given the same
 * document produces the typed equivalent.
 */

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error ?? "ERROR";
    this.details = body?.details;
  }
}

/**
 * @param {string} openapiUrl  the app's document, e.g. https://invoices-k3f9.builduo.app/openapi.json
 * @param {{ token?: () => string | null | Promise<string | null>, fetch?: typeof fetch }} [opts]
 */
export async function createClient(openapiUrl, opts = {}) {
  const http = opts.fetch ?? ((...a) => fetch(...a));
  const res = await http(openapiUrl, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
  const doc = await res.json();
  const base = (doc.servers?.[0]?.url ?? new URL(openapiUrl).origin).replace(/\/+$/, "");

  const operations = {};
  for (const [template, item] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(item)) {
      if (!op?.operationId) continue;
      const pathParams = (op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name);
      const hasBody = ["post", "put", "patch"].includes(method);
      const isPublic = Array.isArray(op.security) && op.security.length === 0;
      operations[op.operationId] = async (input = {}) => {
        const rest = { ...input };
        let path = template;
        for (const name of pathParams) {
          path = path.replace(`{${name}}`, encodeURIComponent(String(rest[name])));
          delete rest[name];
        }
        const url = new URL(base + path);
        if (!hasBody) {
          for (const [k, v] of Object.entries(rest)) {
            if (v !== undefined) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
          }
        }
        const headers = { Accept: "application/json" };
        const token = isPublic ? null : await opts.token?.();
        if (token) headers.Authorization = `Bearer ${token}`;
        if (hasBody) headers["Content-Type"] = "application/json";
        const reply = await http(url, {
          method: method.toUpperCase(),
          headers,
          ...(hasBody && Object.keys(rest).length ? { body: JSON.stringify(rest) } : {}),
        });
        const body = await reply.json().catch(() => null);
        if (!reply.ok) throw new ApiError(reply.status, body);
        return body;
      };
    }
  }

  const oauth = doc.components?.securitySchemes?.oauth2?.flows?.authorizationCode ?? null;
  return { operations, oauth, appUrl: base, document: doc };
}
