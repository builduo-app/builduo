/**
 * buildee secrets set NAME / buildee secrets list (D18). The value comes from a hidden prompt or
 * stdin, never the command line (shell history) and is never printed.
 */
import readline from "node:readline";
import { client } from "./api.mjs";
import { builduoUrl } from "./config.mjs";
import { CliError } from "./errors.mjs";
import { requireLink } from "./project.mjs";

function projectIdOf(dir, flags) {
  return flags.project ?? requireLink(dir).projectId;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput?.bind(rl);
    rl._writeToOutput = (s) => {
      if (s.startsWith(question)) write?.(question);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

export async function setSecret(dir, name, flags = {}, log = console.log) {
  if (!name) throw new CliError("Usage: buildee secrets set NAME   (the value is asked for, or read from stdin)");
  if (flags.value !== undefined) {
    throw new CliError("Don't pass secret values as arguments (they end up in shell history). Run `buildee secrets set NAME` and paste it when asked, or pipe it in.");
  }
  const value = process.stdin.isTTY ? await promptHidden(`Value for ${name}: `) : await readStdin();
  if (!value) throw new CliError("No value given; nothing was changed.");
  const link = flags.project ? null : requireLink(dir);
  const res = await client(builduoUrl(flags, link)).put(`/projects/${projectIdOf(dir, flags)}/secrets/${encodeURIComponent(name)}`, { value });
  log(res.live ? `Set ${name}. The live app has it now.` : `Set ${name}. It takes effect on the next deploy.`);
  return res;
}

export async function listSecrets(dir, flags = {}, log = console.log) {
  const link = flags.project ? null : requireLink(dir);
  const { secrets, setUrl } = await client(builduoUrl(flags, link)).get(`/projects/${projectIdOf(dir, flags)}/secrets`);
  if (!secrets.length) log("This project declares no secrets.");
  for (const s of secrets) log(`  ${s.set ? "set    " : "MISSING"}  ${s.name}${s.required ? "" : " (optional)"}${s.description ? `  ${s.description}` : ""}`);
  if (secrets.some((s) => !s.set && s.required)) log(`\nSet missing ones with \`buildee secrets set NAME\` or at ${setUrl}`);
  return secrets;
}
