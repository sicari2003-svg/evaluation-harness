// The evalh home: ~/.evalh (or EVALH_HOME). It holds everything that is yours:
//   config.json      your defaults (guide model)
//   .env             API keys, standard names (OPENAI_API_KEY=...)
//   auth.json        OAuth logins (evalh login <provider>)
//   agents/<name>/   your setup of each agent (local Dockerfile, template home)
//   services/<name>/ services your evaluations need (compose files)
//   evaluations/     your evaluations
//   system-prompts/  your system prompt versions, per agent
//   runs/, cache/    run folders; temporary agent homes and copies of service data
//   harness/         evalh itself (this repo), when installed the usual way
// Every command first creates the home, its folders, and any missing file from the repo's
// templates/ (seeding). Nothing that exists is ever overwritten.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The evalh repo (this file is dist/src/config.js once built). */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Config = {
  /** The evalh home folder. */
  home: string;
  /** Its config.json. */
  file: string;
  /** Guide model as "provider/model", e.g. "openai/gpt-6.2-sol". An evaluation can set its own. */
  guideModel?: string;
  /** Guide reasoning level, e.g. "medium". */
  guideReasoning?: string;
  /** The login store (pi-ai's auth.json format), shared by the guide, the graders and the agents. */
  logins: string;
  /** API keys from the home's .env, by variable name. Never evalh's own environment. */
  env: Record<string, string>;
};

/** Template file in the repo's templates/ → file in the home. Files that hold secrets are private. */
const TEMPLATES: { from: string; to: string; secret?: boolean }[] = [
  { from: "config.json", to: "config.json" },
  { from: "env.example", to: ".env", secret: true },
  { from: "gitignore", to: ".gitignore" },
];
const SECRETS = [".env", "auth.json"];
/** Folders every home has, empty to begin with. */
const FOLDERS = ["agents", "services", "evaluations", "system-prompts", "runs", "cache"];

export function expand(path: string, base?: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return base ? resolve(base, path) : resolve(path);
}

/** Create the home and copy in every template file it doesn't have yet. Never overwrites. */
export function seed(home: string, say: (text: string) => void = (text) => console.error(text)) {
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    say(`Created the evalh home ${home}`);
  }
  for (const folder of FOLDERS) mkdirSync(join(home, folder), { recursive: true });
  for (const template of TEMPLATES) {
    const target = join(home, template.to);
    if (existsSync(target)) continue;
    copyFileSync(join(REPO, "templates", template.from), target);
    if (template.secret) chmodSync(target, 0o600);
    say(`Created ${target}${template.to === ".env" ? ": add your API keys there, one per line, e.g. OPENAI_API_KEY=..." : template.to === "config.json" ? ": set your guide model there" : ""}`);
  }
}

/** Refuse to run when a file with secrets can be read by other users. */
function checkPrivate(home: string) {
  for (const name of SECRETS) {
    const file = join(home, name);
    if (existsSync(file) && statSync(file).mode & 0o077) throw new Error(`${file} can be read by other users. Run: chmod 600 ${file}`);
  }
}

/** NAME=value lines; blank lines, # comments and empty values are skipped; `export ` and quotes are allowed. */
export function readDotEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const env: Record<string, string> = {};
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) throw new Error(`${file}: not a NAME=value line: ${line.slice(0, line.indexOf("=") + 1 || 20)}…`);
    const value = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value) env[match[1]] = value;
  }
  return env;
}

/** Providers whose key variable isn't <PROVIDER>_API_KEY (pi-ai's names). */
const KEY_NAMES: Record<string, string> = {
  google: "GEMINI_API_KEY",
  "google-vertex": "GOOGLE_CLOUD_API_KEY",
  azure: "AZURE_OPENAI_API_KEY",
  huggingface: "HF_TOKEN",
  moonshotai: "MOONSHOT_API_KEY",
  "vercel-ai-gateway": "AI_GATEWAY_API_KEY",
};

/** The .env variable that holds a provider's API key, e.g. openai → OPENAI_API_KEY. */
export function keyVariable(provider: string): string {
  return KEY_NAMES[provider] ?? `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

/** A provider's API key from the home's .env, if set. */
export function envKey(config: Config, provider: string): string | undefined {
  return config.env[keyVariable(provider)];
}

const KNOWN = new Set(["guide_model", "guide_reasoning"]);

export function loadConfig(home = process.env.EVALH_HOME || "~/.evalh", say?: (text: string) => void): Config {
  home = expand(home);
  seed(home, say);
  checkPrivate(home);
  const file = join(home, "config.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  const unknown = Object.keys(raw).filter((key) => !KNOWN.has(key));
  if (unknown.length) throw new Error(`${file}: unknown setting(s) ${unknown.join(", ")}. Known: ${[...KNOWN].join(", ")}`);
  const text = (name: string): string | undefined => {
    const value = raw[name];
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new Error(`${file}: "${name}" must be a string`);
    return value;
  };
  return {
    home,
    file,
    guideModel: text("guide_model"),
    guideReasoning: text("guide_reasoning"),
    logins: join(home, "auth.json"),
    env: readDotEnv(join(home, ".env")),
  };
}

export const runsDir = (config: Config) => join(config.home, "runs");
export const localAgentDir = (config: Config, agent: string) => join(config.home, "agents", agent);
