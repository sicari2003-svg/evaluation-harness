// The agent runtime: everything about the agent except the conversation, through the local adapter
// (the fake agent as a local process) and the fake agent's test profile.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProfile } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { AgentRuntime } from "../src/runtime.ts";
import { localHost, TEST_PROFILES } from "./local-host.ts";

/** A runtime for the fake agent, with its own evalh home, workspace and agent-session folder. */
function fakeRuntime(options: { model?: string; host?: ReturnType<typeof localHost> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "evalh-runtime-"));
  const home = join(root, "home");
  mkdirSync(home);
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "agent-session");
  mkdirSync(workspace);
  mkdirSync(sessionDir);
  const notes: string[] = [];
  const host = options.host ?? localHost();
  const runtime = new AgentRuntime({
    config: loadConfig(home, () => {}),
    profile: loadProfile("fake", TEST_PROFILES),
    model: options.model,
    name: `evalh-test-${process.pid}`,
    holder: "a runtime test",
    workspace,
    sessionDir,
    events: join(root, "events.jsonl"),
    log: () => {},
    notify: (text) => notes.push(text),
    host,
  });
  const sent = (method: string) =>
    readFileSync(join(root, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((event) => event.direction === "to-agent" && event.message.method === method);
  return { runtime, notes, sessionDir, host, sent };
}

test("start opens a session with the model set, ready for turns", async () => {
  const { runtime, sent } = fakeRuntime({ model: "fake/b" });
  try {
    const started = await runtime.start();
    assert.equal(started.capabilities.agentInfo?.name, "fake-agent");
    assert.deepEqual(
      sent("session/set_config_option").map((event) => event.message.params.value),
      ["fake/b"],
      "the model is set over ACP, in the agent's own name",
    );
    const turn = await runtime.turn("Build the thing.");
    assert.equal(turn.text, "Echo (fake/b): Build the thing.");
  } finally {
    await runtime.end();
  }
});

test("end exports the transcript from the running agent, then stops it", async () => {
  const { runtime, sessionDir } = fakeRuntime({ model: "fake/b" });
  await runtime.start();
  await runtime.turn("First.");
  await runtime.turn("Second.");
  const report = await runtime.end();
  assert.deepEqual(report.transcript, { from: "the running agent", lines: 2 });
  const lines = readFileSync(join(sessionDir, "transcript.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.user), ["First.", "Second."]);
  assert.ok(readFileSync(join(sessionDir, "record.jsonl"), "utf8").includes("Second."), "the agent's own files are kept too");
});

test("after a stop, end exports the transcript from the saved agent home", async () => {
  const { runtime, sessionDir } = fakeRuntime({ model: "fake/b" });
  await runtime.start();
  await runtime.turn("Only turn.");
  await runtime.stop();
  await assert.rejects(runtime.turn("Too late."), "a stopped agent takes no more turns");
  const report = await runtime.end();
  assert.deepEqual(report.transcript, { from: "the saved agent home", lines: 1 });
  assert.match(readFileSync(join(sessionDir, "transcript.jsonl"), "utf8"), /Only turn\./);
});

test("when both exports fail, end reports why, still keeps the agent's files, and a second end does nothing", async () => {
  const { runtime, sessionDir } = fakeRuntime({ model: "fake/b", host: localHost({ liveExportFails: true, savedExportFails: true }) });
  await runtime.start();
  await runtime.turn("Only turn.");
  const report = await runtime.end();
  assert.ok(report.transcript && "problem" in report.transcript, JSON.stringify(report));
  assert.match(report.transcript.problem, /from the running agent: the running agent didn't answer the export; from the saved agent home: the saved home couldn't be read/);
  assert.ok(!existsSync(join(sessionDir, "transcript.jsonl")));
  assert.ok(readFileSync(join(sessionDir, "record.jsonl"), "utf8").includes("Only turn."), "the agent's own files are kept");
  assert.deepEqual(await runtime.end(), { notes: [] });
});

test("a model the agent doesn't offer, with no config-file rule, fails at start; end still cleans up", async () => {
  const { runtime } = fakeRuntime({ model: "fake/zzz" });
  await assert.rejects(runtime.start(), /the agent has no model "fake\/zzz"\. It offers: fake\/a, fake\/b/);
  const report = await runtime.end();
  assert.ok(Array.isArray(report.notes));
});

test("end does no harm when start failed before the agent existed", async () => {
  const host = localHost();
  host.build = async () => {
    throw new Error("the image didn't build");
  };
  const { runtime } = fakeRuntime({ model: "fake/b", host });
  await assert.rejects(runtime.start(), /didn't build/);
  assert.deepEqual(await runtime.end(), { transcript: undefined, notes: [] });
  assert.deepEqual(host.started, [], "no agent was started");
});

test("a stop before or during start keeps the agent from starting", async () => {
  const host = localHost();
  const { runtime } = fakeRuntime({ model: "fake/b", host });
  await runtime.stop();
  await assert.rejects(runtime.start(), /stopped before the agent started/);
  assert.deepEqual(host.started, []);
  await runtime.end();
});
