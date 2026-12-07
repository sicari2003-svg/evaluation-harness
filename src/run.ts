// A run, start to end: prepare the run folder, start the agent's container, hold the
// conversation (guide or human playing the user), stop, then run the eval's graders.
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Agent } from "./acp.ts";
import { buildImage, dockerRunArgs, exec, hasLocalDockerfile, loadProfile, REPO } from "./agent.ts";
import { localAgentDir, runsDir, type Config } from "./config.ts";
import { loadEvaluation } from "./evaluation.ts";
import { askGuide, guideInstructions, type Exchange } from "./guide.ts";
import { waitLock } from "./lock.ts";
import { checkModel, makeModels, readLogins } from "./models.ts";
import { newRunDir, readRun, readStatus, runRef, setStatus, writeJson, type RunRecord } from "./runs.ts";

export const CONTINUE = "Pick up where you left off.";

export type RunOptions = {
  evaluation: string;
  agent?: string;
  model?: string;
  human?: boolean;
  guideModel?: string;
  guideReasoning?: string;
  label?: string;
  grade: boolean;
  index?: number;
};

/** How a run talks to whoever is watching: the terminal, or (detached) log.txt and evalh answer. */
export type IO = {
  say(text: string): void;
  /** Ask a question. Returns the answer, "" for just Enter, or null to stop. */
  ask(question: string): Promise<string | null>;
};

/** Check everything and create the run folder. Nothing is started yet. */
export function prepareRun(config: Config, options: RunOptions): string {
  const { evaluation, problems } = loadEvaluation(config.home, options.evaluation);
  if (!evaluation) throw new Error(`${options.evaluation}: ${problems.join("; ")}`);
  const profile = loadProfile(options.agent ?? evaluation.agent);
  const human = options.human || !evaluation.guide;
  let user: RunRecord["user"] = { kind: "human" };
  if (!human) {
    const model = options.guideModel ?? config.guideModel;
    if (!model) throw new Error(`No guide model: set "guide_model" in ${config.file} or pass --guide-model`);
    const problem = checkModel(makeModels(config), model, "chat");
    if (problem) throw new Error(`Guide model: ${problem}`);
    user = { kind: "guide", model, reasoning: options.guideReasoning ?? config.guideReasoning };
  }
  if (profile.auth) {
    const login = config.agentLogins[profile.name];
    if (!login) throw new Error(`No eval login for agent ${profile.name}: set "agent_logins": {"${profile.name}": "<file>"} in ${config.file}`);
    if (!existsSync(login)) throw new Error(`The eval login ${login} doesn't exist. Create it with: evalh login <provider> --agent ${profile.name}`);
  }

  const dir = newRunDir(config, evaluation.name, options.label, options.index);
  for (const sub of ["workspace", "agent-session", "grades", "settings"]) mkdirSync(join(dir, sub));
  // Copies of what the run used, so it can be understood after the files change.
  copyFileSync(join(evaluation.dir, evaluation.prompt), join(dir, "settings", "prompt.md"));
  if (!human && evaluation.steps) {
    copyFileSync(join(evaluation.dir, evaluation.steps), join(dir, "settings", "steps.md"));
    copyFileSync(join(REPO, "prompts", "guide.md"), join(dir, "settings", "guide-general.md"));
  }
  if (hasLocalDockerfile(config, profile.name)) cpSync(localAgentDir(config, profile.name), join(dir, "settings", "agent"), { recursive: true });

  const record: RunRecord = {
    eval: evaluation.name,
    run: basename(dir),
    label: options.label,
    created: new Date().toISOString(),
    evalh: JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version,
    evaluation_dir: evaluation.dir,
    agent: { name: profile.name, versions: profile.versions, start: profile.start, local_dockerfile: hasLocalDockerfile(config, profile.name) },
    model: options.model ?? evaluation.model,
    user,
    graders: evaluation.graders,
    grade: options.grade,
  };
  writeJson(join(dir, "run.json"), record);
  setStatus(dir, { state: "queued", turn: 0 });
  return dir;
}

function containerName(dir: string) {
  return `evalh-${runRef(dir)}`.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").slice(0, 120);
}

const hasOAuth = (file: string) => Object.values(readLogins(file)).some((credential) => credential.type === "oauth");

/** Run the conversation and the graders. Used by the foreground run and by detached workers. */
export async function executeRun(config: Config, dir: string, io: IO, test?: { agentCommand: [string, string[]] }): Promise<void> {
  const record = readRun(dir);
  const profile = loadProfile(record.agent.name);
  const log = (text: string) => appendFileSync(join(dir, "log.txt"), `[${new Date().toISOString()}] ${text}\n`);
  const say = (text: string) => {
    log(text);
    io.say(text);
  };
  setStatus(dir, { state: "building", pid: process.pid });

  const container = containerName(dir);
  let agent: Agent | undefined;
  let stopping = false;
  let release: (() => void) | undefined;
  let loginCopy: string | undefined;
  let loginBefore = "";
  const loginFile = profile.auth ? config.agentLogins[profile.name] : undefined;

  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    say("Stopping: evalh stop or Ctrl-C");
    exec("docker", ["rm", "-f", container]).catch(() => {});
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let ended: "done" | "stopped" | "error" = "error";
  let reason = "";
  try {
    const { image, id } = test ? { image: "test", id: "test" } : await buildImage(config, profile, (text) => log(`docker: ${text.trim()}`));
    record.agent.image = image;
    record.agent.image_id = id;
    writeJson(join(dir, "run.json"), record);

    if (loginFile) {
      // OAuth refreshes rewrite the login, so only one run at a time may use an OAuth login.
      if (hasOAuth(loginFile)) {
        const lockFile = join(runsDir(config), ".locks", createHash("sha256").update(loginFile).digest("hex").slice(0, 16) + ".lock");
        release = await waitLock(lockFile, runRef(dir), (held) => {
          setStatus(dir, { state: "waiting", reason: `the OAuth login is in use by ${held.note}` });
          say(`Waiting for ${held.note} to finish (it uses the same OAuth login)`);
        });
      }
      const copies = join(homedir(), ".cache", "evalh", "logins");
      mkdirSync(copies, { recursive: true, mode: 0o700 });
      loginCopy = join(copies, `${randomUUID()}.json`);
      loginBefore = readFileSync(loginFile, "utf8");
      writeFileSync(loginCopy, loginBefore, { mode: 0o600 });
    }
    if (stopping) throw new StopError();

    const opening = readFileSync(join(dir, "settings", "prompt.md"), "utf8").trim();
    const guide =
      record.user.kind === "guide"
        ? {
            ...record.user,
            models: makeModels(config),
            instructions: guideInstructions(readFileSync(join(dir, "settings", "guide-general.md"), "utf8"), readFileSync(join(dir, "settings", "steps.md"), "utf8"), opening),
          }
        : undefined;
    if (guide) writeFileSync(join(dir, "settings", "guide-instructions.md"), guide.instructions);

    setStatus(dir, { state: "running", reason: undefined });
    say(`Run ${runRef(dir)}: ${record.eval} with ${profile.name}${record.model ? ` (${record.model})` : ""}, user: ${guide ? `guide ${guide.model}` : "you"}`);
    const [command, args] = test?.agentCommand ?? ["docker", dockerRunArgs(profile, image, container, { workspace: join(dir, "workspace"), session: join(dir, "agent-session"), login: loginCopy })];
    agent = new Agent(command, args, {
      events: join(dir, "events.jsonl"),
      stderr: (text) => log(`agent: ${text.trimEnd()}`),
    });
    const init = await agent.initialize();
    record.capabilities = { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities };
    writeJson(join(dir, "run.json"), record);
    const session = await agent.newSession(profile.paths.workspace);
    if (record.model) await agent.setModel(session.sessionId, session.configOptions, record.model);

    const history: Exchange[] = [];
    let message = opening;
    say(`── user (prompt) ──\n${opening}`);

    for (let turn = 1; ; turn++) {
      setStatus(dir, { state: "running", turn });
      let result;
      try {
        result = await agent.turn(session.sessionId, message, (update) => {
          if (update.sessionUpdate === "tool_call") say(`   · ${update.title}`);
        });
      } catch (error) {
        if (stopping) throw new StopError();
        // Not for the guide: after a usage limit, every message fails until the limit resets.
        const problem = (error as Error).message;
        say(`The agent stopped with an error: ${problem}`);
        if ((error as Error).message.includes("exited")) throw error;
        setStatus(dir, { state: "paused" });
        const reply = await io.ask(`The agent stopped with an error: ${problem}\nEnter sends "${CONTINUE}"; or type a message to send instead, or stop.`);
        if (reply === null) throw new StopError("stopped after an agent error");
        message = reply || CONTINUE;
        history.push({ from: "user", text: message, note: "sent by the person running the test, after an agent error" });
        continue;
      }
      if (stopping || result.stopReason === "cancelled") throw new StopError();
      const text = result.text || "(The agent stopped without writing a message.)";
      say(`── agent (${result.stopReason}) ──\n${text}`);
      history.push({ from: "agent", text });

      if (!guide) {
        setStatus(dir, { state: "paused" });
        const reply = await io.ask(`Your reply (done: end and grade, stop: end without grading)`);
        if (reply === null || reply.toLowerCase() === "stop") throw new StopError("stopped by you");
        if (reply.toLowerCase() === "done") {
          ended = "done";
          reason = "you ended the conversation";
          break;
        }
        message = reply;
        history.push({ from: "user", text: message });
        say(`── user (you) ──\n${message}`);
        continue;
      }

      let answer;
      for (;;) {
        try {
          answer = await askGuide(guide.models, guide.model, guide.reasoning, guide.instructions, history);
          break;
        } catch (error) {
          if (stopping) throw new StopError();
          setStatus(dir, { state: "paused" });
          const reply = await io.ask(`The guide call failed: ${(error as Error).message}\nEnter tries again; stop ends the run.`);
          if (reply === null || reply.toLowerCase() === "stop") throw new StopError("stopped after a guide error");
          setStatus(dir, { state: "running" });
        }
      }
      say(`   [guide note] ${answer.note}`);
      if (answer.action === "done") {
        ended = "done";
        reason = `the guide answered done: ${answer.note}`;
        break;
      }
      message = answer.message;
      history.push({ from: "user", text: message, note: answer.note });
      say(`── user (guide) ──\n${message}`);
    }
  } catch (error) {
    if (error instanceof StopError) {
      ended = "stopped";
      reason = error.message;
    } else {
      ended = "error";
      reason = (error as Error).message;
    }
  } finally {
    // Stop the agent first, so nothing it started changes its files while they're graded.
    await agent?.close().catch(() => {});
    await exec("docker", ["rm", "-f", container]).catch(() => {});
    if (loginCopy && loginFile) {
      // A refreshed OAuth token is written back, so the next run doesn't use a stale one.
      const after = existsSync(loginCopy) ? readFileSync(loginCopy, "utf8") : loginBefore;
      if (after !== loginBefore && after.trim()) writeFileSync(loginFile, after, { mode: 0o600 });
      rmSync(loginCopy, { force: true });
    }
    release?.();
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }

  say(`Run ended (${ended}): ${reason}`);
  setStatus(dir, { state: ended, ended, reason });
  if (ended === "done" && record.grade && record.graders.length) await runGraders(config, dir, io);
  else if (ended !== "done" && record.graders.length) say(`Not graded, since the run didn't finish. To grade it anyway: evalh grade ${runRef(dir)}`);
  say(`Saved in ${dir}`);
}

class StopError extends Error {
  constructor(message = "stopped") {
    super(message);
  }
}

/** Run the eval's graders (as its evaluation.json lists them now) against a run folder. */
export async function runGraders(config: Config, dir: string, io: IO) {
  const record = readRun(dir);
  const { evaluation, problems } = loadEvaluation(config.home, record.eval);
  if (!evaluation) throw new Error(`${record.eval}: ${problems.join("; ")}`);
  const before = readStatus(dir);
  setStatus(dir, { state: "grading" });
  const results: Record<string, number | null> = { ...(before?.graders ?? {}) };
  for (const grader of evaluation.graders) {
    const gradeDir = join(dir, "grades", grader.name);
    rmSync(gradeDir, { recursive: true, force: true });
    mkdirSync(gradeDir, { recursive: true });
    io.say(`── grader ${grader.name} ──`);
    const output = createWriteStream(join(gradeDir, "output.txt"));
    const errors = createWriteStream(join(gradeDir, "log.txt"));
    const code = await new Promise<number | null>((done) => {
      const child = spawn("sh", ["-c", grader.command], {
        cwd: evaluation.dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, RUN_DIR: dir, EVAL_DIR: evaluation.dir, GRADE_DIR: gradeDir, PATH: `${join(REPO, "bin")}:${process.env.PATH}` },
      });
      child.stdout.on("data", (chunk) => {
        output.write(chunk);
        io.say(String(chunk).trimEnd());
      });
      child.stderr.pipe(errors);
      child.on("error", () => done(null));
      child.on("close", done);
    });
    output.end();
    errors.end();
    results[grader.name] = code;
    if (code !== 0) io.say(`grader ${grader.name} failed (exit ${code}); see ${join(gradeDir, "log.txt")}`);
  }
  setStatus(dir, { state: before?.state && before.state !== "grading" ? before.state : "done", graders: results });
}
