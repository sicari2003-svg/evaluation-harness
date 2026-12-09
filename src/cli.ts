// evalh: the command line. Every command takes --json for machine-readable output where it has output.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { Agent } from "./acp.ts";
import { buildImage, dockerRunArgs, exec, loadProfile, REPO } from "./agent.ts";
import { loadConfig, type Config } from "./config.ts";
import { listEvaluations, loadEvaluation } from "./evaluation.ts";
import { checkModel, decide, llm, login, makeModels, readLogins } from "./models.ts";
import { executeRun, prepareRun, runGraders, type IO } from "./run.ts";
import { FINAL, findRun, listRuns, readJson, readRun, readStatus, runRef, setStatus, writeJson } from "./runs.ts";

const HELP = `evalh: run evaluations of AI agents

Usage: evalh <command> [options]

Running
  run <eval>                 Run an evaluation
      --agent <name>           agent profile (default: the eval's "agent")
      --model <model>          agent's model, as the agent names it (default: the eval's "model")
      --human                  you play the user instead of the guide
      --guide-model <p/m>      guide model (default: guide_model in the config)
      --guide-reasoning <lvl>  guide reasoning level
      --repeat <n>             n runs (OAuth logins run one at a time)
      --label <text>           added to the run folder's name
      --no-grade               don't run the graders at the end
      --detach                 run in the background; follow with status, answer, stop
  grade <run>                Run the eval's graders on a run (again)
  status [<run>]             State of a run, or of every unfinished run
  answer <run> [<text>]      Answer a paused detached run (Enter = no text; --stop ends it)
  stop <run>                 Stop a run

Looking
  show <run> [<run>...]      Settings (differences, for several runs) and grader outputs
  list evals|runs [<eval>]   List evaluations, or runs

Setting up
  validate <eval>            Check an evaluation, its agent, models, logins and Docker
      --no-handshake           skip starting the agent's container
  new <eval>                 Create an evaluation folder
  login <provider>           Log in with OAuth (pi-ai) into the harness logins
      --agent <name>           into that agent's eval login instead
      --force                  replace an existing login for the provider

Model calls (for graders)
  llm --model <p/m> --system <text|file> [--input <file>] [--reasoning <lvl>]
                             One chat-model call; input from --input or stdin; prints the reply
  decide --model <p/m> --questions <file> [--input <file>]
                             One decision-model call (e.g. typesafe/jev-latest); prints answers as JSON

Global
  --config <file>            default ~/.config/evalh/config.json (or EVALH_CONFIG)
  --json                     machine-readable output
  -h, --help

Runs are saved in <home>/runs/<eval>/<date>_<time>[_label]/. Refer to one as <eval>/<run> or <eval>/latest.`;

type Values = Record<string, string | boolean | undefined>;

function parse(args: string[], options: Record<string, { type: "string" | "boolean" }>) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...options, config: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  return { values: values as Values, positionals };
}

const print = (value: unknown, json: unknown, text: () => string) => console.log(json === true ? JSON.stringify(value, null, 2) : text());

/** The --input file, or else everything piped in. Stdin is read as a stream: readFileSync(0) fails with
 * EAGAIN on a pipe whose writer hasn't finished (any input larger than the pipe's buffer). */
async function readInput(path: string | boolean | undefined): Promise<string> {
  if (typeof path === "string") return readFileSync(path, "utf8");
  if (process.stdin.isTTY) throw new Error("Give --input <file>, or pipe the input in");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function terminalIO(): IO {
  return {
    say: (text) => console.log(text),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log(`\n>>> ${question}`);
        const answer = (await rl.question("> ")).trim();
        return answer.toLowerCase() === "stop" ? null : answer;
      } catch {
        return null; // stdin closed
      } finally {
        rl.close();
      }
    },
  };
}

/** A detached run: output goes to log.txt; questions wait for `evalh answer`. */
function detachedIO(dir: string): IO {
  return {
    say: () => {}, // executeRun already writes everything to log.txt
    ask: async (question) => {
      const file = join(dir, "answer.json");
      rmSync(file, { force: true });
      setStatus(dir, { state: "paused", question });
      for (;;) {
        await new Promise((done) => setTimeout(done, 2000));
        if (existsSync(file)) {
          const answer = readJson<{ text?: string; stop?: boolean }>(file);
          rmSync(file, { force: true });
          setStatus(dir, { state: "running" });
          return answer.stop ? null : (answer.text ?? "");
        }
      }
    },
  };
}

function startWorker(config: Config, dir: string) {
  const out = openSync(join(dir, "log.txt"), "a");
  const child = spawn(join(REPO, "bin", "evalh"), ["_worker", dir, "--config", config.file], { detached: true, stdio: ["ignore", out, out] });
  child.unref();
  setStatus(dir, { pid: child.pid });
}

async function cmdRun(config: Config, args: string[]) {
  const { values, positionals } = parse(args, {
    agent: { type: "string" },
    model: { type: "string" },
    human: { type: "boolean" },
    "guide-model": { type: "string" },
    "guide-reasoning": { type: "string" },
    repeat: { type: "string" },
    label: { type: "string" },
    "no-grade": { type: "boolean" },
    detach: { type: "boolean" },
  });
  if (positionals.length !== 1) throw new Error("Usage: evalh run <eval> [options]");
  const repeat = values.repeat ? Number.parseInt(String(values.repeat), 10) : 1;
  if (!(repeat >= 1)) throw new Error("--repeat needs a number of runs");
  if (values.human && values.detach) throw new Error("--human needs the terminal, so it can't be combined with --detach");
  const dirs: string[] = [];
  for (let index = 1; index <= repeat; index++) {
    dirs.push(
      prepareRun(config, {
        evaluation: positionals[0],
        agent: values.agent as string | undefined,
        model: values.model as string | undefined,
        human: Boolean(values.human),
        guideModel: values["guide-model"] as string | undefined,
        guideReasoning: values["guide-reasoning"] as string | undefined,
        label: values.label as string | undefined,
        grade: !values["no-grade"],
        index: repeat > 1 ? index : undefined,
      }),
    );
  }
  if (values.detach) {
    for (const dir of dirs) startWorker(config, dir);
    print(dirs.map(runRef), values.json, () => `Started in the background:\n${dirs.map((dir) => `  ${runRef(dir)}`).join("\n")}\nFollow with: evalh status`);
    return;
  }
  for (const dir of dirs) await executeRun(config, dir, terminalIO());
}

async function cmdStatus(config: Config, args: string[]) {
  const { values, positionals } = parse(args, {});
  const dirs = positionals.length ? positionals.map((ref) => findRun(config, ref)) : listRuns(config).filter((dir) => !FINAL.includes(readStatus(dir)?.state ?? "done"));
  const rows = dirs.map((dir) => {
    const status = readStatus(dir);
    const gone = status && !FINAL.includes(status.state) && status.pid !== undefined && !alive(status.pid);
    return { run: runRef(dir), ...status, ...(gone ? { note: "its process is gone; the run was interrupted" } : {}) };
  });
  print(rows, values.json, () =>
    rows.length
      ? rows
          .map((row) => `${row.run}  ${row.state}${row.turn ? `, turn ${row.turn}` : ""}${row.reason ? `: ${row.reason}` : ""}${row.note ? ` (${row.note})` : ""}${row.question ? `\n    waiting for: evalh answer ${row.run} ...\n    ${row.question.replace(/\n/g, "\n    ")}` : ""}`)
          .join("\n")
      : "No unfinished runs.",
  );
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cmdAnswer(config: Config, args: string[]) {
  const { positionals, values } = parse(args, { stop: { type: "boolean" } });
  if (!positionals.length) throw new Error("Usage: evalh answer <run> [<text>] [--stop]");
  const dir = findRun(config, positionals[0]);
  if (readStatus(dir)?.state !== "paused") throw new Error(`${runRef(dir)} isn't waiting for an answer`);
  writeJson(join(dir, "answer.json"), values.stop ? { stop: true } : { text: positionals.slice(1).join(" ") });
  console.log("Sent.");
}

async function cmdStop(config: Config, args: string[]) {
  const { positionals } = parse(args, {});
  if (positionals.length !== 1) throw new Error("Usage: evalh stop <run>");
  const dir = findRun(config, positionals[0]);
  const status = readStatus(dir);
  if (!status || FINAL.includes(status.state)) throw new Error(`${runRef(dir)} isn't running`);
  if (status.pid && alive(status.pid)) {
    process.kill(status.pid, "SIGTERM");
    console.log(`Asked ${runRef(dir)} to stop.`);
  } else {
    setStatus(dir, { state: "stopped", ended: "stopped", reason: "stopped after its process was gone" });
    console.log(`${runRef(dir)}'s process was gone; marked stopped.`);
  }
}

async function cmdGrade(config: Config, args: string[]) {
  const { positionals } = parse(args, {});
  if (positionals.length !== 1) throw new Error("Usage: evalh grade <run>");
  await runGraders(config, findRun(config, positionals[0]), terminalIO());
}

function cmdShow(config: Config, args: string[]) {
  const { values, positionals } = parse(args, {});
  if (!positionals.length) throw new Error("Usage: evalh show <run> [<run>...]");
  const runs = positionals.map((ref) => {
    const dir = findRun(config, ref);
    const record = readRun(dir);
    const settings: Record<string, string> = {
      agent: record.agent.name,
      versions: Object.entries(record.agent.versions).map(([name, version]) => `${name} ${version}`).join(", "),
      image: record.agent.image_id?.replace("sha256:", "").slice(0, 12) ?? "(not built)",
      "local setup": record.agent.local_dockerfile ? "yes" : "no",
      model: record.model ?? "(agent default)",
      user: record.user.kind === "guide" ? `guide ${record.user.model}${record.user.reasoning ? ` (${record.user.reasoning})` : ""}` : "human",
      label: record.label ?? "",
    };
    const grades = Object.fromEntries(
      record.graders.map((grader) => {
        const file = join(dir, "grades", grader.name, "output.txt");
        return [grader.name, existsSync(file) ? readFileSync(file, "utf8").trimEnd() : "(not graded)"];
      }),
    );
    return { run: runRef(dir), dir, status: readStatus(dir), settings, grades };
  });
  print(runs, values.json, () => {
    const out: string[] = [];
    const keys = Object.keys(runs[0].settings);
    const differ = runs.length > 1 ? keys.filter((key) => new Set(runs.map((run) => run.settings[key])).size > 1) : keys;
    for (const run of runs) out.push(`${run.run}  ${run.status?.state ?? "?"}${run.status?.reason ? `: ${run.status.reason}` : ""}`);
    out.push("");
    if (runs.length > 1) out.push(differ.length ? "Settings that differ:" : "Settings: all the same");
    for (const key of differ) {
      if (runs.length === 1) out.push(`  ${key.padEnd(12)} ${runs[0].settings[key]}`);
      else {
        out.push(`  ${key}`);
        for (const run of runs) out.push(`    ${run.run.padEnd(40)} ${run.settings[key]}`);
      }
    }
    const graders = [...new Set(runs.flatMap((run) => Object.keys(run.grades)))];
    for (const grader of graders) {
      out.push("", `── grader ${grader} ──`);
      for (const run of runs) {
        if (runs.length > 1) out.push(`[${run.run}]`);
        out.push(run.grades[grader] ?? "(no such grader in this run)");
      }
    }
    return out.join("\n");
  });
}

function cmdList(config: Config, args: string[]) {
  const { values, positionals } = parse(args, {});
  if (positionals[0] === "evals") {
    const rows = listEvaluations(config.home).map((name) => {
      const { evaluation, problems } = loadEvaluation(config.home, name);
      return { name, agent: evaluation?.agent, guide: evaluation?.guide, graders: evaluation?.graders.map((g) => g.name), problems };
    });
    return print(rows, values.json, () =>
      rows.length ? rows.map((row) => `${row.name}  agent ${row.agent ?? "?"}, ${row.guide ? "guide" : "human"}, graders: ${row.graders?.join(", ") || "none"}${row.problems.length ? `  (problems: run evalh validate ${row.name})` : ""}`).join("\n") : `No evaluations in ${config.home}`,
    );
  }
  if (positionals[0] === "runs") {
    const rows = listRuns(config, positionals[1]).map((dir) => ({ run: runRef(dir), ...readStatus(dir) }));
    return print(rows, values.json, () => (rows.length ? rows.map((row) => `${row.run}  ${row.state ?? "?"}${row.reason ? `: ${row.reason.slice(0, 80)}` : ""}`).join("\n") : "No runs."));
  }
  throw new Error("Usage: evalh list evals | evalh list runs [<eval>]");
}

async function cmdValidate(config: Config, args: string[]) {
  const { values, positionals } = parse(args, { "no-handshake": { type: "boolean" } });
  if (positionals.length !== 1) throw new Error("Usage: evalh validate <eval>");
  const checks: { check: string; ok: boolean; detail?: string }[] = [];
  const add = (check: string, problem?: string, detail?: string) => checks.push({ check, ok: !problem, detail: problem ?? detail });

  const { evaluation, problems } = loadEvaluation(config.home, positionals[0]);
  add("evaluation.json", problems.join("; ") || undefined);
  if (!evaluation) return report(checks, values.json);
  let profile;
  try {
    profile = loadProfile(evaluation.agent);
    add(`agent profile ${evaluation.agent}`);
  } catch (error) {
    add(`agent profile ${evaluation.agent}`, (error as Error).message);
    return report(checks, values.json);
  }
  const models = makeModels(config);
  if (evaluation.guide) {
    if (!config.guideModel) add("guide model", `no "guide_model" in ${config.file}`);
    else {
      const problem = checkModel(models, config.guideModel, "chat");
      let auth: string | undefined;
      if (!problem) {
        try {
          const provider = config.guideModel.slice(0, config.guideModel.indexOf("/"));
          auth = (await models.getAuth(provider))?.source;
          if (!auth) add("guide login", `no login or key for ${provider}: evalh login ${provider}, or "keys" in the config`);
        } catch (error) {
          add("guide login", (error as Error).message);
        }
      }
      add(`guide model ${config.guideModel}`, problem, auth ? `login: ${auth}` : undefined);
    }
  }
  const login = profile.auth ? config.agentLogins[profile.name] : undefined;
  if (profile.auth) {
    if (!login) add("agent login", `no "agent_logins.${profile.name}" in ${config.file}`);
    else if (!existsSync(login)) add("agent login", `${login} doesn't exist: evalh login <provider> --agent ${profile.name}`);
    else add("agent login", undefined, `${Object.keys(readLogins(login)).join(", ") || "empty"}`);
  }
  try {
    await exec("docker", ["version", "--format", "{{.Server.Version}}"]);
    add("docker");
  } catch (error) {
    add("docker", (error as Error).message);
    return report(checks, values.json);
  }
  if (!values["no-handshake"]) {
    let image;
    try {
      image = await buildImage(config, profile);
      add("image builds", undefined, image.image);
    } catch (error) {
      add("image builds", (error as Error).message);
    }
    if (image) await handshake(profile, image.image, login, evaluation.model, add);
  }
  report(checks, values.json);
}

/** Start the agent, do the ACP handshake and open a session. No model calls. */
async function handshake(profile: ReturnType<typeof loadProfile>, image: string, login: string | undefined, model: string | undefined, add: (check: string, problem?: string, detail?: string) => void) {
  const scratch = mkdtempSync(join(tmpdir(), "evalh-validate-"));
  for (const sub of ["workspace", "session"]) mkdirSync(join(scratch, sub));
  const container = `evalh-validate-${process.pid}`;
  const agent = new Agent("docker", dockerRunArgs(profile, image, container, { workspace: join(scratch, "workspace"), session: join(scratch, "session"), login: login && existsSync(login) ? login : undefined, loginReadOnly: true }), {});
  try {
    const init = await agent.initialize();
    add("ACP handshake", undefined, `${init.agentInfo?.name ?? "agent"} ${init.agentInfo?.version ?? ""}, protocol ${init.protocolVersion}`);
    const session = await agent.newSession(profile.paths.workspace);
    add("ACP session");
    if (model) {
      const option = session.configOptions?.find((entry) => entry.category === "model");
      const values = option?.type === "select" ? option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])).map((entry) => entry.value) : [];
      add(`agent model ${model}`, !option ? "the agent doesn't offer model selection over ACP" : values.includes(model) ? undefined : `not offered. The agent offers: ${values.join(", ")}`);
    }
  } catch (error) {
    add("ACP handshake", (error as Error).message);
  } finally {
    await agent.close().catch(() => {});
    await exec("docker", ["rm", "-f", container]).catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
}

function report(checks: { check: string; ok: boolean; detail?: string }[], json: unknown) {
  print(checks, json, () => checks.map((c) => `${c.ok ? "ok  " : "FAIL"}  ${c.check}${c.detail ? `: ${c.detail}` : ""}`).join("\n"));
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

function cmdNew(config: Config, args: string[]) {
  const { positionals } = parse(args, {});
  if (positionals.length !== 1) throw new Error("Usage: evalh new <eval>");
  const dir = join(config.home, positionals[0]);
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  mkdirSync(join(dir, "graders"), { recursive: true });
  writeJson(join(dir, "evaluation.json"), { agent: "pi", prompt: "prompt.md", guide: true, steps: "steps.md", graders: [] });
  writeFileSync(join(dir, "prompt.md"), "The opening request sent to the agent.\n");
  writeFileSync(join(dir, "steps.md"), "# Step sheet\n\n### 1. <step>\n\n**Expected from the agent:** ...\n\n**Criteria to complete:**\n- ...\n");
  console.log(`Created ${dir}: edit prompt.md, steps.md and evaluation.json, then evalh validate ${positionals[0]}`);
}

async function cmdLlm(config: Config, args: string[]) {
  const { values } = parse(args, { model: { type: "string" }, system: { type: "string" }, input: { type: "string" }, reasoning: { type: "string" } });
  if (!values.model || values.system === undefined) throw new Error("Usage: evalh llm --model <provider/model> --system <text|file> [--input <file>]");
  const system = existsSync(String(values.system)) ? readFileSync(String(values.system), "utf8") : String(values.system);
  const result = await llm(makeModels(config), String(values.model), system, await readInput(values.input), values.reasoning as string | undefined);
  print(result, values.json, () => result.text);
}

async function cmdDecide(config: Config, args: string[]) {
  const { values } = parse(args, { model: { type: "string" }, questions: { type: "string" }, input: { type: "string" } });
  if (!values.model || !values.questions) throw new Error("Usage: evalh decide --model <provider/model> --questions <file> [--input <file>]");
  const questions = JSON.parse(readFileSync(String(values.questions), "utf8"));
  const raw = await readInput(values.input);
  let state: unknown;
  try {
    state = JSON.parse(raw);
  } catch {
    state = { text: raw };
  }
  const result = await decide(makeModels(config), String(values.model), questions, state);
  console.log(JSON.stringify(result, null, 2));
}

async function cmdLogin(config: Config, args: string[]) {
  const { values, positionals } = parse(args, { agent: { type: "string" }, force: { type: "boolean" } });
  if (positionals.length !== 1) throw new Error("Usage: evalh login <provider> [--agent <name>]");
  let file = config.logins;
  if (values.agent) {
    const agentLogin = config.agentLogins[String(values.agent)];
    if (!agentLogin) throw new Error(`Set "agent_logins": {"${values.agent}": "<file>"} in ${config.file} first`);
    file = agentLogin;
  }
  if (readLogins(file)[positionals[0]] && !values.force) throw new Error(`${file} already has a ${positionals[0]} login. Use --force to replace it.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await login(positionals[0], file, async (question) => (await rl.question(`${question}: `)).trim(), (text) => console.log(text));
  } finally {
    rl.close();
  }
  console.log(`Saved the ${positionals[0]} login in ${file}`);
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") return console.log(HELP);
  if (rest.includes("-h") || rest.includes("--help")) return console.log(HELP);
  const configIndex = rest.indexOf("--config");
  const config = loadConfig(configIndex >= 0 ? rest[configIndex + 1] : undefined);
  switch (command) {
    case "run": return cmdRun(config, rest);
    case "grade": return cmdGrade(config, rest);
    case "status": return cmdStatus(config, rest);
    case "answer": return cmdAnswer(config, rest);
    case "stop": return cmdStop(config, rest);
    case "show": return cmdShow(config, rest);
    case "list": return cmdList(config, rest);
    case "validate": return cmdValidate(config, rest);
    case "new": return cmdNew(config, rest);
    case "llm": return cmdLlm(config, rest);
    case "decide": return cmdDecide(config, rest);
    case "login": return cmdLogin(config, rest);
    case "_worker": {
      const dir = rest[0];
      return executeRun(config, dir, detachedIO(dir));
    }
    default:
      throw new Error(`Unknown command "${command}". See evalh --help`);
  }
}

main(process.argv.slice(2)).then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(`evalh: ${(error as Error).message}`);
    process.exit(1);
  },
);
