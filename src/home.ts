// The agent's home folder for one run, prepared from the profile's facts (agents/CONTRACT.md):
// a copy of the user's template home, API keys as environment variables, an OAuth login written
// into the agent's own login file, and the model written into its config file. After the run:
// the transcript files are kept, a refreshed OAuth login goes back to the store, the rest is deleted.
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { parseDocument } from "yaml";
import type { OAuthFormat, Profile } from "./agent.ts";
import { envKey, keyVariable, localAgentDir, runsDir, type Config } from "./config.ts";
import { waitLock, withLock, type LockInfo } from "./lock.ts";
import { readLogins, writeLogins } from "./models.ts";

/** "provider/model" → [provider, model]. The model part may itself contain slashes. */
export function splitModel(spec: string): [string, string] {
  const slash = spec.indexOf("/");
  if (slash < 1) throw new Error(`Model "${spec}" should be "provider/model", e.g. "openai/gpt-6.2-sol"`);
  return [spec.slice(0, slash), spec.slice(slash + 1)];
}

// Key paths: "a.b.c" in a JSON or YAML document.
export function getPath(data: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined), data);
}
export function setPath(data: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let node = data;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== "object") node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[keys[keys.length - 1]] = value;
}

const readJson = (file: string): Record<string, unknown> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
function writePrivate(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o600);
  writeFileSync(file, text, { mode: 0o600 });
}

/** Set key paths in a JSON or YAML file (by extension), keeping everything else, YAML comments included. */
export function setInFile(file: string, values: Record<string, unknown>) {
  const yaml = [".yaml", ".yml"].includes(extname(file));
  if (!yaml) {
    const data = readJson(file);
    for (const [path, value] of Object.entries(values)) setPath(data, path, value);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
    return;
  }
  const doc = parseDocument(existsSync(file) ? readFileSync(file, "utf8") : "");
  if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
  for (const [path, value] of Object.entries(values)) doc.setIn(path.split("."), value);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, doc.toString());
}

/** The expiry (ms) of a JWT access token, if it is one. */
export function jwtExpiry(token: string): number | undefined {
  try {
    const exp = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** The API key for a provider: an api_key login in the store, or the home's .env. */
function apiKey(config: Config, logins: Record<string, Credential>, provider: string): string | undefined {
  const stored = logins[provider];
  if (stored?.type === "api_key" && stored.key) return stored.key;
  return envKey(config, provider);
}

export type LoginPlan = {
  /** Environment variable names → values (API keys). */
  env: Record<string, string>;
  /** Providers whose OAuth login is written into the agent's files. */
  oauth: string[];
  /** Why a login can't be used; the run must not start. */
  problems: string[];
  /** The model's provider has no login evalh can give the agent (it may have its own). */
  missing?: string;
};

/** A stored OAuth login with its own `clientId` was made for this install only (pi-ai registered a
 * client at login). No agent presents that client, so no agent can use or refresh it. */
const ownClient = (credential: Credential | undefined) => credential?.type === "oauth" && typeof credential.clientId === "string";

/** Profile OAuth formats that write into the agent's files (not as_key). */
type FileFormat = Exclude<OAuthFormat, { as_key: true }>;
const fileFormat = (profile: Profile, provider: string) => profile.providers[provider]?.oauth as FileFormat;

/** Decide which logins the agent gets. The profile's providers say what the agent takes; an OAuth
 * login is assumed to be for the same app's client ID as pi-ai's (checked when the profile is written).
 * With a model: its provider's OAuth login if the agent takes it, and then no API keys at all, so the
 * agent can only use that login; otherwise only that provider's API key.
 * Without a model: every OAuth login the agent takes and every API key it knows. */
export function planLogins(config: Config, profile: Profile, model: string | undefined): LoginPlan {
  const logins = readLogins(config.logins);
  const plan: LoginPlan = { env: {}, oauth: [], problems: [] };
  const modelProvider = model ? splitModel(model)[0] : undefined;
  if (modelProvider && !profile.providers[modelProvider]) {
    plan.problems.push(`agent ${profile.name} has no provider "${modelProvider}" (providers in its profile: ${Object.keys(profile.providers).join(", ")})`);
    return plan;
  }
  const providers = modelProvider ? [modelProvider] : Object.keys(profile.providers);
  for (const provider of providers) {
    const facts = profile.providers[provider];
    const credential = logins[provider];
    if (credential?.type === "oauth" && facts.oauth && !ownClient(credential)) {
      if (facts.oauth.as_key) plan.env[facts.key!] = credential.access;
      else plan.oauth.push(provider);
      continue;
    }
    const key = facts.key ? apiKey(config, logins, provider) : undefined;
    if (key) {
      plan.env[facts.key!] = key;
      continue;
    }
    if (provider !== modelProvider) continue;
    if (ownClient(credential)) {
      plan.problems.push(`the stored ${provider} OAuth login has a client ID of its own (made for this install only), so no agent can use it; use an API key (${keyVariable(provider)} in ${config.home}/.env) or another login`);
    } else if (credential?.type === "oauth") {
      plan.problems.push(`the store has a ${provider} OAuth login, but agent ${profile.name} doesn't take it (providers.${provider}.oauth in its profile)${facts.key ? `; or set ${keyVariable(provider)} in ${config.home}/.env` : ""}`);
    } else {
      plan.missing = `no login for ${provider}: ${facts.oauth ? `evalh login ${provider} for OAuth, or ` : ""}${keyVariable(provider)} in ${config.home}/.env${facts.key ? "" : ` (agent ${profile.name} takes no API key for ${provider})`}`;
    }
  }
  return plan;
}

/** The agent's name for the model's provider: the OAuth entry's name when it runs on that login. */
function agentProvider(profile: Profile, provider: string, viaOAuth: boolean): string {
  const facts = profile.providers[provider];
  if (!facts) throw new Error(`agent ${profile.name} has no provider "${provider}" (providers in its profile: ${Object.keys(profile.providers).join(", ")})`);
  const oauth = facts.oauth && !facts.oauth.as_key ? facts.oauth : undefined;
  return (viaOAuth && oauth?.name) || facts.name;
}

function fill(profile: Profile, model: string, viaOAuth: boolean, template: string): string {
  const [provider, id] = splitModel(model);
  return template.replaceAll("{provider}", agentProvider(profile, provider, viaOAuth)).replaceAll("{model}", id);
}

/** Whether the plan runs the model on an OAuth login written into the agent's files. */
export const viaOAuth = (plan: LoginPlan, model: string) => plan.oauth.includes(splitModel(model)[0]);

/** The values the profile writes into the agent's config file for a model. */
export function modelValues(profile: Profile, model: string, oauth = false): Record<string, string> {
  if (!profile.model?.set) return {};
  return Object.fromEntries(Object.entries(profile.model.set).map(([path, template]) => [path, fill(profile, model, oauth, template)]));
}

/** The model as the agent names it in its ACP model choice. */
export function acpModel(profile: Profile, model: string, oauth = false): string {
  return profile.model?.acp_value ? fill(profile, model, oauth, profile.model.acp_value) : model;
}

function writeOAuth(profile: Profile, home: string, provider: string, credential: Credential) {
  const format = fileFormat(profile, provider);
  if (credential.type !== "oauth") return;
  const file = join(home, format.file);
  const data = readJson(file);
  setPath(data, format.access, credential.access);
  setPath(data, format.refresh, credential.refresh);
  if (format.expires) setPath(data, format.expires, credential.expires);
  for (const [path, value] of Object.entries(format.set ?? {})) setPath(data, path, value);
  writePrivate(file, JSON.stringify(data, null, 2) + "\n");
}

/** The login as the agent left it, in the store's format, or undefined if it's unchanged or gone. */
function readOAuthBack(profile: Profile, home: string, provider: string, written: Credential): Credential | undefined {
  const format = fileFormat(profile, provider);
  const file = join(home, format.file);
  if (!existsSync(file) || written.type !== "oauth") return undefined;
  let data: Record<string, unknown>;
  try {
    data = readJson(file);
  } catch {
    return undefined;
  }
  const access = getPath(data, format.access);
  const refresh = getPath(data, format.refresh);
  if (typeof access !== "string" || typeof refresh !== "string" || !access || !refresh) return undefined;
  if (access === written.access && refresh === written.refresh) return undefined;
  const stored = format.expires ? getPath(data, format.expires) : undefined;
  const expires = typeof stored === "number" ? stored : (jwtExpiry(access) ?? written.expires);
  return { ...written, access, refresh, expires };
}

/** Files (not folders) in a folder, as relative paths. */
function listFiles(dir: string): Set<string> {
  if (!existsSync(dir)) return new Set();
  return new Set(
    (readdirSync(dir, { recursive: true }) as string[]).filter((path) => {
      try {
        return !lstatSync(join(dir, path)).isDirectory();
      } catch {
        return false;
      }
    }),
  );
}

/** Files that appeared in the home since `before`, outside the transcript, grouped by their first
 * two path parts: "sp500-screener/ (412 files)". So work the agent left in its home isn't deleted unseen. */
export function newHomeFiles(dir: string, before: Set<string>, transcript: string[]): string[] {
  const kept = transcript.map((path) => normalize(path).replace(/\/$/, ""));
  const groups = new Map<string, number>();
  for (const path of listFiles(dir)) {
    if (before.has(path) || kept.some((keep) => path === keep || path.startsWith(keep + "/"))) continue;
    const parts = path.split("/");
    const group = parts.length > 2 ? parts.slice(0, 2).join("/") + "/" : parts.length === 2 ? parts[0] + "/" : path;
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  return [...groups].sort((a, b) => b[1] - a[1]).map(([group, count]) => (group.endsWith("/") ? `${group} (${count} file${count === 1 ? "" : "s"})` : group));
}

export type AgentHome = {
  /** The home copy, mounted at the profile's container.home. */
  dir: string;
  /** API keys, passed to the container as environment variables. */
  env: Record<string, string>;
  /** The model was written into the agent's config file. */
  modelInFile: boolean;
  /** The model as the agent names it over ACP (its provider name depends on the login used). */
  acpModel?: string;
  /** Call once the agent has started (after its ACP session opens): files from here on are its own. */
  markStarted(): void;
  /** Keep the transcript in keepDir (if given), save refreshed logins, list files the agent left
   * in its home since markStarted, delete the home copy. Returns notes for the log. */
  finish(keepDir?: string): Promise<string[]>;
};

/** Prepare the agent's home for one run (or a validate handshake). Waits while another run holds
 * one of the OAuth logins it needs. Throws on a login or model problem, before anything starts. */
export async function prepareHome(config: Config, profile: Profile, model: string | undefined, note: string, onWait?: (info: LockInfo) => void): Promise<AgentHome> {
  const plan = planLogins(config, profile, model);
  if (plan.problems.length) throw new Error(plan.problems.join("; "));
  const oauth = model ? viaOAuth(plan, model) : false;
  const values = model ? modelValues(profile, model, oauth) : {};

  // One holder per OAuth login: a refresh in one run would cancel the token in another.
  const releases: (() => void)[] = [];
  const lockFile = (provider: string) => join(runsDir(config), ".locks", createHash("sha256").update(`${config.logins}\0${provider}`).digest("hex").slice(0, 16) + ".lock");
  try {
    for (const provider of [...plan.oauth].sort()) releases.push(await waitLock(lockFile(provider), note, onWait));
  } catch (error) {
    releases.forEach((release) => release());
    throw error;
  }

  const homes = join(homedir(), ".cache", "evalh", "homes");
  mkdirSync(homes, { recursive: true, mode: 0o700 });
  const dir = join(homes, randomUUID());
  const template = join(localAgentDir(config, profile.name), "home");
  if (existsSync(template)) cpSync(template, dir, { recursive: true });
  else mkdirSync(dir);

  const written: Record<string, Credential> = {};
  try {
    const logins = readLogins(config.logins);
    for (const provider of plan.oauth) {
      written[provider] = logins[provider];
      writeOAuth(profile, dir, provider, logins[provider]);
    }
    if (Object.keys(values).length && profile.model?.file) setInFile(join(dir, profile.model.file), values);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    releases.forEach((release) => release());
    throw error;
  }

  let finished = false;
  let started: Set<string> | undefined;
  return {
    dir,
    env: plan.env,
    modelInFile: Object.keys(values).length > 0,
    acpModel: model ? acpModel(profile, model, oauth) : undefined,
    markStarted() {
      started = listFiles(dir);
    },
    async finish(keepDir) {
      if (finished) return [];
      finished = true;
      const notes: string[] = [];
      try {
        for (const provider of plan.oauth) {
          const after = readOAuthBack(profile, dir, provider, written[provider]);
          if (!after) continue;
          // Only this provider's entry changes, under the same lock the guide's refreshes use.
          await withLock(config.logins + ".lock", () => {
            const logins = readLogins(config.logins);
            logins[provider] = after;
            writeLogins(config.logins, logins);
          });
          notes.push(`saved the refreshed ${provider} login`);
        }
        if (keepDir) {
          for (const path of profile.transcript.paths) {
            const from = join(dir, normalize(path));
            if (!existsSync(from)) {
              notes.push(`no ${path} in the agent's home`);
              continue;
            }
            cpSync(from, join(keepDir, normalize(path)), { recursive: true });
          }
        }
        if (started) {
          const left = newHomeFiles(dir, started, profile.transcript.paths);
          if (left.length) {
            const shown = left.slice(0, 10).join(", ") + (left.length > 10 ? `, and ${left.length - 10} more` : "");
            notes.push(`The agent wrote files in its home, outside the workspace and the transcript. They are deleted with the home copy: ${shown}`);
          }
        }
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (error) {
          notes.push(`couldn't delete the home copy ${dir}: ${(error as Error).message}`);
        }
        releases.forEach((release) => release());
      }
      return notes;
    },
  };
}
