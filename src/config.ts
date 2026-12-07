// The harness config: where evals live, which models the guide uses, and where logins are.
// Default location: ~/.config/evalh/config.json (override with --config or EVALH_CONFIG).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Config = {
  file: string;
  /** Root folder: <home>/<eval>/, <home>/runs/, <home>/agents/<name>/ (optional local Dockerfile). */
  home: string;
  /** Guide model as "provider/model", e.g. "openai/gpt-6.2-sol". */
  guideModel?: string;
  /** Guide reasoning level, e.g. "medium". */
  guideReasoning?: string;
  /** The harness's own logins (guide, graders), in pi-ai's auth.json format. */
  logins: string;
  /** API key files by provider id, e.g. { "openai": "~/secrets/openai.key" }. */
  keys: Record<string, string>;
  /** Each agent's eval login file, copied into its container for each run. */
  agentLogins: Record<string, string>;
};

export const DEFAULT_CONFIG = join(homedir(), ".config", "evalh", "config.json");

export function expand(path: string, base?: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return base ? resolve(base, path) : resolve(path);
}

const KNOWN = new Set(["home", "guide_model", "guide_reasoning", "logins", "keys", "agent_logins"]);

export function loadConfig(file = process.env.EVALH_CONFIG || DEFAULT_CONFIG): Config {
  file = expand(file);
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
    }
  }
  const unknown = Object.keys(raw).filter((key) => !KNOWN.has(key));
  if (unknown.length) throw new Error(`${file}: unknown setting(s) ${unknown.join(", ")}. Known: ${[...KNOWN].join(", ")}`);
  const paths = (value: unknown, name: string): Record<string, string> => {
    if (value === undefined) return {};
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${file}: "${name}" must be an object`);
    return Object.fromEntries(Object.entries(value).map(([key, path]) => [key, expand(String(path))]));
  };
  const text = (value: unknown, name: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`${file}: "${name}" must be a string`);
    return value;
  };
  return {
    file,
    home: expand(text(raw.home, "home") ?? "~/evals"),
    guideModel: text(raw.guide_model, "guide_model"),
    guideReasoning: text(raw.guide_reasoning, "guide_reasoning"),
    logins: expand(text(raw.logins, "logins") ?? "~/.config/evalh/auth.json"),
    keys: paths(raw.keys, "keys"),
    agentLogins: paths(raw.agent_logins, "agent_logins"),
  };
}

export const runsDir = (config: Config) => join(config.home, "runs");
export const localAgentDir = (config: Config, agent: string) => join(config.home, "agents", agent);
