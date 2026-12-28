// A run, start to end: prepare the run folder, start the agent's container, hold the
// conversation (guide or human playing the user), stop, then run the eval's graders.
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dockerHost, hasLocalDockerfile, loadProfile, REPO } from "./agent.ts";
import { keyVariable, localAgentDir, type Config } from "./config.ts";
import { loadEvaluation, type Evaluation } from "./evaluation.ts";
import { askGuide, guideInstructions, type Exchange } from "./guide.ts";
import { planLogins } from "./home.ts";
import { AgentRuntime, type AgentHost } from "./runtime.ts";
import { copyServices, dockerServices, gradingServices, loadServices, runServices, servicesDir, type ServiceHost, type ServiceSet } from "./services.ts";
import { checkModel, makeModels } from "./models.ts";
import { beginGrading, endGrading, queueRun, RunControl, runState, whenShutDown, type Asker } from "./control.ts";
import { newRunDir, readRun, runRef, writeJson, type RunRecord } from "./runs.ts";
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
  /** Where agent profiles are loaded from (default: the repo's agents/). */
  profiles?: string;
};

/** How executeRun starts the agent and services: Docker and the repo's profiles unless given. */
export type RunWith = { host?: AgentHost; services?: ServiceHost; profiles?: string };

/** How a run talks to whoever is watching: the terminal, or (detached) log.txt and evalh answer. */
export type IO = {
  say(text: string): void;
  /** Ask a person a question (see Asker). */
  ask: Asker;
};

/** Check everything and create the run folder. Nothing is started yet. */
export async function prepareRun(config: Config, options: RunOptions): Promise<string> {
  const { evaluation, problems } = loadEvaluation(config.home, options.evaluation);
  if (!evaluation) throw new Error(`${options.evaluation}: ${problems.join("; ")}`);
  const profile = loadProfile(options.agent ?? evaluation.agent, options.profiles);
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
  for (const service of loadServices(servicesDir(config.home), evaluation.services).services)
    for (const name of Object.keys(service.env)) if (name in logins.env) throw new Error(`Service ${service.name} sets ${name}, which the agent's login uses`);

  const dir = newRunDir(config, evaluation.name, options.label, options.index);
  for (const sub of ["workspace", "agent-session", "grades", "settings"]) mkdirSync(join(dir, sub));
  // Copies of what the run used, so it can be understood after the files change.
  copyFileSync(join(evaluation.dir, evaluation.prompt), join(dir, "settings", "prompt.md"));
  if (!human && evaluation.steps) {
    copyFileSync(join(evaluation.dir, evaluation.steps), join(dir, "settings", "steps.md"));
    copyFileSync(join(REPO, "guide.md"), join(dir, "settings", "guide-general.md"));
  }
  if (hasLocalDockerfile(config, profile.name)) cpSync(localAgentDir(config, profile.name), join(dir, "settings", "agent"), { recursive: true });

  copyServices(config, evaluation.services, dir);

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
    services: evaluation.services,
    graders: evaluation.graders,
    grade: options.grade,
  };
  writeJson(join(dir, "run.json"), record);
  queueRun(dir);
  return dir;
}

function containerName(dir: string) {
  return `evalh-${runRef(dir)}`.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").slice(0, 120);
}

/** Run the conversation and the graders. Used by the foreground run and by detached workers. */
export async function executeRun(config: Config, dir: string, io: IO, using: RunWith = {}): Promise<void> {
  const record = readRun(dir);
  const profile = loadProfile(record.agent.name, using.profiles);
  const log = runLog(dir);
  const say = logged(log, io);
  const control = new RunControl(dir, io.ask);
  control.claim();
  control.set({ state: "building" });

  const services = record.services?.length
    ? runServices(config, dir, containerName(dir), record.services, { signal: control.stopRequested, log, notify: say, host: using.services ?? dockerServices(config) })
    : undefined;
  const runtime = new AgentRuntime({
    config,
    profile,
    model: record.model,
    name: containerName(dir),
    holder: runRef(dir),
    workspace: join(dir, "workspace"),
    sessionDir: join(dir, "agent-session"),
    events: join(dir, "events.jsonl"),
    log: (text) => log(text),
    notify: say,
    onWait: (held) => {
      control.set({ state: "waiting", reason: `the OAuth login is in use by ${held.note}` });
      say(`Waiting for ${held.note} to finish (it uses the same OAuth login)`);
    },
    services,
    host: using.host ?? dockerHost(config),
  });
  // A stop (evalh stop, Ctrl-C) stops the agent, which ends a turn in progress; a question waiting
  // for an answer gets stop from run control.
  const stopping = () => control.stopRequested.aborted;
  control.stopRequested.addEventListener("abort", () => {
    say("Stopping: evalh stop or Ctrl-C");
    runtime.stop();
  });

  let ended: "done" | "stopped" | "error" = "error";
  let reason = "";
  try {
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

    let started;
    try {
      started = await runtime.start();
    } catch (error) {
      if (stopping()) throw new StopError();
      throw error;
    }
    record.agent.image = started.image;
    record.agent.image_id = started.imageId;
    record.capabilities = started.capabilities;
    writeJson(join(dir, "run.json"), record);
    control.set({ state: "running", reason: undefined });
    say(`Run ${runRef(dir)}: ${record.eval} with ${profile.name}${record.model ? ` (${record.model})` : ""}, user: ${guide ? `guide ${guide.model}` : "you"}`);

    const history: Exchange[] = [];
    let message = opening;
    say(`── user (prompt) ──\n${opening}`);

    for (let turn = 1; ; turn++) {
      control.set({ state: "running", turn });
      let result;
      try {
        result = await runtime.turn(message, (update) => {
          if (update.sessionUpdate === "tool_call") say(`   · ${update.title}`);
        });
      } catch (error) {
        if (stopping()) throw new StopError();
        // Not for the guide: after a usage limit, every message fails until the limit resets.
        const problem = (error as Error).message;
        say(`The agent stopped with an error: ${problem}`);
        if ((error as Error).message.includes("exited")) throw error;
        const reply = await control.ask(`The agent stopped with an error: ${problem}\nEnter sends "${CONTINUE}"; or type a message to send instead, or stop.`);
        if (reply === null) throw new StopError("stopped after an agent error");
        message = reply || CONTINUE;
        history.push({ from: "user", text: message, note: "sent by the person running the test, after an agent error" });
        continue;
      }
      if (stopping() || result.stopReason === "cancelled") throw new StopError();
      const text = result.text || "(The agent stopped without writing a message.)";
      say(`── agent (${result.stopReason}) ──\n${text}`);
      history.push({ from: "agent", text });

      if (!guide) {
        const reply = await control.ask(`Your reply (done: end and grade, stop: end without grading)`);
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
          if (stopping()) throw new StopError();
          const reply = await control.ask(`The guide call failed: ${(error as Error).message}\nEnter tries again; stop ends the run.`);
          if (reply === null || reply.toLowerCase() === "stop") throw new StopError("stopped after a guide error");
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
    // The transcript, from the running agent or else its saved home; then the agent is stopped and
    // its home cleaned up.
    const report = await runtime.end();
    const transcript = report.transcript;
    if (transcript && "problem" in transcript) say(`Transcript not exported: ${transcript.problem}. The agent's own files are kept in agent-session/.`);
    else if (transcript) say(`Transcript exported from ${transcript.from} (agent-session/transcript.jsonl, ${transcript.lines} lines)`);
    for (const note of report.notes) say(note);
    control.release();
  }

  try {
    say(`Run ended (${ended}): ${reason}`);
    const grading = ended === "done" && record.grade && record.graders.length > 0;
    // Without grading, a run with services shows how it ended once they have stopped (below).
    if (grading || !services) control.set({ state: ended, ended, reason });
    if (grading) await runGraders(config, dir, io, { live: services });
    else if (ended !== "done" && record.graders.length)
      say(services && !services.started ? "Not graded: the run ended before its services started, so there is nothing to grade." : `Not graded, since the run didn't finish. To grade it anyway: evalh grade ${runRef(dir)}`);
  } finally {
    if (services) {
      control.set({ state: "shutting down", ended, reason });
      await services.end();
      control.set({ state: ended });
    }
  }
  say(`Saved in ${dir}`);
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

/** Run the eval's graders (as its evaluation.json lists them now) against a run folder. live: the run's
 *  services, still up. Without them, a run that had services gets them back for the grading, from its
 *  saved files. */
export async function runGraders(config: Config, dir: string, io: IO, using: { live?: ServiceSet; services?: ServiceHost } = {}) {
  const record = readRun(dir);
  const { evaluation, problems } = loadEvaluation(config.home, record.eval, { forGrading: true });
  if (!evaluation) throw new Error(`${record.eval}: ${problems.join("; ")}`);
  const log = runLog(dir);
  const say = logged(log, io);
  await whenShutDown(dir, { onWait: () => say("Waiting for the run's services to finish shutting down") });
  beginGrading(dir);
  const results: Record<string, number | null> = { ...(runState(dir)?.graders ?? {}) };
  if (using.live || !record.services?.length) await gradeAll(evaluation, dir, say, results, using.live);
  else {
    let services: ServiceSet | undefined;
    try {
      services = gradingServices(config, dir, containerName(dir), record.services, { log, notify: say, host: using.services ?? dockerServices(config) });
      await services.start();
    } catch (error) {
      await services?.end();
      endGrading(dir, results);
      throw error;
    }
    try {
      await gradeAll(evaluation, dir, say, results, services);
    } finally {
      await services.end();
    }
  }
  endGrading(dir, results, { servicesUp: using.live !== undefined });
}

/** Run each grader, adding its exit code to results. */
async function gradeAll(evaluation: Evaluation, dir: string, say: (text: string) => void, results: Record<string, number | null>, services?: ServiceSet) {
  for (const grader of evaluation.graders) {
    const gradeDir = join(dir, "grades", grader.name);
    rmSync(gradeDir, { recursive: true, force: true });
    mkdirSync(gradeDir, { recursive: true });
    say(`── grader ${grader.name} ──`);
    // The agent's transcript, trimmed with this grader's trim file (or the evaluation's, or the
    // default logic), for the grader to read as $TRANSCRIPT.
    const env: Record<string, string> = { RUN_DIR: dir, EVAL_DIR: evaluation.dir, GRADE_DIR: gradeDir };
    if (services) {
      Object.assign(env, services.graderEnv);
      // For a grader that starts a container of its own, which has to be on the services' network.
      env.SERVICES_NETWORK = services.network;
      env.SERVICES_ENV = join(gradeDir, "services.env");
      writeFileSync(env.SERVICES_ENV, Object.entries(services.agentEnv).map(([name, value]) => `${name}=${value}\n`).join(""));
    }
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
    // On disk before the grade counts: whoever reads it next may do so at once.
    await Promise.all([output, errors].map((file) => new Promise<void>((done) => file.end(done))));
    results[grader.name] = code;
    if (code !== 0) say(`grader ${grader.name} failed (exit ${code}); see ${join(gradeDir, "log.txt")}`);
  }
}
