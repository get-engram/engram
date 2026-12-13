import { engramCommand } from "../daemon/package-runner.js";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { AuthenticationError, VaultBindingError, NotFoundError, type Engram } from "@getengram/sdk";
import { decryptFailed } from "../daemon/scrubber.js";

export const runUsage = () => engramCommand("vault run <NAME|ENV_NAME=vault.name> [...] -- <command> [args...]") + "\n" + engramCommand("vault run --check [--json] <NAME|ENV_NAME=vault.name> [...]");
export const runExample = () => engramCommand("vault run DATABASE_URL TOKEN=staging.token -- npm test");

export function parseVaultRun(args: string[]) {
  const check = args[0] === "--check";
  const boundary = args.indexOf("--");
  const specs = check ? args.slice(1) : args.slice(0, boundary);
  const json = check && specs.includes("--json");
  if (json) specs.splice(specs.indexOf("--json"), 1);
  if (!specs.length || (check ? boundary !== -1 : boundary < 1 || !args[boundary + 1])) throw new Error(`Usage: ${runUsage()}`);
  const bindings: Record<string, string> = Object.create(null);
  for (const spec of specs) {
    const [target, source = target, ...extra] = spec.split("=");
    if (!target || !source || extra.length || target.startsWith("-")) throw new Error(`Usage: ${runUsage()}`);
    if (Object.hasOwn(bindings, target)) throw new Error("Specify each environment variable only once.");
    bindings[target] = source;
  }
  if (check) return { bindings, command: null, argv: [], json };
  return { bindings, command: args[boundary + 1], argv: args.slice(boundary + 2) };
}

export function childEnvironment(inherited: NodeJS.ProcessEnv, secrets: Record<string, string>) {
  const env: NodeJS.ProcessEnv = Object.create(null);
  const targets = new Set(Object.keys(secrets).map((key) => key.toUpperCase()));
  for (const [key, value] of Object.entries(inherited)) {
    if (/^ENGRAM_(API|VAULT)_KEY$/i.test(key)) continue;
    // On Windows Node passes only the first spelling of a variable to the child.
    if (process.platform === "win32" && targets.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return Object.assign(env, secrets);
}

export async function vaultRun(client: Engram, request: ReturnType<typeof parseVaultRun>): Promise<number> {
  const { bindings, command, argv } = request;
  let secrets: Record<string, string>;
  try {
    secrets = await client.vault.environment(bindings);
  } catch (error) {
    if (error instanceof AuthenticationError) throw new Error("Check your Engram sign-in and read access.");
    if (error instanceof NotFoundError || error instanceof VaultBindingError) throw error;
    if (decryptFailed(error)) throw new Error(`Vault decryption failed. Check the key with '${engramCommand("vault list --check")}'.`);
    // Do not echo arbitrary response bodies or command arguments into a transcript.
    throw new Error(`Could not load Vault secrets. Check your connection and '${engramCommand("vault status")}'.`);
  }

  if (command === null) {
    const count = Object.keys(bindings).length;
    console.log(request.json ? JSON.stringify({ verified: true, count }) : `Vault bindings verified: ${count}`);
    return 0;
  }

  // This is a trusted command. A shell could reinterpret arguments and
  // expand variables. Pass the user's argv and stdio unchanged.
  return new Promise<number>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EACCES") {
        console.error(error.code === "ENOENT" ? "Command not found." : "Command is not executable.");
        resolve(error.code === "ENOENT" ? 127 : 126);
      } else {
        reject(new Error("Could not start the command with the requested environment."));
      }
    };
    let child;
    try {
      child = spawn(command, argv, { env: childEnvironment(process.env, secrets), stdio: "inherit", shell: false });
    } catch (error) {
      failed(error as NodeJS.ErrnoException);
      return;
    }

    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const signal of signals) process.on(signal, forward);
    child.once("error", failed);
    child.once("close", (code, signal) => {
      for (const name of signals) process.off(name, forward);
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}
