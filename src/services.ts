// Services: what the agent under test needs beside it, such as a Postgres database. Each is a compose
// file in <home>/services/<name>/compose.yaml. A run gets its own fresh copy of each, on a private
// network it shares with the agent's container, with the data in the run folder; they stay up through
// grading and are then removed. Where they run is behind a seam (ServiceHost), as the agent is.
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { exec } from "./agent.ts";
import type { Config } from "./config.ts";
import { alive } from "./lock.ts";

/** The variable a compose file mounts its data from: the service's own folder in the run folder. */
const DATA = "${EVALH_DATA}";
const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type Service = {
  name: string;
  /** The folder that holds compose.yaml and any files it mounts. */
  dir: string;
  /** Every container the compose file defines. */
  containers: string[];
  /** The container and port that the agent and the graders connect to. */
  address: { container: string; port: number };
  /** Connection details to pass as environment variables; {host} and {port} are filled in. */
  env: Record<string, string>;
  /** Folders inside the data folder that the compose file mounts, "" for the data folder itself. */
  dataFolders: string[];
};

export const servicesDir = (home: string) => join(home, "services");

type Mount = { source?: string; readOnly: boolean; type: string };

function readMount(entry: unknown): Mount {
  if (entry !== null && typeof entry === "object") {
    const mount = entry as Record<string, unknown>;
    return { type: String(mount.type ?? "volume"), source: mount.source === undefined ? undefined : String(mount.source), readOnly: mount.read_only === true };
  }
  const parts = String(entry).split(":");
  if (parts.length === 1) return { type: "volume", readOnly: false };
  const bind = /^[./~$]/.test(parts[0]);
  return { type: bind ? "bind" : "volume", source: parts[0], readOnly: (parts[2] ?? "").split(",").includes("ro") };
}

/** Load a service's compose file, with every problem found. Docker isn't needed. */
export function loadService(folder: string, name: string): { service?: Service; problems: string[] } {
  const dir = join(folder, name);
  const file = join(dir, "compose.yaml");
  if (!NAME.test(name)) return { problems: [`"${name}" is not a service name (lower-case letters, digits, _ -)`] };
  if (!existsSync(file)) return { problems: [`no ${file}`] };
  let raw: any;
  try {
    raw = parseYaml(readFileSync(file, "utf8"));
  } catch (error) {
    return { problems: [`${file} is not valid YAML: ${(error as Error).message}`] };
  }
  const problems: string[] = [];
  const isMap = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
  const definitions: Record<string, any> = isMap(raw?.services) ? raw.services : {};
  const containers = Object.keys(definitions);
  if (!containers.length) problems.push(`"services" is required`);
  if (raw?.volumes) problems.push(`"volumes" at the top level would keep data outside the run folder: mount ${DATA} instead`);
  // What another file brings in would get past these checks, and past the cleanup.
  if (raw?.include) problems.push(`"include" can't be used: put every container in this file`);
  if (raw?.networks) problems.push(`"networks" can't be set: evalh puts the service on the run's own network`);

  const dataFolders: string[] = [];
  for (const [container, definition] of Object.entries(definitions)) {
    if (typeof definition?.image !== "string") problems.push(`services.${container} needs "image"`);
    for (const key of ["container_name", "networks", "network_mode"]) if (definition?.[key] !== undefined) problems.push(`services.${container}: "${key}" can't be set, since every run has its own copy on its own network`);
    if (definition?.extends !== undefined) problems.push(`services.${container}: "extends" can't be used: write its settings out in this file`);
    if (definition?.ports !== undefined) problems.push(`services.${container}: "ports" can't be set: evalh picks a free one for the address in "x-evalh"`);
    for (const entry of Array.isArray(definition?.volumes) ? definition.volumes : []) {
      const mount = readMount(entry);
      if (mount.type === "tmpfs") continue;
      if (mount.source === DATA || mount.source?.startsWith(`${DATA}/`)) {
        const inside = mount.source.slice(DATA.length + 1);
        if (inside.split("/").includes("..")) problems.push(`services.${container}: ${mount.source} is outside the data folder`);
        else dataFolders.push(inside);
      } else if (mount.type !== "bind") problems.push(`services.${container}: a volume would keep data outside the run folder: mount ${DATA} instead`);
      else if (!mount.readOnly) problems.push(`services.${container}: ${mount.source} must be mounted read-only (:ro), or changes would carry over between runs`);
      else if (/^[/~$]/.test(mount.source ?? "") || normalize(mount.source ?? "").startsWith("..")) problems.push(`services.${container}: ${mount.source} isn't in the service's folder, which is what a run saves: put it there and mount it as ./<file>`);
    }
  }

  const facts = raw?.["x-evalh"];
  const [, container, port] = String(facts?.address ?? "").match(/^([^:]+):(\d+)$/) ?? [];
  if (!container) problems.push(`"x-evalh.address" is required: the container and port to connect to, such as postgres:5432`);
  else if (containers.length && !containers.includes(container)) problems.push(`"x-evalh.address": no container "${container}" in "services"`);
  const env: Record<string, string> = {};
  if (!isMap(facts?.env) || !Object.keys(facts.env).length) problems.push(`"x-evalh.env" is required: the connection details, such as DATABASE_URL: postgresql://user:password@{host}:{port}/name`);
  else {
    for (const [key, value] of Object.entries(facts.env)) {
      if (!VARIABLE.test(key)) problems.push(`"x-evalh.env": "${key}" is not a variable name`);
      if (value === null || typeof value === "object" || /[\r\n]/.test(String(value))) problems.push(`"x-evalh.env.${key}" must be one line of text`);
      env[key] = String(value);
    }
  }
  if (problems.length) return { problems: problems.map((problem) => `${file}: ${problem}`) };
  return { service: { name, dir, containers, address: { container, port: Number(port) }, env, dataFolders }, problems };
}

/** Load the services an evaluation lists, checking that they can run side by side. */
export function loadServices(folder: string, names: string[]): { services: Service[]; problems: string[] } {
  const services: Service[] = [];
  const problems: string[] = [];
  const containers = new Map<string, string>();
  const variables = new Map<string, string>();
  for (const name of names) {
    const loaded = loadService(folder, name);
    problems.push(...loaded.problems);
    if (!loaded.service) continue;
    services.push(loaded.service);
    const claim = (taken: Map<string, string>, what: string, keys: string[]) => {
      for (const key of keys) {
        if (taken.has(key)) problems.push(`services ${taken.get(key)} and ${name} both have ${what} ${key}`);
        else taken.set(key, name);
      }
    };
    claim(containers, "a container named", loaded.service.containers);
    claim(variables, "the variable", Object.keys(loaded.service.env));
  }
  return { services, problems };
}

/** Copy the services' folders into a run folder. The run, and any later grading, uses the copies: with
 *  the files that links in them lead to, since those may change or go. */
export function copyServices(config: Config, names: string[], runDir: string) {
  const saved = join(runDir, "settings", "services");
  mkdirSync(saved, { recursive: true });
  // Not cpSync: its dereference leaves links inside the folder as links.
  for (const name of names) execFileSync("cp", ["-RL", join(servicesDir(config.home), name), join(saved, name)]);
}

/** Where services run. Everything started under one id is removed by that id. */
export type ServiceHost = {
  /** Make the private network, and see to it that everything under the id is removed if this process
   *  dies. scratch: a folder to delete along with it. */
  open(id: string, scratch?: string): Promise<void>;
  /** Start one service and wait until it is ready. Resolves with the port that reaches its address
   *  from this machine, and notes. */
  up(id: string, service: Service, data: string, options: { signal?: AbortSignal; log: (text: string) => void }): Promise<{ port: number; notes: string[] }>;
  /** Remove everything under the id. finish: let the services finish writing first. */
  close(id: string, finish: boolean): Promise<void>;
};

export type ServiceSetOptions = {
  config: Config;
  /** Names the containers and the network; made unique per process. */
  name: string;
  services: Service[];
  /** The folder with each service's data folder. */
  data: string;
  /** Start from a copy of the data in this folder, and delete the copy at the end. */
  copyFrom?: string;
  /** Ends a start in progress. */
  signal?: AbortSignal;
  log: (text: string) => void;
  notify: (text: string) => void;
  host: ServiceHost;
};

/** The services of one run, from start to removal. */
export class ServiceSet {
  /** The private network's name, which is also the id everything is removed by. Ends in our pid. */
  readonly network: string;
  /** Connection details for the agent, inside the network. */
  readonly agentEnv: Record<string, string> = {};
  /** The same details for the graders, on this machine. */
  readonly graderEnv: Record<string, string> = {};
  private options: ServiceSetOptions;
  private opened = false;
  private ready = false;
  /** Services already reported for files you can't read. */
  private unreadable = new Set<string>();

  constructor(options: ServiceSetOptions) {
    this.options = options;
    this.network = `${options.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 100)}-${process.pid}`;
  }

  /** Whether every service got to work, so that there is data to grade. */
  get started() {
    return this.ready;
  }

  /** Start every service and wait until they are ready. Throws on any problem; end() still follows. */
  async start() {
    const { services, data, copyFrom, host, signal, log, notify } = this.options;
    signal?.throwIfAborted();
    this.opened = true;
    await host.open(this.network, copyFrom ? data : undefined);
    if (copyFrom) {
      mkdirSync(data, { recursive: true });
      for (const { name } of services) {
        if (!existsSync(join(copyFrom, name))) throw new Error(`the run has no saved files for service ${name} (${join(copyFrom, name)})`);
        // cp keeps the modes, which databases check on their own files.
        await exec("cp", ["-Rp", join(copyFrom, name), join(data, name)]);
      }
    }
    for (const service of services) {
      const folder = join(data, service.name);
      // Made here, as you: Docker would make a missing one as root.
      for (const inside of ["", ...service.dataFolders]) mkdirSync(join(folder, inside), { recursive: true });
      signal?.throwIfAborted();
      const { port, notes } = await host.up(this.network, service, folder, { signal, log });
      for (const note of notes) notify(`Note: service ${service.name}: ${note}`);
      if (!copyFrom) this.checkReadable(service.name);
      const fill = (host: string, port: number) => Object.fromEntries(Object.entries(service.env).map(([key, value]) => [key, value.replaceAll("{host}", host).replaceAll("{port}", String(port))]));
      Object.assign(this.agentEnv, fill(service.address.container, service.address.port));
      Object.assign(this.graderEnv, fill("127.0.0.1", port));
      notify(`Service ${service.name} is ready`);
    }
    this.ready = true;
  }

  /** Say so, once, if a service writes files you can't read: grading again needs a copy of them. */
  private checkReadable(name: string) {
    if (this.unreadable.has(name) || readable(join(this.options.data, name))) return;
    this.unreadable.add(name);
    this.options.notify(`Note: service ${name} writes files you can't read, so this run can't be graded again. Set user: "\${EVALH_UID}:\${EVALH_GID}" in its compose file.`);
  }

  /** Remove the services. Safe after a failed start; a second call does nothing. */
  async end() {
    if (!this.opened) return;
    this.opened = false;
    const { services, data, copyFrom, host, notify } = this.options;
    try {
      // Files of a service that never got to work, or a copy, needn't be left in order.
      await host.close(this.network, this.ready && !copyFrom);
    } catch (error) {
      notify(`Services not fully removed, trying again in the background: ${(error as Error).message}`);
    }
    // Again, now that everything is written. A copy is deleted anyway.
    if (!copyFrom) for (const { name } of services) this.checkReadable(name);
    if (copyFrom && !tryDelete(data)) notify(`Note: couldn't delete ${data}: a service that runs as root left files there. Delete it with root access.`);
  }
}

/** The services of a run, on a fresh data folder in the run folder. */
export function runServices(config: Config, dir: string, name: string, names: string[], rest: Pick<ServiceSetOptions, "signal" | "log" | "notify" | "host">) {
  return new ServiceSet({ config, name, services: savedServices(dir, names), data: join(dir, "services"), ...rest });
}

/** The services of a finished run, to grade it again: on a copy of its data, so its own stays as it is. */
export function gradingServices(config: Config, dir: string, name: string, names: string[], rest: Pick<ServiceSetOptions, "log" | "notify" | "host">) {
  return new ServiceSet({ config, name: `${name}-grade`, services: savedServices(dir, names), data: join(copiesDir(config), `${name}-${process.pid}`), copyFrom: join(dir, "services"), ...rest });
}

function savedServices(dir: string, names: string[]) {
  const { services, problems } = loadServices(join(dir, "settings", "services"), names);
  if (problems.length) throw new Error(`Services: ${problems.join("; ")}`);
  return services;
}

const copiesDir = (config: Config) => join(config.home, "cache", "services");

/** Delete a copy of a run's data, or return false: a service that runs as root leaves files you can't
 *  delete, which mustn't cost the grades or a later run. */
function tryDelete(copy: string): boolean {
  try {
    rmSync(copy, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Whether you can read everything in a folder. */
function readable(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).every((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return readable(path);
      if (entry.isFile() && existsSync(path)) accessSync(path, constants.R_OK);
      return true;
    });
  } catch (error) {
    // A database deletes files of its own while we look.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// ── Docker ──

/** Every container and network of a set has this label, with the set's id. */
export const LABEL = "evalh.services";

/** What evalh adds to a service's compose file, as a second compose file on top. */
export function composeOverride(id: string, service: Service): string {
  const { container, port } = service.address;
  return toYaml({
    services: Object.fromEntries(
      service.containers.map((name) => [name, { labels: { evalh: "1", [LABEL]: id }, restart: "no", ...(name === container ? { ports: [`127.0.0.1::${port}`] } : {}) }]),
    ),
    networks: { default: { name: id, external: true } },
  });
}

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** Remove every container and network with this id: the agent's container at once, then the services,
 *  which are stopped first so that a database can finish writing (unless finish is false). Harmless if
 *  they're gone already. */
export async function removeById(id: string, finish = true) {
  const filter = ["--filter", `label=${LABEL}=${id}`];
  // One may have removed itself meanwhile; what's really left keeps the network from going.
  const remove = async (containers: string[]) => {
    if (containers.length) await exec("docker", ["rm", "-f", "-v", ...containers]).catch(() => {});
  };
  const all = words(await exec("docker", ["ps", "-aq", ...filter]));
  const services = words(await exec("docker", ["ps", "-aq", ...filter, "--filter", "label=com.docker.compose.project"]));
  await remove(all.filter((container) => !services.includes(container)));
  if (finish && services.length) await exec("docker", ["stop", "--time", "30", ...services]).catch(() => {});
  await remove(services);
  const networks = words(await exec("docker", ["network", "ls", "-q", ...filter]));
  if (networks.length) await exec("docker", ["network", "rm", ...networks]);
}

/** Remove what evalh processes left behind that are gone, along with the process that should have
 *  cleaned up after them, as after a power cut. */
async function sweep(config: Config) {
  const left = async (command: string[]) => words(await exec("docker", [...command, "--filter", `label=${LABEL}`, "--format", `{{.Label "${LABEL}"}}`]));
  const ids = new Set([...(await left(["ps", "-a"])), ...(await left(["network", "ls"]))]);
  const abandoned = (id: string) => !alive(Number(id.slice(id.lastIndexOf("-") + 1)));
  for (const id of ids) if (abandoned(id)) await removeById(id).catch(() => {});
  const copies = copiesDir(config);
  for (const name of existsSync(copies) ? readdirSync(copies) : []) if (abandoned(name)) tryDelete(join(copies, name));
}

export function dockerServices(config: Config): ServiceHost {
  const guards = new Map<string, ReturnType<typeof startGuard>>();
  return {
    async open(id, scratch) {
      await sweep(config);
      guards.set(id, startGuard(id, scratch));
      await exec("docker", ["network", "create", "--label", "evalh=1", "--label", `${LABEL}=${id}`, id]);
    },

    async up(id, service, data, { signal, log }) {
      const override = resolve(service.dir, "..", `${service.name}.evalh.yaml`);
      writeFileSync(override, composeOverride(id, service));
      const project = `${id}-${service.name}`;
      const env = { ...process.env, EVALH_DATA: data, EVALH_UID: String(process.getuid?.() ?? 0), EVALH_GID: String(process.getgid?.() ?? 0) };
      const compose = (...args: string[]) =>
        exec("docker", ["compose", "--progress", "plain", "-p", project, "-f", join(service.dir, "compose.yaml"), "-f", override, ...args], (text) => log(`service ${service.name}: ${text.trim()}`), { env, signal });
      // Downloads first: they can take minutes, while nothing of this service exists yet.
      await compose("pull", "--policy", "missing", "--ignore-buildable", "--quiet");
      try {
        await compose("up", "--detach", "--build", "--wait", "--wait-timeout", "120");
      } catch (error) {
        const logs = signal?.aborted ? "" : await compose("logs", "--no-color", "--tail", "30").catch(() => "");
        throw new Error(`service ${service.name} didn't start: ${(error as Error).message}${logs ? `\nIts last output:\n${logs}` : ""}`);
      }

      const ids = words(await exec("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]));
      const containers: any[] = JSON.parse(await exec("docker", ["inspect", ...ids]));
      const notes: string[] = [];
      let port = 0;
      for (const container of containers) {
        const name = container.Config.Labels["com.docker.compose.service"];
        // An image can declare a volume the compose file doesn't mention: its data would be lost.
        const volume = container.Mounts.find((mount: any) => mount.Type === "volume");
        if (volume) throw new Error(`service ${service.name}: ${name} keeps ${volume.Destination} outside the run folder. In its compose file, mount ${DATA} there (or a tmpfs, if it needn't be kept)`);
        if (name !== service.address.container) continue;
        port = Number(container.NetworkSettings.Ports?.[`${service.address.port}/tcp`]?.[0]?.HostPort ?? 0);
        if (!container.State.Health) notes.push(`${name} has no healthcheck, so the agent may start before it is ready`);
      }
      if (!port) throw new Error(`service ${service.name}: ${service.address.container} has no published port ${service.address.port}`);
      return { port, notes };
    },

    async close(id, finish) {
      const guard = guards.get(id);
      guards.delete(id);
      try {
        await removeById(id, finish);
        guard?.dismiss();
      } catch (error) {
        guard?.act();
        throw error;
      }
    },
  };
}

/** A process of its own that removes everything under the id once this one is gone, however it ended:
 *  it waits for the pipe between them to close, which the system does even on kill -9. */
function startGuard(id: string, scratch?: string) {
  const file = fileURLToPath(new URL("./guard.js", import.meta.url));
  // detached: Ctrl-C and a closed terminal reach this process but not the guard.
  const child = spawn(process.execPath, [file, id, ...(scratch ? [scratch] : [])], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.unref();
  return { dismiss: () => void child.kill("SIGKILL"), act: () => void child.stdin.end() };
}
