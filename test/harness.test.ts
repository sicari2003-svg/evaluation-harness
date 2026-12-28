// Tests that need no Docker and no model calls. Run with: npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pbkdf2 } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadProfile } from "../src/agent.ts";
import { prepareHome } from "../src/home.ts";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Agent } from "../src/acp.ts";
import { loadConfig } from "../src/config.ts";
import { listEvaluations, loadEvaluation } from "../src/evaluation.ts";
import { parseAnswer } from "../src/guide.ts";
import { tryLock } from "../src/lock.ts";
import { logTexts, parseTrimRules, trimTranscript } from "../src/trim.ts";
import { executeRun, prepareRun, runGraders } from "../src/run.ts";
import { localHost, TEST_PROFILES } from "./local-host.ts";
import { RunControl, runState } from "../src/control.ts";
import { findRun, runRef } from "../src/runs.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-agent.js");
const temp = () => mkdtempSync(join(tmpdir(), "evalh-test-"));

test("ACP client: handshake, model, turns, errors, event log", async () => {
  const events = join(temp(), "events.jsonl");
  const agent = new Agent(spawn(process.execPath, [FAKE], { stdio: "pipe" }), { events });
  try {
    const init = await agent.initialize();
    assert.equal(init.agentInfo?.name, "fake-agent");
    const session = await agent.newSession("/workspace");
    await assert.rejects(agent.setModel(session.sessionId, session.configOptions, "fake/zzz"), /offers: fake\/a, fake\/b$/);
    await agent.setModel(session.sessionId, session.configOptions, "fake/b");
    const turn = await agent.turn(session.sessionId, "hi");
    assert.deepEqual(turn, { text: "Echo (fake/b): hi", stopReason: "end_turn", toolCalls: 1 }); // text after the tool call only
    await assert.rejects(agent.turn(session.sessionId, "FAIL"), /usage limit reached/);
    agent.setupTimeoutMs = 300;
    await assert.rejects(agent.newSession("/hang"), /no answer to session\/new after 0.3s/, "a stuck agent doesn't hang the run");
  } finally {
    await agent.close();
  }
  const lines = readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.direction === "to-agent" && line.message.method === "initialize"));
  assert.ok(lines.some((line) => line.direction === "from-agent" && line.message.method === "session/update"));
});

test("evaluation.json: problems are listed, guide defaults to true", () => {
  const home = temp();
  mkdirSync(join(home, "evaluations", "bad"), { recursive: true });
  writeFileSync(join(home, "evaluations", "bad", "evaluation.json"), JSON.stringify({ prompt: "missing.md", extra: 1, graders: [{ name: "a b" }] }));
  const bad = loadEvaluation(home, "bad");
  assert.equal(bad.evaluation, undefined);
  assert.deepEqual(bad.problems.length, 6, bad.problems.join("\n")); // extra, agent, prompt file, steps, grader name, grader command

  mkdirSync(join(home, "evaluations", "good"), { recursive: true });
  writeFileSync(join(home, "evaluations", "good", "evaluation.json"), JSON.stringify({ agent: "hermes", prompt: "p.md", steps: "s.md" }));
  writeFileSync(join(home, "evaluations", "good", "p.md"), "hi");
  writeFileSync(join(home, "evaluations", "good", "s.md"), "steps");
  const good = loadEvaluation(home, "good");
  assert.equal(good.evaluation?.guide, true);
  assert.deepEqual(good.problems, []);

  // Trim files: checked when the evaluation loads, for the evaluation and for one grader.
  writeFileSync(join(home, "evaluations", "good", "trim.json"), JSON.stringify({ drop: [{ path: ".a" }] }));
  writeFileSync(join(home, "evaluations", "good", "bad-trim.json"), JSON.stringify({ drop: [{ path: "a" }] }));
  writeFileSync(join(home, "evaluations", "good", "evaluation.json"), JSON.stringify({ agent: "hermes", prompt: "p.md", steps: "s.md", trim: "trim.json", graders: [{ name: "x", command: "true", trim: "bad-trim.json" }, { name: "y", command: "true", trim: "none.json", extra: 1 }] }));
  const trims = loadEvaluation(home, "good");
  assert.deepEqual(trims.problems.length, 3, trims.problems.join("\n")); // bad rule, missing file, unknown grader field
  assert.match(trims.problems.join("\n"), /graders\[0\]\.trim: .*"path" must be a key path/);
});

test("evaluations live in the home's evaluations/ folder, not loose in the home", () => {
  const home = temp();
  for (const [where, name] of [[join(home, "evaluations", "mine"), "mine"], [join(home, "loose"), "loose"]]) {
    mkdirSync(where, { recursive: true });
    writeFileSync(join(where, "evaluation.json"), JSON.stringify({ agent: "hermes", prompt: "p.md", guide: false }));
    writeFileSync(join(where, "p.md"), `${name}'s opening`);
  }
  assert.deepEqual(listEvaluations(home), ["mine"]);
  assert.deepEqual(loadEvaluation(home, "mine").problems, []);
  assert.equal(loadEvaluation(home, "mine").evaluation?.dir, join(home, "evaluations", "mine"));
  assert.equal(loadEvaluation(home, "loose").evaluation, undefined);
});

test("a new home gets empty folders for your agents, evaluations and system prompts; existing ones are left alone", () => {
  const home = join(temp(), "evalh-home");
  mkdirSync(join(home, "evaluations", "mine"), { recursive: true });
  writeFileSync(join(home, "evaluations", "mine", "notes.md"), "keep me");
  loadConfig(home, () => {});
  for (const folder of ["agents", "system-prompts", "runs", "cache"]) assert.deepEqual(readdirSync(join(home, folder)), [], folder);
  assert.equal(readFileSync(join(home, "evaluations", "mine", "notes.md"), "utf8"), "keep me");
});

test("an agent home is made in the evalh home's cache, and removed when finished", async () => {
  const config = loadConfig(temp(), () => {});
  const agentHome = await prepareHome(config, loadProfile("fake", TEST_PROFILES), undefined, "a test");
  assert.equal(dirname(agentHome.dir), join(config.home, "cache", "homes"));
  await agentHome.finish();
  assert.ok(!existsSync(agentHome.dir));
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

test("a lock whose holder's pid now belongs to another user's process is taken over", { skip: process.getuid?.() === 0 && "runs as root" }, () => {
  const file = join(temp(), "x.lock");
  // pid 1 is root's: evalh runs as you, so a lock naming it was left by a process that is gone.
  writeFileSync(file, JSON.stringify({ pid: 1, note: "reused pid", since: "" }));
  assert.ok("release" in tryLock(file, "run D"));
});

test("a whole run with a human user: agent error, continue, done, graders", async () => {
  const home = temp();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "not-a-real-key" } }), { mode: 0o600 });
  mkdirSync(join(home, "evaluations", "demo"), { recursive: true });
  writeFileSync(join(home, "evaluations", "demo", "prompt.md"), "Build the thing.");
  writeFileSync(
    join(home, "evaluations", "demo", "evaluation.json"),
    JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, model: "fake/b", graders: [{ name: "check", command: 'test -f "$RUN_DIR/run.json" && echo graded && echo note > "$GRADE_DIR/extra.txt"' }] }),
  );
  const config = loadConfig(home, () => {});
  const dir = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  assert.equal(findRun(config, "demo/latest"), dir);

  const answers = ["FAIL now", "", "done"];
  const asked: string[] = [];
  const said: string[] = [];
  await executeRun(config, dir, { say: (text) => said.push(text), ask: async (question) => (asked.push(question), answers.shift() ?? null) }, { host: localHost(), profiles: TEST_PROFILES });

  const status = runState(dir)!;
  assert.equal(status.state, "done", JSON.stringify(status));
  assert.equal(status.graders?.check, 0);
  assert.equal(asked.length, 3);
  assert.match(asked[1], /usage limit reached/);
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const sent = events.filter((e) => e.direction === "to-agent" && e.message.method === "session/prompt").map((e) => e.message.params.prompt[0].text);
  assert.deepEqual(sent, ["Build the thing.", "FAIL now", "Pick up where you left off."]);
  const chosen = events.filter((e) => e.direction === "to-agent" && e.message.method === "session/set_config_option").map((e) => e.message.params.value);
  assert.deepEqual(chosen, ["fake/b"], "the model is set over ACP, in the agent's own name");
  const exported = readFileSync(join(dir, "agent-session", "transcript.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(exported.map((line) => line.user), ["Build the thing.", "Pick up where you left off."], "the agent's transcript is exported (the FAIL turn errored, so it isn't in it)");
  assert.equal(readFileSync(join(dir, "grades", "check", "output.txt"), "utf8"), "graded\n");
  assert.ok(existsSync(join(dir, "grades", "check", "extra.txt")));
  assert.ok(existsSync(join(dir, "settings", "prompt.md")));
  assert.ok(said.some((line) => line.includes("bash: ls")));
  assert.deepEqual(readdirSync(join(home, "cache", "homes")), [], "the agent home is removed afterwards");
  assert.equal(runRef(dir).split("/")[0], "demo");

  // Grading again with a transcript export: each grader gets it trimmed as $TRANSCRIPT, with its own
  // trim file, the evaluation's, or the default logic.
  writeFileSync(join(dir, "agent-session", "transcript.jsonl"), JSON.stringify({ messages: [{ role: "user", content: "Build the thing." }, { role: "tool", content: "x ".repeat(2000) }] }) + "\n");
  writeFileSync(join(home, "evaluations", "demo", "trim.json"), JSON.stringify({ drop: [{ path: ".messages[].content", labels: ["role=tool"] }] }));
  writeFileSync(join(home, "evaluations", "demo", "trim-b.json"), JSON.stringify({ budget: 1000000 }));
  writeFileSync(
    join(home, "evaluations", "demo", "evaluation.json"),
    JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, trim: "trim.json", graders: [
      { name: "a", command: 'cat "$TRANSCRIPT"' },
      { name: "b", trim: "trim-b.json", command: 'cat "$TRANSCRIPT"' },
    ] }),
  );
  const notes: string[] = [];
  await runGraders(config, dir, { say: (text) => notes.push(text), ask: async () => null });
  assert.deepEqual(runState(dir)!.graders, { check: 0, a: 0, b: 0 });
  assert.ok(!readFileSync(join(dir, "grades", "a", "output.txt"), "utf8").includes("x x"), "the evaluation's trim file dropped the tool output");
  assert.ok(readFileSync(join(dir, "grades", "b", "output.txt"), "utf8").includes("x ".repeat(1999)), "grader b's own file (a big budget) kept it");
  assert.match(readFileSync(join(dir, "grades", "a", "trim-report.txt"), "utf8"), /Rules: trim\.json/);
  assert.match(readFileSync(join(dir, "grades", "b", "trim-report.txt"), "utf8"), /Rules: trim-b\.json/);
  assert.ok(notes.some((line) => /transcript trimmed: 4,089 -> 76 chars; conversation check: 4 of 4 .*never stored/.test(line)), notes.join("\n"));
});

test("trim: discovers the structure, keeps the conversation whole, follows a trim file", () => {
  // A transcript format evalh has never seen.
  const prompt = "Please build a screen for cheap stocks. ".repeat(20).trim();
  const reply = "Here is my plan, step by step. ".repeat(60).trim();
  const tools = Array.from({ length: 10 }, (_, i) => ({ who: "tool", tool: i % 2 ? "shell" : "read", text: `output line ${i} `.repeat(300), ref: `call_${i}abcdef123456`, n: i }));
  const entries = [{ who: "human", text: prompt }, { who: "bot", text: reply, secret: "QUJD".repeat(100) }, ...tools, { who: "bot", text: "All done. ".repeat(80).trim() }];
  const text = JSON.stringify({ kind: "chat", entries }) + "\nnot a JSON line\n";
  const anchors = [prompt, reply, "All done. ".repeat(80).trim()];
  const values = (output: string) => JSON.parse(output.split("\n")[0]).entries;

  const trimmed = trimTranscript(text, { anchors });
  const out = values(trimmed.output);
  assert.equal(out[0].text, prompt);
  assert.equal(out[1].text, reply, "the agent's message is kept whole");
  assert.equal(out[1].secret, undefined, "opaque data is dropped");
  assert.match(out[2].text, /^output line 0 .* \[\.\.\. [\d,]+ chars cut \.\.\.\] /, "tool output is cut");
  assert.equal(out[2].ref, undefined, "ids are dropped");
  assert.equal(out[2].n, undefined, "numbers are dropped");
  assert.equal(trimmed.output.split("\n")[1], "not a JSON line");
  assert.match(trimmed.report, /Conversation check: 3 of 3 texts from evalh's log whole/);
  assert.match(trimmed.report, /\.entries\[\]\.text \[who=bot\]/);
  assert.match(trimmed.report, /opaque\s+1\s+400\s+\.entries\[\]\.secret/);
  // Without the log's texts, nothing marks the conversation, and the long reply is cut like the rest.
  assert.notEqual(values(trimTranscript(text).output)[1].text, reply);

  // A trim file: its rules always apply; a budget the transcript fits skips the default logic.
  const rules = parseTrimRules({
    budget: 10_000_000,
    keep_whole: [{ path: ".entries[].text", labels: ["tool=read"], why: "reads matter here" }],
    cut: [{ path: ".entries[].text", labels: ["tool=shell"], head: 10, tail: 0 }],
    drop: [{ path: ".entries[].secret" }, { path: ".nothing" }],
  }, "test");
  const custom = trimTranscript(text, { rules, rulesName: "trim.json", anchors });
  const kept = values(custom.output);
  assert.equal(kept[2].text, tools[0].text, "keep_whole");
  assert.match(kept[3].text, /^output lin \[\.\.\. [\d,]+ chars cut \.\.\.\] $/, "cut to the rule's head and tail");
  assert.equal(kept[1].secret, undefined, "drop");
  assert.equal(kept[2].ref, tools[0].ref, "the default logic didn't run: the transcript fits the budget");
  assert.match(custom.report, /WARNING: drop \.nothing matched nothing/);
  assert.match(custom.report, /Default logic: not needed/);
  assert.match(custom.summary, /1 rule\(s\) matched nothing/);

  assert.throws(() => parseTrimRules({ extra: 1, cut: [{ path: "x", hed: 1 }] }, "t.json"), /unknown field "extra".*unknown field "hed".*"path" must be a key path/);

  const log = join(temp(), "log.txt");
  writeFileSync(log, ["[2026-12-09T15:55:41.000Z] Run demo", "[2026-12-09T15:55:42.000Z] ── user (prompt) ──", "Hello", "there", "[2026-12-09T15:55:43.000Z]    · tool",
    "[2026-12-09T15:55:44.000Z] ── agent (end_turn) ──", "Reply", "[2026-12-09T15:55:45.000Z]    [guide note] x"].join("\n"));
  assert.deepEqual(logTexts(log), ["Hello\nthere", "Reply"]);
});

test("a run doesn't start without a login for its guide", async () => {
  const home = temp();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ "openai-codex": { type: "api_key", key: "agent-only" } }), { mode: 0o600 });
  mkdirSync(join(home, "evaluations", "demo"), { recursive: true });
  writeFileSync(join(home, "evaluations", "demo", "prompt.md"), "Build the thing.");
  writeFileSync(join(home, "evaluations", "demo", "steps.md"), "# Steps");
  writeFileSync(join(home, "evaluations", "demo", "evaluation.json"), JSON.stringify({ agent: "hermes", prompt: "prompt.md", steps: "steps.md", model: "openai-codex/b", guide_model: "openai/gpt-6.2-sol" }));
  const config = loadConfig(home, () => {});
  await assert.rejects(prepareRun(config, { evaluation: "demo", grade: false }), /Guide login: no login or key for openai: .*OPENAI_API_KEY/);
  assert.ok(!existsSync(join(home, "runs", "demo")), "no run folder is made");
  writeFileSync(join(home, ".env"), "OPENAI_API_KEY=not-a-real-key\n", { mode: 0o600 });
  const dir = await prepareRun(loadConfig(home, () => {}), { evaluation: "demo", grade: false });
  assert.ok(existsSync(join(dir, "settings", "steps.md")), "with a key, the run folder is made");
});

test("the home: seeded from templates, never overwritten, secrets kept private, keys from .env", async () => {
  const { chmodSync, statSync } = await import("node:fs");
  const { keyVariable, readDotEnv } = await import("../src/config.ts");
  const home = join(temp(), "evalh-home");
  const said: string[] = [];
  const config = loadConfig(home, (text) => said.push(text));
  for (const file of ["config.json", ".env", ".gitignore"]) assert.ok(existsSync(join(home, file)), file);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, ".env")).mode & 0o777, 0o600);
  assert.equal(said.length, 4, said.join("\n"));
  assert.equal(config.guideModel, undefined, "the template's empty guide model means none");
  assert.deepEqual(config.env, {}, "the template's keys are empty");
  assert.equal(config.logins, join(home, "auth.json"));

  writeFileSync(join(home, "config.json"), JSON.stringify({ guide_model: "openai/x" }));
  writeFileSync(join(home, ".env"), '# mine\n\nexport OPENAI_API_KEY="sk-1"\nTYPESAFE_API_KEY=t-2\nXAI_API_KEY=\n');
  said.length = 0;
  const again = loadConfig(home, (text) => said.push(text));
  assert.deepEqual(said, [], "nothing is created twice");
  assert.equal(again.guideModel, "openai/x", "the user's config is kept");
  assert.deepEqual(again.env, { OPENAI_API_KEY: "sk-1", TYPESAFE_API_KEY: "t-2" });
  assert.equal(keyVariable("openai"), "OPENAI_API_KEY");
  assert.equal(keyVariable("google"), "GEMINI_API_KEY");
  assert.equal(keyVariable("openai-codex"), "OPENAI_CODEX_API_KEY");
  assert.throws(() => readDotEnv(join(home, "config.json")), /not a NAME=value line/);

  chmodSync(join(home, ".env"), 0o644);
  assert.throws(() => loadConfig(home, () => {}), /can be read by other users/);
  chmodSync(join(home, ".env"), 0o600);
  writeFileSync(join(home, "config.json"), JSON.stringify({ home: "~/evals" }));
  assert.throws(() => loadConfig(home, () => {}), /unknown setting\(s\) home/);
});

test("evalh llm reads large piped input (no model call: the model doesn't exist)", async () => {
  const { spawn } = await import("node:child_process");
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "evalh");
  const home = temp(); // not the user's own home
  const child = spawn(bin, ["llm", "--model", "openai/no-such-model", "--system", "x"], { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, EVALH_HOME: home } });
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

test("agent home: template copy, keys, OAuth by key path, model in YAML, write-back, transcript", async () => {
  const { prepareHome, planLogins, jwtExpiry, modelValues, acpModel, viaOAuth } = await import("../src/home.ts");
  const root = temp();
  const store = join(root, "auth.json");
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test\n", { mode: 0o600 });
  const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
  writeFileSync(
    store,
    JSON.stringify({
      "openai-codex": { type: "oauth", access: jwt(100), refresh: "r1", expires: 100_000, accountId: "acc" },
      openai: { type: "oauth", access: "a", refresh: "r", expires: 1, clientId: "made-for-this-install" },
      openrouter: { type: "oauth", access: "or-key", refresh: "", expires: Number.MAX_SAFE_INTEGER },
      xai: { type: "oauth", access: "xa", refresh: "xr", expires: 5 },
      anthropic: { type: "oauth", access: "aa", refresh: "ar", expires: 7 },
    }),
    { mode: 0o600 },
  );
  const config = loadConfig(root, () => {});
  // The user's template home, with a comment to keep.
  const template = join(root, "agents", "fakeherm", "home");
  mkdirSync(template, { recursive: true });
  writeFileSync(join(template, "config.yaml"), "# mine\nmodel:\n  default: old\nother: 1\n");
  const profile = {
    name: "fakeherm",
    dir: root,
    image: "x/agent:1@sha256:0000000000000000000000000000000000000000000000000000000000000000",
    acp: { native: true, start: ["acp"] },
    container: { home: "/opt/data", workspace: "/workspace" },
    transcript: { paths: ["state.db", "logs/"], format: "test" },
    providers: {
      openai: { name: "openai-api", key: "OPENAI_API_KEY" },
      "openai-codex": { name: "openai-codex", oauth: { file: "auth.json", access: "providers.openai-codex.tokens.access_token", refresh: "providers.openai-codex.tokens.refresh_token", set: { "providers.openai-codex.auth_mode": "chatgpt" } } },
      xai: { name: "xai", key: "XAI_API_KEY", oauth: { name: "xai-oauth", file: "auth.json", access: "providers.xai-oauth.tokens.access_token", refresh: "providers.xai-oauth.tokens.refresh_token" } },
      anthropic: { name: "anthropic", key: "ANTHROPIC_API_KEY", oauth: { file: ".anthropic_oauth.json", access: "accessToken", refresh: "refreshToken", expires: "expiresAt" } },
      openrouter: { name: "openrouter", key: "OPENROUTER_API_KEY", oauth: { as_key: true as const } },
      deepseek: { name: "deepseek", key: "DEEPSEEK_API_KEY" },
    },
    model: { file: "config.yaml", set: { "model.provider": "{provider}", "model.default": "{model}" }, acp_value: "{provider}:{model}" },
  };
  assert.throws(() => planLogins(config, profile, "nope"), /provider\/model/);
  assert.match(planLogins(config, profile, "google/g").problems[0], /no provider "google"/);
  // A login with its own client ID is never given to an agent; the provider's API key is used instead.
  assert.deepEqual(planLogins(config, profile, "openai/gpt-x"), { env: { OPENAI_API_KEY: "sk-test" }, oauth: [], problems: [] }, "no usable OAuth: that provider's key");
  const keyless = { ...profile, providers: { ...profile.providers, openai: { name: "openai-api" } } };
  assert.match(planLogins(config, keyless, "openai/gpt-x").problems[0], /client ID of its own/);
  // An OAuth login that is really an API key goes in as that key.
  assert.deepEqual(planLogins(config, profile, "openrouter/m").env, { OPENROUTER_API_KEY: "or-key" });
  // The OAuth entry's name is the agent's provider when the model runs on that login.
  const xaiPlan = planLogins(config, profile, "xai/grok");
  assert.deepEqual(xaiPlan.oauth, ["xai"]);
  assert.equal(acpModel(profile, "xai/grok", viaOAuth(xaiPlan, "xai/grok")), "xai-oauth:grok");
  assert.equal(acpModel(profile, "xai/grok"), "xai:grok", "with a key it's the plain name");
  assert.deepEqual(modelValues(profile, "openai/gpt-x"), { "model.provider": "openai-api", "model.default": "gpt-x" });
  assert.match(planLogins(config, profile, "deepseek/d").missing ?? "", /DEEPSEEK_API_KEY/);
  // Each OAuth login goes into its own file.
  const anthropicHome = await prepareHome(config, profile, "anthropic/claude", "test");
  assert.deepEqual(JSON.parse(readFileSync(join(anthropicHome.dir, ".anthropic_oauth.json"), "utf8")), { accessToken: "aa", refreshToken: "ar", expiresAt: 7 });
  assert.deepEqual(anthropicHome.env, {});
  await anthropicHome.finish();

  const home = await prepareHome(config, profile, "openai-codex/gpt-x", "test");
  assert.deepEqual(home.env, {}, "an OAuth login for the model's provider means no API keys");
  assert.deepEqual(planLogins(config, profile, "openai/gpt-x").env, { OPENAI_API_KEY: "sk-test" }, "no OAuth: that provider's key");
  assert.equal(home.modelInFile, true);
  const yaml = readFileSync(join(home.dir, "config.yaml"), "utf8");
  assert.match(yaml, /# mine/);
  assert.match(yaml, /provider: openai-codex/);
  assert.match(yaml, /default: gpt-x/);
  const auth = JSON.parse(readFileSync(join(home.dir, "auth.json"), "utf8"));
  assert.equal(auth.providers["openai-codex"].tokens.refresh_token, "r1");
  assert.equal(auth.providers["openai-codex"].auth_mode, "chatgpt");
  assert.ok(!existsSync(join(template, "auth.json")), "the template is never written");
  // A second run waits for the OAuth login: try the lock directly.
  const { tryLock } = await import("../src/lock.ts");
  const { createHash } = await import("node:crypto");
  const lock = join(root, "runs", ".locks", createHash("sha256").update(`${store}\0openai-codex`).digest("hex").slice(0, 16) + ".lock");
  assert.ok("heldBy" in tryLock(lock, "other"));

  home.markStarted();
  // The agent refreshes its token, writes a transcript and leaves a project in its home.
  mkdirSync(join(home.dir, "project", "src"), { recursive: true });
  writeFileSync(join(home.dir, "project", "src", "a.py"), "");
  writeFileSync(join(home.dir, "project", "README.md"), "");
  auth.providers["openai-codex"].tokens = { access_token: jwt(200), refresh_token: "r2" };
  writeFileSync(join(home.dir, "auth.json"), JSON.stringify(auth));
  writeFileSync(join(home.dir, "state.db"), "db");
  mkdirSync(join(home.dir, "logs"));
  writeFileSync(join(home.dir, "logs", "a.log"), "log");
  const keep = join(root, "agent-session");
  mkdirSync(keep);
  const notes = await home.finish(keep);
  assert.equal(notes[0], "saved the refreshed openai-codex login");
  assert.match(notes[1], /wrote files in its home.*project\/ \(1 file\), project\/src\/ \(1 file\)$/);
  assert.equal(notes.length, 2, notes.join("\n"));
  const saved = JSON.parse(readFileSync(store, "utf8"))["openai-codex"];
  assert.deepEqual(saved, { type: "oauth", access: jwt(200), refresh: "r2", expires: 200_000, accountId: "acc" });
  assert.equal(jwtExpiry(jwt(5)), 5000);
  assert.equal(readFileSync(join(keep, "state.db"), "utf8"), "db");
  assert.equal(readFileSync(join(keep, "logs", "a.log"), "utf8"), "log");
  assert.ok(!existsSync(join(keep, "auth.json")));
  assert.ok(!existsSync(home.dir));
  assert.ok("release" in tryLock(lock, "other"), "the lock is released");
});

test("profiles in the repo load, and docker run args keep the image's entrypoint", async () => {
  const { loadProfile, dockerRunArgs, exportExecArgs, exportRunArgs, IMAGE_PIN } = await import("../src/agent.ts");
  assert.ok(!IMAGE_PIN.test("nousresearch/hermes-agent:v1.0.0"), "a tag alone isn't a pin");
  assert.ok(!IMAGE_PIN.test(`nousresearch/hermes-agent@sha256:${"a".repeat(64)}`), "the tag is needed, to match production by");
  assert.ok(IMAGE_PIN.test(`localhost:5000/team/agent:v2@sha256:${"a".repeat(64)}`), "a registry with a port is fine");
  const hermes = loadProfile("hermes");
  assert.throws(() => loadProfile("pi"), /No agent profile "pi"/, "Pi is archived");
  assert.match(hermes.image, /^nousresearch\/hermes-agent:v[\d.]+@sha256:[0-9a-f]{64}$/, "Hermes is pinned by tag and digest");
  const hermesArgs = dockerRunArgs(hermes, "img", "c", { workspace: "/w", home: "/h" });
  assert.deepEqual(hermesArgs.slice(-2), ["img", "acp"]);
  assert.ok(!hermesArgs.includes("--entrypoint") && hermesArgs.includes("/h:/opt/data"));
  // Hermes sets the model over ACP only: no config file rule.
  const { modelValues, acpModel } = await import("../src/home.ts");
  assert.deepEqual(modelValues(hermes, "openai-codex/gpt-x"), {});
  assert.equal(acpModel(hermes, "openai-codex/gpt-x"), "openai-codex:gpt-x");
  // The transcript export: in the running container, or in a new one on the saved home, as you.
  const you = ["--user", `${process.getuid!()}:${process.getgid!()}`];
  assert.deepEqual(exportExecArgs(hermes, "c"), ["exec", ...you, "c", "hermes", "sessions", "export", "-"]);
  assert.deepEqual(exportRunArgs(hermes, "img", "c-export", "/h"), ["run", "--rm", "--init", "--name", "c-export", "--label", "evalh=1", ...you, "-v", "/h:/opt/data", "--entrypoint", "hermes", "img", "sessions", "export", "-"]);
});

/** A run folder for the "demo" evaluation with a human user, prepared but not started. */
async function preparedRun(graders: { name: string; command: string }[]) {
  const home = temp();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "not-a-real-key" } }), { mode: 0o600 });
  mkdirSync(join(home, "evaluations", "demo"), { recursive: true });
  writeFileSync(join(home, "evaluations", "demo", "prompt.md"), "Build the thing.");
  writeFileSync(join(home, "evaluations", "demo", "evaluation.json"), JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, model: "fake/b", graders }));
  const config = loadConfig(home, () => {});
  return { config, dir: await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES }) };
}

test("grader output and failures go to log.txt, also when nobody watches the run", async () => {
  const { config, dir } = await preparedRun([
    { name: "ok", command: "echo graded-line" },
    { name: "broken", command: "exit 3" },
  ]);
  // Only a run that has ended is graded.
  const run = new RunControl(dir, async () => null);
  run.set({ state: "building" });
  run.set({ state: "running", turn: 1 });
  run.set({ state: "done", ended: "done", reason: "you ended the conversation" });
  // A detached run's IO: everything it says is dropped.
  await runGraders(config, dir, { say: () => {}, ask: async () => null });
  assert.equal(runState(dir)!.state, "done", "grading returns the run to done");
  const log = readFileSync(join(dir, "log.txt"), "utf8");
  assert.match(log, /graded-line/);
  assert.match(log, /grader broken failed \(exit 3\)/);
});

test("graders' output files are complete when grading ends", async () => {
  const home = temp();
  mkdirSync(join(home, "evaluations", "busy"), { recursive: true });
  writeFileSync(join(home, "evaluations", "busy", "prompt.md"), "hi");
  writeFileSync(join(home, "evaluations", "busy", "evaluation.json"), JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, graders: [{ name: "short", command: "echo graded; echo noted >&2" }] }));
  const config = loadConfig(home, () => {});
  const dir = await prepareRun(config, { evaluation: "busy", grade: true, profiles: TEST_PROFILES });
  // Keep the threads that write files busy while the grader runs, as on a busy machine.
  const say = (text: string) => {
    if (text.startsWith("── grader")) for (let n = 0; n < 12; n++) pbkdf2("a", "b", 400000, 64, "sha512", () => {});
  };
  await executeRun(config, dir, { say, ask: async () => "done" }, { host: localHost(), profiles: TEST_PROFILES });
  assert.equal(readFileSync(join(dir, "grades", "short", "output.txt"), "utf8"), "graded\n");
  assert.equal(readFileSync(join(dir, "grades", "short", "log.txt"), "utf8"), "noted\n");
});

test("a stop request ends a run that is paused waiting for an answer", { timeout: 15000 }, async () => {
  const { config, dir } = await preparedRun([]);
  // The fake agent answers FAIL with an error, so the run pauses and asks what to do.
  writeFileSync(join(dir, "settings", "prompt.md"), "FAIL at the start");
  const asked: string[] = [];
  // Like a detached run nobody has answered yet: the question is never answered. evalh stop arrives instead.
  const io = {
    say: () => {},
    ask: (question: string) => {
      asked.push(question);
      process.emit("SIGTERM");
      return new Promise<string | null>(() => {});
    },
  };
  await executeRun(config, dir, io, { host: localHost(), profiles: TEST_PROFILES });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /usage limit reached/);
  const status = runState(dir)!;
  assert.equal(status.state, "stopped", JSON.stringify(status));
});
