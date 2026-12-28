// Services: compose files, and their life in a run, with a stand-in for Docker.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { dockerRunArgs, loadProfile } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { runState } from "../src/control.ts";
import { loadEvaluation } from "../src/evaluation.ts";
import { executeRun, prepareRun, runGraders, type IO } from "../src/run.ts";
import { writeJson } from "../src/runs.ts";
import { composeOverride, loadService, loadServices, type ServiceHost } from "../src/services.ts";
import { localHost, TEST_PROFILES } from "./local-host.ts";

const TEST_SERVICES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "services");
const temp = () => mkdtempSync(join(tmpdir(), "evalh-services-"));

function writeService(folder: string, name: string, compose: unknown) {
  mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(join(folder, name, "compose.yaml"), typeof compose === "string" ? compose : JSON.stringify(compose));
}

/** A small valid service. JSON is YAML too. */
const db = (container = "db", variable = "DATABASE_URL") => ({
  services: { [container]: { image: "db:1", volumes: ["${EVALH_DATA}/files:/var/lib/db", "./init.sql:/init.sql:ro"] } },
  "x-evalh": { address: `${container}:5432`, env: { [variable]: "db://{host}:{port}/app" } },
});

/** Records what is asked of it. Like a database, each service finds the data of last time, if any. */
function fakeServices(options: { fails?: boolean; onUp?: (data: string) => void; onClose?: () => void | Promise<void> } = {}) {
  const steps: string[] = [];
  const found: string[] = [];
  const host: ServiceHost = {
    async open() {
      steps.push("open");
    },
    async up(_id, service, data) {
      steps.push(`up ${service.name}`);
      if (options.fails) throw new Error(`service ${service.name} didn't start: no such image`);
      const file = join(data, "files", "rows");
      found.push(existsSync(file) ? readFileSync(file, "utf8") : "");
      writeFileSync(file, "saved rows");
      options.onUp?.(data);
      return { port: 49153, notes: [] };
    },
    async close() {
      steps.push("close");
      await options.onClose?.();
    },
  };
  return { host, steps, found };
}

/** An evalh home with an evaluation that needs one service; its grader prints the connection details. */
function demo() {
  const home = temp();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "not-a-real-key" } }), { mode: 0o600 });
  writeService(join(home, "services"), "db", db());
  mkdirSync(join(home, "evaluations", "demo"), { recursive: true });
  writeFileSync(join(home, "evaluations", "demo", "prompt.md"), "Build the thing.");
  const command = 'echo "$DATABASE_URL"; cat "$SERVICES_ENV"';
  writeFileSync(join(home, "evaluations", "demo", "evaluation.json"), JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, services: ["db"], graders: [{ name: "check", command }] }));
  return loadConfig(home, () => {});
}

const io = (...answers: (string | null)[]): IO & { said: string[] } => {
  const said: string[] = [];
  return { said, say: (text) => said.push(text), ask: async () => answers.shift() ?? null };
};

/** The fake agent's host, noting its place in the services' steps and what the agent was given. */
function agentHost(steps: string[]) {
  const host = localHost();
  const given: { env: Record<string, string>; network?: string }[] = [];
  const { start, remove } = host;
  host.start = (profile, image, name, place) => {
    steps.push("agent starts");
    given.push({ env: place.env, network: place.network });
    return start(profile, image, name, place);
  };
  host.remove = async (name) => {
    steps.push("agent removed");
    return remove(name);
  };
  return { host, given };
}

test("a compose file that would share or lose data, or clash between runs, is refused", () => {
  const folder = temp();
  assert.deepEqual(loadService(TEST_SERVICES, "postgres").problems, []);
  const examples = join(TEST_SERVICES, "..", "..", "examples", "services");
  for (const example of readdirSync(examples)) assert.deepEqual(loadService(examples, example).problems, [], example);
  writeService(folder, "good", db());
  assert.deepEqual(loadService(folder, "good").service?.dataFolders, ["files"]);

  const refused = (change: (compose: any) => void, expected: RegExp) => {
    const compose = db();
    change(compose);
    writeService(folder, "bad", compose);
    assert.match(loadService(folder, "bad").problems.join("\n"), expected);
  };
  refused((c) => (c.volumes = { data: {} }), /outside the run folder/);
  refused((c) => (c.services.db.volumes = ["data:/var/lib/db"]), /outside the run folder/);
  refused((c) => (c.services.db.volumes = ["/var/lib/db"]), /outside the run folder/);
  refused((c) => (c.services.db.volumes = [{ type: "volume", source: "data", target: "/x" }]), /outside the run folder/);
  refused((c) => (c.services.db.volumes = ["./seed:/seed"]), /read-only/);
  refused((c) => (c.services.db.volumes = ["../shared/init.sql:/init.sql:ro"]), /isn't in the service's folder/);
  refused((c) => (c.services.db.volumes = ["./x/../../init.sql:/init.sql:ro"]), /isn't in the service's folder/);
  refused((c) => (c.services.db.volumes = ["/srv/init.sql:/init.sql:ro"]), /isn't in the service's folder/);
  refused((c) => (c.services.db.volumes = ["${EVALH_DATA}/../other:/x"]), /outside the data folder/);
  refused((c) => (c.services.db.ports = ["5432:5432"]), /evalh picks a free one/);
  refused((c) => (c.services.db.container_name = "db"), /"container_name" can't be set/);
  refused((c) => (c.include = ["redis.yaml"]), /"include" can't be used/);
  refused((c) => (c.services.db.extends = { file: "base.yaml", service: "db" }), /"extends" can't be used/);
  refused((c) => (c.networks = { mine: {} }), /"networks" can't be set/);
  refused((c) => (c["x-evalh"].address = "other:5432"), /no container "other"/);
  refused((c) => delete c["x-evalh"], /"x-evalh.address" is required/);
  refused((c) => (c["x-evalh"].env = { "NOT-A-NAME": "x" }), /not a variable name/);
});

test("an evaluation's services are checked with it, also against each other", () => {
  const config = demo();
  const file = join(config.home, "evaluations", "demo", "evaluation.json");
  assert.deepEqual(loadEvaluation(config.home, "demo").evaluation?.services, ["db"]);
  const base = JSON.parse(readFileSync(file, "utf8"));
  const problems = (services: unknown) => {
    writeFileSync(file, JSON.stringify({ ...base, services }));
    return loadEvaluation(config.home, "demo").problems.join("\n");
  };
  assert.match(problems(["missing"]), /no .*missing/);
  assert.match(problems("db"), /list of service names/);
  assert.match(problems(["db", "db"]), /same service twice/);
  writeService(join(config.home, "services"), "db2", db());
  assert.match(loadServices(join(config.home, "services"), ["db", "db2"]).problems.join("\n"), /both have a container named db[^]*both have the variable DATABASE_URL/);
  writeService(join(config.home, "services"), "db3", db("other", "OTHER_URL"));
  assert.equal(problems(["db", "db3"]), "");
});

test("a run's services start before the agent, stay up for the graders, and are then removed", async () => {
  const config = demo();
  const { host, steps } = fakeServices();
  const agent = agentHost(steps);
  const dir = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  const watcher = io("done");
  const say = watcher.say;
  watcher.say = (text) => (text.startsWith("── grader") && steps.push("grader"), say(text));
  await executeRun(config, dir, watcher, { host: agent.host, services: host, profiles: TEST_PROFILES });

  assert.equal(runState(dir)!.state, "done", watcher.said.join("\n"));
  assert.deepEqual(steps, ["open", "up db", "agent starts", "agent removed", "grader", "close"]);
  assert.equal(agent.given[0].env.DATABASE_URL, "db://db:5432/app", "the agent connects inside the network");
  assert.match(agent.given[0].network!, /^evalh-demo-.*-\d+$/);
  assert.equal(readFileSync(join(dir, "grades", "check", "output.txt"), "utf8"), "db://127.0.0.1:49153/app\nDATABASE_URL=db://db:5432/app\n", "a grader connects from this machine, and has the network's details for its own containers");
  assert.equal(readFileSync(join(dir, "services", "db", "files", "rows"), "utf8"), "saved rows");
});

test("every run starts empty; grading again works on a copy of the run's own data and setup", async () => {
  const config = demo();
  const { host, found, steps } = fakeServices();
  const using = { host: localHost(), services: host, profiles: TEST_PROFILES };
  const first = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  await executeRun(config, first, io("done"), using);
  const second = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  await executeRun(config, second, io("done"), using);
  assert.deepEqual(found, ["", ""]);

  const saved = join(first, "services", "db", "files", "rows");
  writeFileSync(saved, "rows of the first run");
  writeService(join(config.home, "services"), "db", "changed since, and broken");
  writeFileSync(join(config.home, "evaluations", "demo", "evaluation.json"), JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, graders: [{ name: "again", command: 'echo "$DATABASE_URL"' }] }));
  steps.length = 0;
  await runGraders(config, first, io(), { services: host });
  assert.equal(found[2], "rows of the first run");
  assert.equal(readFileSync(saved, "utf8"), "rows of the first run", "the run's own files are left alone");
  assert.equal(readFileSync(join(first, "grades", "again", "output.txt"), "utf8"), "db://127.0.0.1:49153/app\n");
  assert.deepEqual(steps, ["open", "up db", "close"]);
  assert.deepEqual(readdirSync(join(config.home, "cache", "services")), [], "the copy is deleted");
});

test("an old run can be graded again after its service's folder is renamed, broken or removed", async () => {
  const config = demo();
  const { host } = fakeServices();
  const dir = await prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES });
  await executeRun(config, dir, io("done"), { host: localHost(), services: host, profiles: TEST_PROFILES });
  const folder = join(config.home, "services", "db");
  const gradeAgain = async () => {
    await runGraders(config, dir, io(), { services: host });
    assert.equal(runState(dir)!.graders?.check, 0);
  };
  writeService(join(config.home, "services"), "db", "broken: [");
  await gradeAgain();
  renameSync(folder, `${folder}18`);
  await gradeAgain();
  await assert.rejects(prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES }), /services\/db\/compose\.yaml/, "a new run does need the folder");
});

test("a run saves the files a service links to, not the links", async () => {
  const config = demo();
  const folder = join(config.home, "services", "db");
  const elsewhere = temp();
  writeFileSync(join(elsewhere, "init.sql"), "as it was");
  symlinkSync(join(elsewhere, "init.sql"), join(folder, "init.sql"));
  renameSync(folder, join(elsewhere, "db"));
  symlinkSync(join(elsewhere, "db"), folder);
  const dir = await prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES });
  writeFileSync(join(elsewhere, "init.sql"), "changed since");
  writeService(elsewhere, "db", "broken: [");
  const saved = join(dir, "settings", "services");
  assert.equal(readFileSync(join(saved, "db", "init.sql"), "utf8"), "as it was");
  assert.deepEqual(loadService(saved, "db").problems, []);
});

test("grades are kept when the copy they were made on can't be deleted, and you're told where it is", async () => {
  const config = demo();
  const dir = await prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES });
  await executeRun(config, dir, io("done"), { host: localHost(), services: fakeServices().host, profiles: TEST_PROFILES });
  let locked = "";
  // A folder whose files you may not delete, as a service that runs as root leaves behind.
  const { host } = fakeServices({
    onUp: (data) => {
      locked = join(data, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "file"), "");
      chmodSync(locked, 0o555);
    },
  });
  const watcher = io();
  try {
    await runGraders(config, dir, watcher, { services: host });
  } finally {
    chmodSync(locked, 0o755);
  }
  assert.equal(runState(dir)!.state, "done");
  assert.equal(runState(dir)!.graders?.check, 0);
  const copies = join(config.home, "cache", "services");
  const copy = join(copies, readdirSync(copies)[0]);
  assert.ok(watcher.said.some((line) => line.includes(`couldn't delete ${copy}`)), watcher.said.join("\n"));
});

test("a run is shutting down until its services have stopped, and grading it again waits for that", async () => {
  for (const [answer, grade, ended] of [["done", true, "done"], ["done", false, "done"], ["stop", true, "stopped"]] as const) {
    const config = demo();
    const again = fakeServices();
    let whileClosing = "";
    let regrade: Promise<void> | undefined;
    const watcher = io();
    const { host } = fakeServices({
      onClose: async () => {
        whileClosing = runState(dir)!.state;
        regrade = runGraders(config, dir, watcher, { services: again.host });
        regrade.catch(() => {}); // looked at below
        await new Promise((done) => setTimeout(done, 50));
        assert.deepEqual(again.steps, [], "nothing is copied while the database may still be writing");
      },
    });
    const dir = await prepareRun(config, { evaluation: "demo", grade, profiles: TEST_PROFILES });
    await executeRun(config, dir, io(answer), { host: localHost(), services: host, profiles: TEST_PROFILES });
    assert.equal(whileClosing, "shutting down");
    assert.equal(runState(dir)!.state, ended);
    await regrade;
    assert.deepEqual(again.steps, ["open", "up db", "close"]);
    assert.ok(watcher.said.some((line) => /shutting down/.test(line)), "you're told what it waits for");
    assert.equal(runState(dir)!.state, ended);
  }
});

test("grading a run that didn't finish is only suggested when its services had started", async () => {
  const config = demo();
  const unfinished = async (host: ReturnType<typeof localHost>, answer: string) => {
    const watcher = io(answer);
    const dir = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
    await executeRun(config, dir, watcher, { host, services: fakeServices().host, profiles: TEST_PROFILES });
    return watcher.said.find((line) => line.startsWith("Not graded"))!;
  };
  assert.match(await unfinished(localHost(), "stop"), /To grade it anyway: evalh grade/);
  const broken = localHost();
  broken.build = async () => {
    throw new Error("the image didn't build");
  };
  const early = await unfinished(broken, "");
  assert.match(early, /ended before its services started/);
  assert.doesNotMatch(early, /evalh grade/);
});

test("you're told once when a service leaves files you can't read, also when it writes them at the end", { skip: process.getuid?.() === 0 && "runs as root" }, async () => {
  const config = demo();
  for (const when of ["onUp", "onClose"] as const) {
    let file = "";
    const watcher = io("done");
    const { host } = fakeServices({ [when]: () => chmodSync(file, 0) });
    const dir = await prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES });
    file = join(dir, "services", "db", "files", "rows");
    await executeRun(config, dir, watcher, { host: localHost(), services: host, profiles: TEST_PROFILES });
    assert.equal(watcher.said.filter((line) => /can't be graded again/.test(line)).length, 1, `${when}: ${watcher.said.join("\n")}`);
  }
});

test("services are removed after a stop, and when one doesn't start", async () => {
  const config = demo();
  const stopped = fakeServices();
  let dir = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  await executeRun(config, dir, io("stop"), { host: localHost(), services: stopped.host, profiles: TEST_PROFILES });
  assert.equal(runState(dir)!.state, "stopped");
  assert.deepEqual(stopped.steps, ["open", "up db", "close"]);

  const failing = fakeServices({ fails: true });
  const agent = agentHost(failing.steps);
  dir = await prepareRun(config, { evaluation: "demo", grade: true, profiles: TEST_PROFILES });
  await executeRun(config, dir, io(), { host: agent.host, services: failing.host, profiles: TEST_PROFILES });
  assert.equal(runState(dir)!.state, "error");
  assert.match(runState(dir)!.reason!, /service db didn't start/);
  assert.ok(!failing.steps.includes("agent starts"));
  assert.equal(failing.steps.at(-1), "close");

  // Grading again with a service that doesn't start: the run goes back to how it ended.
  await assert.rejects(runGraders(config, dir, io(), { services: fakeServices({ fails: true }).host }), /didn't start/);
  assert.equal(runState(dir)!.state, "error");
});

test("a run whose grading was interrupted can be graded again", async () => {
  const config = demo();
  const { host } = fakeServices();
  const dir = await prepareRun(config, { evaluation: "demo", grade: false, profiles: TEST_PROFILES });
  await executeRun(config, dir, io("done"), { host: localHost(), services: host, profiles: TEST_PROFILES });
  const gone = Number(spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
  const status = { ...runState(dir)!, state: "grading" as const };
  writeJson(join(dir, "status.json"), { ...status, pid: process.pid });
  await assert.rejects(runGraders(config, dir, io(), { services: host }), /grading → grading/, "not while it is still going");
  writeJson(join(dir, "status.json"), { ...status, pid: gone });
  assert.equal(runState(dir)!.gradingInterrupted, true);
  assert.equal(runState(dir)!.interrupted, undefined, "the run itself did record how it ended");
  for (const command of [["status"], ["list", "runs"], ["show", "demo/latest"]]) {
    const shown = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js"), ...command], { encoding: "utf8", env: { ...process.env, EVALH_HOME: config.home } }).stdout;
    assert.match(shown, /grading was interrupted.*evalh grade demo\//, command.join(" "));
    assert.doesNotMatch(shown, /the run was interrupted/);
  }
  await runGraders(config, dir, io(), { services: host });
  assert.equal(runState(dir)!.state, "done");
});

test("Docker: evalh's additions to a compose file, and the agent's place on the network", () => {
  const { service } = loadService(TEST_SERVICES, "postgres");
  const override = parseYaml(composeOverride("evalh-x-1", service!));
  assert.deepEqual(override.services.postgres, { labels: { evalh: "1", "evalh.services": "evalh-x-1" }, restart: "no", ports: ["127.0.0.1::5432"] });
  assert.deepEqual(override.networks.default, { name: "evalh-x-1", external: true });
  const profile = loadProfile("fake", TEST_PROFILES);
  const place = { workspace: "/w", home: "/h", env: ["DATABASE_URL"] };
  assert.match(dockerRunArgs(profile, "image", "agent", { ...place, network: "evalh-x-1" }).join(" "), /-e DATABASE_URL --network evalh-x-1 --label evalh\.services=evalh-x-1/);
  assert.ok(!dockerRunArgs(profile, "image", "agent", place).includes("--network"));
});
