// Agent profiles. The repo ships agents/<name>/ (profile.json + a base Dockerfile) with what
// the harness relies on. The user's local <home>/agents/<name>/Dockerfile, if present,
// builds on the base image (FROM ${BASE}) to match their production setup.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localAgentDir, type Config } from "./config.ts";

// Compiled code runs from dist/src/, two folders below the repo root.
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Profile = {
  name: string;
  dir: string;
  /** Pinned versions of what the image installs, for the record. */
  versions: Record<string, string>;
  /** Command that starts the agent in ACP mode inside the container. */
  start: string[];
  paths: {
    /** The agent's working folder; the run's workspace/ is mounted here. */
    workspace: string;
    /** Where the agent saves its sessions; the run's agent-session/ is mounted here. */
    session: string;
  };
  /** Where the agent reads its login inside the container. */
  auth?: { path: string };
};

export function listProfiles(): string[] {
  const dir = join(REPO, "agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "profile.json")))
    .map((entry) => entry.name);
}

export function loadProfile(name: string): Profile {
  const dir = join(REPO, "agents", name);
  const file = join(dir, "profile.json");
  if (!existsSync(file)) throw new Error(`No agent profile "${name}" (agents with one: ${listProfiles().join(", ") || "none"})`);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const start = raw.start;
  if (!Array.isArray(start) || !start.length || !start.every((part) => typeof part === "string")) throw new Error(`${file}: "start" must be a list of strings`);
  if (typeof raw.paths?.workspace !== "string" || typeof raw.paths?.session !== "string") throw new Error(`${file}: "paths.workspace" and "paths.session" are required`);
  return { name, dir, versions: raw.versions ?? {}, start, paths: raw.paths, auth: raw.auth };
}

export function hasLocalDockerfile(config: Config, agent: string) {
  return existsSync(join(localAgentDir(config, agent), "Dockerfile"));
}

/** Run a command, returning its stdout. stderr goes to onOutput (and into the error on failure). */
export function exec(command: string, args: string[], onOutput?: (text: string) => void): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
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
  await exec("docker", ["build", "--quiet", "-t", base, profile.dir], onOutput);
  let image = base;
  if (hasLocalDockerfile(config, profile.name)) {
    image = `evalh-${profile.name}-local:latest`;
    await exec("docker", ["build", "--quiet", "--build-arg", `BASE=${base}`, "-t", image, localAgentDir(config, profile.name)], onOutput);
  }
  const id = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
  return { image, id };
}

export type Mounts = { workspace: string; session: string; login?: string; loginReadOnly?: boolean };

/** docker run arguments that start the agent with ACP on stdin/stdout. */
export function dockerRunArgs(profile: Profile, image: string, container: string, mounts: Mounts): string[] {
  const args = ["run", "--rm", "-i", "--name", container, "--label", "evalh=1"];
  args.push("-v", `${mounts.workspace}:${profile.paths.workspace}`);
  args.push("-v", `${mounts.session}:${profile.paths.session}`);
  if (mounts.login && profile.auth) args.push("-v", `${mounts.login}:${profile.auth.path}${mounts.loginReadOnly ? ":ro" : ""}`);
  args.push("-w", profile.paths.workspace, "--entrypoint", profile.start[0], image, ...profile.start.slice(1));
  return args;
}
