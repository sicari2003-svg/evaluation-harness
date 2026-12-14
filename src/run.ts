// A run, start to end: prepare the run folder, start the agent's container, hold the
// conversation (guide or human playing the user), stop, then run the eval's graders.
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Agent, modelOption, optionValues } from "./acp.ts";
import { buildImage, dockerRunArgs, exec, exportExecArgs, exportRunArgs, hasLocalDockerfile, loadProfile, REPO, type Profile } from "./agent.ts";
import { keyVariable, localAgentDir, type Config } from "./config.ts";
import { loadEvaluation } from "./evaluation.ts";
import { askGuide, guideInstructions, type Exchange } from "./guide.ts";
import { planLogins, prepareHome, type AgentHome } from "./home.ts";
import { checkModel, makeModels } from "./models.ts";
import { newRunDir, readRun, readStatus, runRef, setStatus, writeJson, type RunRecord } from "./runs.ts";
import { loadTrimRules, logTexts, trimTranscript } from "./trim.ts";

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
export async function prepareRun(config: Config, options: RunOptions): Promise<string> {
  const { evaluation, problems } = loadEvaluation(config.home, options.evaluation);
  if (!evaluation) throw new Error(`${options.evaluation}: ${problems.join("; ")}`);
  const profile = loadProfile(options.agent ?? evaluation.agent);
  const human = options.human || !evaluation.guide;
  let user: RunRecord["user"] = { kind: "human" };
  if (!human) {
    const model = options.guideModel ?? evaluation.guideModel ?? config.guideModel;
    if (!model) throw new Error(`No guide model: set "guide_model" in ${config.file} (or in the evaluation), or pass --guide-model`);
    const models = makeModels(config);
    const problem = checkModel(models, model, "chat");
    if (problem) throw new Error(`Guide model: ${problem}`);
    // The guide's login, before the agent spends anything: a missing key, or an OAuth login that
    // can't be refreshed, would otherwise only fail at the guide's first reply. No model call.
    const provider = model.slice(0, model.indexOf("/"));
    let auth;
    try {
      auth = await models.getAuth(provider);
    } catch (error) {
      throw new Error(`Guide login for ${provider}: ${(error as Error).message}`);
    }
    if (!auth) throw new Error(`Guide login: no login or key for ${provider}: evalh login ${provider}, or ${keyVariable(provider)} in ${config.home}/.env`);
    user = { kind: "guide", model, reasoning: options.guideReasoning ?? evaluation.guideReasoning ?? config.guideReasoning };
  }
  const model = options.model ?? evaluation.model;
  const logins = planLogins(config, profile, model);
  if (logins.problems.length) throw new Error(`Agent login: ${logins.problems.join("; ")}`);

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
    agent: { name: profile.name, pin: profile.image, start: profile.acp.start, local_dockerfile: hasLocalDockerfile(config, profile.name) },
    model,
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

/** Run the conversation and the graders. Used by the foreground run and by detached workers. */
export async function executeRun(config: Config, dir: string, io: IO, test?: { agentCommand: [string, string[]] }): Promise<void> {
  const record = readRun(dir);
  const profile = loadProfile(record.agent.name);
  const log = runLog(dir);
  const say = logged(log, io);
  setStatus(dir, { state: "building", pid: process.pid });

  const container = containerName(dir);
  let agent: Agent | undefined;
  let stopping = false;
  let home: AgentHome | undefined;
  let image = "";

  // A stop also answers any open question with "stop": a detached run's question would otherwise
  // wait for an answer.json that never comes.
  let stopRequested!: () => void;
  const stopped = new Promise<null>((done) => (stopRequested = () => done(null)));
  const ask = (question: string) => Promise.race([io.ask(question), stopped]);
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    stopRequested();
    say("Stopping: evalh stop or Ctrl-C");
    exec("docker", ["rm", "-f", container]).catch(() => {});
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let ended: "done" | "stopped" | "error" = "error";
  let reason = "";
  try {
    const built = test ? { image: "test", id: "test" } : await buildImage(config, profile, (text) => log(`docker: ${text.trim()}`));
    image = built.image;
    const id = built.id;
    record.agent.image = image;
    record.agent.image_id = id;
    writeJson(join(dir, "run.json"), record);

    // The agent's home copy, with its logins and model. Waits while another run holds the OAuth login.
    const missing = planLogins(config, profile, record.model).missing;
    if (missing) say(`Note: ${missing}. Starting anyway, in case the agent has a login of its own.`);
    home = await prepareHome(config, profile, record.model, runRef(dir), (held) => {
      setStatus(dir, { state: "waiting", reason: `the OAuth login is in use by ${held.note}` });
      say(`Waiting for ${held.note} to finish (it uses the same OAuth login)`);
    });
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
    const [command, args] = test?.agentCommand ?? ["docker", dockerRunArgs(profile, image, container, { workspace: join(dir, "workspace"), home: home.dir, env: Object.keys(home.env) })];
    agent = new Agent(command, args, {
      env: home.env,
      events: join(dir, "events.jsonl"),
      stderr: (text) => log(`agent: ${text.trimEnd()}`),
    });
    const init = await agent.initialize();
    record.capabilities = { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities };
    writeJson(join(dir, "run.json"), record);
    const session = await agent.newSession(profile.container.workspace);
    home.markStarted();
    if (record.model) {
      // Over ACP when the agent offers it (this also checks the model exists). With the model already
      // in the config file, a model the agent doesn't list over ACP is only noted.
      const option = modelOption(session.configOptions);
      const value = home.acpModel!;
      if (option && (!home.modelInFile || optionValues(option).includes(value))) await agent.setModel(session.sessionId, session.configOptions, value);
      else if (option) say(`Note: ${profile.name} doesn't list ${value} over ACP (current: ${option.currentValue}); the model is set in its config file.`);
      else if (!home.modelInFile) throw new Error(`agent ${profile.name} offers no model choice over ACP and its profile has no "model" config rule, so it can't run with model ${record.model}`);
    }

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
        const reply = await ask(`The agent stopped with an error: ${problem}\nEnter sends "${CONTINUE}"; or type a message to send instead, or stop.`);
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
        const reply = await ask(`Your reply (done: end and grade, stop: end without grading)`);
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
          const reply = await ask(`The guide call failed: ${(error as Error).message}\nEnter tries again; stop ends the run.`);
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
    // The agent's own export of the transcript: from its container while it still runs, else from
    // the saved home in a new container once the agent's is removed (crash, stop, Ctrl-C).
    const exporting = agent && home && profile.transcript.export && !test ? await exportLive(profile, container) : undefined;
    // Stop the agent first, so nothing it started changes its files while they're graded.
    await agent?.close().catch(() => {});
    await exec("docker", ["rm", "-f", container]).catch(() => {});
    if (exporting) {
      const result = "text" in exporting ? exporting : await exportSaved(profile, image, container, home!.dir, exporting.problem);
      if ("text" in result) {
        mkdirSync(join(dir, "agent-session"), { recursive: true });
        writeFileSync(join(dir, "agent-session", "transcript.jsonl"), result.text ? result.text + "\n" : "");
        say(`Transcript exported ${result.from} (agent-session/transcript.jsonl, ${result.text ? result.text.split("\n").length : 0} lines)`);
      } else say(`Transcript not exported: ${result.problem}. The agent's own files are kept in agent-session/.`);
    }
    // Keep the transcript, save a refreshed OAuth login back to the store, delete the home copy.
    for (const note of (await home?.finish(join(dir, "agent-session")).catch((error) => [`agent home cleanup failed: ${error.message}`])) ?? []) say(note);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }

  say(`Run ended (${ended}): ${reason}`);
  setStatus(dir, { state: ended, ended, reason });
  if (ended === "done" && record.grade && record.graders.length) await runGraders(config, dir, io);
  else if (ended !== "done" && record.graders.length) say(`Not graded, since the run didn't finish. To grade it anyway: evalh grade ${runRef(dir)}`);
  say(`Saved in ${dir}`);
}

type Exported = { text: string; from: string } | { problem: string };

/** Export the transcript from the agent's running container. */
async function exportLive(profile: Profile, container: string): Promise<Exported> {
  try {
    return { text: await exec("docker", exportExecArgs(profile, container)), from: "from the running agent" };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

/** Export the transcript from the saved home, in a new container (the agent's is already removed). */
async function exportSaved(profile: Profile, image: string, container: string, home: string, live: string): Promise<Exported> {
  try {
    return { text: await exec("docker", exportRunArgs(profile, image, `${container}-export`, home)), from: "from the saved home (the agent's container was gone)" };
  } catch (error) {
    return { problem: `from the running agent: ${live}; from the saved home: ${(error as Error).message}` };
  }
}

/** Append a timestamped line to the run's log.txt. */
function runLog(dir: string) {
  return (text: string) => appendFileSync(join(dir, "log.txt"), `[${new Date().toISOString()}] ${text}\n`);
}

/** Say something to whoever watches the run, and keep it in log.txt (a detached run's IO says nothing). */
function logged(log: (text: string) => void, io: IO) {
  return (text: string) => {
    log(text);
    io.say(text);
  };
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
  const say = logged(runLog(dir), io);
  const before = readStatus(dir);
  setStatus(dir, { state: "grading" });
  const results: Record<string, number | null> = { ...(before?.graders ?? {}) };
  for (const grader of evaluation.graders) {
    const gradeDir = join(dir, "grades", grader.name);
    rmSync(gradeDir, { recursive: true, force: true });
    mkdirSync(gradeDir, { recursive: true });
    say(`── grader ${grader.name} ──`);
    // The agent's transcript, trimmed with this grader's trim file (or the evaluation's, or the
    // default logic), for the grader to read as $TRANSCRIPT.
    const env: Record<string, string> = { RUN_DIR: dir, EVAL_DIR: evaluation.dir, GRADE_DIR: gradeDir };
    const transcript = join(dir, "agent-session", "transcript.jsonl");
    const rulesFile = grader.trim ?? evaluation.trim;
    if (existsSync(transcript)) {
      try {
        const trimmed = trimTranscript(readFileSync(transcript, "utf8"), {
          rules: rulesFile ? loadTrimRules(join(evaluation.dir, rulesFile)) : undefined,
          rulesName: rulesFile,
          anchors: logTexts(join(dir, "log.txt")),
        });
        writeFileSync(join(gradeDir, "transcript.jsonl"), trimmed.output);
        writeFileSync(join(gradeDir, "trim-report.txt"), trimmed.report);
        env.TRANSCRIPT = join(gradeDir, "transcript.jsonl");
        say(`${trimmed.summary} (${join("grades", grader.name, "trim-report.txt")})`);
      } catch (error) {
        say(`grader ${grader.name} not run: trimming the transcript failed: ${(error as Error).message}`);
        results[grader.name] = null;
        continue;
      }
    } else say("This run has no transcript export (agent-session/transcript.jsonl), so $TRANSCRIPT is not set.");
    const output = createWriteStream(join(gradeDir, "output.txt"));
    const errors = createWriteStream(join(gradeDir, "log.txt"));
    const code = await new Promise<number | null>((done) => {
      const child = spawn("sh", ["-c", grader.command], {
        cwd: evaluation.dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...env, PATH: `${join(REPO, "bin")}:${process.env.PATH}` },
      });
      child.stdout.on("data", (chunk) => {
        output.write(chunk);
        say(String(chunk).trimEnd());
      });
      child.stderr.pipe(errors);
      child.on("error", () => done(null));
      child.on("close", done);
    });
    output.end();
    errors.end();
    results[grader.name] = code;
    if (code !== 0) say(`grader ${grader.name} failed (exit ${code}); see ${join(gradeDir, "log.txt")}`);
  }
  setStatus(dir, { state: before?.state && before.state !== "grading" ? before.state : "done", graders: results });
}
