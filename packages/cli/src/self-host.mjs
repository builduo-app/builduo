/**
 * builduo self-host (phase 4.1): turn a Builduo Workers project into a self-hosted deployment on
 * your own Cloudflare account, with @builduo/gateway in front and sign-in from @builduo/issuer
 * (or your own OpenID provider).
 *
 *   --layout single     one worker: app + gateway (+ issuer). A generated entry file routes
 *                       requests; src/index.ts is never edited.
 *   --layout separate   the app, a gateway worker and an issuer worker, in gateway/ and issuer/.
 *   --auth issuer|oidc  the built-in issuer, or an existing provider (--issuer-url).
 *   --database postgres|none   the app's database (ctx.db): any Postgres (Neon, Supabase, RDS, your
 *                       own server), or none. Asked when the project has a Postgres schema. A
 *                       project on D1 (a SQLite schema) gets its D1 database created and bound
 *                       as DB, with no question.
 *   --db-connection hyperdrive|direct   through Cloudflare Hyperdrive (pooled; recommended) or a
 *                       DATABASE_URL secret. The connection string is never a flag (shell
 *                       history): it's asked for, hidden, or read from BUILDUO_DATABASE_URL.
 *                       Migrations in drizzle/ are applied with it (the first one generated).
 *
 * The command runs the wrangler steps itself after one confirmation (--yes skips it). Choices are
 * recorded in builduo.self-host.json (no secrets), so a re-run proposes the same answers, sets
 * only missing secrets, and refuses to change the layout or the issuer URL without --force.
 * `--check` verifies the deployment against the record.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyEdits, modify, parse as parseJsonc } from "jsonc-parser";
import { CliError } from "./errors.mjs";
import { createPrompter, interactive } from "./prompt.mjs";
import { deployedUrl, secretNames, wrangler } from "./wrangler.mjs";
import { projectDatabase } from "./database.mjs";

export const STATE_FILE = "builduo.self-host.json";
const GENERATED_MARK = "builduo-self-host-hash:";

/** The issuer's paths at the root of its URL (kept in step with @builduo/issuer's ISSUER_PATHS). */
export const ISSUER_PATHS = ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server", "/.well-known/jwks.json", "/oauth/*", "/sign-in", "/sign-in/*", "/sign-out"];

export function isIssuerPath(p) {
  return ISSUER_PATHS.some((x) => (x.endsWith("/*") ? p.startsWith(x.slice(0, -1)) || p === x.slice(0, -2) : p === x));
}

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
const trimSlash = (u) => String(u).replace(/\/+$/, "");
const csv = (v) =>
  String(v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const isWorkersDev = (u) => !!u && /\.workers\.dev$/i.test(new URL(u).hostname);

// ── The project ───────────────────────────────────────────────────

function readProject(dir) {
  const pkgPath = path.join(dir, "package.json");
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, "utf8")) : {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const config = ["wrangler.jsonc", "wrangler.json"].find((f) => fs.existsSync(path.join(dir, f)));
  if (!config) {
    if (fs.existsSync(path.join(dir, "wrangler.toml"))) throw new CliError("builduo self-host needs wrangler.jsonc (or wrangler.json); this project uses wrangler.toml.");
    if (deps["@builduo/node"]) {
      throw new CliError(
        "Node apps (@builduo/node) aren't supported by `builduo self-host` yet.\nSet up the gateway in front of your server by hand: see oss/docs/self-hosting.md (\"Node\").",
      );
    }
    throw new CliError("No wrangler.jsonc here. Run `builduo self-host` in a Builduo Workers project.");
  }
  const text = fs.readFileSync(path.join(dir, config), "utf8");
  const parsed = parseJsonc(text, [], { allowTrailingComma: true });
  if (!parsed?.name) throw new CliError(`${config} has no "name".`);
  const kind = projectDatabase(dir);
  const hasSchema = !!kind && fs.existsSync(path.join(dir, "drizzle.config.ts"));
  return { pkg, deps, configFile: config, text, config: parsed, name: parsed.name, hasSchema, kind };
}

function readState(dir) {
  const p = path.join(dir, STATE_FILE);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    throw new CliError(`${STATE_FILE} isn't valid JSON. Fix or delete it.`);
  }
}

function writeIfChanged(dir, rel, content, written) {
  const abs = path.join(dir, rel);
  const before = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  if (before === content) return;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  written.push(rel);
}

/** The app's own paths: static files there would shadow the app, the gateway or sign-in. */
const RESERVED_PAGE_PATHS = [/^\/mcp(\/|$)/, /^\/api(\/|$)/, /^\/openapi\.json$/, /^\/doc$/, /^\/\.well-known(\/|$)/, /^\/oauth(\/|$)/, /^\/sign-in(\/|\.html$|$)/, /^\/sign-out(\/|\.html$|$)/, /^\/__/];

/** Files in the project's static assets folder at the app's own paths, as project paths. */
export function assetClashes(dir, config) {
  const rel = config?.assets?.directory;
  if (!rel) return [];
  const root = path.join(dir, rel);
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name !== ".assetsignore") {
        const url = `/${path.relative(root, abs).split(path.sep).join("/")}`;
        if (RESERVED_PAGE_PATHS.some((re) => re.test(url))) out.push(path.posix.join(String(rel).replace(/^\.\//, ""), url.slice(1)));
      }
    }
  };
  walk(root);
  return out.sort();
}

// ── Answers ───────────────────────────────────────────────────────

const LAYOUT_QUESTION = "Where should sign-in and the gateway run?";
const LAYOUTS = [
  { value: "single", label: "single: one worker, one deploy. Simplest, for one app and a small trusted team (recommended)" },
  { value: "separate", label: "separate: own workers for the gateway and sign-in. Keeps the signing key and user table out of app code, survives bad app deploys, can serve several apps" },
];
const AUTHS = [
  { value: "issuer", label: "issuer: built-in sign-in by email link (@builduo/issuer), no identity provider needed (recommended)" },
  { value: "oidc", label: "oidc: an OpenID provider you already have (Okta, Auth0, Keycloak, …)" },
];

const DATABASES = [
  { value: "postgres", label: "postgres: a Postgres database: Neon (free tier at neon.com), Supabase, RDS or your own server (recommended)" },
  { value: "none", label: "none: the app doesn't store data (no ctx.db)" },
];
const CONNECTIONS = [
  { value: "hyperdrive", label: "hyperdrive: through Cloudflare Hyperdrive, which pools connections near your database; faster from Workers (recommended)" },
  { value: "direct", label: "direct: the worker connects with a DATABASE_URL secret" },
];
const POSTGRES_URL = /^postgres(ql)?:\/\/[^\s]+$/i;

async function gather(project, state, flags) {
  const ask = interactive() ? createPrompter() : null;
  const missing = [];
  try {
    const pick = async (flag, recorded, choices, question, fallback) => {
      const v = flags[flag] ?? recorded;
      if (v !== undefined && v !== true) {
        if (!choices.some((c) => c.value === v)) throw new CliError(`--${flag} must be ${choices.map((c) => c.value).join(" or ")}`);
        return v;
      }
      if (ask) return ask.choose(question, choices, fallback);
      missing.push(`--${flag} ${choices.map((c) => c.value).join("|")}`);
      return null;
    };
    const text = async (flag, recorded, question, { required = null, fallback = "" } = {}) => {
      const v = flags[flag];
      if (typeof v === "string") return v.trim();
      if (recorded !== undefined && recorded !== null) return recorded;
      if (ask) return ask.ask(question, fallback);
      if (required) missing.push(required);
      return fallback;
    };

    const layout = await pick("layout", state?.layout, LAYOUTS, LAYOUT_QUESTION, "single");
    const auth = await pick("auth", state?.auth, AUTHS, "How should people sign in?", "issuer");
    const customUrl = await text("app-url", state?.customUrl, "The app's custom domain, e.g. https://tools.example.com (Enter to use workers.dev)");

    const a = { layout, auth, customUrl: customUrl ? trimSlash(customUrl) : "", appName: "", allowedEmails: [], allowedDomains: [], openSignUp: false, mailFrom: "", issuerUrl: "", customIssuerUrl: "" };
    if (auth === "oidc") {
      a.issuerUrl = trimSlash(await text("issuer-url", state?.auth === "oidc" ? state.issuerUrl : undefined, "Your provider's issuer URL, exactly as its tokens carry it", { required: "--issuer-url https://your-provider.example.com" }));
    }
    if (auth === "issuer") {
      if (layout === "separate") {
        const c = await text("issuer-url", state?.layout === "separate" ? state.customIssuerUrl : undefined, "A custom domain for sign-in, e.g. https://auth.example.com (Enter to use workers.dev)");
        a.customIssuerUrl = c ? trimSlash(c) : "";
      }
      const given = flags["allowed-emails"] !== undefined || flags["allowed-domains"] !== undefined || flags["open-sign-up"];
      if (given) {
        a.allowedEmails = csv(flags["allowed-emails"] === true ? "" : flags["allowed-emails"]).map((e) => e.toLowerCase());
        a.allowedDomains = csv(flags["allowed-domains"] === true ? "" : flags["allowed-domains"]).map((d) => d.toLowerCase().replace(/^@/, ""));
        a.openSignUp = flags["open-sign-up"] === true || flags["open-sign-up"] === "true";
      } else if (state?.auth === "issuer") {
        a.allowedEmails = state.allowedEmails ?? [];
        a.allowedDomains = state.allowedDomains ?? [];
        a.openSignUp = !!state.openSignUp;
      } else if (ask) {
        a.allowedDomains = csv(await ask.ask("Email domains whose people may sign in, comma-separated (e.g. acme.com)")).map((d) => d.toLowerCase().replace(/^@/, ""));
        a.allowedEmails = csv(await ask.ask("Individual email addresses that may sign in, comma-separated (optional)")).map((e) => e.toLowerCase());
      }
      if (!a.allowedEmails.length && !a.allowedDomains.length && !a.openSignUp) {
        missing.push("--allowed-domains acme.com and/or --allowed-emails ada@acme.com (or --open-sign-up to let anyone sign in)");
      }
      a.mailFrom = await text("mail-from", state?.mailFrom, "Sender address for sign-in links (its domain must be onboarded to Cloudflare Email Service)", {
        required: "--mail-from sign-in@yourdomain.com",
      });
      if (!a.mailFrom && !missing.some((m) => m.startsWith("--mail-from"))) missing.push("--mail-from sign-in@yourdomain.com");
    }
    a.appName = await text("app-name", state?.appName, "The name people see when signing in", { fallback: project.pkg.name ?? project.name });

    // The app's database. No schema, no question (unless --database says otherwise)
    const recordedDb = state?.database;
    // A project on D1 has its database decided by its code: no question
    const isD1 = project.kind === "d1";
    if (isD1 && flags.database !== undefined && flags.database !== "d1" && flags.database !== "none") {
      throw new CliError("This project's schema is SQLite (Cloudflare D1), so its database is D1. To use Postgres, move the schema to pg-core first.");
    }
    if (!isD1 && flags.database === "d1") {
      throw new CliError("--database d1 needs a SQLite schema (sqliteTable, dialect \"sqlite\"): start one with `npm create builduo-app -- --database d1`.");
    }
    // null: not asked (no schema, nothing recorded), so nothing is recorded either
    a.database = isD1 ? (flags.database === "none" ? "none" : "d1") :
      flags.database !== undefined || recordedDb || project.hasSchema
        ? await pick("database", recordedDb?.kind, DATABASES, "Where does the app keep its data (ctx.db)?", "postgres")
        : null;
    a.connection = null;
    a.databaseUrl = "";
    if (a.database === "postgres") {
      a.connection = await pick("db-connection", recordedDb?.kind === "postgres" ? recordedDb.connection : undefined, CONNECTIONS, "How should the worker reach it?", "hyperdrive");
      const firstTime = !(recordedDb?.kind === "postgres" && recordedDb.connection === a.connection);
      const fromEnv = (process.env.BUILDUO_DATABASE_URL ?? "").trim();
      if (fromEnv) a.databaseUrl = fromEnv;
      else if (ask) {
        a.databaseUrl = await ask.secret(
          firstTime
            ? "The database's connection string, postgres://user:password@host/db (hidden; stored in Cloudflare, not in this project)"
            : "The database's connection string, to apply new migrations (hidden; Enter to skip)",
        );
      }
      if (a.databaseUrl && !POSTGRES_URL.test(a.databaseUrl)) throw new CliError("The connection string must start with postgres:// or postgresql://");
      if (firstTime && !a.databaseUrl) missing.push("BUILDUO_DATABASE_URL=postgres://… in the environment (the connection string; never a flag)");
    }
    if (missing.length) {
      throw new CliError(`Missing settings (no terminal to ask in). Pass:\n${missing.map((m) => `  ${m}`).join("\n")}`);
    }
    for (const [name, u] of [["--app-url", a.customUrl], ["--issuer-url", a.issuerUrl || a.customIssuerUrl]]) {
      if (!u) continue;
      let parsed;
      try {
        parsed = new URL(u);
      } catch {
        throw new CliError(`${name} "${u}" is not a URL`);
      }
      if (parsed.protocol !== "https:") throw new CliError(`${name} must use https`);
    }
    return { a, ask };
  } catch (err) {
    ask?.close();
    throw err;
  }
}

// ── Generated files ───────────────────────────────────────────────

function header(text) {
  return text
    .trim()
    .split("\n")
    .map((l) => `// ${l}`)
    .join("\n");
}

/** The single layout's entry file. */
export function generatedWorker(appImport, auth) {
  const body =
    auth === "issuer"
      ? `import app from "${appImport}";
import { createGatewayWorker, type GatewayEnv } from "@builduo/gateway/worker";
import issuerWorker, { isIssuerPath, publicJwks, type IssuerEnv } from "@builduo/issuer/worker";

type Env = GatewayEnv & IssuerEnv & Record<string, unknown>;
type AppHandlers = { fetch(request: Request, env: unknown, ctx: ExecutionContext): Response | Promise<Response>; scheduled?: unknown; queue?: unknown };
const handlers = app as unknown as AppHandlers;

// The gateway reads the issuer's keys straight from the env: it never fetches its own JWKS.
const gateway = createGatewayWorker({ jwks: (env) => publicJwks(env as IssuerEnv) });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Sign-in (/oauth/*, /sign-in*, the issuer's /.well-known/*) goes to the issuer; the rest through the gateway to the app
    if (isIssuerPath(new URL(request.url).pathname)) return issuerWorker.fetch(request, env);
    return gateway.fetch(request, { ...env, APP: { fetch: (req: Request) => Promise.resolve(handlers.fetch(req, env, ctx)) } }, ctx);
  },
  ...(handlers.scheduled ? { scheduled: handlers.scheduled } : {}),
  ...(handlers.queue ? { queue: handlers.queue } : {}),
};
`
      : `import app from "${appImport}";
import gatewayWorker, { type GatewayEnv } from "@builduo/gateway/worker";

type AppHandlers = { fetch(request: Request, env: unknown, ctx: ExecutionContext): Response | Promise<Response>; scheduled?: unknown; queue?: unknown };
const handlers = app as unknown as AppHandlers;

export default {
  fetch(request: Request, env: GatewayEnv & Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
    // Every request goes through the gateway (tokens from your OIDC provider) to the app
    return gatewayWorker.fetch(request, { ...env, APP: { fetch: (req: Request) => Promise.resolve(handlers.fetch(req, env, ctx)) } }, ctx);
  },
  ...(handlers.scheduled ? { scheduled: handlers.scheduled } : {}),
  ...(handlers.queue ? { queue: handlers.queue } : {}),
};
`;
  return `${header(`Generated by \`builduo self-host\` (single layout). Re-running the command rewrites this file and
refuses to overwrite your edits without --force. To stop self-hosting this way, delete it and set
"main" in wrangler.jsonc back to the app's own entry. src/index.ts is never edited.`)}
// ${GENERATED_MARK} ${sha(body)}
${body}`;
}

/** Whether a generated file was edited since: its body no longer matches the hash in its header. */
function generatedState(abs) {
  if (!fs.existsSync(abs)) return "absent";
  const text = fs.readFileSync(abs, "utf8");
  const m = new RegExp(`^// ${GENERATED_MARK} ([0-9a-f]+)\\n`, "m").exec(text);
  if (!m) return "foreign";
  const body = text.slice(m.index + m[0].length);
  return sha(body) === m[1] ? "intact" : "edited";
}

function jsonConfig(comment, value) {
  return `${header(comment)}\n${JSON.stringify(value, null, 2)}\n`;
}

function gatewayVars(a, appUrl, issuerUrl) {
  return {
    OIDC_ISSUER: issuerUrl,
    PUBLIC_URL: appUrl,
    ...(a.auth === "issuer" ? { OIDC_REQUIRED_SCOPE: "mcp:tools" } : {}),
  };
}

function issuerVars(a, appUrl, issuerUrl) {
  return {
    ISSUER_URL: issuerUrl,
    RESOURCES: appUrl,
    ...(a.allowedEmails.length ? { ALLOWED_EMAILS: a.allowedEmails.join(",") } : {}),
    ...(a.allowedDomains.length ? { ALLOWED_EMAIL_DOMAINS: a.allowedDomains.join(",") } : {}),
    ...(a.openSignUp ? { OPEN_SIGN_UP: "true" } : {}),
    MAIL_FROM: a.mailFrom,
    APP_NAME: a.appName,
  };
}

const customDomain = (u) => (u ? { routes: [{ pattern: new URL(u).host, custom_domain: true }] } : {});

function separateFiles(project, a, ctx) {
  const compat = project.config.compatibility_date ?? "2025-08-03";
  const files = {
    "gateway/wrangler.jsonc": jsonConfig(
      "Generated by `builduo self-host` (separate layout): the gateway in front of the app.\nRe-running the command rewrites this file.",
      {
        name: ctx.names.gateway,
        main: "../node_modules/@builduo/gateway/dist/worker.js",
        compatibility_date: compat,
        ...customDomain(a.customUrl),
        services: [{ binding: "APP", service: project.name }],
        vars: gatewayVars(a, ctx.appUrl ?? "", ctx.issuerUrl ?? ""),
      },
    ),
  };
  if (a.auth === "issuer") {
    files["issuer/wrangler.jsonc"] = jsonConfig(
      "Generated by `builduo self-host` (separate layout): @builduo/issuer, sign-in for the app.\nRe-running the command rewrites this file.",
      {
        name: ctx.names.issuer,
        main: "../node_modules/@builduo/issuer/dist/worker.js",
        compatibility_date: compat,
        ...customDomain(a.customIssuerUrl),
        d1_databases: [{ binding: "ISSUER_DB", database_name: ctx.names.database, database_id: ctx.databaseId ?? "", migrations_dir: "../node_modules/@builduo/issuer/migrations" }],
        send_email: [{ name: "MAIL" }],
        vars: issuerVars(a, ctx.appUrl ?? "", ctx.issuerUrl ?? ""),
      },
    );
  }
  return files;
}

/** The app's wrangler.jsonc text with its Hyperdrive binding (comments kept). */
function withHyperdrive(text, id) {
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
  const current = parseJsonc(text, [], { allowTrailingComma: true });
  const list = current.hyperdrive ?? [];
  const i = list.findIndex((h) => h.binding === "HYPERDRIVE");
  return applyEdits(text, modify(text, ["hyperdrive", i < 0 ? list.length : i], { binding: "HYPERDRIVE", id }, fmt));
}

/** The app's wrangler.jsonc text with its D1 database bound as DB (comments kept; other fields of the entry kept). */
function withD1(text, name, id) {
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
  const current = parseJsonc(text, [], { allowTrailingComma: true });
  const list = current.d1_databases ?? [];
  const i = list.findIndex((d) => d.binding === "DB");
  const entry = { migrations_dir: "drizzle", ...(i < 0 ? {} : list[i]), binding: "DB", database_name: name, database_id: id };
  return applyEdits(text, modify(text, ["d1_databases", i < 0 ? list.length : i], entry, fmt));
}

/** The app's wrangler.jsonc with the single layout's main, vars and bindings (comments kept). */
function singleConfig(project, a, ctx, entry) {
  let text = project.text;
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
  const set = (p, value) => (text = applyEdits(text, modify(text, p, value, fmt)));
  set(["main"], entry);
  const vars = { ...gatewayVars(a, ctx.appUrl ?? "", ctx.appUrl ?? ""), ...(a.auth === "issuer" ? issuerVars(a, ctx.appUrl ?? "", ctx.appUrl ?? "") : {}) };
  if (a.auth === "oidc") vars.OIDC_ISSUER = a.issuerUrl;
  for (const [k, v] of Object.entries(vars)) set(["vars", k], v);
  const current = parseJsonc(text, [], { allowTrailingComma: true });
  if (a.auth === "issuer") {
    const d1 = current.d1_databases ?? [];
    const i = d1.findIndex((d) => d.binding === "ISSUER_DB");
    const entryD1 = { binding: "ISSUER_DB", database_name: ctx.names.database, database_id: ctx.databaseId ?? "", migrations_dir: "node_modules/@builduo/issuer/migrations" };
    set(["d1_databases", i < 0 ? d1.length : i], entryD1);
    const mail = current.send_email ?? [];
    if (!mail.some((m) => m.name === "MAIL")) set(["send_email", mail.length], { name: "MAIL" });
  }
  if (a.customUrl) {
    const host = new URL(a.customUrl).host;
    const routes = current.routes ?? [];
    if (!routes.some((r) => (typeof r === "string" ? r : r.pattern) === host)) set(["routes", routes.length], { pattern: host, custom_domain: true });
  }
  if (ctx.hyperdriveId) text = withHyperdrive(text, ctx.hyperdriveId);
  if (ctx.appDatabaseId) text = withD1(text, ctx.names.appDatabase, ctx.appDatabaseId);
  return text;
}

// ── Running it ────────────────────────────────────────────────────

function packageManager(dir) {
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return ["pnpm", ["add", "-D"]];
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return ["yarn", ["add", "-D"]];
  if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) return ["bun", ["add", "-d"]];
  return ["npm", ["install", "-D"]];
}

async function installPackages(dir, names) {
  const { spawnSync } = await import("node:child_process");
  const [cmd, args] = packageManager(dir);
  const r = spawnSync(cmd, [...args, ...names], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new CliError(`Installing ${names.join(", ")} failed. Install them yourself, then run \`builduo self-host\` again.`);
}

function drizzleKitCommand(dir) {
  if (process.env.BUILDUO_DRIZZLE_KIT) return { cmd: process.execPath, args: [process.env.BUILDUO_DRIZZLE_KIT] };
  const local = path.join(dir, "node_modules", ".bin", process.platform === "win32" ? "drizzle-kit.cmd" : "drizzle-kit");
  if (fs.existsSync(local)) return { cmd: local, args: [] };
  return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["--yes", "drizzle-kit"] };
}

/** `drizzle-kit <args>` in the project; the connection string goes in the environment, never argv. */
async function drizzleKit(dir, args, databaseUrl) {
  const { spawnSync } = await import("node:child_process");
  const { cmd, args: base } = drizzleKitCommand(dir);
  const env = { ...process.env, ...(databaseUrl ? { DATABASE_URL: databaseUrl } : {}) };
  const r = spawnSync(cmd, [...base, ...args], { cwd: dir, encoding: "utf8", env });
  if (r.status !== 0) throw new CliError(`\`drizzle-kit ${args.join(" ")}\` failed:\n${(r.stderr || r.stdout || "").trim().slice(-2000)}`);
  return r.stdout ?? "";
}

/** Whether the installed @builduo/framework reads HYPERDRIVE and D1 bindings (0.3.0 and later). Unknown counts as yes. */
function frameworkReadsBindings(dir) {
  const p = path.join(dir, "node_modules", "@builduo", "framework", "package.json");
  if (!fs.existsSync(p)) return true;
  const [major, minor] = String(JSON.parse(fs.readFileSync(p, "utf8")).version ?? "0.0.0").split(/[.-]/).map(Number);
  return major > 0 || minor >= 3;
}

const newGatewaySecret = () => crypto.randomBytes(32).toString("base64url");

async function newSigningKey() {
  const pair = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.webcrypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });
}

/** Clashes between the app's API routes and the issuer's paths, from its /openapi.json. */
async function routeClashes(appUrl) {
  let doc;
  try {
    const res = await fetch(`${appUrl}/openapi.json`, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    doc = await res.json();
  } catch {
    return null;
  }
  return Object.keys(doc?.paths ?? {}).filter((p) => isIssuerPath(p.replace(/\{[^}]+\}/g, "x")));
}

export async function selfHost(dir, flags = {}, log = console.log) {
  if (flags.check) return check(dir, flags, log);
  const project = readProject(dir);
  const state = readState(dir);
  const { a, ask } = await gather(project, state, flags);
  try {
    return await run(dir, project, state, a, ask, flags, log);
  } finally {
    ask?.close();
  }
}

async function run(dir, project, state, a, ask, flags, log) {
  // Guards that --yes never skips
  const clashes = assetClashes(dir, project.config);
  if (clashes.length) {
    throw new CliError(`Static pages can't use the app's own paths (/mcp, /api, /openapi.json, /doc, /.well-known, /oauth, /sign-in, /sign-out, /__…). Move or rename:\n${clashes.map((c) => `  ${c}`).join("\n")}`);
  }
  if (state && state.layout !== a.layout && !flags.force) {
    throw new CliError(
      `This project is self-hosted with the ${state.layout} layout. Changing to ${a.layout} changes the issuer URL, which signs everyone out and starts new sessions (unless both layouts sit behind the same custom domain). Pass --force to change it anyway.`,
    );
  }
  const sameLayout = state && state.layout === a.layout;
  const recordedIssuer = state?.issuerUrl ?? null;
  const wantedIssuer =
    a.auth === "oidc" ? a.issuerUrl : a.layout === "single" ? a.customUrl || (sameLayout && state.auth === "issuer" ? state.appUrl : null) : a.customIssuerUrl || (sameLayout && state.auth === "issuer" ? state.issuerUrl : null);
  if (recordedIssuer && wantedIssuer && trimSlash(wantedIssuer) !== recordedIssuer && !flags.force) {
    throw new CliError(
      `The issuer URL would change from ${recordedIssuer} to ${wantedIssuer}. Tokens carry it, so everyone would have to sign in again. Pass --force to change it anyway.`,
    );
  }

  const names = { gateway: `${project.name}-gateway`, issuer: `${project.name}-issuer`, database: `${project.name}-issuer`, hyperdrive: `${project.name}-db`, appDatabase: `${project.name}-db` };
  const appMain = a.layout === "single" && sameLayout && state.app?.main ? state.app.main : project.config.main;
  const entry = path.posix.normalize(appMain) === "src/worker.ts" ? "src/self-host-worker.ts" : "src/worker.ts";
  if (a.layout === "single") {
    const status = generatedState(path.join(dir, entry));
    if (status === "foreign" || (status === "edited" && !flags.force)) {
      throw new CliError(`${entry} was edited since \`builduo self-host\` generated it${status === "foreign" ? " (or isn't generated by it)" : ""}. Pass --force to overwrite it.`);
    }
  }

  const ctx = {
    names,
    databaseId: sameLayout && state.issuer?.databaseId ? state.issuer.databaseId : null,
    hyperdriveId: a.connection === "hyperdrive" && state?.database?.connection === "hyperdrive" ? state.database.hyperdriveId : null,
    // An app on D1: the recorded database, or one already in wrangler.jsonc ("local" is the template's placeholder)
    appDatabaseId:
      a.database !== "d1"
        ? null
        : state?.database?.kind === "d1"
          ? state.database.databaseId
          : (() => {
              const bound = (project.config.d1_databases ?? []).find((d) => d.binding === "DB");
              return bound?.database_id && bound.database_id !== "local" ? bound.database_id : null;
            })(),
    appUrl: a.customUrl || (sameLayout ? state.appUrl : null) || null,
    issuerUrl: a.auth === "oidc" ? a.issuerUrl : a.layout === "single" ? null : a.customIssuerUrl || (sameLayout && state.auth === "issuer" ? state.issuerUrl : null) || null,
    generated: [],
  };

  const needed = ["@builduo/gateway", ...(a.auth === "issuer" ? ["@builduo/issuer"] : [])].filter((p) => !fs.existsSync(path.join(dir, "node_modules", p, "package.json")));
  const cfg = (worker) => (a.layout === "single" || worker === "app" ? undefined : `${worker}/wrangler.jsonc`);
  const steps = [];
  const local = (label, fn) => steps.push({ label, fn, account: false });
  const account = (label, fn) => steps.push({ label, fn, account: true });

  if (needed.length) local(`Install ${needed.join(" and ")} (dev dependencies)`, () => installPackages(dir, needed));
  if (a.auth === "issuer" && !ctx.databaseId) {
    account(`Create the D1 database ${names.database} (the issuer's users and sessions)`, () => {
      const out = wrangler(dir, ["d1", "create", names.database]).stdout;
      const m = /"?database_id"?\s*[:=]\s*"([0-9a-zA-Z-]+)"/.exec(out);
      if (!m) throw new CliError(`Couldn't read the database id from \`wrangler d1 create\`:\n${out.slice(-800)}`);
      ctx.databaseId = m[1];
    });
  }

  if (a.connection === "hyperdrive" && !frameworkReadsBindings(dir)) {
    throw new CliError("Hyperdrive needs @builduo/framework 0.3.0 or later (it reads the HYPERDRIVE binding). Update it, or pass --db-connection direct.");
  }
  if (a.database === "d1" && !frameworkReadsBindings(dir)) {
    throw new CliError("An app on D1 needs @builduo/framework 0.3.0 or later (it reads the DB binding). Update it first.");
  }
  if (a.connection === "hyperdrive" && !ctx.hyperdriveId) {
    account(`Create the Hyperdrive config ${names.hyperdrive} in front of the app's database`, () => {
      const out = wrangler(dir, ["hyperdrive", "create", names.hyperdrive, `--connection-string=${a.databaseUrl}`]).stdout;
      const m = /Created new Hyperdrive \w+ config: ([0-9a-f-]+)/i.exec(out) ?? /"id"\s*:\s*"([0-9a-f-]+)"/i.exec(out);
      if (!m) throw new CliError(`Couldn't read the Hyperdrive id from \`wrangler hyperdrive create\`:\n${out.slice(-800)}`);
      ctx.hyperdriveId = m[1];
    });
  }
  if (a.connection === "hyperdrive" && a.layout === "separate") {
    // The single layout's config write adds it with the rest
    local("Bind Hyperdrive as HYPERDRIVE in wrangler.jsonc", () => {
      const rel = project.configFile;
      writeIfChanged(dir, rel, withHyperdrive(fs.readFileSync(path.join(dir, rel), "utf8"), ctx.hyperdriveId), ctx.generated);
    });
  }
  if (a.database === "d1") {
    const bound = (project.config.d1_databases ?? []).find((d) => d.binding === "DB");
    if (bound?.database_name && bound.database_id && bound.database_id !== "local") names.appDatabase = bound.database_name;
    if (!ctx.appDatabaseId) {
      account(`Create the D1 database ${names.appDatabase} (the app's data, ctx.db)`, () => {
        const out = wrangler(dir, ["d1", "create", names.appDatabase]).stdout;
        const m = /"?database_id"?\s*[:=]\s*"([0-9a-zA-Z-]+)"/.exec(out);
        if (!m) throw new CliError(`Couldn't read the database id from \`wrangler d1 create\`:\n${out.slice(-800)}`);
        ctx.appDatabaseId = m[1];
      });
    }
    local(`Bind it as DB in ${project.configFile}`, () => {
      const rel = project.configFile;
      writeIfChanged(dir, rel, withD1(fs.readFileSync(path.join(dir, rel), "utf8"), names.appDatabase, ctx.appDatabaseId), ctx.generated);
    });
    const journal = path.join(dir, "drizzle", "meta", "_journal.json");
    if (!fs.existsSync(journal)) {
      local("Generate the first migration from src/db/schema.ts (drizzle-kit generate, into drizzle/)", async () => {
        await drizzleKit(dir, ["generate"]);
      });
    }
    account("Apply the app's migrations in drizzle/ to its D1 database", () => wrangler(dir, ["d1", "migrations", "apply", "DB", "--remote"]));
  }
  if (a.database === "postgres" && a.databaseUrl) {
    const journal = path.join(dir, "drizzle", "meta", "_journal.json");
    if (project.hasSchema && !fs.existsSync(journal)) {
      local("Generate the first migration from src/db/schema.ts (drizzle-kit generate, into drizzle/)", async () => {
        await drizzleKit(dir, ["generate"]);
      });
    }
    account("Apply the app's migrations in drizzle/ to its database (drizzle-kit migrate)", async () => {
      if (!fs.existsSync(journal)) return log("  (no migrations in drizzle/; nothing to apply)");
      await drizzleKit(dir, ["migrate"], a.databaseUrl);
    });
  }

  const writeFiles = () => {
    if (a.layout === "separate") {
      for (const [rel, content] of Object.entries(separateFiles(project, a, ctx))) writeIfChanged(dir, rel, content, ctx.generated);
    } else {
      const rel = path.posix.relative(path.posix.dirname(entry), appMain.replace(/\.(ts|js|mjs)$/, ""));
      writeIfChanged(dir, entry, generatedWorker(rel.startsWith(".") ? rel : `./${rel}`, a.auth), ctx.generated);
      writeIfChanged(dir, project.configFile, singleConfig({ ...project, text: fs.readFileSync(path.join(dir, project.configFile), "utf8") }, a, ctx, entry), ctx.generated);
    }
  };

  if (a.layout === "separate") {
    account(`Deploy the app worker ${project.name}`, () => wrangler(dir, ["deploy"]));
    if (a.auth === "issuer" && !ctx.issuerUrl) {
      account(`Deploy ${names.issuer} once to learn its workers.dev URL`, () => {
        writeFiles();
        ctx.issuerUrl = deployedUrl(wrangler(dir, ["deploy"], { config: cfg("issuer") }).stdout);
        if (!ctx.issuerUrl) throw new CliError(`Couldn't read ${names.issuer}'s URL from \`wrangler deploy\`. Pass --issuer-url with a custom domain.`);
      });
    }
    if (!ctx.appUrl) {
      account(`Deploy ${names.gateway} once to learn its workers.dev URL (the app's public URL)`, () => {
        writeFiles();
        ctx.appUrl = deployedUrl(wrangler(dir, ["deploy"], { config: cfg("gateway") }).stdout);
        if (!ctx.appUrl) throw new CliError(`Couldn't read ${names.gateway}'s URL from \`wrangler deploy\`. Pass --app-url with a custom domain.`);
      });
    }
    local(`Write gateway/wrangler.jsonc${a.auth === "issuer" ? " and issuer/wrangler.jsonc" : ""}`, writeFiles);
  } else {
    if (!sameLayout) {
      account(`Deploy the app as it is, to learn its URL and check its routes don't use the issuer's paths`, async () => {
        const url = deployedUrl(wrangler(dir, ["deploy"]).stdout);
        if (!ctx.appUrl) ctx.appUrl = url;
        if (!ctx.appUrl) throw new CliError("Couldn't read the app's URL from `wrangler deploy`. Pass --app-url with a custom domain.");
        if (a.auth !== "issuer") return;
        const clashes = url ? await routeClashes(url) : null;
        if (clashes === null) log(`  (couldn't read ${url}/openapi.json to check for clashing routes; continuing)`);
        else if (clashes.length) {
          throw new CliError(
            `The single layout puts sign-in at the root of the app's URL, and these routes of the app use its paths:\n${clashes.map((c) => `  ${c}`).join("\n")}\nMove them (or the API path), or use --layout separate.`,
          );
        }
      });
    }
    local(`Write ${entry} and point wrangler.jsonc's "main" at it, with the gateway${a.auth === "issuer" ? " and issuer" : ""} settings`, writeFiles);
  }

  if (a.auth === "issuer") {
    account("Apply the issuer's database migrations", () => wrangler(dir, ["d1", "migrations", "apply", "ISSUER_DB", "--remote"], { config: cfg("issuer") }));
  }

  const printed = [];
  const secretList = ["BUILDUO_GATEWAY_SECRET", ...(a.auth === "issuer" ? ["ISSUER_SIGNING_KEY"] : []), ...(a.connection === "direct" ? ["DATABASE_URL"] : [])];
  account(`Set the secrets that aren't set yet (${secretList.join(", ")})`, async () => {
    if (a.connection === "direct" && a.databaseUrl && !secretNames(dir, cfg("app")).has("DATABASE_URL")) {
      // Never printed, not even with --print-secrets: it's the developer's own
      wrangler(dir, ["secret", "put", "DATABASE_URL"], { config: cfg("app"), input: a.databaseUrl });
    }
    const holders = a.layout === "single" ? ["app"] : ["app", "gateway"];
    const lacking = holders.filter((w) => !secretNames(dir, cfg(w)).has("BUILDUO_GATEWAY_SECRET"));
    if (lacking.length) {
      // Shared by the gateway and the app: if any lacks it, all get a new one
      const secret = newGatewaySecret();
      for (const w of holders) wrangler(dir, ["secret", "put", "BUILDUO_GATEWAY_SECRET"], { config: cfg(w), input: secret });
      printed.push(["BUILDUO_GATEWAY_SECRET", secret]);
    }
    if (a.auth === "issuer") {
      const where = a.layout === "single" ? "app" : "issuer";
      if (!secretNames(dir, cfg(where)).has("ISSUER_SIGNING_KEY")) {
        const key = await newSigningKey();
        wrangler(dir, ["secret", "put", "ISSUER_SIGNING_KEY"], { config: cfg(where), input: key });
        printed.push(["ISSUER_SIGNING_KEY", key]);
      }
    }
  });

  if (a.layout === "separate") {
    if (a.auth === "issuer") account(`Deploy ${names.issuer}`, () => wrangler(dir, ["deploy"], { config: cfg("issuer") }));
    account(`Deploy ${names.gateway}`, () => wrangler(dir, ["deploy"], { config: cfg("gateway") }));
  } else {
    account(`Deploy ${project.name} with the gateway${a.auth === "issuer" ? " and sign-in" : ""}`, () => wrangler(dir, ["deploy"]));
  }

  // One confirmation before anything changes the Cloudflare account
  const dbLine =
    a.database === "postgres"
      ? `, Postgres ${a.connection === "hyperdrive" ? "through Hyperdrive" : "with a DATABASE_URL secret"}`
      : a.database === "d1"
        ? ", Cloudflare D1"
        : a.database === "none"
          ? ", no database"
          : "";
  log(`\nbuilduo self-host: ${a.layout} layout, ${a.auth === "issuer" ? "built-in sign-in (@builduo/issuer)" : `your OpenID provider (${a.issuerUrl})`}${dbLine}`);
  steps.forEach((s, i) => log(`  ${i + 1}. ${s.label}`));
  if (steps.some((s) => s.account) && !flags.yes) {
    if (!ask) throw new CliError("These steps change your Cloudflare account. Re-run with --yes to confirm.");
    if (!(await ask.confirm("\nRun these steps?"))) throw new CliError("Nothing changed.", 1);
  }

  for (const [i, s] of steps.entries()) {
    log(`→ ${i + 1}/${steps.length} ${s.label}`);
    await s.fn();
  }

  const issuerUrl = a.auth === "oidc" ? a.issuerUrl : a.layout === "single" ? ctx.appUrl : ctx.issuerUrl;
  const record = {
    version: 1,
    layout: a.layout,
    auth: a.auth,
    app: { worker: project.name, main: appMain },
    appUrl: ctx.appUrl,
    issuerUrl,
    customUrl: a.customUrl || null,
    ...(a.layout === "separate" ? { gateway: { worker: names.gateway } } : { generated: entry }),
    ...(a.auth === "issuer"
      ? {
          issuer: { worker: a.layout === "single" ? project.name : names.issuer, database: names.database, databaseId: ctx.databaseId },
          customIssuerUrl: a.customIssuerUrl || null,
          allowedEmails: a.allowedEmails,
          allowedDomains: a.allowedDomains,
          openSignUp: a.openSignUp,
          mailFrom: a.mailFrom,
        }
      : {}),
    appName: a.appName,
    ...(a.database
      ? {
          database:
            a.database === "postgres"
              ? { kind: "postgres", connection: a.connection, ...(a.connection === "hyperdrive" ? { hyperdriveId: ctx.hyperdriveId } : {}) }
              : a.database === "d1"
                ? { kind: "d1", name: names.appDatabase, databaseId: ctx.appDatabaseId }
                : { kind: "none" },
        }
      : {}),
  };
  writeIfChanged(dir, STATE_FILE, `${JSON.stringify(record, null, 2)}\n`, ctx.generated);

  log(`\nDone. Connect MCP clients to ${ctx.appUrl}/mcp`);
  if (ctx.generated.length) log(`Files written: ${ctx.generated.join(", ")}`);
  if (a.auth === "issuer" && isWorkersDev(issuerUrl)) {
    log(
      `\nNote: sign-in runs at ${issuerUrl}. That URL is in every token and ties your users to it: changing it later signs everyone out, and another provider can only import your users under it. A custom domain you control is safer (--${a.layout === "single" ? "app-url" : "issuer-url"} https://… with --force).`,
    );
  }
  if (a.database === "postgres" && !a.databaseUrl) log("No connection string given, so no migrations were applied. Run again with BUILDUO_DATABASE_URL set (or answer the question) to apply new ones.");
  if (a.connection === "hyperdrive") {
    log(`The app reaches its database through Hyperdrive (${names.hyperdrive}). For \`builduo dev\`, put a local DATABASE_URL in .dev.vars: it stands in for Hyperdrive locally.`);
  }
  if (a.auth === "issuer") log(`Sign-in links come from ${a.mailFrom}; its domain must be onboarded to Cloudflare Email Service (dashboard → Email Service).`);
  if (a.auth === "oidc") {
    log(`\nIn your provider's console:
  - set the access token's audience to ${ctx.appUrl}
  - turn on dynamic client registration, or register a client for each MCP client your team uses
  - check that ${trimSlash(a.issuerUrl)}/.well-known/openid-configuration lists "issuer": "${a.issuerUrl}"`);
  }
  if (flags["print-secrets"] && printed.length) {
    log("\nSecrets set (shown because of --print-secrets; they aren't stored anywhere else):");
    for (const [k, v] of printed) log(`  ${k}=${v}`);
  }
  return record;
}

// ── --check ───────────────────────────────────────────────────────

async function check(dir, flags, log) {
  const state = readState(dir);
  if (!state) throw new CliError(`No ${STATE_FILE} here: run \`builduo self-host\` first.`);
  const problems = [];
  const ok = (m) => log(`  ok  ${m}`);
  const cfg = (worker) => (state.layout === "single" || worker === "app" ? undefined : `${worker}/wrangler.jsonc`);

  if (state.layout === "single") {
    const status = generatedState(path.join(dir, state.generated));
    if (status === "intact") ok(`${state.generated} is as generated`);
    else problems.push(`${state.generated} is ${status === "absent" ? "missing" : "edited"}; re-run \`builduo self-host\``);
  } else {
    for (const w of ["gateway", ...(state.auth === "issuer" ? ["issuer"] : [])]) {
      if (fs.existsSync(path.join(dir, w, "wrangler.jsonc"))) ok(`${w}/wrangler.jsonc exists`);
      else problems.push(`${w}/wrangler.jsonc is missing; re-run \`builduo self-host\``);
    }
  }

  const wanted = state.layout === "single" ? { app: ["BUILDUO_GATEWAY_SECRET", ...(state.auth === "issuer" ? ["ISSUER_SIGNING_KEY"] : [])] } : { app: ["BUILDUO_GATEWAY_SECRET"], gateway: ["BUILDUO_GATEWAY_SECRET"], ...(state.auth === "issuer" ? { issuer: ["ISSUER_SIGNING_KEY"] } : {}) };
  if (state.database?.connection === "direct") wanted.app.push("DATABASE_URL");
  if (state.database?.kind === "d1") {
    const r = wrangler(dir, ["d1", "info", state.database.name, "--json"], { allowFailure: true });
    if (r.ok) ok(`the D1 database ${state.database.name} exists`);
    else problems.push(`the D1 database ${state.database.name} isn't in the account; re-run \`builduo self-host\``);
    const config = parseJsonc(fs.readFileSync(path.join(dir, readProject(dir).configFile), "utf8"), [], { allowTrailingComma: true });
    if ((config.d1_databases ?? []).some((d) => d.binding === "DB" && d.database_id === state.database.databaseId)) ok("wrangler.jsonc binds it as DB");
    else problems.push("wrangler.jsonc doesn't bind the recorded D1 database as DB; re-run `builduo self-host`");
  }
  if (state.database?.connection === "hyperdrive") {
    const r = wrangler(dir, ["hyperdrive", "get", state.database.hyperdriveId], { allowFailure: true });
    if (r.ok) ok(`Hyperdrive ${state.database.hyperdriveId} exists`);
    else problems.push(`Hyperdrive ${state.database.hyperdriveId} isn't in the account; re-run \`builduo self-host\``);
    const config = parseJsonc(fs.readFileSync(path.join(dir, readProject(dir).configFile), "utf8"), [], { allowTrailingComma: true });
    if ((config.hyperdrive ?? []).some((h) => h.binding === "HYPERDRIVE" && h.id === state.database.hyperdriveId)) ok("wrangler.jsonc binds it as HYPERDRIVE");
    else problems.push("wrangler.jsonc doesn't bind the recorded Hyperdrive as HYPERDRIVE; re-run `builduo self-host`");
  }
  for (const [w, list] of Object.entries(wanted)) {
    const have = secretNames(dir, cfg(w));
    const lacking = list.filter((s) => !have.has(s));
    if (lacking.length) problems.push(`${w === "app" ? state.app.worker : `${w} worker`} lacks ${lacking.join(", ")}; re-run \`builduo self-host\``);
    else ok(`${w === "app" ? state.app.worker : `${w} worker`} has ${list.join(", ")}`);
  }

  if (state.auth === "issuer") {
    try {
      const doc = await (await fetch(`${state.issuerUrl}/.well-known/openid-configuration`)).json();
      if (doc.issuer === state.issuerUrl) ok(`the issuer at ${state.issuerUrl} reports the recorded URL`);
      else problems.push(`the issuer reports "${doc.issuer}" but ${STATE_FILE} records "${state.issuerUrl}": tokens carry the URL, so a change signs everyone out. Set ISSUER_URL back, or re-run with --force to adopt the new one`);
    } catch (err) {
      problems.push(`couldn't read ${state.issuerUrl}/.well-known/openid-configuration (${err.message})`);
    }
  }
  try {
    const prm = await (await fetch(`${state.appUrl}/.well-known/oauth-protected-resource`)).json();
    if (prm.authorization_servers?.includes(state.issuerUrl)) ok(`the gateway at ${state.appUrl} points clients at ${state.issuerUrl}`);
    else problems.push(`the gateway at ${state.appUrl} points clients at ${JSON.stringify(prm.authorization_servers)}, not ${state.issuerUrl}`);
  } catch (err) {
    problems.push(`couldn't read ${state.appUrl}/.well-known/oauth-protected-resource (${err.message})`);
  }

  if (problems.length) throw new CliError(`Problems:\n${problems.map((p) => `  ✗ ${p}`).join("\n")}`);
  log("Self-hosted setup matches builduo.self-host.json.");
  return { ok: true };
}
