// Run control: a run's state, its questions and answers, stops, and the process that carries it out.
// The run's own process (RunControl) and the evalh status/answer/stop commands meet here; only this
// module knows how status.json, answer.json and the stop signal fit together. See GLOSSARY.md.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { alive } from "./lock.ts";
import { readJson, writeJson } from "./runs.ts";

/** Asks a person a question; resolves with the answer, "" for just Enter, or null to stop. A stop
 *  aborts the signal: the asker should then give up (its answer is no longer read). */
export type Asker = (question: string, stop: AbortSignal) => Promise<string | null>;

export type State = "queued" | "building" | "waiting" | "running" | "paused" | "grading" | "shutting down" | "done" | "stopped" | "error";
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

const ACTIVE: State[] = ["queued", "building", "waiting", "running", "paused"];
/** Which state may follow which. Any active state may also end stopped or error, or start shutting down. */
const NEXT: Record<State, State[]> = {
  queued: ["building"],
  building: ["waiting", "running"],
  waiting: ["running"],
  running: ["running", "paused", "done"],
  paused: ["paused", "running"],
  // Grading returns to the state the run ended in, or first to shutting down (see endGrading).
  grading: ["done", "stopped", "error", "shutting down"],
  // Its services are being stopped; then the run is in the state it ended in.
  "shutting down": ["shutting down", "done", "stopped", "error"],
  done: ["grading", "shutting down"],
  stopped: ["grading"],
  error: ["grading"],
};

function allowed(from: State, to: State) {
  return NEXT[from].includes(to) || (ACTIVE.includes(from) && ["stopped", "error", "shutting down"].includes(to));
}

const statusFile = (dir: string) => join(dir, "status.json");
const answerFile = (dir: string) => join(dir, "answer.json");
const read = (dir: string): Status => (existsSync(statusFile(dir)) ? readJson<Status>(statusFile(dir)) : { state: "queued", turn: 0, updated: "" });

function write(dir: string, change: Partial<Status>): Status {
  const current = read(dir);
  if (change.state && !allowed(current.state, change.state)) throw new Error(`run state can't change ${current.state} → ${change.state}`);
  const next = { ...current, ...change, updated: new Date().toISOString() };
  // Paused: a person must act, so there is a question. Any other state has none.
  if (next.state === "paused" && !next.question) throw new Error("run state: paused needs a question for a person");
  if (next.state !== "paused") delete next.question;
  writeJson(statusFile(dir), next);
  return next;
}

/** A new run's first state: queued, nothing started yet. */
export function queueRun(dir: string) {
  writeJson(statusFile(dir), { state: "queued", turn: 0, updated: new Date().toISOString() });
}

/** Record the process that will carry out a detached run, as soon as it is started: a stop sent
 *  before the worker claims the run still reaches it. */
export function recordProcess(dir: string, pid: number) {
  write(dir, { pid });
}

/** A run's state, as the evalh commands see it; undefined for a folder with no status. interrupted:
 *  its process is gone, though the run never recorded how it ended. gradingInterrupted: the process
 *  grading it is gone; the run itself had ended. */
export function runState(dir: string): (Status & { interrupted?: true; gradingInterrupted?: true }) | undefined {
  if (!existsSync(statusFile(dir))) return undefined;
  const status = read(dir);
  const gone = status.pid !== undefined && !alive(status.pid);
  // The run had recorded how it ended, and the services' guard finishes the shutdown.
  if (gone && status.state === "shutting down" && status.ended) return { ...status, state: status.ended };
  if (gone && status.state === "grading") return { ...status, gradingInterrupted: true };
  return gone && ACTIVE.includes(status.state) ? { ...status, interrupted: true } : status;
}

/** Answer a paused run's question, or stop it from there. */
export function answerRun(dir: string, answer: { text: string } | { stop: true }) {
  if (read(dir).state !== "paused") throw new Error("the run isn't waiting for an answer");
  writeJson(answerFile(dir), answer);
}

/** Questions for a detached run: they wait for answerRun (evalh answer), checking every few ms. */
export function detachedAsker(dir: string, every = 2000): Asker {
  return async (_question, stop) => {
    for (;;) {
      await new Promise((done) => setTimeout(done, every));
      if (stop.aborted) return null;
      if (!existsSync(answerFile(dir))) continue;
      const answer = readJson<{ text?: string; stop?: boolean }>(answerFile(dir));
      rmSync(answerFile(dir), { force: true });
      return answer.stop ? null : (answer.text ?? "");
    }
  };
}

/** Stop a run (evalh stop): signal its process, or mark it stopped if the process is gone. */
export function stopRun(dir: string): "asked" | "marked" {
  const status = read(dir);
  if (!ACTIVE.includes(status.state)) throw new Error("the run isn't running");
  if (status.pid && alive(status.pid)) {
    process.kill(status.pid, "SIGTERM");
    return "asked";
  }
  write(dir, { state: "stopped", ended: "stopped", reason: "stopped after its process was gone" });
  return "marked";
}

/** Grading starts: only a run that has ended can be graded. That includes one whose process died while
 *  it was being graded or was shutting down. */
export function beginGrading(dir: string) {
  const current = runState(dir);
  if (current?.gradingInterrupted && current.ended) write(dir, { state: current.ended });
  else if (current && FINAL.includes(current.state) && read(dir).state === "shutting down") write(dir, { state: current.ended });
  write(dir, { state: "grading", pid: process.pid });
}

/** Grading ends: the run goes back to the state it ended in, with the graders' exit codes; or on to
 *  shutting down, when its own services are still up. */
export function endGrading(dir: string, graders: Record<string, number | null>, { servicesUp = false } = {}) {
  const ended = read(dir).ended;
  if (!ended) throw new Error("run state: grading a run that never recorded how it ended");
  writeJson(statusFile(dir), { ...read(dir), state: servicesUp ? "shutting down" : ended, graders, updated: new Date().toISOString() });
}

/** Wait until a run is no longer shutting down: only then are its services' files complete. Gives up
 *  after a minute, twice what Docker gives a service to stop. onWait is called once if there is a wait. */
export async function whenShutDown(dir: string, { limitMs = 60000, everyMs = 500, onWait }: { limitMs?: number; everyMs?: number; onWait?: () => void } = {}) {
  const until = Date.now() + limitMs;
  for (let first = true; runState(dir)?.state === "shutting down"; first = false) {
    if (first) onWait?.();
    if (Date.now() >= until) throw new Error(`the run's services are still shutting down after ${Math.round(limitMs / 1000)} seconds; try again later`);
    await new Promise((done) => setTimeout(done, everyMs));
  }
}

/** The run's own side of run control. */
export class RunControl {
  private dir: string;
  private asker: Asker;
  private stopper = new AbortController();
  private onSignal = () => this.stopper.abort();
  /** Aborted once a stop is requested (evalh stop, Ctrl-C). */
  readonly stopRequested: AbortSignal = this.stopper.signal;

  constructor(dir: string, asker: Asker) {
    this.dir = dir;
    this.asker = asker;
  }

  /** This process carries out the run from now on: record it, and take stop requests. */
  claim() {
    write(this.dir, { pid: process.pid });
    process.on("SIGTERM", this.onSignal);
    process.on("SIGINT", this.onSignal);
  }

  /** Stop taking stop requests (the run is over). */
  release() {
    process.off("SIGTERM", this.onSignal);
    process.off("SIGINT", this.onSignal);
  }

  /** Change the run's state (and its turn, reason, ...). Throws if the change isn't allowed. */
  set(change: Partial<Status>) {
    return write(this.dir, change);
  }

  /** Pause with a question for a person and wait for the answer ("" for just Enter, null to stop).
   *  An answer left from an earlier question is cleared before the run shows as paused, so an
   *  answer sent as soon as it does is never lost. */
  async ask(question: string): Promise<string | null> {
    rmSync(answerFile(this.dir), { force: true });
    write(this.dir, { state: "paused", question });
    const stop = this.stopRequested;
    const stopped = new Promise<null>((done) => (stop.aborted ? done(null) : stop.addEventListener("abort", () => done(null), { once: true })));
    const answer = await Promise.race([this.asker(question, stop), stopped]);
    if (answer !== null && !stop.aborted) write(this.dir, { state: "running" });
    return stop.aborted ? null : answer;
  }
}
