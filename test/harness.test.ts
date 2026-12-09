// Tests that need no Docker and no model calls. Run with: npm test
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Agent } from "../src/acp.ts";
import { loadConfig } from "../src/config.ts";
import { loadEvaluation } from "../src/evaluation.ts";
import { parseAnswer } from "../src/guide.ts";
import { tryLock } from "../src/lock.ts";
import { executeRun, prepareRun } from "../src/run.ts";
import { findRun, readStatus, runRef } from "../src/runs.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-agent.js");
const temp = () => mkdtempSync(join(tmpdir(), "evalh-test-"));

test("ACP client: handshake, model, turns, errors, event log", async () => {
  const events = join(temp(), "events.jsonl");
  const agent = new Agent(process.execPath, [FAKE], { events });
  try {
    const init = await agent.initialize();
    assert.equal(init.agentInfo?.name, "fake-agent");
    const session = await agent.newSession("/workspace");
    await assert.rejects(agent.setModel(session.sessionId, session.configOptions, "fake/zzz"), /offers: fake\/a, fake\/b/);
    await agent.setModel(session.sessionId, session.configOptions, "fake/b");
    const turn = await agent.turn(session.sessionId, "hi");
    assert.deepEqual(turn, { text: "Echo (fake/b): hi", stopReason: "end_turn", toolCalls: 1 }); // text after the tool call only
    await assert.rejects(agent.turn(session.sessionId, "FAIL"), /usage limit reached/);
  } finally {
    await agent.close();
  }
  const lines = readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.direction === "to-agent" && line.message.method === "initialize"));
  assert.ok(lines.some((line) => line.direction === "from-agent" && line.message.method === "session/update"));
});

test("evaluation.json: problems are listed, guide defaults to true", () => {
  const home = temp();
  mkdirSync(join(home, "bad"));
  writeFileSync(join(home, "bad", "evaluation.json"), JSON.stringify({ prompt: "missing.md", extra: 1, graders: [{ name: "a b" }] }));
  const bad = loadEvaluation(home, "bad");
  assert.equal(bad.evaluation, undefined);
  assert.deepEqual(bad.problems.length, 6, bad.problems.join("\n")); // extra, agent, prompt file, steps, grader name, grader command

  mkdirSync(join(home, "good"));
  writeFileSync(join(home, "good", "evaluation.json"), JSON.stringify({ agent: "pi", prompt: "p.md", steps: "s.md" }));
  writeFileSync(join(home, "good", "p.md"), "hi");
  writeFileSync(join(home, "good", "s.md"), "steps");
  const good = loadEvaluation(home, "good");
  assert.equal(good.evaluation?.guide, true);
  assert.deepEqual(good.problems, []);
});

test("guide answers are parsed and checked", () => {
  assert.deepEqual(parseAnswer('Sure.\n{"action":"reply","message":"go on","note":"1"}'), { action: "reply", message: "go on", note: "1" });
  assert.equal(parseAnswer('{"action":"done","message":"","note":"all met"}').action, "done");
  assert.throws(() => parseAnswer('{"action":"maybe"}'), /reply or done/);
  assert.throws(() => parseAnswer("no json"), /didn't answer with JSON/);
});

test("locks: one holder at a time, stale locks are taken over", () => {
  const file = join(temp(), "x.lock");
  const first = tryLock(file, "run A");
  assert.ok("release" in first);
  const second = tryLock(file, "run B");
  assert.ok("heldBy" in second && second.heldBy.note === "run A");
  first.release();
  assert.ok("release" in tryLock(file, "run B"));
  writeFileSync(file, JSON.stringify({ pid: 999999999, note: "dead", since: "" }));
  assert.ok("release" in tryLock(file, "run C"));
});

test("a whole run with a human user: agent error, continue, done, graders", async () => {
  const home = temp();
  const configFile = join(home, "config.json");
  const login = join(home, "agent-login.json");
  writeFileSync(login, JSON.stringify({ fake: { type: "api_key", key: "not-a-real-key" } }));
  writeFileSync(configFile, JSON.stringify({ home, agent_logins: { pi: login } }));
  mkdirSync(join(home, "demo"));
  writeFileSync(join(home, "demo", "prompt.md"), "Build the thing.");
  writeFileSync(
    join(home, "demo", "evaluation.json"),
    JSON.stringify({ agent: "pi", prompt: "prompt.md", guide: false, model: "fake/b", graders: [{ name: "check", command: 'test -f "$RUN_DIR/run.json" && echo graded && echo note > "$GRADE_DIR/extra.txt"' }] }),
  );
  const config = loadConfig(configFile);
  const dir = prepareRun(config, { evaluation: "demo", grade: true });
  assert.equal(findRun(config, "demo/latest"), dir);

  const answers = ["FAIL now", "", "done"];
  const asked: string[] = [];
  const said: string[] = [];
  await executeRun(config, dir, { say: (text) => said.push(text), ask: async (question) => (asked.push(question), answers.shift() ?? null) }, { agentCommand: [process.execPath, [FAKE]] });

  const status = readStatus(dir)!;
  assert.equal(status.state, "done", JSON.stringify(status));
  assert.equal(status.graders?.check, 0);
  assert.equal(asked.length, 3);
  assert.match(asked[1], /usage limit reached/);
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const sent = events.filter((e) => e.direction === "to-agent" && e.message.method === "session/prompt").map((e) => e.message.params.prompt[0].text);
  assert.deepEqual(sent, ["Build the thing.", "FAIL now", "Pick up where you left off."]);
  assert.equal(readFileSync(join(dir, "grades", "check", "output.txt"), "utf8"), "graded\n");
  assert.ok(existsSync(join(dir, "grades", "check", "extra.txt")));
  assert.ok(existsSync(join(dir, "settings", "prompt.md")));
  assert.ok(said.some((line) => line.includes("bash: ls")));
  // The per-run login copy is removed afterwards.
  const copies = join(homedir(), ".cache", "evalh", "logins");
  assert.ok(!existsSync(copies) || !readdirSync(copies).some((file) => readFileSync(join(copies, file), "utf8").includes("not-a-real-key")));
  assert.equal(runRef(dir).split("/")[0], "demo");
});

test("key files: bare key or NAME=value", async () => {
  const { keyFromFile } = await import("../src/models.ts");
  assert.equal(keyFromFile("abc123\n"), "abc123");
  assert.equal(keyFromFile("OPENAI_API_KEY=abc123\n"), "abc123");
  assert.equal(keyFromFile('export KEY="abc123"'), "abc123");
});

test("evalh llm reads large piped input (no model call: the model doesn't exist)", async () => {
  const { spawn } = await import("node:child_process");
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "evalh");
  const child = spawn(bin, ["llm", "--model", "openai/no-such-model", "--system", "x"], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  for (let i = 0; i < 20; i++) {
    child.stdin.write("x".repeat(100_000));
    await new Promise((done) => setTimeout(done, 10));
  }
  child.stdin.end();
  await new Promise((done) => child.on("close", done));
  assert.match(stderr, /no model "openai\/no-such-model"/);
});
