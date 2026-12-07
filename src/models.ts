// Model calls for the guide and graders, through pi-ai: chat models (evalh llm) and
// decision models such as Jev (evalh decide). Logins are a file in pi-ai's (and Pi's)
// auth.json format: { "<provider>": { "type": "oauth", ... } | { "type": "api_key", "key": "..." } }.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { Credential, CredentialInfo, CredentialStore, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { builtinModels, builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Config } from "./config.ts";
import { withLock } from "./lock.ts";

type Logins = Record<string, Credential>;

export function readLogins(file: string): Logins {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8"));
}

export function writeLogins(file: string, logins: Logins) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (existsSync(file)) chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify(logins, null, 2) + "\n", { mode: 0o600 });
}

/** Logins from a file, plus API keys read from key files. Key files are never written. */
/** A key file holds the key alone, or one line like `OPENAI_API_KEY=...` (optionally after `export `). */
export function keyFromFile(text: string): string {
  const line = text.trim().replace(/^export\s+/, "");
  const match = line.match(/^[A-Za-z_][A-Za-z0-9_]*=(.*)$/s);
  return (match ? match[1] : line).trim().replace(/^(["'])(.*)\1$/s, "$2");
}

export class FileCredentialStore implements CredentialStore {
  file: string;
  /** Path to a key file per provider. */
  keys: Record<string, string>;
  constructor(file: string, keys: Record<string, string> = {}) {
    this.file = file;
    this.keys = keys;
  }
  private keyFile(providerId: string): Credential | undefined {
    const path = this.keys[providerId];
    return path && existsSync(path) ? { type: "api_key", key: keyFromFile(readFileSync(path, "utf8")) } : undefined;
  }
  async read(providerId: string) {
    return readLogins(this.file)[providerId] ?? this.keyFile(providerId);
  }
  async list(): Promise<readonly CredentialInfo[]> {
    const stored = readLogins(this.file);
    const ids = new Set([...Object.keys(stored), ...Object.keys(this.keys)]);
    return [...ids].flatMap((providerId) => {
      const type = stored[providerId]?.type ?? this.keyFile(providerId)?.type;
      return type ? [{ providerId, type }] : [];
    });
  }
  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>) {
    return withLock(this.file + ".lock", async () => {
      const logins = readLogins(this.file);
      const fromKeyFile = !logins[providerId];
      const next = await fn(logins[providerId] ?? this.keyFile(providerId));
      if (next === undefined) delete logins[providerId];
      else if (fromKeyFile && next.type === "api_key") return next; // still the key file's key
      else logins[providerId] = next;
      writeLogins(this.file, logins);
      return next;
    });
  }
  async delete(providerId: string) {
    await withLock(this.file + ".lock", () => {
      const logins = readLogins(this.file);
      delete logins[providerId];
      writeLogins(this.file, logins);
    });
  }
}

export function makeModels(config: Config): Models {
  return builtinModels({ credentials: new FileCredentialStore(config.logins, config.keys) });
}

function split(spec: string): [string, string] {
  const slash = spec.indexOf("/");
  if (slash < 1) throw new Error(`Model "${spec}" should be "provider/model", e.g. "openai/gpt-6.2-sol"`);
  return [spec.slice(0, slash), spec.slice(slash + 1)];
}

/** Check a model name without calling it. Returns a problem, or undefined if it's fine. */
export function checkModel(models: Models, spec: string, type: "chat" | "classifier"): string | undefined {
  try {
    const [provider, id] = split(spec);
    const found = type === "chat" ? models.getModel(provider, id) : models.getModelOfType("classifier", provider, id);
    return found ? undefined : `pi-ai has no ${type === "chat" ? "" : "decision "}model "${spec}"`;
  } catch (error) {
    return (error as Error).message;
  }
}

/** One call to a chat model. Returns its text. */
/** One call to a chat model. Returns its text and token usage. */
export async function llm(models: Models, spec: string, system: string, input: string, reasoning?: string): Promise<{ text: string; usage: { input: number; output: number } }> {
  const [provider, id] = split(spec);
  const model = models.getModel(provider, id);
  if (!model) throw new Error(`pi-ai has no model "${spec}"`);
  const message = await models.completeSimple(
    model,
    { systemPrompt: system, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
    reasoning ? { reasoning: reasoning as ThinkingLevel } : {},
  );
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(`${spec}: ${message.errorMessage ?? message.stopReason}`);
  }
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
  return { text, usage: { input: message.usage.input, output: message.usage.output } };
}

/** One call to a decision model. questions is pi-ai's classifier question map. */
export async function decide(models: Models, spec: string, questions: Record<string, unknown>, state: unknown) {
  const [provider, id] = split(spec);
  const model = models.getModelOfType("classifier", provider, id);
  if (!model) throw new Error(`pi-ai has no decision model "${spec}"`);
  const result = await models.classify(model, { state, questions } as Parameters<Models["classify"]>[1]);
  if (result.stopReason === "error") throw new Error(`${spec}: ${result.errorMessage ?? "error"}`);
  return { answers: result.answers, usage: result.usage };
}

/** OAuth login through pi-ai, saved into a logins file (the harness's, or an agent's eval login). */
export async function login(providerId: string, file: string, ask: (question: string) => Promise<string>, say: (text: string) => void) {
  const provider = builtinProviders().find((entry) => entry.id === providerId);
  if (!provider?.auth.oauth) {
    const names = builtinProviders().filter((entry) => entry.auth.oauth).map((entry) => entry.id);
    throw new Error(`No OAuth login for "${providerId}". Providers with one: ${names.join(", ")}`);
  }
  const credential = await provider.auth.oauth.login(
    {
      signal: new AbortController().signal,
      prompt: async (prompt) => {
        if (prompt.type === "select") {
          say(prompt.message);
          prompt.options.forEach((option, index) => say(`  ${index + 1}. ${option.label}`));
          const choice = prompt.options[Number.parseInt(await ask("Number"), 10) - 1];
          if (!choice) throw new Error("Invalid choice");
          return choice.id;
        }
        return ask(prompt.message);
      },
      notify: (event) => {
        if (event.type === "auth_url") say(`Open this URL in your browser:\n${event.url}${event.instructions ? `\n${event.instructions}` : ""}`);
        else if (event.type === "device_code") say(`Open ${event.verificationUri} and enter code ${event.userCode}`);
        else say(event.message);
      },
    },
    { getDeviceId: randomUUID },
  );
  await withLock(file + ".lock", () => {
    const logins = readLogins(file);
    logins[providerId] = credential;
    writeLogins(file, logins);
  });
}
