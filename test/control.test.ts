// Run control: run states, questions and answers, stops, and the run's process. Both sides of a run
// (the run's own process and the evalh status/answer/stop commands) meet here, in one test process.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { answerRun, beginGrading, detachedAsker, endGrading, RunControl, runState, stopRun, whenShutDown } from "../src/control.ts";

const runDir = () => mkdtempSync(join(tmpdir(), "evalh-control-"));
/** A question adapter that answers from a script, in order. */
const scripted = (answers: (string | null)[]) => async () => (answers.length ? answers.shift()! : null);

test("a finished run can't go back to running", () => {
  const dir = runDir();
  const run = new RunControl(dir, scripted([]));
  run.set({ state: "building" });
  run.set({ state: "running", turn: 1 });
  run.set({ state: "done", ended: "done", reason: "the guide answered done" });
  assert.throws(() => run.set({ state: "running" }), /done → running/);
  assert.equal(runState(dir)!.state, "done");
});

test("grading returns the run to the state it ended in", () => {
  const dir = runDir();
  const run = new RunControl(dir, scripted([]));
  run.set({ state: "building" });
  run.set({ state: "stopped", ended: "stopped", reason: "stopped by you" });
  beginGrading(dir);
  assert.equal(runState(dir)!.state, "grading");
  endGrading(dir, { checklist: 0 });
  assert.equal(runState(dir)!.state, "stopped");
  assert.deepEqual(runState(dir)!.graders, { checklist: 0 });
});

test("a run that hasn't ended can't be graded", () => {
  const dir = runDir();
  new RunControl(dir, scripted([])).set({ state: "building" });
  assert.throws(() => beginGrading(dir), /building → grading/);
});

/** A run whose conversation is over, and whose services are being shut down. */
function shuttingDown(pid = process.pid) {
  const dir = runDir();
  const run = new RunControl(dir, scripted([]));
  run.set({ state: "building", pid });
  run.set({ state: "running", turn: 1 });
  run.set({ state: "shutting down", ended: "done", reason: "the guide answered done" });
  return { dir, run };
}

test("a run that is shutting down can't be graded or stopped", () => {
  const { dir } = shuttingDown();
  assert.throws(() => beginGrading(dir), /shutting down → grading/);
  assert.throws(() => stopRun(dir), /isn't running/);
});

test("waiting for a shutdown ends when it's over, and gives up at the limit", async () => {
  const { dir, run } = shuttingDown();
  await assert.rejects(whenShutDown(dir, { limitMs: 30, everyMs: 5 }), /still shutting down/);
  const over = whenShutDown(dir, { limitMs: 5000, everyMs: 5 });
  run.set({ state: "done" });
  await over;
  beginGrading(dir);
});

test("a run whose process died while shutting down shows how it ended, and can be graded", async () => {
  const gone = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  const { dir } = shuttingDown(Number(gone));
  assert.equal(runState(dir)!.state, "done");
  await whenShutDown(dir, { limitMs: 30, everyMs: 5 });
  beginGrading(dir);
  assert.equal(runState(dir)!.state, "grading");
});

/** Resolves once the run is paused, checking as often as a person's evalh status could. */
async function whenPaused(dir: string) {
  while (runState(dir)!.state !== "paused") await new Promise((done) => setTimeout(done, 1));
}

test("a detached run asks, an answer arrives the moment it pauses, and the run goes on", async () => {
  const dir = runDir();
  const run = new RunControl(dir, detachedAsker(dir, 5));
  run.set({ state: "building" });
  run.set({ state: "running", turn: 1 });
  const reply = run.ask("The agent stopped with an error. Continue?");
  await whenPaused(dir);
  assert.equal(runState(dir)!.question, "The agent stopped with an error. Continue?");
  answerRun(dir, { text: "Try again" });
  assert.equal(await reply, "Try again");
  assert.equal(runState(dir)!.state, "running");
  assert.equal(runState(dir)!.question, undefined);
});

test("an answer left over from an earlier question isn't taken for the new one", async () => {
  const dir = runDir();
  const run = new RunControl(dir, detachedAsker(dir, 5));
  run.set({ state: "building" });
  run.set({ state: "running", turn: 1 });
  writeFileSync(join(dir, "answer.json"), JSON.stringify({ text: "old answer" }));
  const reply = run.ask("New question?");
  await whenPaused(dir);
  answerRun(dir, { text: "new answer" });
  assert.equal(await reply, "new answer");
});

test("only a paused run takes an answer", () => {
  const dir = runDir();
  new RunControl(dir, scripted([])).set({ state: "building" });
  assert.throws(() => answerRun(dir, { text: "hello" }), /isn't waiting for an answer/);
});

test("evalh stop ends a paused detached run: its question gets stop, and nothing keeps waiting", async () => {
  const dir = runDir();
  const run = new RunControl(dir, detachedAsker(dir, 5));
  run.claim();
  try {
    run.set({ state: "building" });
    run.set({ state: "running", turn: 1 });
    const reply = run.ask("The guide call failed. Try again?");
    await whenPaused(dir);
    assert.equal(runState(dir)!.pid, process.pid);
    assert.equal(stopRun(dir), "asked");
    assert.equal(await reply, null);
    assert.ok(run.stopRequested.aborted);
  } finally {
    run.release();
  }
});

test("a run whose process is gone shows as interrupted, and evalh stop marks it stopped", () => {
  const dir = runDir();
  const gone = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  const run = new RunControl(dir, scripted([]));
  run.set({ state: "building", pid: Number(gone) });
  run.set({ state: "running", turn: 3 });
  assert.equal(runState(dir)!.interrupted, true);
  assert.equal(stopRun(dir), "marked");
  assert.equal(runState(dir)!.state, "stopped");
  assert.equal(runState(dir)!.interrupted, undefined, "a run that ended isn't interrupted");
});

test("a paused run always has a question for a person", () => {
  const dir = runDir();
  const run = new RunControl(dir, scripted([]));
  run.set({ state: "building" });
  run.set({ state: "running", turn: 1 });
  assert.throws(() => run.set({ state: "paused" }), /paused needs a question/);
});
