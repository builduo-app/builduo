#!/usr/bin/env node
/**
 * builduo: develop Builduo MCP servers locally and host them on Builduo.
 */
import { builduoUrl, readCredentials, readLink } from "../src/config.mjs";
import { CliError } from "../src/errors.mjs";
import { login, logout } from "../src/login.mjs";
import { dev } from "../src/dev.mjs";
import { linkProject, pull } from "../src/project.mjs";
import { listSecrets, setSecret } from "../src/secrets.mjs";
import { logs } from "../src/logs.mjs";
import { settings } from "../src/settings.mjs";
import { deploy } from "../src/deploy.mjs";
import { selfHost } from "../src/self-host.mjs";
import { keygen, revoke, users } from "../src/issuer.mjs";

const HELP = `builduo: build MCP tools with Builduo and host them on Builduo

Usage: builduo <command> [options]

  dev                 Run the app locally behind a stand-in gateway with a test user
                      --port 8787  --user-email you@example.com  --mcp-path /mcp
  login               Sign in to Builduo in your browser  (--no-browser to only print the link)
                      --device: sign in with a code from any browser (default over SSH)
  logout              Forget the saved login
  whoami              Show who you're logged in as
  link [projectId]    Connect this folder to a Builduo project and download its code  (--force)
  pull                Download the project's latest code (never merges: conflicts saved as .remote)
  deploy              Deploy this folder to Builduo; the first deploy picks the app's permanent URL
                      --slug my-tool-k3f9  --name "My tool"  --message "..."  --yes  --byo --mcp-path /mcp
                      --allow-breaking-api: ship a change that removes or changes routes or fields the live API has
                      (without it Builduo refuses such a deploy and lists what it would break)
  secrets set NAME    Set a secret (asked for, or read from stdin; never printed)
  secrets list        Secret names and whether each is set
  settings            Show the project's kind and MCP path; for bring-your-own servers change them
                      --mcp-path /mcp  --entry src/index.ts  --build-command "npm run build"
  logs                Recent tool calls and errors  --since 1h  --tool NAME  --level error  --follow  --json

Self-hosting on your own Cloudflare account (no Builduo):
  self-host           Put the gateway and sign-in in front of this Workers app and deploy it
                      --layout single|separate  --auth issuer|oidc  --app-url https://tools.example.com
                      --allowed-domains acme.com  --allowed-emails ada@acme.com  --open-sign-up
                      --mail-from sign-in@acme.com  --app-name "Acme tools"  --issuer-url https://…
                      --database postgres|none  --db-connection hyperdrive|direct
                      (the connection string is asked for, or read from BUILDUO_DATABASE_URL;
                      an app on D1 gets its D1 database created and bound, no question)
                      --yes  --force (change layout or issuer URL, overwrite an edited entry file)
                      --check (verify the deployment)  --print-secrets
  issuer users        Who has signed in to the self-hosted issuer
  issuer revoke EMAIL Block someone: ends their sessions and refresh tokens
  issuer keygen       Print a new ES256 signing key (for ISSUER_SIGNING_KEY)

Global options: --url <Builduo URL> (or BUILDUO_URL), --project <id>, -h/--help, -v/--version`;

function parse(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") flags.help = true;
    else if (a === "-v") flags.version = true;
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      const booleans = ["help", "version", "force", "follow", "json", "no-browser", "device", "browser", "yes", "byo", "allow-breaking-api", "check", "open-sign-up", "print-secrets"];
      if (inline !== undefined) flags[k] = inline;
      else if (booleans.includes(k)) flags[k] = true;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parse(process.argv.slice(2));
  const [command, sub, arg] = positional;
  const cwd = process.cwd();
  if (flags.version) return console.log("0.1.0"), 0;
  if (flags.help || !command || command === "help") return console.log(HELP), 0;

  switch (command) {
    case "dev":
      return dev(cwd, flags);
    case "login":
      await login(builduoUrl(flags), flags);
      return 0;
    case "logout":
      logout(builduoUrl(flags));
      return 0;
    case "whoami": {
      const url = builduoUrl(flags, readLink(cwd));
      const creds = readCredentials(url);
      console.log(creds?.email ? `${creds.email} on ${url}` : `Not logged in to ${url}. Run \`builduo login\`.`);
      return creds?.email ? 0 : 1;
    }
    case "link":
      await linkProject(cwd, sub ?? flags.project, flags);
      return 0;
    case "pull":
      await pull(cwd, flags);
      return 0;
    case "deploy":
      await deploy(cwd, flags);
      return 0;
    case "secrets":
      if (sub === "set") {
        await setSecret(cwd, arg, flags);
        return 0;
      }
      if (sub === "list" || !sub) {
        await listSecrets(cwd, flags);
        return 0;
      }
      throw new CliError(`Unknown: builduo secrets ${sub}. Use \`secrets set NAME\` or \`secrets list\`.`);
    case "settings":
      await settings(cwd, flags);
      return 0;
    case "logs":
      await logs(cwd, flags);
      return 0;
    case "self-host":
      await selfHost(cwd, flags);
      return 0;
    case "issuer":
      if (sub === "keygen") return await keygen(), 0;
      if (sub === "users") return users(cwd), 0;
      if (sub === "revoke") return revoke(cwd, arg), 0;
      throw new CliError("Usage: builduo issuer users | revoke <email> | keygen");
    default:
      throw new CliError(`Unknown command "${command}".\n\n${HELP}`);
  }
}

main().then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(err instanceof CliError ? err.message : err?.stack ?? String(err));
    process.exit(err instanceof CliError ? err.exitCode : 1);
  },
);
