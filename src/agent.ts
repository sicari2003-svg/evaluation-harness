// Agent profiles. The repo ships agents/<name>/ (profile.json + a base Dockerfile) with what
// the harness relies on. The user's local <home>/agents/<name>/Dockerfile, if present,
// builds on the base image (FROM ${BASE}) to match their production setup.
import { spawn } from "node:child_process";
import type { AgentHost } from "./runtime.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localAgentDir, type Config } from "./config.ts";

// Compiled code runs from dist/src/, two folders below the repo root.
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** How an agent takes a stored OAuth login for a provider. See agents/CONTRACT.md. Either the login
 * is written into the agent's file at these key paths, or (as_key) its token is an API key. */
export type OAuthFormat =
  | { name?: string; file: string; access: string; refresh: string; expires?: string; set?: Record<string, unknown>; as_key?: undefined }
  | { as_key: true };

/** One provider the agent and pi-ai both have, keyed by pi-ai's name. */
export type ProviderFacts = {
  /** The agent's name for the provider. */
  name: string;
  /** The environment variable the agent reads the API key from, if it takes a key. */
  key?: string;
  /** If the agent takes pi-ai's OAuth login for this provider: how. */
  oauth?: OAuthFormat;
};

/** An agent's facts, from agents/<name>/profile.json. See agents/CONTRACT.md. */
export type Profile = {
  name: string;
  dir: string;
  /** The agent's image, pinned: "<name>:<tag>@sha256:<digest>". The base Dockerfile builds FROM it. */
  image: string;
  acp: { native: boolean; start: string[] };
  container: {
    /** The agent's home folder: the run's home copy is mounted here. */
    home: string;
    /** The agent's working folder: the run's workspace/ is mounted here. */
    workspace: string;
  };
  /** Files or folders in the home that hold the transcript, kept in the run's agent-session/. With
   *  export: a command, run in the agent's container, that writes the transcript to stdout; evalh
   *  saves it as agent-session/transcript.jsonl. */
  transcript: { paths: string[]; format: string; export?: string[] };
  /** Providers the agent and pi-ai both have, by pi-ai's name. */
  providers: Record<string, ProviderFacts>;
  /** How the agent names the model over ACP, and (only for agents with no ACP model choice) the
   *  config file and key paths that choose it. */
  model?: { file?: string; set?: Record<string, string>; acp_value?: string };
};

/** Where real agent profiles live: agents/<name>/profile.json in the repo. */
export const PROFILES = join(REPO, "agents");

export function listProfiles(folder = PROFILES): string[] {
  const dir = folder;
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "profile.json")))
    .map((entry) => entry.name);
}

/** An image pinned by tag (for people) and digest (for Docker): <name>:<tag>@sha256:<digest>. */
export const IMAGE_PIN = /^[^@\s]+:[^@:/\s]+@sha256:[0-9a-f]{64}$/;

export function loadProfile(name: string, folder = PROFILES): Profile {
  const dir = join(folder, name);
  const file = join(dir, "profile.json");
  if (!existsSync(file)) throw new Error(`No agent profile "${name}" (agents with one: ${listProfiles(folder).join(", ") || "none"})`);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const problems: string[] = [];
  const strings = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string");
  const map = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
  if (typeof raw.image !== "string" || !IMAGE_PIN.test(raw.image))
    problems.push(`"image" must be the agent's image pinned by tag and digest, "<name>:<tag>@sha256:<digest>" (after docker pull <name>:<tag>, docker image inspect --format '{{index .RepoDigests 0}}' <name>:<tag> gives the digest)`);
  if (typeof raw.acp?.native !== "boolean" || !strings(raw.acp?.start)) problems.push(`"acp.native" (true/false) and "acp.start" (a list of strings) are required`);
  for (const key of ["home", "workspace"]) if (typeof raw.container?.[key] !== "string" || !raw.container[key].startsWith("/")) problems.push(`"container.${key}" must be an absolute path`);
  if (!strings(raw.transcript?.paths) || raw.transcript.paths.some((path: string) => path.startsWith("/") || path.split("/").includes(".."))) problems.push(`"transcript.paths" must be a list of paths inside the home`);
  if (raw.transcript?.export !== undefined && !strings(raw.transcript.export)) problems.push(`"transcript.export" must be a command, as a list of strings`);
  const inHome = (path: unknown) => typeof path === "string" && path !== "" && !path.startsWith("/") && !path.split("/").includes("..");
  if (raw.providers === null || typeof raw.providers !== "object" || Array.isArray(raw.providers)) problems.push(`"providers" is required: the providers the agent and pi-ai both have`);
  for (const [provider, facts] of Object.entries<any>(raw.providers ?? {})) {
    const where = `"providers.${provider}"`;
    if (typeof facts?.name !== "string" || !facts.name) problems.push(`${where} needs "name", the agent's name for it`);
    if (facts?.key !== undefined && typeof facts.key !== "string") problems.push(`${where}.key must be a variable name`);
    const oauth = facts?.oauth;
    if (oauth === undefined) continue;
    if (oauth?.as_key === true) {
      if (typeof facts.key !== "string") problems.push(`${where}.oauth.as_key needs "key", the variable to pass the token in`);
    } else if (!inHome(oauth?.file) || typeof oauth.access !== "string" || typeof oauth.refresh !== "string" || (oauth.expires !== undefined && typeof oauth.expires !== "string") || (oauth.name !== undefined && typeof oauth.name !== "string")) {
      problems.push(`${where}.oauth needs "file" (in the home), "access" and "refresh" (key paths), and optionally "expires", "name", "set"; or "as_key": true`);
    }
  }
  if (raw.model !== undefined) {
    if ((raw.model.file !== undefined || raw.model.set !== undefined) && (typeof raw.model.file !== "string" || !map(raw.model.set) || !Object.keys(raw.model.set).length))
      problems.push(`"model.file" and "model.set" go together: the config file and its key paths → values with {provider} and {model}`);
    if (raw.model.file === undefined && raw.model.acp_value === undefined) problems.push(`"model" needs "acp_value", or "file" and "set"`);
    if (raw.model.acp_value !== undefined && typeof raw.model.acp_value !== "string") problems.push(`"model.acp_value" must be a template like "{provider}:{model}"`);
  }
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return {
    name,
    dir,
    image: raw.image,
    acp: raw.acp,
    container: raw.container,
    transcript: raw.transcript,
    providers: raw.providers ?? {},
    model: raw.model,
  };
}

export function hasLocalDockerfile(config: Config, agent: string) {
  return existsSync(join(localAgentDir(config, agent), "Dockerfile"));
}

/** Run a command, returning its stdout. stderr goes to onOutput (and into the error on failure).
 *  An aborted signal ends the command; the promise settles once it is gone. */
export function exec(command: string, args: string[], onOutput?: (text: string) => void, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<string> {
  const { env, signal } = options;
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(new Error(`${command} not run: stopped`));
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
    const abort = () => void child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", abort));
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => {
      err += chunk;
      onOutput?.(String(chunk));
    });
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done(out.trim()) : fail(new Error(`${command} ${args.slice(0, 2).join(" ")} failed (exit ${code}): ${err.trim().slice(-2000)}`))));
  });
}

/** Build the base image and, if present, the local one on top. Returns the image to run and its id. */
export async function buildImage(config: Config, profile: Profile, onOutput?: (text: string) => void) {
  const base = `evalh-${profile.name}:latest`;
  await exec("docker", ["build", "--quiet", "--build-arg", `AGENT_IMAGE=${profile.image}`, "-t", base, profile.dir], onOutput);
  let image = base;
  if (hasLocalDockerfile(config, profile.name)) {
    image = `evalh-${profile.name}-local:latest`;
    await exec("docker", ["build", "--quiet", "--build-arg", `BASE=${base}`, "-t", image, localAgentDir(config, profile.name)], onOutput);
  }
  const id = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
  return { image, id };
}

export type Mounts = {
  workspace: string;
  /** The run's home copy. */
  home: string;
  /** Names of environment variables to pass through (their values come from docker's own environment). */
  env?: string[];
  /** The run's private network, when it has services. */
  network?: string;
};

/** docker run arguments that start the agent with ACP on stdin/stdout. */
export function dockerRunArgs(profile: Profile, image: string, container: string, mounts: Mounts): string[] {
  const args = ["run", "--rm", "-i", "--name", container, "--label", "evalh=1"];
  args.push("-v", `${mounts.workspace}:${profile.container.workspace}`);
  args.push("-v", `${mounts.home}:${profile.container.home}`);
  for (const name of mounts.env ?? []) args.push("-e", name);
  // Labelled with the services, so that whatever removes them removes the agent from their network too.
  if (mounts.network) args.push("--network", mounts.network, "--label", `evalh.services=${mounts.network}`);
  args.push("-w", profile.container.workspace);
  // The image's own entrypoint always runs; acp.start are its arguments. An image whose
  // entrypoint doesn't run them fixes that in its Dockerfile (ENTRYPOINT).
  args.push(image, ...profile.acp.start);
  return args;
}

/** --user for commands evalh runs in the agent's image: you, so they can read the home copy (the
 * agent runs as you too, see HERMES_UID in the local Dockerfile). */
function asYou(): string[] {
  return process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
}

/** docker arguments that export the transcript from the agent's running container. */
export function exportExecArgs(profile: Profile, container: string): string[] {
  return ["exec", ...asYou(), container, ...profile.transcript.export!];
}

/** docker arguments that export the transcript from a saved home copy, in a new container, once the
 * agent's own is gone. The export command is the entrypoint: the image's own entrypoint starts the
 * agent's services, which a one-shot reader doesn't need, and their start-up messages would end up
 * in the transcript. --init stands in for it as PID 1 (Hermes warns without one). */
export function exportRunArgs(profile: Profile, image: string, container: string, home: string): string[] {
  const [command, ...args] = profile.transcript.export!;
  return ["run", "--rm", "--init", "--name", container, "--label", "evalh=1", ...asYou(), "-v", `${home}:${profile.container.home}`, "--entrypoint", command, image, ...args];
}

/** The agent runtime's Docker adapter: the agent in a container built from its profile. */
export function dockerHost(config: Config): AgentHost {
  return {
    build: (profile, onOutput) => buildImage(config, profile, onOutput),
    // API keys reach the container by name (-e NAME), their values from the docker client's environment.
    start: (profile, image, name, place) =>
      spawn("docker", dockerRunArgs(profile, image, name, { workspace: place.workspace, home: place.home, env: Object.keys(place.env), network: place.network }), { stdio: "pipe", env: { ...process.env, ...place.env } }),
    exportLive: (profile, name) => exec("docker", exportExecArgs(profile, name)),
    exportSaved: (profile, image, name, home) => exec("docker", exportRunArgs(profile, image, name, home)),
    remove: async (name) => {
      await exec("docker", ["rm", "-f", name]).catch(() => {});
    },
  };
}
