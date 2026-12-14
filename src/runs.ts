// Run folders: <home>/runs/<eval>/<date>_<time>[_label][-n]/
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { runsDir, type Config } from "./config.ts";

export type State = "queued" | "building" | "waiting" | "running" | "paused" | "grading" | "done" | "stopped" | "error";
export const FINAL: State[] = ["done", "stopped", "error"];

export type Status = {
  state: State;
  /** Why the run is in this state, e.g. "the guide answered done". */
  reason?: string;
  turn: number;
  pid?: number;
  /** While paused: the question waiting for an answer (evalh answer). */
  question?: string;
  /** How the conversation ended: "done" means it reached the end and can be graded. */
  ended?: "done" | "stopped" | "error";
  graders?: Record<string, number | null>;
  updated: string;
};

export type RunRecord = {
  eval: string;
  run: string;
  label?: string;
  created: string;
  evalh: string;
  evaluation_dir: string;
  /** pin: the profile's image (tag and digest). versions: older runs only. image/image_id: what was built. */
  agent: { name: string; pin?: string; versions?: Record<string, string>; start: string[]; image?: string; image_id?: string; local_dockerfile: boolean };
  model?: string;
  user: { kind: "guide"; model: string; reasoning?: string } | { kind: "human" };
  graders: { name: string; command: string }[];
  grade: boolean;
  capabilities?: unknown;
};

export function writeJson(file: string, value: unknown) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  renameSync(temp, file);
}

export const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
export const readRun = (dir: string) => readJson<RunRecord>(join(dir, "run.json"));
export const readStatus = (dir: string): Status | undefined => (existsSync(join(dir, "status.json")) ? readJson<Status>(join(dir, "status.json")) : undefined);

export function setStatus(dir: string, change: Partial<Status>) {
  const current = readStatus(dir) ?? { state: "queued", turn: 0, updated: "" };
  const next = { ...current, ...change, updated: new Date().toISOString() };
  if (next.state !== "paused") delete next.question;
  writeJson(join(dir, "status.json"), next);
  return next;
}

/** A new, unique run folder name. */
export function newRunDir(config: Config, evalName: string, label?: string, index?: number) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  let name = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  if (label) name += `_${label.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  if (index !== undefined) name += `-${index}`;
  const parent = join(runsDir(config), evalName);
  let dir = join(parent, name);
  for (let n = 2; existsSync(dir); n++) dir = join(parent, `${name}~${n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function listRuns(config: Config, evalName?: string): string[] {
  const root = runsDir(config);
  if (!existsSync(root)) return [];
  const evals = evalName ? [evalName] : readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  return evals.flatMap((name) => {
    const parent = join(root, name);
    if (!existsSync(parent)) return [];
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(parent, entry.name, "run.json")))
      .map((entry) => join(parent, entry.name))
      .sort();
  });
}

/** Find a run from "<eval>/<run>", "<eval>/latest", a unique run name, or a path. */
export function findRun(config: Config, ref: string): string {
  if (isAbsolute(ref) || ref.startsWith(".")) {
    const dir = resolve(ref);
    if (existsSync(join(dir, "run.json"))) return dir;
    throw new Error(`No run at ${dir}`);
  }
  const [evalName, runName] = ref.includes("/") ? [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)] : [undefined, ref];
  if (evalName && runName === "latest") {
    const runs = listRuns(config, evalName);
    if (!runs.length) throw new Error(`No runs of ${evalName}`);
    return runs[runs.length - 1];
  }
  const matches = listRuns(config, evalName).filter((dir) => basename(dir) === runName);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`"${ref}" matches runs of several evals; use <eval>/<run>: ${matches.map(runRef).join(", ")}`);
  throw new Error(`No run "${ref}". Try evalh list runs`);
}

export const runRef = (dir: string) => `${basename(dirname(dir))}/${basename(dir)}`;
